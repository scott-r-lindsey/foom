import { NativeForge } from "./forge-native";
import { ForgeHttps, ForgeHttpsNetworkError } from "./forge-https";
import { ForgeCredentialReflectionError } from "./forge-execution";
import type { ForgeReadiness } from "../../shared/readiness";
import { ForgeExecutionError, resolveForgeExecutable } from "./forge-process";
import { validGitLabToken, GitLabTokens } from "./forge-gitlab-tokens";
import { exactForgeHostname } from "../../shared/forge-manifest";
import { forgeValue } from "./forge-mapping";
import { checkedForgeJson } from "./forge-execution";
import type { SecretCipher } from "../../shared/secret-cipher";
import type { GitLabTokenOutcome, GitLabTokenState } from "../../shared/forge-gitlab";
import type { Settings } from "../../shared/setup";
import type { LoadedForgeManifest } from "../loaded-forge-manifest";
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
  private readonly tokenEdits = new Set<string>();
  private retiringGitLab = false;
  private readonly pauses = new Set<string>();
  onInvalidate?: () => void;
  onReadinessChanged?: () => void;

  constructor(
    private readonly settings: () => Pick<Settings, "forges" | "forgeHosts"> &
      Partial<Pick<Settings, "githubTransports" | "gitlabTransports">>,
    private readonly discoverPath: () => Promise<string>,
    private readonly options: Omit<ForgeLifecycleOptions, "path"> = {},
    private readonly https = new ForgeHttps(),
    private gitlabTokens: () => GitLabTokens | undefined = () => undefined,
  ) {
    this.github = new NativeForge(https, "github", options.environment, options.timeoutMs);
    this.gitlab = new NativeForge(
      https,
      "gitlab",
      undefined,
      options.timeoutMs,
      () => this.gitlabTokens(),
      () => this.onReadinessChanged?.(),
    );
  }

  async openGitLabTokens(userData: string, cipher: SecretCipher): Promise<void> {
    const tokens = await GitLabTokens.open(userData, cipher);
    await tokens.retainAssigned(this.settings().forgeHosts).catch(() => undefined);
    this.gitlabTokens = () => tokens;
  }

  async retireGitLabTokens(
    assignments: Settings["forgeHosts"],
  ): Promise<(committed: boolean) => Promise<void>> {
    const store = this.gitlabTokens();
    const previous = this.settings().forgeHosts;
    this.retiringGitLab = true;
    try {
      this.invalidate();
      // An earlier deletion may have failed. Never make an orphan token eligible again.
      if (
        store &&
        Object.entries(assignments).some(
          ([host, id]) =>
            id === "gitlab" && previous[host] !== "gitlab" && store.state(host).present,
        )
      )
        await store.retainAssigned(previous);
    } catch (error) {
      this.retiringGitLab = false;
      throw error;
    }
    return async (committed) => {
      try {
        if (committed) await store?.retainAssigned(assignments);
      } catch {
        // The assignment is durable. Start-up retries deletion of the unused token.
      } finally {
        this.retiringGitLab = false;
      }
    };
  }

  private assignedGitLab(host: unknown): host is string {
    return (
      !this.closed &&
      !this.retiringGitLab &&
      typeof host === "string" &&
      exactForgeHostname(host) &&
      this.settings().forgeHosts[host] === gitlabManifest.id
    );
  }

  gitLabTokenState(host: unknown): GitLabTokenState {
    if (!this.assignedGitLab(host)) throw new Error("GitLab host unavailable");
    return this.gitlabTokens()?.state(host) ?? { present: false, rejected: false };
  }

  async saveGitLabToken(
    host: unknown,
    token: unknown,
    allowed: () => boolean,
  ): Promise<GitLabTokenOutcome> {
    if (
      !this.assignedGitLab(host) ||
      !validGitLabToken(token) ||
      this.tokenEdits.has(host) ||
      this.pauses.size ||
      !allowed()
    )
      return "invalid";
    const store = this.gitlabTokens();
    if (!store?.available()) return "storage-unavailable";
    this.configure();
    const signal = this.gitlab.signal();
    const assertAllowed = () => {
      this.configure();
      signal.throwIfAborted();
      if (!allowed() || !this.assignedGitLab(host)) throw new Error("GitLab host unavailable");
    };
    this.tokenEdits.add(host);
    try {
      let status = 0;
      let body: unknown;
      let unreachable = false;
      try {
        const result = await this.https.read(
          host,
          token,
          "personal_access_tokens/self",
          undefined,
          signal,
          (code) => {
            status = code;
          },
          "gitlab",
        );
        body = JSON.parse(result.stdout);
      } catch (error) {
        unreachable =
          status === 0 ||
          error instanceof ForgeHttpsNetworkError ||
          (error instanceof ForgeExecutionError && error.state === "timeout");
      }
      assertAllowed();
      const scopes = forgeValue(body, ["scopes"]);
      const scopeList =
        Array.isArray(scopes) && scopes.every((scope: unknown) => typeof scope === "string");
      if (status === 401) return "token-rejected";
      if (status === 403)
        return scopeList && !scopes.includes("read_api") ? "insufficient-scope" : "access-denied";
      if (status === 429 || (status >= 500 && status <= 599)) return "server-error";
      if (unreachable) return "unreachable";
      if (status !== 200) return status === 404 ? "host-validation-failed" : "invalid";
      const active = forgeValue(body, ["active"]);
      const revoked = forgeValue(body, ["revoked"]);
      if (!scopeList || typeof active !== "boolean" || typeof revoked !== "boolean")
        return "host-validation-failed";
      if (scopes.length !== 1 || scopes[0] !== "read_api") return "insufficient-scope";
      if (!active || revoked) return "invalid";
      await store.set(host, token, assertAllowed).catch((error: unknown) => {
        assertAllowed();
        throw error;
      });
      this.tokenChanged();
      return "success";
    } catch {
      return signal.aborted || !allowed() ? "invalid" : "storage-unavailable";
    } finally {
      this.tokenEdits.delete(host);
    }
  }

  async removeGitLabToken(host: unknown, allowed: () => boolean): Promise<void> {
    const store = this.gitlabTokens();
    if (!store || !this.assignedGitLab(host) || this.tokenEdits.has(host) || !allowed())
      throw new Error("GitLab host unavailable");
    this.tokenEdits.add(host);
    try {
      await store.remove(host, () => {
        if (!allowed() || !this.assignedGitLab(host)) throw new Error("GitLab host unavailable");
      });
      this.tokenChanged();
    } finally {
      this.tokenEdits.delete(host);
    }
  }

  private tokenChanged(): void {
    this.invalidate();
    this.onReadinessChanged?.();
  }

  pause(reason: string, paused: boolean): void {
    if (paused) {
      this.pauses.add(reason);
      this.nativeEpoch++;
      this.github.suspend();
      this.gitlab.invalidate();
    } else {
      if (!this.pauses.delete(reason) || this.pauses.size > 0) return;
      this.github.resume();
    }
    this.lifecycle?.invalidate();
    for (const lifecycle of this.readiness) lifecycle.invalidate();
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
        const store = this.gitlabTokens();
        if (
          this.settings().forgeHosts[remote.host] !== "gitlab" ||
          !store?.state(remote.host).present
        )
          return;
        const token = store.credential(remote.host, true)?.token;
        if (!token) throw new ForgeExecutionError("unavailable");
        checkedForgeJson(read(), token);
      },
    });
    const github = plugin.manifest === githubManifest;
    const native = github ? this.github : this.gitlab;
    const gitlab = plugin.manifest === gitlabManifest;
    const modes = github ? settings.githubTransports : settings.gitlabTransports;
    const mode = modes?.[remote.host] ?? "auto";
    if ((github || gitlab) && mode !== "cli" && (gitlab || !context.remoteCheckout)) {
      const cliBatch = provider.batch?.bind(provider);
      const cliNumber = provider.lookupNumber?.bind(provider);
      const nativeRead = async <T>(
        sample: () => Promise<T | undefined>,
        fallback: () => Promise<T | undefined> | undefined,
      ) => {
        if (this.pauses.size > 0) return undefined;
        if (gitlab) {
          if (this.retiringGitLab) return undefined;
          const token = this.gitlabTokens()?.state(remote.host);
          if (!token?.present) return mode === "auto" ? fallback() : undefined;
          if (token.rejected) return undefined;
        }
        if (native.rateLimited(remote.host)) return undefined;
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
        if (result !== undefined || gitlab || mode === "native" || native.rateLimited(remote.host))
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
  async hostStatus(host: string): Promise<ForgeReadiness> {
    if (this.closed) return "unavailable";
    this.configure();
    const preferences = this.settings();
    const plugin = this.plugins.find((entry) => entry.manifest.id === preferences.forgeHosts[host]);
    if (!plugin || preferences.forges[plugin.manifest.id] !== true) return "unassigned";
    const remote = forgeRemote(`https://${host}/foom/auth`, plugin.manifest.remote.namespace);
    if (!remote) return "unassigned";
    const gitlabStatus = this.gitLabReadiness(host, plugin.manifest === gitlabManifest);
    if (gitlabStatus) return gitlabStatus;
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

  private gitLabReadiness(host: string, bundled: boolean): ForgeReadiness | undefined {
    if (!bundled) return;
    const mode = this.settings().gitlabTransports?.[host] ?? "auto";
    if (mode === "cli") return;
    const store = this.gitlabTokens();
    const state = store?.state(host);
    if (!state?.present) return mode === "native" ? "token-required" : undefined;
    if (state.rejected) return "token-rejected";
    if (this.pauses.size > 0) return "unavailable";
    return store?.credential(host) ? "ready" : "storage-unavailable";
  }

  /** Neutral host-only auth preflight. The placeholder project is never sent to the CLI. */
  async available(): Promise<boolean> {
    const settings = this.settings();
    for (const [host, id] of Object.entries(settings.forgeHosts)) {
      const gitlab =
        id === gitlabManifest.id && settings.forges[id] === true
          ? this.gitLabReadiness(host, true)
          : undefined;
      if (gitlab) {
        if (gitlab === "ready") return true;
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
