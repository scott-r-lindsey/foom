import { afterEach, expect, it, vi } from "vitest";
import { ControlError } from "../../../src/shared/control-validation";
import type * as Client from "../../../src/cli/client";
import type { ConsoleIo } from "../../../src/cli/types";
vi.mock("../../../src/cli/client", async (importOriginal) => ({
  ...(await importOriginal<typeof Client>()),
  inherited: vi.fn(),
  exchange: vi.fn(() => Promise.resolve({ result: { pending: null, rejected: [] } })),
  profilePath: vi.fn(() => "/profile"),
  pair: vi.fn((_profile, _repository, announce: (code: string) => void) => {
    announce("ABCD1234");
    return Promise.resolve({ token: "SECRET" });
  }),
  call: vi.fn(() => Promise.resolve({ state: "quiet_ok" })),
}));
vi.mock("../../../src/cli/install", () => ({
  installCli: vi.fn(() => Promise.resolve("Installed")),
}));
import { inherited, pair, call, exchange } from "../../../src/cli/client";
import { installCli } from "../../../src/cli/install";
import { execute } from "../../../src/cli/execute";
const io = (lines: string[] = []): ConsoleIo => ({
  out: vi.fn(),
  error: vi.fn(),
  input: (async function* () {
    for (const line of lines) yield await Promise.resolve(line);
  })(),
});
afterEach(() => {
  vi.clearAllMocks();
  vi.mocked(inherited).mockReturnValue(undefined);
});
it("runs offline commands and reports fixed usage failures without discovery", async () => {
  for (const args of [[], ["--help"], ["--version"], ["--version", "--json"]])
    expect(await execute(args, "1", io(), {}, "/foom")).toBe(0);
  expect(await execute(["--validate-config", "/input"], "1", io(), {}, "/foom")).toBe(2);
  for (const args of [
    Array<string>(33).fill("x"),
    ["x".repeat(4097)],
    ["--json", "--json"],
    ["--unknown"],
  ])
    expect(await execute(args, "1", io(), {}, "/foom")).toBe(2);
  expect(pair).not.toHaveBeenCalled();
});
it("uses inherited scope exclusively and never falls back after denial", async () => {
  vi.mocked(inherited).mockReturnValue({ token: "SECRET", endpoint: "local", instanceId: "id" });
  const output = io();
  expect(await execute(["whoami", "--json"], "1", output, {}, "/foom")).toBe(0);
  expect(output.out).toHaveBeenCalledWith('{"result":{"state":"quiet_ok"}}\n');
  for (const args of [
    ["pair"],
    ["whoami", "--repository", "/repo"],
    ["whoami", "--profile", "/profile"],
    ["--install-cli", "/bin"],
  ])
    expect(await execute(args, "1", output, {}, "/foom")).toBe(3);
  vi.mocked(call).mockRejectedValueOnce(new ControlError("unauthorized"));
  expect(await execute(["whoami"], "1", output, {}, "/foom")).toBe(3);
  expect(pair).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(output.out).mock.calls)).not.toContain("SECRET");
});
it("requires explicit human repository scope, negotiates pairing and keeps the grant in one process", async () => {
  expect(await execute(["whoami"], "1", io(), {}, "/foom")).toBe(3);
  const output = io(['["sessions"]\n["whoami"]\n']);
  expect(
    await execute(
      ["pair", "--repository", "/repo", "--profile", "/profile", "--json"],
      "1",
      output,
      {},
      "/foom",
    ),
  ).toBe(0);
  expect(pair).toHaveBeenCalledWith("/profile", "/repo", expect.any(Function));
  expect(output.out).toHaveBeenCalledWith('{"ready":true,"protocol":1}\n');
  expect(output.error).toHaveBeenCalledWith(expect.stringContaining("ABCD1234"));
  expect(call).toHaveBeenCalledTimes(3);
  expect(await execute(["whoami", "--repository", "/repo"], "1", io(), {}, "/foom")).toBe(0);
});
it("rejects malformed persistent input and emits fixed errors without raw exception text", async () => {
  for (const chunks of [
    ["x".repeat(65537)],
    ["[3]\n"],
    ["{}\n"],
    ["{\n"],
    ['["whoami"]'],
    ['["unknown"]\n'],
  ])
    expect(await execute(["pair", "--repository", "/repo"], "1", io(chunks), {}, "/foom")).toBe(2);
  const output = io();
  vi.mocked(pair).mockRejectedValueOnce(new Error("SECRET raw I/O"));
  expect(await execute(["whoami", "--repository", "/repo"], "1", output, {}, "/foom")).toBe(4);
  expect(output.error).toHaveBeenCalledWith("unavailable: service-unavailable.\n");
  for (const args of [
    ["whoami", "--repository"],
    ["whoami", "--profile", "--bad"],
    ["whoami", "--repository", "/a", "--repository", "/b"],
    ["whoami", "--profile", "/a", "--profile", "/b"],
  ])
    expect(await execute(args, "1", io(), {}, "/foom")).toBe(2);
});
it("makes PATH edits only through explicit install and uninstall commands", async () => {
  for (const name of ["--install-cli", "--uninstall-cli"])
    expect(await execute([name, "/bin"], "1", io(), {}, "/foom")).toBe(0);
  expect(installCli).toHaveBeenLastCalledWith("/foom", "/bin", true, {});
  expect(await execute(["--install-cli", "/bin", "extra"], "1", io(), {}, "/foom")).toBe(2);
  if (process.platform !== "win32")
    expect(await execute(["--install-cli"], "1", io(), {}, "/foom")).toBe(2);
});

