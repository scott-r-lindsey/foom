import { isDetailedLaunchRefusal, isLaunchRefusal } from "../../shared/launch-failure";
import { controlErrorBody, formatControlError } from "../../shared/control-errors";
import { manualFlags, sessionStateFlags } from "../../shared/control-read-flags";
import { CHILD_GUIDANCE } from "../../shared/control-guidance";
import type { Readable } from "node:stream";
import { negotiateMcpVersion } from "../../shared/mcp-protocol";
import {
  attentionWaitFlags,
  ControlError,
  isRemoteWaitCommand,
} from "../../shared/control-validation";
import { mcpTools } from "../../shared/control-tools";
import { bundledAgentData } from "../../shared/bundled-agent-data";
import { mkdirSync, readFileSync, rmdirSync, writeFileSync, constants } from "node:fs";
import { open } from "node:fs/promises";
import { endpointRequest } from "./agent-endpoint";
import {
  keys,
  record,
  remotePublicResult,
  REMOTE_PHASE_2_REASON,
} from "../../shared/remote-agent-protocol";

export async function boundedInput(
  input: NodeJS.ReadableStream = process.stdin,
  limit = 65536,
): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    if (!(typeof chunk === "string" || Buffer.isBuffer(chunk))) throw new Error("Invalid input");
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > limit) throw new Error("Input too large");
    chunks.push(data);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}
export async function observeRemote(
  args: readonly string[],
  input: Readable = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  env = process.env,
): Promise<void> {
  const [channel, transport, response, order, ...rest] = args;
  // agy requires a decision for pre-tool hooks. "allow" delegates to its
  // remaining hooks/default policy; it is never auto_approve.
  if (response === "empty-json-first")
    output.write(rest.at(-1) === "PreToolUse" ? '{"decision":"allow"}\n' : "{}\n");
  try {
    if (
      !channel ||
      !/^[A-Za-z0-9_-]{1,64}$/u.test(channel) ||
      !["stdin", "argv-last"].includes(transport ?? "") ||
      !["silent", "empty-json-first"].includes(response ?? "") ||
      !["ordered", "unordered"].includes(order ?? "")
    )
      return;
    let sequence: string | undefined;
    if (order === "ordered") {
      const path = env[`FOOM_ORDER_${channel.replaceAll("-", "_")}`] ?? env["FOOM_HOOK_ORDER"];
      if (!path) return;
      const lock = `${path}.lock`;
      mkdirSync(lock, { mode: 0o700 });
      try {
        const previous = readFileSync(path, "utf8");
        if (!/^(0|[1-9][0-9]{0,9})$/u.test(previous) || Number(previous) >= 2147483647) return;
        sequence = String(Number(previous) + 1);
        writeFileSync(path, sequence, { mode: 0o600 });
      } finally {
        rmdirSync(lock);
      }
    }
    let raw: string;
    if (transport === "stdin") {
      // EOF from a stalled client must not consume agy's three-second budget.
      const deadline = setTimeout(() => input.destroy(), 500);
      try {
        raw = await boundedInput(input);
      } finally {
        clearTimeout(deadline);
      }
    } else raw = rest.at(-1) ?? "";
    if (Buffer.byteLength(raw) > 65536) return;
    const payload: unknown = JSON.parse(raw);
    await endpointRequest(
      "/hook",
      {
        channel,
        payload,
        event: transport === "stdin" ? (rest.at(-1) ?? "") : "",
        ...(sequence ? { sequence } : {}),
      },
      env,
    );
  } catch {
    /* Observe only: transport never changes provider approval or exit status. */
  }
}
async function orchestratorCall(method: string, input: () => unknown): Promise<unknown> {
  const identity = await endpointRequest("/call", { method: "whoami", params: {} });
  if (identity?.type === "error" || identity?.type === "orchestrator-error")
    return remotePublicResult(identity);
  if (identity?.type !== "identity") return controlErrorBody(new ControlError("unavailable"));
  if (identity.role !== "orchestrator" || !identity.capabilities.includes(method))
    return { error: "forbidden" };
  const params = input();
  if (!record(params)) return { error: "invalid_request" };
  const result = await endpointRequest("/call", { method, params });
  return result ? remotePublicResult(result) : controlErrorBody(new ControlError("unavailable"));
}

