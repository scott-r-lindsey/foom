import { NativeForge } from "./forge-native";
import { ForgeHttps } from "./forge-https";
import { ForgeCredentialReflectionError } from "./forge-execution";
import type { ForgeReadiness } from "../../shared/readiness";
import { resolveForgeExecutable } from "./forge-process";
import type { Settings } from "../../shared/setup";
import type { LoadedForgeManifest } from "../config/plugins";
import type { ForgeProviderFactory } from "./forge.d";
import { forgeRemote } from "./forge-mapping";
import { ForgeLifecycle } from "./forge-lifecycle";
import {
  githubManifest,
  gitlabManifest,
  bundledForgeEntries,
  gitlabBindingBeforeMergeability,
} from "./forge-manifests";
import type { ForgeLifecycleOptions } from "./forge-lifecycle-types";

const bundled: LoadedForgeManifest[] = bundledForgeEntries.map((entry) => ({
  ...entry,
  validate: () => Promise.resolve(),
}));

/** Main-owned manifest selection; routing authority comes only from profile assignments. */
export class ForgeRuntime {
  private plugins: readonly LoadedForgeManifest[] = bundled;
  private lifecycle: ForgeLifecycle | undefined;
  private path: string | undefined;
  private revision = 0;
  private readonly retiring = new Set<Promise<void>>();
  private preferences = "";
  private closed = false;
  private readonly readiness = new Set<ForgeLifecycle>();
  private readonly github: NativeForge;
  private readonly gitlab: NativeForge;
  private nativeEpoch = 0;
  private readonly pauses = new Set<string>();
  onInvalidate?: () => void;
  onReadinessChanged?: () => void;

  constructor(
    private readonly settings: () => Pick<Settings, "forges" | "forgeHosts"> &
      Partial<Pick<Settings, "githubTransports" | "gitlabTransports">>,
    private readonly discoverPath: () => Promise<string>,
    private readonly options: Omit<ForgeLifecycleOptions, "path"> = {},
    https = new ForgeHttps(),
  ) {
    this.github = new NativeForge(https, "github", options.environment, options.timeoutMs);
    this.gitlab = new NativeForge(https, "gitlab", options.environment, options.timeoutMs);
    this.gitlab.onAuthenticationChanged = (host) => {
      if (!this.closed && this.settings().gitlabTransports?.[host] === "native")
        this.onReadinessChanged?.();
    };
  }

  pause(reason: string, paused: boolean): void {
    if (paused) {
      this.pauses.add(reason);
      this.nativeEpoch++;
      this.github.invalidate();
      this.gitlab.invalidate();
    } else this.pauses.delete(reason);
  }

  replace(plugins: readonly LoadedForgeManifest[]): void {
    const next = [...bundled, ...plugins];
    if (next.length === this.plugins.length && next.every((p, i) => p === this.plugins[i])) return;
    if (new Set(next.map((p) => p.manifest.id)).size !== next.length)
      throw new Error("Duplicate forge ID");
    this.plugins = next;
    this.invalidate();
    this.lifecycle?.replace(next);
  }

  configure(): void {
    const { forges, forgeHosts, githubTransports, gitlabTransports } = this.settings();
    const next = JSON.stringify([
      Object.entries(forges).sort(),
      Object.entries(forgeHosts).sort(),
      Object.entries(githubTransports ?? {}).sort(),
      Object.entries(gitlabTransports ?? {}).sort(),
    ]);
    if (this.preferences === next) return;
    const initialized = this.preferences !== "";
    this.preferences = next;
    if (initialized) this.invalidate();
  }

  invalidate(): void {
    this.revision++;
    this.github.invalidate();
    this.gitlab.invalidate();
    this.lifecycle?.invalidate();
    for (const lifecycle of this.readiness) lifecycle.invalidate();
    // Shutdown still retires work, but must not publish into crashed/disposed boards.
    if (!this.closed) this.onInvalidate?.();
  }