it("release failure cannot leak credentials or replace the successful result", async () => {
  vi.mocked(call)
    .mockResolvedValueOnce({ ok: true })
    .mockRejectedValueOnce(new Error("disconnected"));
  expect(await execute(["whoami", "--repository", "/repo"], "1", io(), {}, "/foom")).toBe(0);
});

it.each([
  ["create-worktree", "branch", "--idempotency-key", "key"],
  [
    "launch",
    "tree",
    "--agent",
    "claude",
    "--prompt",
    "x".repeat(16384),
    "--idempotency-key",
    "key",
  ],
  ["stop", "child", "--idempotency-key", "key"],
  ["remove-worktree", "tree", "--idempotency-key", "key"],
  ["tail", "child"],
  ["wait-for", "child"],
  ["operation-status", "--idempotency-key", "key"],
])("preserves envelopes and exit codes for %s", async (...args) => {
  vi.mocked(inherited).mockReturnValue({ token: "SECRET", endpoint: "local", instanceId: "id" });
  const output = io();
  expect(await execute(args, "1", output, {}, "/foom")).toBe(0);
  expect(output.out).toHaveBeenCalledWith('{"result":{"state":"quiet_ok"}}\n');
  for (const [error, code] of [
    ["invalid_request", 2],
    ["agent_required", 2],
    ["review_agent_required", 2],
    ["unauthorized", 3],
    ["forbidden", 3],
    ["capacity", 4],
    ["not_found", 4],
    ["conflict", 4],
    ["unavailable", 4],
  ] as const) {
    vi.mocked(call).mockRejectedValueOnce(new ControlError(error));
    expect(await execute(args, "1", output, {}, "/foom")).toBe(code);
    expect(output.error).toHaveBeenLastCalledWith(
      error === "conflict"
        ? "conflict: state-changed. Refresh the current state before trying again.\n"
        : error === "unavailable"
          ? "unavailable: service-unavailable.\n"
          : `${JSON.stringify({ error })}\n`,
    );
  }
  expect(pair).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(output.error).mock.calls)).not.toContain("SECRET");
});

it.each(["--until-event", "--attention"])(
  "prints %s metadata and uses timeout exit 5",
  async (mode) => {
    vi.mocked(inherited).mockReturnValue({ token: "SECRET", endpoint: "local", instanceId: "id" });
    for (const timedOut of [true, false]) {
      const result = { sessions: [], changed: [], timedOut };
      vi.mocked(call).mockResolvedValueOnce(result);
      const output = io();
      expect(await execute(["wait-for", mode, "--timeout", "0"], "1", output, {}, "/foom")).toBe(
        timedOut ? 5 : 0,
      );
      expect(output.out).toHaveBeenCalledWith(JSON.stringify({ result }) + "\n");
    }
  },
);

it("reads live config status only through the config-session credential", async () => {
  const env = {
    FOOM_CONFIG_TOKEN: "a".repeat(64),
    FOOM_CONFIG_URL: "http://127.0.0.1:1234/probe/v1",
  };
  const output = io();
  expect(await execute(["config", "status", "--json"], "1", output, env, "/foom")).toBe(0);
  expect(exchange).toHaveBeenCalledWith(
    env.FOOM_CONFIG_URL,
    { action: "config-status" },
    env.FOOM_CONFIG_TOKEN,
    undefined,
    615000,
  );
  expect(output.out).toHaveBeenCalledWith('{"result":{"pending":null,"rejected":[]}}\n');
  expect(await execute(["config", "status"], "1", io(), {}, "/foom")).toBe(3);
  expect(await execute(["config", "status", "allow"], "1", io(), env, "/foom")).toBe(2);
});