export async function remoteCli(
  args: readonly string[],
  input: NodeJS.ReadableStream = process.stdin,
): Promise<unknown> {
  if (
    args[0] === "--help" ||
    args[0] === "help" ||
    (args.length === 2 &&
      args[1] === "--help" &&
      ["whoami", "manual", "handoff", "wait-for", "session-state"].includes(args[0] ?? ""))
  )
    return {
      usage: [
        "foom whoami [--errors] --json (--errors for remote orchestrators)",
        "foom manual [--section ID] [--page N] --json",
        "foom session-state ID [--host HOST] [--include-hosts] --json (remote orchestrators)",
        "foom handoff --status done|blocked|failed --summary-file FILE|- [--link HTTPS_URL] --idempotency-key KEY [--review JSON] --json",
        "foom wait-for --attention [--cursor CURSOR] [--board-after EVENT] [--timeout SECONDS] --json (remote orchestrators)",
        "foom wait-for --until handoff|attention [--timeout SECONDS] --json (remote orchestrators)",
      ],
      restriction: REMOTE_PHASE_2_REASON,
    };
  const method = args[0]?.replaceAll("-", "_");
  if (method === "whoami" || method === "manual" || method === "session_state") {
    const words = args.slice(1).filter((arg) => arg !== "--json");
    if (args.length > 30 || args.length - words.length > 2)
      throw new ControlError("invalid_request");
    if (method === "session_state") {
      const reply = await orchestratorCall(method, () => sessionStateFlags(words));
      return record(reply) && "error" in reply ? reply : { result: reply };
    }
    let params = {};
    if (method === "manual") params = manualFlags(words);
    else if (words.length === 1 && words[0] === "--errors") params = { errors: true };
    else if (words.length) throw new ControlError("invalid_request");
    const result = await endpointRequest("/call", { method, params });
    return result
      ? remotePublicResult(result, true)
      : controlErrorBody(new ControlError("unavailable"));
  }
  if (isRemoteWaitCommand(args)) {
    const words = args.slice(1).filter((arg) => arg !== "--json");
    if (args.length > 32 || args.length - words.length > 2)
      throw new ControlError("invalid_request");
    const params = attentionWaitFlags(words, true);
    const reply = await orchestratorCall("wait_for", () => params);
    return record(reply) && "error" in reply ? reply : { result: reply };
  }
  if (method === "call") {
    const words = args.filter((arg) => arg !== "--json");
    const target = words[1];
    const input = words[3];
    if (
      words.length !== 4 ||
      words[2] !== "--params" ||
      !target ||
      !input ||
      Buffer.byteLength(input) > 60000
    )
      return { error: "invalid_request" };
    return orchestratorCall(target, () => JSON.parse(input));
  }
  if (method !== "handoff") return { error: "phase_2_restricted", reason: REMOTE_PHASE_2_REASON };
  const params: Record<string, unknown> = {};
  const links: string[] = [];
  let summaryFile: string | undefined;
  if (args.length > 30) throw new Error("Invalid remote CLI arguments");
  for (let index = 1; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--json") continue;
    const value = args[++index];
    if (!value) throw new Error("Missing argument");
    if (flag === "--summary-file" && summaryFile === undefined) summaryFile = value;
    else if (flag === "--link") {
      links.push(value);
      params["links"] = links;
    } else {
      const key =
        flag === "--status"
          ? "status"
          : flag === "--idempotency-key"
            ? "idempotencyKey"
            : flag === "--review"
              ? "review"
              : undefined;
      if (!key || params[key] !== undefined) throw new Error("Invalid handoff argument");
      params[key] = key === "review" ? (JSON.parse(value) as unknown) : value;
    }
  }
  if (!summaryFile) throw new Error("Missing summary");
  if (summaryFile === "-") params["summary"] = await boundedInput(input, 8192);
  else {
    const file = await open(
      summaryFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 8192) throw new Error("Invalid summary file");
      const buffer = Buffer.alloc(8193);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead > 8192) throw new Error("Summary too large");
      params["summary"] = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, bytesRead),
      );
    } finally {
      await file.close();
    }
  }
  const result = await endpointRequest("/call", { method, params });
  return result ? remotePublicResult(result) : controlErrorBody(new ControlError("unavailable"));
}
/** MCP protocol ends here. Only typed tool calls cross the SSH relay. */
export async function remoteMcp(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const maxRequestBytes = 64 * 1024;
  const buffered: Buffer[] = [];
  let bufferedBytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let initialized = false;
  let ready = false;
  let capabilities: readonly string[] = [];
  let orchestrator = false;
  let launchRefusals = false;
  const dispatch = async (line: string) => {
    let id: unknown;
    try {
      const value: unknown = JSON.parse(line);
      if (
        !record(value) ||
        !keys(value, ["jsonrpc", "id", "method", "params"]) ||
        value["jsonrpc"] !== "2.0" ||
        typeof value["method"] !== "string" ||
        value["method"].length < 1 ||
        value["method"].length > 64
      )
        throw new Error("Invalid MCP request");
      const candidate = value["id"];
      if (
        candidate !== undefined &&
        !(typeof candidate === "string" && candidate.length <= 200) &&
        !(typeof candidate === "number" && Number.isSafeInteger(candidate))
      )
        throw new Error("Invalid MCP id");
      id = candidate;
      const params = value["params"] ?? {};
      if (!record(params)) throw new Error("Invalid MCP params");
      if (params["_meta"] !== undefined) {
        if (!record(params["_meta"])) throw new Error("Invalid MCP metadata");
        delete params["_meta"];
      }
      if (
        ["tools/list", "ping", "notifications/initialized"].includes(value["method"]) &&
        !keys(params, [])
      )
        throw new Error("Invalid MCP params");
      if (value["method"] === "initialize") {
        if (
          id === undefined ||
          !keys(params, ["protocolVersion", "capabilities", "clientInfo"]) ||
          typeof params["protocolVersion"] !== "string" ||
          !record(params["capabilities"]) ||
          !record(params["clientInfo"]) ||
          typeof params["clientInfo"]["name"] !== "string" ||
          params["clientInfo"]["name"].length > 200 ||
          typeof params["clientInfo"]["version"] !== "string" ||
          params["clientInfo"]["version"].length > 200
        )
          throw new Error("Invalid MCP initialization");
        // Authenticate before announcing a usable attachment.
        const identity = await endpointRequest("/call", { method: "whoami", params: {} });
        if (identity?.type !== "identity") throw new Error("Remote grant unavailable");
        orchestrator = identity.role === "orchestrator";
        capabilities = identity.capabilities;
        const experimental = params["capabilities"]["experimental"];
        const refusalCapability = record(experimental)
          ? experimental["foom.launchRefusals"]
          : undefined;
        launchRefusals = record(refusalCapability) && refusalCapability["version"] === 2;
        initialized = true;
        ready = false;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: negotiateMcpVersion(params["protocolVersion"]),
            capabilities: { tools: {} },
            serverInfo: { name: "foom-remote", version: "1" },
            instructions: orchestrator
              ? "Use the Foom tools for this repository. Read the manual for orchestrator guidance."
              : `For questions about using Foom, call manual.\n${CHILD_GUIDANCE} ${REMOTE_PHASE_2_REASON}`,
          },
        };
      } else if (
        initialized &&
        value["method"] === "notifications/initialized" &&
        id === undefined
      ) {
        const result = await endpointRequest("/call", { method: "mcp_connected", params: {} });
        ready = result?.type === "identity";
      } else if (id === undefined) return;
      else if (initialized && value["method"] === "ping") return { jsonrpc: "2.0", id, result: {} };
      else if (ready && value["method"] === "tools/list") {
        let listed = capabilities;
        if (orchestrator) {
          const identity = await endpointRequest("/call", { method: "whoami", params: {} });
          if (identity?.type !== "identity" || identity.role !== "orchestrator")
            throw new Error("Remote grant unavailable");
          listed = identity.capabilities;
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: mcpTools(
              orchestrator ? 16 : 1,
              orchestrator ? bundledAgentData.map(({ id }) => id) : [],
            )
              .filter((tool) => listed.includes(tool.name))
              .map((tool) =>
                tool.name === "whoami" && !orchestrator
                  ? {
                      ...tool,
                      description:
                        "Your opaque remote launch alias and restricted child capabilities.",
                      inputSchema: { ...tool.inputSchema, properties: {} },
                    }
                  : tool,
              ),
          },
        };
      } else if (ready && value["method"] === "tools/call") {
        if (
          !keys(params, ["name", "arguments", "_meta"]) ||
          typeof params["name"] !== "string" ||
          params["name"].length > 64 ||
          !record(params["arguments"] ?? {})
        )
          throw new Error("Invalid tool call");
        const result = await endpointRequest("/call", {
          method: params["name"],
          params: params["arguments"] ?? {},
        });
        const publicResult = result
          ? remotePublicResult(result, launchRefusals)
          : controlErrorBody(new ControlError("unavailable"));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text:
                  result?.type === "orchestrator-error" &&
                  record(publicResult) &&
                  isLaunchRefusal(publicResult["error"]) &&
                  !isDetailedLaunchRefusal(publicResult["error"])
                    ? formatControlError(publicResult)
                    : JSON.stringify(publicResult),
              },
            ],
            structuredContent: publicResult,
            isError: !result || result.type === "error" || result.type === "orchestrator-error",
          },
        };
      } else return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method unavailable" } };
    } catch {
      if (id !== undefined)
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid or unavailable remote request" },
        };
    }
  };
  for await (const chunk of input) {
    if (!(typeof chunk === "string" || Buffer.isBuffer(chunk)))
      throw new Error("Invalid MCP input");
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    const tailStart = data.lastIndexOf(0x0a) + 1;
    const tailBytes = data.length - tailStart;
    // Check the unfinished line in this chunk before dispatch or a stalled reply write.
    if (tailBytes + (tailStart === 0 ? bufferedBytes : 0) > maxRequestBytes)
      throw new Error("MCP input too large");
    let start = 0;
    let end: number;
    while ((end = data.indexOf(0x0a, start)) >= 0) {
      const lineBytes = bufferedBytes + end - start;
      if (lineBytes > maxRequestBytes) throw new Error("MCP input too large");
      const frame = data.subarray(start, end + 1);
      const bytes = bufferedBytes ? Buffer.concat([...buffered, frame], lineBytes + 1) : frame;
      // Decode through LF so the decoder consumes a BOM only at the start of the stream.
      const line = decoder.decode(bytes, { stream: true }).slice(0, -1);
      buffered.length = 0;
      bufferedBytes = 0;
      start = end + 1;
      if (!line.length) continue;
      const reply = await dispatch(line);
      if (!reply) continue;
      // stdout carries protocol replies. Finish the write before admitting another call.
      const lineOut = `${JSON.stringify(reply)}\n`;
      const delivered = await new Promise<boolean>((resolve) => {
        try {
          output.write(lineOut, (error) => {
            resolve(!error);
          });
        } catch {
          resolve(false);
        }
      });
      if (!delivered) return;
    }
    if (tailBytes) {
      buffered.push(data.subarray(tailStart));
      bufferedBytes += tailBytes;
    }
  }
  if (bufferedBytes) throw new Error("Truncated MCP input");
}
