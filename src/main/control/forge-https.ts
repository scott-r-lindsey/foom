import { createHash } from "node:crypto";
import { Agent, request, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from "node:http";
import { forgeProject, forgeValue } from "./forge-mapping";
import { forgeHost } from "../../shared/forge-manifest";
import type { ForgeResponse } from "./forge.d";
import {
  checkedForgeJson,
  FORGE_OUTPUT_LIMIT,
  ForgeCredentialReflectionError,
  ForgeOutputLimitError,
} from "./forge-execution";
import { isFoomDraftActionsPath } from "./forge-required-contexts";
import { ForgeExecutionError } from "./forge-process";

type Request = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function seconds(value: unknown): number {
  return typeof value === "string" && /^\d{1,12}$/u.test(value) ? Number(value) * 1000 : 0;
}

function remaining(headers: IncomingHttpHeaders) {
  return headers["x-ratelimit-remaining"] ?? headers["ratelimit-remaining"];
}

function retryAt(headers: IncomingHttpHeaders, now: number): number {
  const raw = headers["retry-after"];
  const after = typeof raw === "string" ? raw : undefined;
  const delay = after && !/^\d+$/u.test(after) ? Date.parse(after) : now + seconds(after);
  return Math.max(
    Number.isFinite(delay) ? delay : now,
    remaining(headers) === "0"
      ? seconds(headers["x-ratelimit-reset"] ?? headers["ratelimit-reset"])
      : 0,
  );
}

const secondaryLimit = (message: string) => /secondary rate limit|abuse detection/iu.test(message);

export class ForgeHttpsNetworkError extends ForgeExecutionError {
  constructor() {
    super("unavailable");
  }
}

export type NativeForgeId = "github" | "gitlab";

function endpoint(forge: NativeForgeId, host: string, path: string, post: boolean): URL {
  if (!forgeHost(host) || new URL(`https://${host}`).hostname !== host)
    throw new ForgeExecutionError("unavailable");
  if (forge === "gitlab") {
    if (path === "graphql" && post) return new URL(`https://${host}/api/graphql`);
    if (path === "personal_access_tokens/self" && !post)
      return new URL(`https://${host}/api/v4/personal_access_tokens/self`);
    const project = /^projects\/([^/]+)\/merge_requests\/[1-9]\d*$/u.exec(path)?.[1];
    if (!post && project) {
      const decoded = decodeURIComponent(project);
      if (forgeProject(decoded, "nested") && encodeURIComponent(decoded) === project)
        return new URL(`https://${host}/api/v4/${path}`);
    }
    throw new ForgeExecutionError("unavailable");
  }
  const tenant = host.endsWith(".ghe.com");
  if (host === "ghe.com" || (tenant && host.split(".").length !== 3))
    throw new ForgeExecutionError("unavailable");
  if (
    path !== "graphql" &&
    !/^apps\/[a-z0-9][a-z0-9-]{0,99}$/u.test(path) &&
    !(host === "github.com" && !post && isFoomDraftActionsPath(`/${path}`))
  )
    throw new ForgeExecutionError("unavailable");
  return new URL(
    host === "github.com" || tenant
      ? `https://api.${host}/${path}`
      : `https://${host}/${path === "graphql" ? "api" : "api/v3"}/${path}`,
  );
}

/** One bounded HTTPS client for the bundled forges' fixed endpoints. */
export class ForgeHttps {
  private readonly agent = new Agent({ keepAlive: true, maxSockets: 2, maxTotalSockets: 2 });
  private readonly entities = new Map<string, { etag: string; body: string }>();

  constructor(private readonly send: Request = request) {}

  clear(): void {
    this.agent.destroy();
    this.clearEntities();
  }

  clearEntities(): void {
    this.entities.clear();
  }

  async read(
    host: string,
    token: string,
    path: string,
    payload: string | undefined,
    signal: AbortSignal,
    signalStatus: (status: number, until: number) => void,
    forge: NativeForgeId = "github",
  ): Promise<ForgeResponse> {
    // GraphQL POST has no conditional-read contract. REST GET can return an ETag.
    let url: URL;
    try {
      url = endpoint(forge, host, path, payload !== undefined);
    } catch {
      throw new ForgeExecutionError("unavailable");
    }
    const validation = path === "personal_access_tokens/self";
    // A refreshed login must not revalidate an earlier login's cached response.
    const key =
      payload === undefined && !validation
        ? `${url.href} ${createHash("sha256").update(token).digest("hex")}`
        : undefined;
    const cached = key === undefined ? undefined : this.entities.get(key);
    try {
      const response = await this.exchange(
        url,
        token,
        payload,
        cached?.etag,
        signal,
        signalStatus,
        forge,
        validation,
      );
      if (signal.aborted) throw new ForgeExecutionError("cancelled");
      const { status, headers, body } = response;
      if (status === 304 && cached) return { code: 0, stdout: cached.body, stderr: "" };
      if (status !== 200 && !(validation && status === 403))
        throw new ForgeExecutionError("unavailable");
      // Decode JSON before checking for reflected credentials, including escaped spellings.
      const parsed: unknown = JSON.parse(body);
      const errors = forgeValue(parsed, ["errors"]);
      if (
        forge === "github" &&
        Array.isArray(errors) &&
        errors.some((error: unknown) => {
          const message = forgeValue(error, ["message"]);
          return (
            forgeValue(error, ["type"]) === "RATE_LIMITED" ||
            (typeof message === "string" && secondaryLimit(message))
          );
        })
      ) {
        if (retryAt(headers, Date.now()) <= Date.now()) signalStatus(status, Date.now() + 60000);
        throw new ForgeExecutionError("unavailable");
      }
      const json = checkedForgeJson(parsed, token);
      if (key !== undefined) {
        this.entities.delete(key);
        const etag = headers.etag;
        if (etag && /^(?:W\/)?"[\x21\x23-\x7e]{1,254}"$/u.test(etag) && !etag.includes(token)) {
          if (this.entities.size >= 32) {
            const oldest = this.entities.keys().next().value;
            if (oldest !== undefined) this.entities.delete(oldest);
          }
          this.entities.set(key, { etag, body: json });
        }
      }
      return { code: 0, stdout: json, stderr: "" };
    } catch (error) {
      if (
        error instanceof ForgeExecutionError ||
        error instanceof ForgeOutputLimitError ||
        error instanceof ForgeCredentialReflectionError
      )
        throw error;
      throw new ForgeExecutionError("unavailable");
    }
  }

  private exchange(
    url: URL,
    token: string,
    payload: string | undefined,
    etag: string | undefined,
    signal: AbortSignal,
    signalStatus: (status: number, until: number) => void,
    forge: NativeForgeId,
    validation: boolean,
  ): Promise<Response> {
    if (signal.aborted) return Promise.reject(new ForgeExecutionError("cancelled"));
    return new Promise((resolve, reject) => {
      const req = this.send(
        url,
        {
          agent: this.agent,
          rejectUnauthorized: true,
          signal,
          method: payload === undefined ? "GET" : "POST",
          headers: {
            Accept: forge === "github" ? "application/vnd.github+json" : "application/json",
            "User-Agent": "Foom",
            ...(payload === undefined
              ? {}
              : {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(payload),
                }),
            ...(etag === undefined ? {} : { "If-None-Match": etag }),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const now = Date.now();
          const until = retryAt(res.headers, now);
          const limited = status === 429 || until > now || remaining(res.headers) === "0";
          signalStatus(status, limited ? (until > now ? until : now + 60000) : 0);
          // GitHub can return a secondary limit as a 403 without headers. Read
          // only that bounded diagnostic to distinguish it from ordinary auth.
          const inspectLimit = forge === "github" && status === 403 && !limited;
          if (
            (status !== 200 && !inspectLimit && !(validation && status === 403)) ||
            signal.aborted
          ) {
            res.destroy();
            if (signal.aborted) reject(new ForgeExecutionError("cancelled"));
            else if (status === 401 || status === 403)
              reject(new ForgeExecutionError("unauthenticated"));
            else if (status === 304) resolve({ status, headers: res.headers, body: "" });
            else reject(new ForgeExecutionError("unavailable"));
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > FORGE_OUTPUT_LIMIT) {
              if (inspectLimit) {
                signalStatus(status, Date.now() + 60000);
                reject(new ForgeExecutionError("unauthenticated"));
              } else reject(new ForgeOutputLimitError());
              res.destroy();
            } else chunks.push(chunk);
          });
          res.on("error", () => {
            reject(new ForgeHttpsNetworkError());
          });
          res.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            if (inspectLimit) {
              if (secondaryLimit(body)) signalStatus(status, Date.now() + 60000);
              reject(new ForgeExecutionError("unauthenticated"));
            } else resolve({ status, headers: res.headers, body });
          });
          res.on("close", () => {
            reject(new ForgeHttpsNetworkError());
          });
        },
      );
      const timer = setTimeout(() => {
        reject(new ForgeExecutionError("timeout"));
        req.destroy();
      }, 10000);
      req.on("close", () => {
        clearTimeout(timer);
      });
      req.on("error", () => {
        reject(
          signal.aborted ? new ForgeExecutionError("cancelled") : new ForgeHttpsNetworkError(),
        );
      });
      // Keep the credential out of Node's HTTP request-options debug output.
      req.setHeader("Authorization", `Bearer ${token}`);
      req.end(payload);
    });
  }
}