it("test-rules uses config credentials, reports expected/actual/rule and exits nonzero for mismatches", async () => {
  const env = {
    FOOM_CONFIG_TOKEN: "a".repeat(64),
    FOOM_CONFIG_URL: "http://127.0.0.1:1234/probe/v1",
  };
  for (const passed of [true, false]) {
    const result = {
      agentId: "codex",
      passed,
      captures: [
        {
          file: "captures/codex/idle-1.json",
          expected: "idle",
          actual: "working",
          ruleId: "busy",
          passed,
        },
      ],
    };
    vi.mocked(exchange).mockResolvedValueOnce({ result });
    const output = io();
    expect(await execute(["config", "test-rules", "codex"], "1", output, env, "/foom")).toBe(
      passed ? 0 : 1,
    );
    expect(output.out).toHaveBeenCalledWith(
      '"captures/codex/idle-1.json": expected "idle", got "working", rule "busy"\n',
    );
    vi.mocked(exchange).mockResolvedValueOnce({ result });
    const json = io();
    expect(
      await execute(["config", "test-rules", "codex", "--json"], "1", json, env, "/foom"),
    ).toBe(passed ? 0 : 1);
    expect(json.out).toHaveBeenCalledWith(JSON.stringify({ result }) + "\n");
  }
  expect(await execute(["config", "test-rules", "codex"], "1", io(), {}, "/foom")).toBe(3);
  expect(await execute(["config", "test-rules", "codex", "extra"], "1", io(), env, "/foom")).toBe(
    2,
  );
  vi.mocked(exchange).mockResolvedValueOnce({ result: {} });
  expect(await execute(["config", "test-rules", "codex"], "1", io(), env, "/foom")).toBe(4);
  const output = io();
  expect(
    await execute(
      ["agent", "probe", "screen", "a".repeat(64), "--save", "done"],
      "1",
      output,
      env,
      "/foom",
    ),
  ).toBe(2);
  expect(output.error).toHaveBeenCalledWith(
    expect.stringContaining("Use --save idle or --save other"),
  );
});

it("dispatches board text-file commands and permits the model's recipient and link bounds", async () => {
  vi.mocked(inherited).mockReturnValue({ token: "SECRET", endpoint: "local", instanceId: "id" });
  expect(await execute(["board", "threads"], "1", io(), {}, "/foom")).toBe(0);
  const recipients = Array.from({ length: 16 }, (_, index) => [
    "--to",
    `repo-${String(index)}`,
  ]).flat();
  const links = Array.from({ length: 10 }, () => ["--link", "#973"]).flat();
  const args = [
    "board",
    "post",
    "--new",
    ...recipients,
    "--title",
    "Topic",
    "--kind",
    "request",
    "--text-file",
    "-",
    ...links,
    "--idempotency-key",
    "board-key",
  ];
  expect(await execute(args, "1", io(["Hello"]), {}, "/foom")).toBe(0);
  expect(call).toHaveBeenLastCalledWith(
    { token: "SECRET", endpoint: "local", instanceId: "id" },
    {
      method: "board_post",
      params: {
        to: Array.from({ length: 16 }, (_, index) => `repo-${String(index)}`),
        title: "Topic",
        kind: "request",
        text: "Hello",
        links: Array(10).fill("#973"),
        idempotencyKey: "board-key",
      },
    },
  );
  expect(await execute(["board", ...Array<string>(64).fill("bad")], "1", io(), {}, "/foom")).toBe(
    2,
  );
});

it("dispatches the internal askpass adapter without profiles and refuses secret prompts", async () => {
  expect(await execute(["ssh-askpass", "--probe"], "1", io(), {}, "/foom")).toBe(0);
  expect(await execute(["ssh-askpass", "Password:"], "1", io(), {}, "/foom")).toBe(1);
  expect(
    await execute(["--probe"], "1", io(), { FOOM_ASKPASS_SOCKET: "/fixture/socket" }, "/foom"),
  ).toBe(1);
  expect(pair).not.toHaveBeenCalled();
});
