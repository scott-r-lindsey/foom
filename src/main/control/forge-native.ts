import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeSlots } from "../process-spawns";
import { inheritedEnvironment } from "../setup/environment";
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
import {
  readGitLabCredential,
  gitLabNativeRestriction,
  ForgeGitLabRoutingError,
  ensureNoCheckoutConfig,
  gitLabExpiryMarginMs,
  ForgeReauthenticationError,
  type NativeCredential,
} from "./forge-gitlab-credential";
import type { ForgeReadiness } from "../../shared/readiness";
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
  /^(?:(?:GLAB_|GITLAB_|GIT_|OAUTH2_|CI_SERVER_).*|GL_HOST|OAUTH_TOKEN|CI_JOB_TOKEN|DEBUG)$/iu;

type AuthenticationIssue = "reauthenticate" | "native-routing" | "native-windows";

export class NativeForge {
  private readonly pending = new Set<Promise<unknown>>();
  private session = new AbortController();
  private readonly tokens = new Map<
    string,
    { result: Promise<NativeCredential>; token?: string }
  >();
  // GitLab still rereads the credential for every native request.
  private readonly gitlabGuardTokens = new Map<string, string>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly rejected = new Map<string, string>();
  private readonly authenticationIssues = new Map<string, AuthenticationIssue>();
  onAuthenticationChanged?: (host: string) => void;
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
    this.gitlabGuardTokens.clear();
    this.identities.clear();
    this.https.clear();
  }

  async close(): Promise<void> {
    this.invalidate();
    await Promise.allSettled(this.pending);
    this.rejected.clear();
    this.authenticationIssues.clear();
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
    const token = this.tokens.get(host)?.token ?? this.gitlabGuardTokens.get(host);
    if (token) checkedForgeJson(read(), token);
  }

  private authenticationChanged(host: string, issue?: AuthenticationIssue): void {
    if (issue === this.authenticationIssues.get(host)) return;
    if (issue) {
      if (this.authenticationIssues.size >= 100) this.authenticationIssues.clear();
      this.authenticationIssues.set(host, issue);
    } else this.authenticationIssues.delete(host);
    this.onAuthenticationChanged?.(host);
  }

  private checkCredential(host: string, credential: NativeCredential): void {
    if (
      (credential.expiresAt !== undefined &&
        credential.expiresAt - Date.now() < gitLabExpiryMarginMs) ||
      this.rejected.get(host) === createHash("sha256").update(credential.token).digest("hex")
    )
      throw new ForgeReauthenticationError();
  }

  gitlabRestriction() {
    return gitLabNativeRestriction(this.environment ?? process.env, process.platform);
  }

  async gitlabStatus(
    host: string,
    path: string,
    checkouts: readonly string[],
  ): Promise<ForgeReadiness> {
    const restricted = this.gitlabRestriction();
    if (restricted) return restricted;
    try {
      const { signal } = this.session;
      const credential = await this.hold(this.loadCredential(host, path, signal, checkouts));
      this.checkCredential(host, credential);
      return "ready";
    } catch (error) {
      if (error instanceof ForgeReauthenticationError) return "reauthenticate";
      if (error instanceof ForgeGitLabRoutingError) return "native-routing";
      return error instanceof ForgeExecutionError && error.state === "unauthenticated"
        ? "not-signed-in"
        : "unavailable";
    }
  }

  private loadCredential(
    host: string,
    path: string,
    signal: AbortSignal,
    checkouts: readonly string[] = [],
  ): Promise<NativeCredential> {
    return forgeSlots.run(async () => {
      const github = this.forge === "github";
      const { executable } = await resolveForgeExecutable(github ? ["gh"] : ["glab"], path);
      const cwd = await mkdtemp(join(tmpdir(), "foom-forge-"));
      const credentialSignal = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
      try {
        const inherited = inheritedEnvironment(this.environment);
        if (!github && gitLabNativeRestriction(inherited, process.platform))
          throw new ForgeGitLabRoutingError();
        const env = Object.fromEntries(
          Object.entries(inherited).filter(([key]) =>
            github
              ? !githubOverrides.test(key)
              : key === "GLAB_CONFIG_DIR" || !gitlabOverrides.test(key),
          ),
        );
        const response = await executeForge(
          executable,
          github ? ["auth", "token", "--hostname", host] : ["config", "path"],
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
        if (response.code !== 0) throw new ForgeExecutionError("unauthenticated");
        if (!github) {
          await ensureNoCheckoutConfig(checkouts);
          const credential = await readGitLabCredential(
            response.stdout.trim(),
            host,
            inherited,
            credentialSignal,
          );
          signal.throwIfAborted();
          this.gitlabGuardTokens.set(host, credential.token);
          return credential;
        }
        const token = response.stdout.trim();
        if (!/^[A-Za-z0-9_-]{20,255}$/u.test(token))
          throw new ForgeExecutionError("unauthenticated");
        return { token };
      } catch (error) {
        if (error instanceof ForgeExecutionError) throw error;
        throw new ForgeExecutionError("unavailable");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }, signal);
  }

  private githubToken(host: string, path: string, signal: AbortSignal): Promise<NativeCredential> {
    const existing = this.tokens.get(host);
    if (existing) return existing.result;
    const source = this.loadCredential(host, path, signal);
    const credential: { result: Promise<NativeCredential>; token?: string } = { result: source };
    this.tokens.set(host, credential);
    void source.then(
      ({ token }) => {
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
      const gitlab = this.forge === "gitlab";
      const checkRoute = () => {
        if (!gitlab) return;
        const restricted = this.gitlabRestriction();
        if (restricted) {
          this.authenticationChanged(host, restricted);
          throw new ForgeExecutionError("unavailable");
        }
      };
      try {
        checkRoute();
        let credential: NativeCredential;
        if (gitlab) {
          const checkouts = context.checkouts;
          if (!checkouts?.length) throw new ForgeGitLabRoutingError();
          credential = await this.loadCredential(host, path, sampleSignal, checkouts);
          await context.validate(branches);
          checkRoute();
        } else {
          const ready = this.tokens.get(host)?.token !== undefined;
          credential = await this.githubToken(host, path, signal);
          // A cold lookup can outlive the checkout context that selected it.
          if (!ready || sent) await context.validate(branches);
        }
        sent = true;
        if (gitlab) this.checkCredential(host, credential);
        return await this.https.read(
          host,
          credential.token,
          request.path,
          request.payload,
          sampleSignal,
          (status, until) => {
            if (sampleSignal.aborted) return;
            if (until > 0) {
              if (this.blockedUntil.size >= 100) this.blockedUntil.clear();
              this.blockedUntil.set(host, until);
            }
            if (this.forge === "gitlab" && status === 200) {
              this.rejected.delete(host);
              this.authenticationChanged(host);
            }
            if (status === 401 || status === 403) {
              if (this.forge === "gitlab" && status === 401) {
                if (this.rejected.size >= 100) this.rejected.clear();
                this.rejected.set(
                  host,
                  createHash("sha256").update(credential.token).digest("hex"),
                );
                this.authenticationChanged(host, "reauthenticate");
              }
              state.authRejected = true;
              this.tokens.delete(host);
              if (this.gitlabGuardTokens.get(host) === credential.token)
                this.gitlabGuardTokens.delete(host);
              this.identities.clear();
              this.https.clearEntities();
            }
          },
          this.forge,
        );
      } catch (error) {
        if (!sampleSignal.aborted) {
          if (error instanceof ForgeReauthenticationError)
            this.authenticationChanged(host, "reauthenticate");
          if (error instanceof ForgeGitLabRoutingError)
            this.authenticationChanged(host, "native-routing");
        }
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
      return cancelled() ? undefined : result;
    } catch {
      return undefined;
    }
  }
}
