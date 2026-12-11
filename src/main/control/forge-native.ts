import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeSlots } from "../process-spawns";
import { inheritedEnvironment } from "../inherited-environment";
import { pullRequest } from "./forge";
import {
  checkedForgeJson,
  ForgeCredentialReflectionError,
  ForgeOutputLimitError,
} from "./forge-execution";
import type { ForgeHttps, NativeForgeId } from "./forge-https";
import { manifestGitHubNumber } from "./forge-manifest-batch";
import { manifestForgeProvider } from "./forge-interpreter";
import type { ForgeSampleContext } from "./forge-lifecycle-types";
import { githubManifest, gitlabManifest } from "./forge-manifests";
import { executeForge, ForgeExecutionError, resolveForgeExecutable } from "./forge-process";
import {
  githubStatusApps,
  isFoomDraftActionsPath,
  type ForgeAppIdentities,
} from "./forge-required-contexts";
import type { GitLabTokens } from "./forge-gitlab-tokens";
import type { ForgeMatch, ForgeRemote, ForgeTransport } from "./forge.d";

/** Only the bundled interpreter constructs these arguments. No config command reaches HTTPS. */
const githubRequest = (argv: readonly string[], host: string) => {
  if (argv[0] === "api" && argv[1]?.startsWith("/apps/") && argv[3] === host) {
    const slug = argv[1].slice(6);
    return { path: `apps/${slug}` as const };
  }
  if (
    host === "github.com" &&
    argv[0] === "api" &&
    argv[1] !== undefined &&
    isFoomDraftActionsPath(argv[1]) &&
    argv[2] === "--hostname" &&
    argv[3] === host &&
    argv[4] === "--method" &&
    argv[5] === "GET" &&
    argv.length === 6
  )
    return { path: argv[1].slice(1), payload: undefined };
  return graphqlRequest(argv, host, /^(query|owner|name|b\d+)=([\s\S]+)$/u);
};

function graphqlRequest(argv: readonly string[], host: string, field: RegExp) {
  if (argv[0] !== "api" || argv[1] !== "graphql" || argv[2] !== "--hostname" || argv[3] !== host)
    throw new ForgeExecutionError("unavailable");
  const variables: Record<string, string> = {};
  let query: string | undefined;
  for (let index = 4; index < argv.length; index += 2) {
    const pair = field.exec(argv[index + 1] ?? "");
    if (argv[index] !== "-f" || !pair?.[1] || pair[2] === undefined)
      throw new ForgeExecutionError("unavailable");
    if (pair[1] === "query") query = pair[2];
    else variables[pair[1]] = pair[2];
  }
  if (!query) throw new ForgeExecutionError("unavailable");
  return { path: "graphql" as const, payload: JSON.stringify({ query, variables }) };
}

function gitlabRequest(argv: readonly string[], { host, project }: ForgeRemote) {
  const path = argv[1];
  if (
    argv.length === 6 &&
    argv[0] === "api" &&
    path?.startsWith(`projects/${encodeURIComponent(project)}/merge_requests/`) &&
    argv[2] === "--hostname" &&
    argv[3] === host &&
    argv[4] === "--method" &&
    argv[5] === "GET"
  )
    return { path, payload: undefined };
  return graphqlRequest(argv, host, /^(query|project|b\d+)=([\s\S]+)$/u);
}

const githubOverrides =
  /^(?:GH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_DEBUG)$/iu;
export class NativeForge {
  private readonly pending = new Set<Promise<unknown>>();
  private session = new AbortController();
  private readonly tokens = new Map<string, { result: Promise<string>; token?: string }>();
  private readonly pausedTokens = new Set<string>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly identities: ForgeAppIdentities = new Map();

  constructor(
    private readonly https: ForgeHttps,
    private readonly forge: NativeForgeId,
    private readonly environment?: NodeJS.ProcessEnv,
    private readonly timeoutMs = 10000,
    private readonly gitlabTokens?: () => GitLabTokens | undefined,
    private readonly onGitLabRejected?: () => void,
  ) {}

  invalidate(): void {
    this.session.abort();
    this.session = new AbortController();
    this.tokens.clear();
    this.identities.clear();
    this.https.clear();
  }

  suspend(): void {
    for (const host of this.tokens.keys()) this.pausedTokens.add(host);
    this.invalidate();
  }

  resume(): void {
    this.pausedTokens.clear();
  }

  async close(): Promise<void> {
    this.invalidate();
    await Promise.allSettled(this.pending);
  }

