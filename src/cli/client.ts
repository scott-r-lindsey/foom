import { request } from "node:http";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { readDiscovery } from "../node-common/private-files";
import {
  CONTROL_ERROR_DETAILS_HEADER,
  CONTROL_LAUNCH_REFUSALS_HEADER,
  CONTROL_NO_COMMITS_HEADER,
  controlErrorDetailFields,
  readControlErrorDetails,
} from "../shared/control-errors";
import { ControlError, exact, identifier, object } from "../shared/control-validation";
import type { Connection, Command } from "./types";

export function endpoint(value: string): string {
  const url = new URL(value);
  if (
    url.href !== value ||
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== "/control/v1" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ControlError("invalid_request");
  return value;
}

export function inherited(env: NodeJS.ProcessEnv): Connection | undefined {
  if (
    !["FOOM_CONTROL_URL", "FOOM_CONTROL_TOKEN", "FOOM_CONTROL_INSTANCE", "FOOM_SESSION"].some(
      (name) => env[name] !== undefined,
    )
  )
    return undefined;
  const token = env["FOOM_CONTROL_TOKEN"];
  if (!token || !/^[a-f0-9]{64}$/u.test(token)) throw new ControlError("unauthorized");
  return {
    token,
    endpoint: endpoint(env["FOOM_CONTROL_URL"] ?? ""),
    instanceId: identifier(env["FOOM_CONTROL_INSTANCE"]),
  };
}

export function profilePath(env: NodeJS.ProcessEnv, platform = process.platform): string {
  const home = homedir();
  const root =
    platform === "darwin"
      ? join(home, "Library/Application Support")
      : platform === "win32"
        ? env["APPDATA"]
        : (env["XDG_CONFIG_HOME"] ?? join(home, ".config"));
  if (!root || !isAbsolute(root)) throw new ControlError("unavailable");
  return join(root, "Foom");
}

/** Strict bounded HTTP; credentials are never redirected or included in error text. */
export function exchange(
  url: string,
  body: unknown,
  token?: string,
  onLine?: (value: unknown) => void,
  timeoutMs = 5000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          [CONTROL_ERROR_DETAILS_HEADER]: "1",
          [CONTROL_LAUNCH_REFUSALS_HEADER]: "1",
          [CONTROL_NO_COMMITS_HEADER]: "1",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        let size = 0;
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          size += Buffer.byteLength(chunk);
          if (size > (onLine ? 4096 : 262144)) {
            reject(new ControlError("unavailable"));
            req.destroy();
            return;
          }
          text += chunk;
          if (onLine) {
            let end = text.indexOf("\n");
            try {
              while (end >= 0) {
                const value: unknown = JSON.parse(text.slice(0, end));
                text = text.slice(end + 1);
                onLine(value);
                end = text.indexOf("\n");
              }
            } catch (error) {
              reject(error instanceof ControlError ? error : new ControlError("invalid_request"));
              req.destroy();
            }
          }
        });
        res.on("error", () => {
          reject(new ControlError("unavailable"));
        });
        res.on("end", () => {
          try {
            if (
              (onLine && (res.statusCode !== 200 || text.length)) ||
              (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400)
            )
              throw new ControlError(
                res.statusCode === 401
                  ? "unauthorized"
                  : res.statusCode === 403
                    ? "forbidden"
                    : res.statusCode === 429
                      ? "capacity"
                      : "unavailable",
              );
            resolve(onLine ? undefined : JSON.parse(text));
          } catch (error) {
            reject(error instanceof ControlError ? error : new ControlError("invalid_request"));
          }
        });
      },
    );
    const timer =
      timeoutMs === 0
        ? undefined
        : setTimeout(
            () => {
              reject(new ControlError("unavailable"));
              req.destroy();
            },
            onLine ? 65000 : timeoutMs,
          );
    req.on("close", () => {
      clearTimeout(timer);
    });
    req.on("error", (error) => {
      reject(error instanceof ControlError ? error : new ControlError("unavailable"));
    });
    req.end(JSON.stringify(body));
  });
}

