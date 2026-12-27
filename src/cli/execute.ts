import { controlErrorBody, formatControlError } from "../shared/control-errors";
import { sshAskpass } from "../node-common/ssh-askpass";
import { boardCommand } from "./message-board";
import { mcpCommand } from "./mcp";
import { hookCommand } from "./hook";
import { probeCommand, probeRequest } from "../node-common/agent-probe";
import { exchange } from "./client";
import { formatAgentCapabilities } from "../shared/agent-capabilities";
import { handoffCommand } from "./handoff";
import { validateConfig } from "./config";
import { dirname } from "node:path";
import { object, exact, ControlError } from "../shared/control-validation";
import { command } from "./commands";
import { call, inherited, pair, profilePath, UnknownOutcome } from "./client";
import { installCli } from "./install";
import { run } from "./cli";
import type { ConsoleIo } from "./types";

export async function execute(
  args: readonly string[],
  version: string,
  io: ConsoleIo,
  env: NodeJS.ProcessEnv,
  executable: string,
): Promise<number> {
  if (env["FOOM_ASKPASS_SOCKET"] !== undefined) return sshAskpass(args, env, io.out);
  if (args[0] === "ssh-askpass") {
    if (args.length === 2 && args[1] === "--probe") return 0;
    return sshAskpass(args.slice(1), env, io.out);
  }
  if (args[0] === "mcp") return mcpCommand(args, io, env);
  if (args[0] === "hook") return hookCommand(args, io.input, env);
  const json = args.includes("--json");
  const output = (value: unknown, error = false) => {
    const text = json || typeof value !== "string" ? JSON.stringify(value) : value;
    if (error) io.error(`${text}\n`);
    else io.out(`${text}\n`);
  };
  try {
    if (
      args.length > (args[0] === "board" ? 64 : 32) ||
      args.some((value) => Buffer.byteLength(value) > 16384) ||
      args.filter((value) => value === "--json").length > 1
    )
      throw new ControlError("invalid_request");
    const words = args.filter((arg) => arg !== "--json");
    if (
      words.length === 0 ||
      ["--version", "--help", "--validate-config"].includes(words[0] ?? "")
    ) {
      const result = run(args, version);
      output(result.output, result.error);
      return result.code;
    }
    if (
      words[0] === "agent" &&
      words[1] === "probe" &&
      words[2] === "screen" &&
      words[4] === "--save" &&
      words[5] === "done"
    ) {
      output(
        {
          error: "invalid_request",
          detail: "Screen rules cannot announce Done. Use --save idle or --save other.",
        },
        true,
      );
      return 2;
    }
    const testRules = words[0] === "config" && words[1] === "test-rules";
    const configStatus = words.length === 2 && words[0] === "config" && words[1] === "status";
    if (words[0] === "config" && !configStatus && !testRules) {
      const path = words[2];
      if (
        words.length !== 3 ||
        words[1] !== "validate" ||
        !path ||
        path.startsWith("-") ||
        path.includes("\0")
      )
        throw new ControlError("invalid_request");
      const result = await validateConfig(path);
      if (json) output({ problems: result.problems, agents: result.agents ?? [] });
      else
        for (const problem of result.problems)
          output(
            `${JSON.stringify(problem.file)}: ${problem.path}: ${problem.severity === "warning" ? "warning: " : ""}${problem.reason}${problem.detail ? `: ${problem.detail}` : ""}`,
          );
      if (!json) for (const agent of result.agents ?? []) output(formatAgentCapabilities(agent));
      return result.code;
    }
    if (configStatus || testRules || (words[0] === "agent" && words[1] === "probe")) {
      if (testRules && words.length !== 3) throw new ControlError("invalid_request");
      const request = configStatus
        ? { action: "config-status" }
        : testRules
          ? probeRequest({ action: "test-rules", agent: words[2] })
          : probeCommand(words.slice(2));
      const token = env["FOOM_CONFIG_TOKEN"];
      const url = env["FOOM_CONFIG_URL"];
      if (!token || !/^[a-f0-9]{64}$/u.test(token) || !url) throw new ControlError("unauthorized");
      const target = new URL(url);
      if (
        target.href !== url ||
        target.protocol !== "http:" ||
        target.hostname !== "127.0.0.1" ||
        !target.port ||
        target.pathname !== "/probe/v1" ||
        target.username ||
        target.password ||
        target.search ||
        target.hash
      )
        throw new ControlError("unauthorized");
      const result = await exchange(url, request, token, undefined, 615000);
      const response = object(result);
      exact(response, ["result", "error"]);
      if (typeof response["error"] === "string")
        throw new ControlError(
          response["error"] === "not_found"
            ? "not_found"
            : response["error"] === "unauthorized"
              ? "unauthorized"
              : response["error"] === "conflict"
                ? "conflict"
                : "unavailable",
        );
      if (testRules) {
        const report = object(response["result"]);
        if (typeof report["passed"] !== "boolean" || !Array.isArray(report["captures"]))
          throw new ControlError("unavailable");
        if (json) output(result);
        else
          for (const entry of report["captures"]) {
            const capture = object(entry);
            output(
              `${JSON.stringify(capture["file"])}: expected ${JSON.stringify(capture["expected"])}, got ${JSON.stringify(capture["actual"])}, rule ${JSON.stringify(capture["ruleId"])}`,
            );
          }
        return report["passed"] ? 0 : 1;
      }
      output(result);
      return 0;
    }
    const connection = inherited(env);
    if (words[0] === "--install-cli" || words[0] === "--uninstall-cli") {
      if (connection) throw new ControlError("forbidden");
      if (words.length !== 2 && !(process.platform === "win32" && words.length === 1))
        throw new ControlError("invalid_request");
      output(
        await installCli(
          executable,
          words[1] ?? dirname(executable),
          words[0] === "--uninstall-cli",
          env,
        ),
      );
      return 0;
    }
    let profile: string | undefined;
    let repository: string | undefined;
    for (let i = 0; i < words.length; ) {
      const flag = words[i];
      if (flag !== "--profile" && flag !== "--repository") {
        i++;
        continue;
      }
      const value = words[i + 1];
      if (
        !value ||
        value.startsWith("--") ||
        (flag === "--profile" ? profile : repository) !== undefined
      )
        throw new ControlError("invalid_request");
      if (flag === "--profile") profile = value;
      else repository = value;
      words.splice(i, 2);
    }
    const persistent = words.length === 1 && words[0] === "pair";
    const request = persistent
      ? undefined
      : words[0] === "handoff"
        ? await handoffCommand(words, io.input)
        : words[0] === "board"
          ? await boardCommand(words.slice(1), io.input)
          : command(words);
    if (connection && (profile || repository || persistent)) throw new ControlError("forbidden");
    if (!connection && !repository) throw new ControlError("unauthorized");
    const authenticated =
      connection ??
      (await pair(profile ?? profilePath(env), repository ?? "", (code) => {
        io.error(`Pairing code: ${code}. Approve read-only access in Foom within 60 seconds.\n`);
      }));
    try {
      if (request) {
        const result = await call(authenticated, request);
        output({ result });
        if (
          request.method === "wait_for" &&
          (request.params["untilEvent"] || request.params["mode"] === "attention") &&
          typeof result === "object" &&
          result !== null &&
          "timedOut" in result &&
          result.timedOut === true
        )
          return 5;
      } else {
        output({ ready: true, protocol: 1 });
        let buffer = "";
        for await (const chunk of io.input) {
          buffer += chunk.toString();
          if (Buffer.byteLength(buffer) > 65536) throw new ControlError("invalid_request");
          let index = buffer.indexOf("\n");
          while (index >= 0) {
            let value: unknown;
            try {
              value = JSON.parse(buffer.slice(0, index));
            } catch {
              throw new ControlError("invalid_request");
            }
            buffer = buffer.slice(index + 1);
            if (
              !Array.isArray(value) ||
              !value.every((arg): arg is string => typeof arg === "string")
            )
              throw new ControlError("invalid_request");
            output({ result: await call(authenticated, command(value)) });
            index = buffer.indexOf("\n");
          }
        }
        if (buffer.trim()) throw new ControlError("invalid_request");
      }
    } finally {
      if (!connection)
        await call(authenticated, { method: "release_cli", params: {} }).catch(() => undefined);
    }
    return 0;
  } catch (error) {
    if (error instanceof UnknownOutcome) {
      output({ error: "unknown_outcome", idempotencyKey: error.idempotencyKey }, true);
      return 6;
    }
    const body = controlErrorBody(
      error instanceof ControlError ? error : new ControlError("unavailable"),
    );
    const code = body.error;
    const message = formatControlError(body);
    output(message !== code && !json && args[0] !== "pair" ? message : body, true);
    return code === "invalid_request" ||
      code === "agent_required" ||
      code === "review_agent_required" ||
      code === "review_rounds_exceeded"
      ? 2
      : code === "unauthorized" ||
          code === "forbidden" ||
          code === "no_parent" ||
          code === "bypass_default"
        ? 3
        : 4;
  }
}