  readonly provider: ForgeProviderFactory = async (url, getContext) => {
    if (this.closed) return undefined;
    this.configure();
    const parsed = forgeRemote(url, "nested");
    if (!parsed || !getContext) return undefined;
    const settings = this.settings();
    const id = settings.forgeHosts[parsed.host];
    const plugin = this.plugins.find((p) => p.manifest.id === id);
    if (!plugin || settings.forges[plugin.manifest.id] !== true) return undefined;
    const remote = forgeRemote(url, plugin.manifest.remote.namespace);
    if (!remote) return undefined;
    let revision = this.revision;
    const context = await getContext().catch(() => undefined);
    if (!context) return undefined;
    const path = await this.discoverPath().catch(() => undefined);
    if (path === undefined) return undefined;
    if (revision !== this.revision) return undefined;
    if (path !== this.path) {
      if (this.path !== undefined) this.invalidate();
      revision = this.revision;
      this.path = path;
      // A PATH refresh retires cached executable identities and pending commands.
      const previous = this.lifecycle;
      this.lifecycle = undefined;
      const retiring = previous?.close();
      if (retiring) this.retiring.add(retiring);
      try {
        await retiring;
      } finally {
        if (retiring) this.retiring.delete(retiring);
      }
      if (revision !== this.revision) {
        this.path = undefined;
        return undefined;
      }
      this.lifecycle = new ForgeLifecycle({ cacheMs: 0, ...this.options, path });
      this.lifecycle.replace(this.plugins);
    }
    const lifecycle = this.lifecycle;
    if (!lifecycle) return undefined;
    const sampleContext = {
      identity: context.identity,
      checkouts: context.checkouts ?? [],
      validate: async (branches?: readonly string[]) => {
        this.configure();
        if (this.closed || revision !== this.revision || lifecycle !== this.lifecycle)
          throw new Error("Forge selection changed");
        await context.validate(branches);
      },
    };
    const provider = lifecycle.provider({
      plugin,
      remote,
      context: sampleContext,
      checkReflection: (read) => {
        this.github.checkReflection(remote.host, read);
        this.gitlab.checkReflection(remote.host, read);
      },
    });
    const github = plugin.manifest === githubManifest;
    const native = github ? this.github : this.gitlab;
    const modes = github ? settings.githubTransports : settings.gitlabTransports;
    const mode = modes?.[remote.host] ?? "auto";
    if (
      (github || plugin.manifest === gitlabManifest) &&
      mode !== "cli" &&
      !context.remoteCheckout
    ) {
      const cliBatch = provider.batch?.bind(provider);
      const cliNumber = provider.lookupNumber?.bind(provider);
      const nativeRead = async <T>(
        sample: () => Promise<T | undefined>,
        fallback: () => Promise<T | undefined> | undefined,
      ) => {
        if (this.pauses.size > 0 || native.rateLimited(remote.host)) return undefined;
        const epoch = this.nativeEpoch;
        let result: T | undefined;
        try {
          result = await sample();
        } catch (error) {
          if (error instanceof ForgeCredentialReflectionError) return undefined;
          throw error;
        }
        if (this.pauses.size > 0 || revision !== this.revision || epoch !== this.nativeEpoch)
          return undefined;
        if (result !== undefined || mode === "native" || native.rateLimited(remote.host))
          return result;
        return fallback();
      };
      provider.batch = (matches) =>
        nativeRead(
          () => native.batch(remote, sampleContext, path, matches),
          () => cliBatch?.(matches),
        );
      if (context.tracking) {
        provider.lookupNumber = (number) =>
          nativeRead(
            () => native.lookupNumber(remote, sampleContext, path, number),
            () => cliNumber?.(number),
          );
      }
    }
    provider.binding = JSON.stringify([plugin.manifest.id, plugin.digest, remote]);
    if (plugin.manifest === gitlabManifest) {
      provider.compatibleBinding = JSON.stringify([
        gitlabManifest.id,
        gitlabBindingBeforeMergeability,
        remote,
      ]);
    }
    provider.acceptLegacyBinding =
      plugin.manifest === githubManifest && remote.host === "github.com";
    if (!plugin.manifest.operations.batchStatus) delete provider.batch;
    return provider;
  };

  /** Host-only auth, shared by T-0 and Settings. Isolated samples cannot race tracker state. */
  async hostStatus(
    host: string,
    checkouts: () => Promise<readonly string[]> = () => Promise.resolve([]),
  ): Promise<ForgeReadiness> {
    if (this.closed) return "unavailable";
    this.configure();
    const preferences = this.settings();
    const plugin = this.plugins.find((entry) => entry.manifest.id === preferences.forgeHosts[host]);
    if (!plugin || preferences.forges[plugin.manifest.id] !== true) return "unassigned";
    const remote = forgeRemote(`https://${host}/foom/auth`, plugin.manifest.remote.namespace);
    if (!remote) return "unassigned";
    const gitlabNative =
      plugin.manifest === gitlabManifest && preferences.gitlabTransports?.[host] === "native";
    if (gitlabNative) {
      const restricted = this.gitlab.gitlabRestriction();
      if (restricted) return restricted;
    }
    const revision = this.revision;
    try {
      await plugin.validate();
    } catch {
      return "unavailable";
    }
    const path = await this.discoverPath().catch(() => undefined);
    if (path === undefined || revision !== this.revision) return "unavailable";
    try {
      await resolveForgeExecutable(plugin.manifest.executables, path);
    } catch {
      return "not-installed";
    }
    if (gitlabNative) {
      if (this.pauses.size > 0) return "unavailable";
      try {
        const local = await checkouts();
        this.configure();
        if (revision !== this.revision) return "unavailable";
        const status = await this.gitlab.gitlabStatus(host, path, local);
        this.configure();
        return revision === this.revision ? status : "unavailable";
      } catch {
        return "unavailable";
      }
    }
    const lifecycle = new ForgeLifecycle({ ...this.options, cacheMs: 0, path });
    lifecycle.replace([plugin]);
    this.readiness.add(lifecycle);
    try {
      const provider = lifecycle.provider({
        plugin,
        remote,
        context: {
          identity: `readiness:${host}`,
          validate: () => {
            this.configure();
            if (this.closed || revision !== this.revision)
              throw new Error("Forge selection changed");
            return Promise.resolve();
          },
        },
      });
      if (await provider.available?.()) return "ready";
      return lifecycle.state() === "unauthenticated" ? "not-signed-in" : "unavailable";
    } finally {
      await lifecycle.close();
      this.readiness.delete(lifecycle);
    }
  }

  /** Neutral host-only auth preflight. The placeholder project is never sent to the CLI. */
  async available(): Promise<boolean> {
    const settings = this.settings();
    for (const [host, id] of Object.entries(settings.forgeHosts)) {
      if (id === gitlabManifest.id && settings.gitlabTransports?.[host] === "native") {
        if ((await this.hostStatus(host)) === "ready") return true;
        continue;
      }
      const provider = await this.provider(`https://${host}/foom/auth`, () =>
        Promise.resolve({
          identity: `auth:${host}`,
          validate: () => Promise.resolve(),
        }),
      );
      if (await provider?.available?.()) return true;
    }
    return false;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.invalidate();
    await Promise.all([
      ...this.retiring,
      this.lifecycle?.close(),
      this.github.close(),
      this.gitlab.close(),
      ...[...this.readiness].map((lifecycle) => lifecycle.close()),
    ]);
  }
}