function serverError(value: Record<string, unknown>): ControlError {
  const codes = [
    "unsupported",
    "invalid_request",
    "agent_required",
    "review_agent_required",
    "review_rounds_exceeded",
    "unauthorized",
    "forbidden",
    "no_parent",
    "remote_review_unsupported",
    "bypass_default",
    "pr_head_mismatch",
    "no-commits",
    "pr_binding_unresolved",
    "review_worktree_changed",
    "pr_not_open",
    "pr_from_fork",
    "invalid_branch",
    "not_found",
    "conflict",
    "capacity",
    "unavailable",
  ] as const;
  const code = codes.find((known) => known === value["error"]) ?? "unavailable";
  const details = readControlErrorDetails({ ...value, error: code });
  return new ControlError(code, details.reason, details.reviewRound, details.agent);
}

/** A mutation may have reached main; never present a transport failure as a refusal. */
export class UnknownOutcome extends Error {
  constructor(readonly idempotencyKey: string) {
    super("unknown_outcome");
  }
}

export async function call(connection: Connection, command: Command): Promise<unknown> {
  const mutation = [
    "review",
    "create_worktree",
    "launch",
    "launch_orchestrator",
    "stop",
    "close",
    "remove_worktree",
    "prompt",
    "send_keys",
    "board_post",
    "board_resolve",
  ].includes(command.method);
  let value: Record<string, unknown>;
  try {
    value = object(
      await exchange(
        connection.endpoint,
        { version: 1, instanceId: connection.instanceId, ...command },
        connection.token,
        undefined,
        mutation
          ? 60000
          : command.method === "wait_for"
            ? command.params["untilEvent"]
              ? 0
              : 35000
            : 5000,
      ),
    );
    exact(value, ["result", "error", ...controlErrorDetailFields]);
    if (!("result" in value) && typeof value["error"] !== "string")
      throw new ControlError("invalid_request");
  } catch (error) {
    if (mutation) throw new UnknownOutcome(identifier(command.params["idempotencyKey"]));
    throw error;
  }
  if (typeof value["error"] === "string") throw serverError(value);
  return value["result"];
}

export async function pair(
  profile: string,
  repository: string,
  announce: (code: string) => void,
): Promise<Connection> {
  if (
    !isAbsolute(profile) ||
    !isAbsolute(repository) ||
    /[\p{Cc}\p{Cf}]/u.test(repository) ||
    repository.length > 4096
  )
    throw new ControlError("invalid_request");
  const discovery = await readDiscovery(join(profile, "control"));
  let token: string | undefined;
  let announced = false;
  await exchange(
    `${discovery.endpoint}/pair`,
    { version: 1, instanceId: discovery.instanceId, repository },
    undefined,
    (line) => {
      const value = object(line);
      exact(value, ["pairing", "grant", "error", ...controlErrorDetailFields]);
      if (value["error"] !== undefined) throw serverError(value);
      if (value["pairing"] && !announced) {
        const pairing = object(value["pairing"]);
        if (typeof pairing["code"] !== "string" || !/^[A-F0-9]{8}$/u.test(pairing["code"]))
          throw new ControlError("invalid_request");
        announced = true;
        announce(pairing["code"]);
      } else if (announced && value["grant"] && token === undefined) {
        const grant = object(value["grant"]);
        if (
          typeof grant["token"] !== "string" ||
          !/^[a-f0-9]{64}$/u.test(grant["token"]) ||
          typeof grant["expiresAt"] !== "number" ||
          grant["expiresAt"] <= Date.now() ||
          grant["expiresAt"] > Date.now() + 600000
        )
          throw new ControlError("invalid_request");
        token = grant["token"];
      } else throw new ControlError("invalid_request");
    },
  );
  if (!token) throw new ControlError("forbidden");
  return { endpoint: discovery.endpoint, instanceId: discovery.instanceId, token };
}
