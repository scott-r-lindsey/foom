import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeSlots } from "../process-spawns";
import { inheritedEnvironment } from "../setup/environment";
import { pullRequest } from "./forge";
import { ForgeOutputLimitError } from "./forge-execution";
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
const gitlabOverrides =
  /^(?:GLAB_.*|GITLAB_.*|GIT_.*|GL_HOST|OAUTH_TOKEN|CI_JOB_TOKEN|CI_SERVER_.*|DEBUG)$/iu;

export class NativeForge {
  private readonly pending = new Set<Promise<unknown>>();
  private session = new AbortController();
  private readonly tokens = new Map<string, { result: Promise<string>; ready: boolean }>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly identities: ForgeAppIdentities = new Map();

  constructor(
    private readonly https: ForgeHttps,
    private readonly forge: NativeForgeId,
    private readonly environment?: NodeJS.ProcessEnv,
    private readonly timeoutMs = 10000,
  ) {}

  invalidate(): void {
    this.session.abort();
    this.session = new AbortController();
    this.tokens.clear();
    this.identities.clear();
    this.https.clear();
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

  private token(host: string, path: string, signal: AbortSignal): Promise<string> {
    const existing = this.tokens.get(host);
    if (existing) return existing.result;
    const token = forgeSlots.run(async () => {
      const github = this.forge === "github";
      const { executable } = await resolveForgeExecutable(github ? ["gh"] : ["glab"], path);
      const cwd = await mkdtemp(join(tmpdir(), "foom-forge-"));
      const deadline = AbortSignal.timeout(this.timeoutMs);
      try {
        const env = Object.fromEntries(
          Object.entries(inheritedEnvironment(this.environment)).filter(
            ([key]) => !(github ? githubOverrides : gitlabOverrides).test(key),
          ),
        );
        const credentialSignal = AbortSignal.any([signal, deadline]);
        const run = (argv: readonly string[]) =>
          executeForge(
            executable,
            argv,
            cwd,
            {
              ...env,
              PATH: path,
              ...(github
                ? { GH_PROMPT_DISABLED: "1" }
                : { GLAB_NO_PROMPT: "1", GLAB_SEND_TELEMETRY: "0", GLAB_CHECK_UPDATE: "0" }),
            },
            credentialSignal,
          );
        const response = await run(
          github
            ? ["auth", "token", "--hostname", host]
            : ["config", "get", "token", "--host", host],
        );
        const token = response.stdout.trim();
        if (
          response.code !== 0 ||
          !(github ? /^[A-Za-z0-9_-]{20,255}$/u : /^[A-Za-z0-9_.~-]{20,255}$/u).test(token)
        )
          throw new ForgeExecutionError("unauthenticated");
        if (!github) {
          // glab can fall back to a global token even when --host is supplied.
          // Require a distinct host-scoped value before borrowing it.
          const global = await run(["config", "get", "token", "--global"]);
          if (global.code !== 0 || global.stdout.trim() === token)
            throw new ForgeExecutionError("unauthenticated");
        }
        return token;
      } catch (error) {
        if (error instanceof ForgeExecutionError) throw error;
        throw new ForgeExecutionError("unavailable");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }, signal);
    const credential = { result: token, ready: false };
    this.tokens.set(host, credential);
    void token.then(
      () => {
        credential.ready = true;
      },
      () => {
        if (this.tokens.get(host) === credential) this.tokens.delete(host);
      },
    );
    return token;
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
    let failure: ForgeOutputLimitError | undefined;
    const state = { authRejected: false };
    let sent = false;
    const transport: ForgeTransport = async (argv) => {
      const request =
        this.forge === "github" ? githubRequest(argv, host) : gitlabRequest(argv, remote);
      if (this.rateLimited(host) || state.authRejected)
        throw new ForgeExecutionError("unavailable");
      const ready = this.tokens.get(host)?.ready;
      const token = await this.token(host, path, signal);
      // A cold login lookup can outlive the checkout context that selected it.
      if (!ready || sent) await context.validate(branches);
      sent = true;
      try {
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
              this.identities.clear();
              this.https.clearEntities();
            }
          },
          this.forge,
        );
      } catch (error) {
        if (request.path === "graphql" && error instanceof ForgeOutputLimitError) failure = error;
        throw error;
      }
    };
    const result = await read(transport)?.catch(() => undefined);
    if (cancelled() || state.authRejected) return undefined;
    if (failure) throw failure;
    try {
      await context.validate(branches);
      return cancelled() ? undefined : result;
    } catch {
      return undefined;
    }
  }
}