  private hold<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    return work.finally(() => {
      this.pending.delete(work);
    });
  }

  rateLimited(host: string): boolean {
    return (this.blockedUntil.get(host) ?? 0) > Date.now();
  }

  checkReflection(host: string, read: () => unknown): void {
    if (this.pausedTokens.has(host)) throw new ForgeExecutionError("unavailable");
    const token = this.tokens.get(host)?.token;
    if (token) checkedForgeJson(read(), token);
  }

  signal(): AbortSignal {
    return this.session.signal;
  }

  private loadCredential(host: string, path: string, signal: AbortSignal): Promise<string> {
    return forgeSlots.run(async () => {
      const { executable } = await resolveForgeExecutable(["gh"], path);
      const cwd = await mkdtemp(join(tmpdir(), "foom-forge-"));
      const credentialSignal = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
      try {
        const env = Object.fromEntries(
          Object.entries(inheritedEnvironment(this.environment)).filter(
            ([key]) => !githubOverrides.test(key),
          ),
        );
        const response = await executeForge(
          executable,
          ["auth", "token", "--hostname", host],
          cwd,
          { ...env, PATH: path, GH_PROMPT_DISABLED: "1" },
          credentialSignal,
        );
        if (response.code !== 0) throw new ForgeExecutionError("unauthenticated");
        const token = response.stdout.trim();
        if (!/^[A-Za-z0-9_-]{20,255}$/u.test(token))
          throw new ForgeExecutionError("unauthenticated");
        return token;
      } catch (error) {
        if (error instanceof ForgeExecutionError) throw error;
        throw new ForgeExecutionError("unavailable");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }, signal);
  }

  private githubToken(host: string, path: string, signal: AbortSignal): Promise<string> {
    const existing = this.tokens.get(host);
    if (existing) return existing.result;
    const source = this.loadCredential(host, path, signal);
    const credential: { result: Promise<string>; token?: string } = { result: source };
    this.tokens.set(host, credential);
    void source.then(
      (token) => {
        credential.token = token;
      },
      () => {
        if (this.tokens.get(host) === credential) this.tokens.delete(host);
      },
    );
    return source;
  }

  batch(
    remote: ForgeRemote,
    context: ForgeSampleContext,
    path: string,
    matches: readonly ForgeMatch[],
  ) {
    return this.hold(
      this.sample(
        remote,
        context,
        path,
        matches.map(({ branch }) => branch),
        (transport) =>
          manifestForgeProvider(
            this.forge === "github" ? githubManifest : gitlabManifest,
            remote,
            transport,
            undefined,
            this.identities,
          ).batch?.(matches),
      ),
    );
  }

  lookupNumber(remote: ForgeRemote, context: ForgeSampleContext, path: string, number: number) {
    return this.hold(
      this.sample(remote, context, path, undefined, async (transport) => {
        if (this.forge === "gitlab")
          return manifestForgeProvider(gitlabManifest, remote, transport).lookupNumber?.(number);
        const observation = await manifestGitHubNumber(
          githubManifest,
          remote,
          transport,
          number,
          githubStatusApps(transport, remote.host, this.identities, remote.host),
        );
        return pullRequest(observation);
      }),
    );
  }

  private async sample<T>(
    remote: ForgeRemote,
    context: ForgeSampleContext,
    path: string,
    branches: readonly string[] | undefined,
    read: (transport: ForgeTransport) => Promise<T> | undefined,
  ) {
    const { host } = remote;
    if (this.rateLimited(host)) return undefined;
    const { signal } = this.session;
    try {
      await context.validate(branches);
    } catch {
      return undefined;
    }
    const cancelled = () => signal.aborted;
    if (cancelled()) return undefined;
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const sampleSignal = AbortSignal.any([signal, deadline]);
    let failure: ForgeOutputLimitError | ForgeCredentialReflectionError | undefined;
    const state = { authRejected: false };
    let sent = false;
    const transport: ForgeTransport = async (argv) => {
      if (failure instanceof ForgeCredentialReflectionError) throw failure;
      const request =
        this.forge === "github" ? githubRequest(argv, host) : gitlabRequest(argv, remote);
      if (this.rateLimited(host) || state.authRejected)
        throw new ForgeExecutionError("unavailable");
      try {
        const store = this.gitlabTokens?.();
        let credential: ReturnType<GitLabTokens["credential"]>;
        let token: string;
        if (this.forge === "gitlab") {
          await context.validate(branches);
          credential = store?.credential(host);
          if (!credential) throw new ForgeExecutionError("unauthenticated");
          token = credential.token;
        } else {
          const ready = this.tokens.get(host)?.token !== undefined;
          token = await this.githubToken(host, path, signal);
          // A cold lookup can outlive the checkout context that selected it.
          if (!ready || sent) await context.validate(branches);
        }
        sent = true;
        return await this.https.read(
          host,
          token,
          request.path,
          request.payload,
          sampleSignal,
          (status, until) => {
            if (sampleSignal.aborted) return;
            if (until > 0) {
              if (this.blockedUntil.size >= 100) this.blockedUntil.clear();
              this.blockedUntil.set(host, until);
            }
            if (status === 401 || status === 403) {
              state.authRejected = true;
              this.tokens.delete(host);
              if (store && credential) {
                const rejected = store.reject(host, credential).catch(() => undefined);
                this.onGitLabRejected?.();
                void this.hold(rejected);
              }
              this.identities.clear();
              this.https.clearEntities();
            }
          },
          this.forge,
        );
      } catch (error) {
        if (error instanceof ForgeCredentialReflectionError) failure = error;
        else if (request.path === "graphql" && error instanceof ForgeOutputLimitError)
          failure ??= error;
        throw error;
      }
    };
    const result = await read(transport)?.catch(() => undefined);
    if (cancelled()) return undefined;
    if (failure instanceof ForgeCredentialReflectionError) throw failure;
    if (state.authRejected) return undefined;
    if (failure) throw failure;
    try {
      await context.validate(branches);
      return cancelled() || this.gitlabTokens?.()?.state(host).rejected ? undefined : result;
    } catch {
      return undefined;
    }
  }
}
