import { expect, test } from "vitest";
import {
  originSshArgs,
  gitOriginEndpoint,
  hostAlias,
  codeFolder,
  hostDisplayName,
  hostNickname,
  hostNicknameError,
  registeredHosts,
  storedRegisteredHosts,
  gitOrigin,
  hostManagement,
  hostResult,
  hostsAction,
  hostKeyUntrusted,
} from "../../../src/shared/registered-hosts";
import { remoteRequest, remoteResponse } from "../../../src/shared/remote-host-protocol";
export const facts = {
  codeFolder: "/home/fixture/foom",
  version: "0.1.0",
  sessions: 2,
  cores: 4,
  load: [0.1, 0.2, 0.3],
  memoryTotal: 8000000,
  memoryAvailable: 4000000,
  agents: [{ id: "claude", state: "ready" as const }],
};

test("setup accepts only bounded unique repository selectors and registered-host action fields", () => {
  const action = {
    action: "setup-agent",
    host: "worker",
    registrationId: "00000000-0000-4000-8000-000000000001",
    codeFolder: "/code",
    agent: "codex",
    repositories: ["/repo"],
  };
  expect(hostsAction(action)).toBe(true);
  expect(hostsAction({ ...action, registrationId: undefined })).toBe(false);
  expect(hostsAction({ ...action, registrationId: "worker" })).toBe(false);
  expect(hostsAction({ ...action, codeFolder: "relative" })).toBe(false);
  expect(hostsAction({ action: "show-setup-agent", host: "worker", id: "setup-id" })).toBe(true);
  expect(hostsAction({ action: "show-setup-agent", host: "worker" })).toBe(false);
  expect(hostsAction({ ...action, prompt: "renderer text" })).toBe(false);
  expect(hostsAction({ ...action, agent: "shell -c" })).toBe(false);
  for (const repositories of [null, [], ["/repo", "/repo"], ["/a\nb"], ["/".repeat(4097)], [null]])
    expect(hostsAction({ ...action, repositories })).toBe(false);
  expect(hostKeyUntrusted({ state: "fail", reason: "host-key-unknown" })).toBe(true);
  expect(hostKeyUntrusted({ state: "fail", reason: "host-key-changed" })).toBe(true);
  expect(hostKeyUntrusted({ state: "fail", reason: "unreachable" })).toBe(false);
  expect(hostKeyUntrusted({ state: "not-checked" })).toBe(false);
});
test("host settings reject options, shell syntax, path traversal and duplicate authorizations", () => {
  for (const host of ["worker", "me@worker.test", "127.0.0.1"]) expect(hostAlias(host)).toBe(true);
  for (const host of [
    null,
    "-oProxyCommand=x",
    "a;b",
    "a b",
    "ssh://host",
    "user@-host",
    "x".repeat(254),
  ])
    expect(hostAlias(host)).toBe(false);
  for (const path of ["~/foom", "/home/me/code"]) expect(codeFolder(path)).toBe(true);
  for (const path of [
    null,
    "relative",
    "~",
    "/",
    "/a/../b",
    "/a/./b",
    "/a\n",
    "/a//b",
    "/a/",
    "/a\u202eb",
    "/" + "a".repeat(4096),
  ])
    expect(codeFolder(path)).toBe(false);
  const host = { host: "worker", codeFolder: "/home/me/foom" };
  expect(registeredHosts([host])).toBe(true);
  for (const input of [
    null,
    {},
    [null],
    [{ ...host, option: true }],
    [{ ...host, host: "-x" }],
    [{ ...host, codeFolder: ".." }],
    [host, host],
    Array.from({ length: 33 }, (_, n) => ({ ...host, host: `worker${String(n)}` })),
  ])
    expect(registeredHosts(input)).toBe(false);
});
test("origin and management boundaries accept only closed operations and credential-free Git origins", () => {
  for (const origin of [
    "https://github.com/me/repo.git",
    "git@github.com:me/repo.git",
    "ssh://git@github.com:22/me/repo.git",
    "worker:me/repo",
  ])
    expect(gitOrigin(origin)).toBe(true);
  for (const origin of [
    null,
    "/local/repo",
    "file:///repo",
    "https://user:password@host/repo",
    "ext::sh x",
    "-option",
    "git@host:a;rm",
    "https://host/repo\n",
  ])
    expect(gitOrigin(origin)).toBe(false);
  const inspect = { type: "manage", operation: "inspect", codeFolder: "~/foom" };
  const repo = {
    ...inspect,
    operation: "clone",
    directory: "repo-123",
    origin: "git@host:me/repo.git",
  };
  for (const request of [
    inspect,
    repo,
    { ...repo, operation: "repository" },
    { ...inspect, agents: [{ id: "custom", executables: ["custom-cli"] }] },
  ]) {
    expect(hostManagement(request)).toBe(true);
    expect(remoteRequest(request)).toBe(true);
  }
  for (const value of [
    null,
    { ...inspect, type: "run" },
    { ...inspect, codeFolder: "../" },
    { ...inspect, extra: true },
    { ...repo, operation: "exec" },
    { ...repo, directory: "../repo" },
    { ...repo, origin: "/local" },
    { ...repo, shell: true },
    ...[
      null,
      {},
      Array(101).fill({}),
      [null],
      [{ id: "bad id", executables: ["cli"] }],
      [{ id: "custom", executables: [] }],
      [{ id: "custom", executables: Array(9).fill("cli") }],
      [{ id: "custom", executables: ["../cli"] }],
      [{ id: "custom", executables: ["cli\n"] }],
      [{ id: "custom\n", executables: ["cli"] }],
      [{ id: "custom", executables: [null] }],
      [{ id: "custom", executables: ["cli"], args: ["bad"] }],
    ].map((agents) => ({ ...inspect, agents })),
  ])
    expect(hostManagement(value)).toBe(false);
});
test("Codex approval observations accept only the closed Codex fact", () => {
  const withAgent = (id: string, codexApprovals: unknown) => ({
    ok: true,
    facts: { ...facts, agents: [{ id, state: "ready", codexApprovals }] },
  });
  expect(hostResult(withAgent("codex", "may-prompt"))).toBe(true);
  expect(hostResult(withAgent("codex", "raw config"))).toBe(false);
  expect(hostResult(withAgent("claude", "may-prompt"))).toBe(false);
});

test("typed results expose bounded facts and fixed states only", () => {
  const valid = { ok: true, facts };
  expect(hostResult(valid)).toBe(true);
  expect(
    hostResult({ ...valid, facts: { ...facts, agents: [{ id: "claude\n", state: "ready" }] } }),
  ).toBe(false);
  expect(hostResult({ ok: false, reason: ["unreachable"] })).toBe(false);
  expect(
    hostResult({ ...valid, facts: { ...facts, agents: [{ id: "claude", state: ["ready"] }] } }),
  ).toBe(false);
  expect(hostResult({ ...valid, checkout: { path: "/repo", state: ["clean"] } })).toBe(false);
  expect(
    hostResult({ ...valid, facts: { ...facts, memoryTotal: Number.MAX_SAFE_INTEGER + 1 } }),
  ).toBe(false);
  expect(hostResult({ ...valid, facts: { ...facts, memoryAvailable: 0.5 } })).toBe(false);
  expect(
    hostResult({ ...valid, facts: { ...facts, version: "0.1.0-nightly.20261028+abcdef0" } }),
  ).toBe(true);
  expect(remoteResponse({ type: "managed", result: valid })).toBe(true);
  expect(hostResult({ ...valid, facts: { ...facts, codeFolder: "/home/fixture/foom/" } })).toBe(
    false,
  );
  for (const state of ["absent", "clean", "changed"])
    expect(hostResult({ ...valid, checkout: { path: "/home/fixture/foom/repo", state } })).toBe(
      true,
    );
  for (const reason of [
    "unreachable",
    "unsupported",
    "artifact-unavailable",
    "folder-refused",
    "unsafe-folder",
    "origin-unavailable",
    "origin-auth",
    "origin-host-key",
    "origin-unreachable",
    "timed-out",
    "checkout-invalid",
    "clone-failed",
    "checkout-refused",
  ])
    expect(hostResult({ ok: false, reason })).toBe(true);
  for (const value of [
    null,
    {},
    { ok: false, reason: "raw host output" },
    { ok: false, reason: "unreachable", stderr: "secret" },
    { ...valid, extra: true },
    { ...valid, facts: null },
    ...Object.entries({
      codeFolder: "relative",
      version: "raw output",
      sessions: -1,
      cores: 1.5,
      load: [1, 2],
      memoryTotal: NaN,
      memoryAvailable: Infinity,
      agents: [{ id: "x", state: "signed-in" }],
    }).map(([key, entry]) => ({ ...valid, facts: { ...facts, [key]: entry } })),
    { ...valid, facts: { ...facts, memoryAvailable: facts.memoryTotal + 1 } },
    { ...valid, facts: { ...facts, load: [1, -1, 3] } },
    { ...valid, facts: { ...facts, agents: [null] } },
    { ...valid, facts: { ...facts, agents: [{ id: "bad id", state: "ready" }] } },
    { ...valid, checkout: { path: "../", state: "clean" } },
    { ...valid, checkout: { path: "/repo", state: "raw" } },
  ])
    expect(hostResult(value)).toBe(false);
});
test("renderer actions contain only registered selectors, never remote commands or Git origins", () => {
  for (const action of [
    { action: "list" },
    { action: "locations" },
    { action: "add", host: "worker", codeFolder: "~/foom" },
    { action: "test", host: "worker", codeFolder: "~/foom" },
    { action: "refresh", host: "worker" },
    { action: "remove", host: "worker" },
    { action: "clone", host: "worker", repository: "/repo" },
  ])
    expect(hostsAction(action)).toBe(true);
  for (const action of [
    null,
    {},
    { action: "list", x: true },
    { action: "refresh", host: "-x" },
    { action: "remove", host: "worker", kill: true },
    { action: "add", host: "worker", codeFolder: "../" },
    { action: "clone", host: "worker", repository: 2 },
    { action: "exec", host: "worker" },
    { action: "clone", host: "worker", repository: "/repo", origin: "arbitrary" },
  ])
    expect(hostsAction(action)).toBe(false);
});

test("worktree management is closed, bounded and cannot select arbitrary commands or paths", () => {
  const request = {
    type: "manage",
    operation: "create-worktree",
    profile: "a".repeat(32),
    codeFolder: "/code",
    directory: "repo",
    origin: "git@fixture.test:team/repo.git",
    branch: "feature",
  };
  expect(hostManagement(request)).toBe(true);
  expect(remoteRequest(request)).toBe(true);
  for (const patch of [
    { branch: "-evil" },
    { branch: "@{-1}" },
    { branch: "a b" },
    { branch: "a\n" },
    { branch: "a\u202e" },
    { branch: "" },
    { branch: "a".repeat(201) },
    { directory: "../outside" },
    { command: "evil" },
  ])
    expect(hostManagement({ ...request, ...patch })).toBe(false);
  const common = {
    type: request.type,
    operation: request.operation,
    codeFolder: request.codeFolder,
    directory: request.directory,
    origin: request.origin,
  };
  const removal = {
    ...common,
    operation: "remove-worktree",
    profile: "a".repeat(32),
    path: "/code/.foom-worktree-fixture",
    identity: "a".repeat(64),
    changes: "?? file\n",
  };
  expect(hostManagement(removal)).toBe(true);
  for (const patch of [
    { path: "../outside" },
    { identity: "invalid" },
    { changes: "x".repeat(65537) },
    { force: true },
  ])
    expect(hostManagement({ ...removal, ...patch })).toBe(false);
  const worktree = {
    path: removal.path,
    branch: "feature",
    identity: removal.identity,
    changes: "",
  };
  expect(hostResult({ ok: true, facts, worktree })).toBe(true);
  const evidence = { ...worktree, head: "b".repeat(40), origin: "https://github.com/o/r" };
  expect(hostResult({ ok: true, facts, worktree: evidence })).toBe(true);
  for (const patch of [
    { head: 1 },
    { head: "bad" },
    { origin: "https://user:secret@host/repo" },
    { origin: 1 },
  ])
    expect(hostResult({ ok: true, facts, worktree: { ...evidence, ...patch } })).toBe(false);

  for (const patch of [{ branch: "" }, { identity: "x" }, { changes: 1 }, { extra: true }])
    expect(hostResult({ ok: true, facts, worktree: { ...worktree, ...patch } })).toBe(false);
});

test("snapshot management has no process authority and accepts only bounded evidence", () => {
  const request = {
    type: "manage",
    operation: "snapshot-worktree",
    profile: "a".repeat(32),
    codeFolder: "/code",
    directory: "repository-fixture",
    origin: "https://forge.test/o/r",
    path: "/code/.foom-worktree-fixture",
    identity: "a".repeat(64),
  };
  expect(hostManagement(request)).toBe(true);
  for (const extra of [
    { terminalId: "hub" },
    { snapshot: {} },
    { command: "git" },
    { profile: undefined },
    { profile: "bad" },
  ])
    expect(hostManagement({ ...request, ...extra })).toBe(false);
  const worktree = {
    path: request.path,
    branch: "feature",
    identity: request.identity,
    changes: "",
    snapshot: { head: "b".repeat(40), digest: "c".repeat(64) },
  };
  expect(hostResult({ ok: true, facts, worktree })).toBe(true);
  expect(
    hostResult({
      ok: true,
      facts,
      worktree: { ...worktree, snapshot: { ...worktree.snapshot, contents: "file" } },
    }),
  ).toBe(false);
});

test("worktree inventory is bounded and validates private profile metadata and every returned locator", () => {
  const request = {
    type: "manage",
    operation: "list-worktrees",
    codeFolder: "/code",
    profile: "a".repeat(32),
  };
  expect(hostManagement(request)).toBe(true);
  for (const patch of [
    { profile: undefined },
    { profile: "bad" },
    { terminalId: "foreign" },
    { directory: "repo" },
    { origin: "git@fixture.test:x/y" },
  ])
    expect(hostManagement({ ...request, ...patch })).toBe(false);
  const tree = {
    repository: "/code/repository-fixture",
    path: "/code/.foom-worktree-fixture",
    branch: "main",
    identity: "a".repeat(64),
    origin: "git@fixture.test:team/repo.git",
  };
  const result = { ok: true, facts, inventory: { own: [tree], other: 3 } };
  expect(hostResult(result)).toBe(true);
  for (const inventory of [
    null,
    { own: [], other: -1 },
    { own: [], other: 0.5 },
    { own: [], other: "3" },
    { own: Array.from({ length: 129 }, () => tree), other: 0 },
    { own: [null], other: 0 },
    { own: [{ ...tree, identity: "bad" }], other: 0 },
    { own: [{ ...tree, origin: "file:///secret" }], other: 0 },
    { own: [{ ...tree, repository: "relative" }], other: 0 },
    { own: [{ ...tree, path: "/../secret" }], other: 0 },
    { own: [{ ...tree, branch: "-bad" }], other: 0 },
    { own: [{ ...tree, extra: "raw" }], other: 0 },
    { own: [], other: 0, extra: true },
  ])
    expect(hostResult({ ...result, inventory })).toBe(false);
});

test("partial preflight requests, observations and explicit folder actions have closed payloads", () => {
  const request = {
    type: "manage",
    operation: "inspect",
    codeFolder: "~/code",
    readOnly: true,
    partial: true,
  };
  expect(hostManagement(request)).toBe(true);
  expect(hostManagement({ ...request, readOnly: undefined })).toBe(false);
  expect(hostManagement({ ...request, partial: "yes" })).toBe(false);
  expect(hostManagement({ type: "manage", operation: "create-folder", codeFolder: "~/code" })).toBe(
    true,
  );
  expect(
    hostManagement({
      type: "manage",
      operation: "origin",
      codeFolder: "~/code",
      directory: "repo",
      origin: "git@fixture.test:team/repo.git",
    }),
  ).toBe(true);
  for (const action of ["preflight", "change-folder"])
    expect(hostsAction({ action, host: "worker", codeFolder: "~/code" })).toBe(true);
  expect(hostsAction({ action: "create-folder", host: "worker" })).toBe(true);
  expect(
    hostsAction({ action: "create-folder", host: "worker", codeFolder: "/unregistered" }),
  ).toBe(false);
  expect(registeredHosts([{ host: "worker", codeFolder: "~/code" }])).toBe(true);
  for (const folder of [
    { state: "pass" },
    { state: "not-checked" },
    { state: "fail", reason: "folder-missing" },
  ])
    expect(hostResult({ ok: true, facts: { ...facts, folder } })).toBe(true);
  for (const folder of [
    { state: "pass", secret: true },
    { state: "fail", reason: "raw" },
    { state: "fail" },
    null,
  ])
    expect(hostResult({ ok: true, facts: { ...facts, folder } })).toBe(false);
  const connection = {
    ssh: { state: "pass" },
    platform: { state: "not-checked" },
    artifact: { state: "fail", reason: "artifact-unavailable" },
  };
  expect(hostResult({ ok: false, reason: "artifact-unavailable", connection })).toBe(true);
  expect(
    hostResult({
      ok: false,
      reason: "artifact-unavailable",
      connection: { ...connection, raw: true },
    }),
  ).toBe(false);
  expect(remoteResponse({ type: "hello", build: "a".repeat(64), hostPreflight: 1 })).toBe(true);
  expect(remoteResponse({ type: "hello", build: "a".repeat(64), hostPreflight: 2 })).toBe(false);
});

test.each([
  "Dozer",
  "Équipe 2._-",
  "Mac (work)",
  "dozer/gpu",
  "build #2",
  "Ana's box",
  "<build>",
  "¥ ±",
  "🦖 dozer",
  "日本語 · محطة",
  "👩🏽‍💻 ❤️ 1️⃣ 🇨🇦",
  "e\u0301".repeat(40),
  "👩🏽‍💻".repeat(40),
  `a${"\u0301".repeat(1023)}`,
])("accepts a visible and bounded host nickname %#", (nickname) => {
  expect(hostNickname(nickname)).toBe(true);
  expect(hostsAction({ action: "rename", host: "worker", nickname })).toBe(true);
  expect(registeredHosts([{ host: "worker", codeFolder: "~/code", nickname }])).toBe(true);
});

test.each([
  ["empty", ""],
  ["41 graphemes", "👩🏽‍💻".repeat(41)],
  ["over the UTF-16 cap in one grapheme", `a${"\u0301".repeat(1024)}`],
  ["leading space", " a"],
  ["trailing space", "a "],
  ["repeated space", "a  b"],
  ["control", "a\u0000b"],
  ["newline", "a\nb"],
  ["tab", "a\tb"],
  ["format", "a\u00adb"],
  ["bidi override", "a\u202eb"],
  ["bidi isolate", "a\u2067b"],
  ["zero-width space", "a\u200bb"],
  ["zero-width non-joiner", "a\u200cb"],
  ["joiner between letters", "a\u200db"],
  ["joiner in an unrecognized emoji sequence", "🦖‍🦕"],
  ["trailing joiner after emoji", "🦖\u200d"],
  ["variation selector after letters", "a\ufe0f"],
  ["variation selector alone", "\ufe0f"],
  ["ideographic variation selector", "字\u{e0100}"],
  ["emoji format tag", "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"],
  ["combining grapheme joiner", "a\u034fb"],
  ["invisible filler letter", "a\u3164b"],
  ["Braille blank", "a\u2800b"],
  ["non-breaking space", "a\u00a0b"],
  ["line separator", "a\u2028b"],
  ["paragraph separator", "a\u2029b"],
  ["private use", "a\ue000b"],
  ["unassigned", "a\u0378b"],
  ["lone surrogate", "a\ud800b"],
])("refuses a host nickname containing %s", (_reason, nickname) => {
  expect(hostNickname(nickname)).toBe(false);
});

test.each([
  ["Ｄｏｚｅｒ", "dozer"],
  ["①", "1"],
  ["Straße", "STRASSE"],
  ["Straẞe", "strasse"],
  ["ΟΣ", "ος"],
  ["Ꭰ", "ꭰ"],
  ["İ", "i\u0307"],
  ["Équipe", "e\u0301quipe"],
  ["❤️", "❤"],
])("nickname uniqueness folds %s and %s", (nickname, candidate) => {
  const entries = [{ host: "worker", codeFolder: "~/code", nickname }];
  expect(hostNicknameError(entries, "other", candidate)).toBe("Name already used");
});

test.each([
  { nickname: "host\u037a\u0301", candidate: "host ί", previouslyAllowed: true },
  { nickname: "host\u1fb3\u0301", candidate: "host\u1fb4", previouslyAllowed: false },
])(
  "nickname uniqueness rejects Greek equivalents $nickname and $candidate",
  ({ nickname, candidate, previouslyAllowed }) => {
    const first = { host: "worker", codeFolder: "~/code", nickname };
    const second = { host: "other", codeFolder: "~/code", nickname: candidate };
    expect(hostNicknameError([first], second.host, second.nickname)).toBe("Name already used");
    expect(registeredHosts([first, second])).toBe(false);
    expect(storedRegisteredHosts([first, second])).toBe(previouslyAllowed);
  },
);

test("host nicknames preserve legacy names and check new names against existing display names", () => {
  expect(hostNickname(undefined)).toBe(false);
  expect(hostDisplayName({ host: "me@dozer.local" })).toBe("dozer");
  expect(hostDisplayName({ host: "me@127.0.0.1" })).toBe("127.0.0.1");
  expect(hostDisplayName({ host: "worker" })).toBe("worker");
  expect(hostDisplayName({ host: "me@dozer.local", nickname: "Build box" })).toBe("Build box");
  const entries = [
    { host: "me@one.local", codeFolder: "~/code", nickname: "Dozer" },
    { host: "two.local", codeFolder: "~/code" },
  ] as const;
  expect(registeredHosts(entries)).toBe(true);
  expect(hostNicknameError(entries, "two.local", "dozer")).toBe("Name already used");
  expect(hostNicknameError(entries, "me@one.local", "TWO")).toBe("Name already used");
  expect(hostNicknameError(entries, "me@one.local", "ＴＷＯ")).toBe("Name already used");
  expect(hostNicknameError(entries, "me@one.local", "Dozer")).toBeUndefined();
  expect(hostNicknameError([{ ...entries[0], nickname: "I" }], "other", "ı")).toBeUndefined();
  expect(hostNicknameError(entries, "two.local", "")).toBeUndefined();
  expect(hostNicknameError(entries, "two.local", "a\u202eb")).toMatch(/1–40/);
  expect(registeredHosts([{ ...entries[0], nickname: "" }])).toBe(false);
  expect(
    registeredHosts([...entries, { host: "three", codeFolder: "~/code", nickname: "dozer" }]),
  ).toBe(false);
  expect(
    registeredHosts([
      { host: "a@one.local", codeFolder: "~/code" },
      { host: "b@one.local", codeFolder: "~/code" },
    ]),
  ).toBe(true);
  expect(
    registeredHosts([
      ...entries,
      { host: "three", codeFolder: "~/code", nickname: "Ｄｏｚｅｒ" },
      { host: "four", codeFolder: "~/code", nickname: "Build  box" },
    ]),
  ).toBe(true);
  expect(registeredHosts([{ ...entries[0], nickname: "a\u3164b" }])).toBe(false);
  expect(registeredHosts([{ ...entries[0], nickname: "⚒  build" }])).toBe(false);
  expect(
    registeredHosts([
      { ...entries[0], nickname: "🦖 dozer" },
      { host: "three", codeFolder: "~/code", nickname: "🦖 ｄｏｚｅｒ" },
    ]),
  ).toBe(false);
  for (const nickname of ["", "Dozer"])
    expect(hostsAction({ action: "rename", host: "worker", nickname })).toBe(true);
  for (const nickname of [null, "x\u202ey", "x  y", "x".repeat(41)])
    expect(hostsAction({ action: "rename", host: "worker", nickname })).toBe(false);
  expect(hostsAction({ action: "rename", host: "worker", nickname: "Box", command: "x" })).toBe(
    false,
  );
});

test("clearing nicknames checks the effective default against other nicknames, preserving legacy default duplicates", () => {
  const entries = [
    { host: "me@one.local", codeFolder: "~/code", nickname: "Build box" },
    { host: "two.local", codeFolder: "~/code", nickname: "ONE" },
  ];
  expect(registeredHosts(entries)).toBe(true);
  expect(hostNicknameError(entries, "me@one.local", "")).toBe("Name already used");
  expect(hostNicknameError(entries, "two.local", "")).toBeUndefined();
  const legacy = [
    { host: "a@one.local", codeFolder: "~/code" },
    { host: "b@one.local", codeFolder: "~/code" },
  ];
  expect(registeredHosts(legacy)).toBe(true);
  expect(hostNicknameError(legacy, "a@one.local", "")).toBeUndefined();
  expect(
    hostNicknameError(
      [{ host: "other", codeFolder: "~/code", nickname: "127.0.0.1" }],
      "me@127.0.0.1",
      "",
    ),
  ).toBe("Name already used");
});

test("local progress action accepts no host or arbitrary payload", () => {
  expect(hostsAction({ action: "progress" })).toBe(true);
  expect(hostsAction({ action: "progress", host: "worker" })).toBe(false);
});

test.each([
  ["git@192.0.2.42:team/repo.git", "192.0.2.42", null, "git@192.0.2.42"],
  ["ssh://git@Forge.test.:02222/team/repo.git", "forge.test.", 2222, "git@Forge.test."],
])(
  "accepted origin %s has a matching display endpoint and SSH destination",
  (origin, host, port, destination) => {
    expect(gitOrigin(origin)).toBe(true);
    expect(gitOriginEndpoint(origin)).toEqual({ host, protocol: "ssh", port });
    expect(originSshArgs(origin)?.at(-1)).toBe(destination);
  },
);

test("an omitted SSH port and an explicit port 22 identify different endpoints", () => {
  const implicit = "git@fixture.example:org/repo.git";
  const implicitUrl = "ssh://git@fixture.example/org/repo.git";
  const explicit = "ssh://git@fixture.example:22/org/repo.git";
  const endpoint = { host: "fixture.example", protocol: "ssh" };
  expect(gitOriginEndpoint(implicit)).toEqual({ ...endpoint, port: null });
  expect(gitOriginEndpoint(implicitUrl)).toEqual({ ...endpoint, port: null });
  expect(gitOriginEndpoint(explicit)).toEqual({ ...endpoint, port: 22 });
  expect(originSshArgs(implicit)).not.toContain("-p");
  expect(originSshArgs(explicit)?.slice(-4)).toEqual(["-p", "22", "--", "git@fixture.example"]);
});

test("origin trust selects only SSH targets and preserves explicit ports without a command", () => {
  expect(originSshArgs("git@forge.test:team/repo.git")?.slice(-2)).toEqual([
    "--",
    "git@forge.test",
  ]);
  expect(originSshArgs("ssh://git@forge.test:2222/team/repo.git")?.slice(-4)).toEqual([
    "-p",
    "2222",
    "--",
    "git@forge.test",
  ]);
  expect(originSshArgs("forge.test:team/repo.git")?.at(-1)).toBe("forge.test");
  expect(originSshArgs("ssh://forge.test/team/repo.git")?.at(-1)).toBe("forge.test");
  for (const origin of [
    "https://forge.test/team/repo.git",
    "ssh://forge.test:99999/team/repo",
    "-oProxyCommand=x",
    "git@forge.test:a;bad",
    null,
  ])
    expect(originSshArgs(origin)).toBeUndefined();
  const endpoint = { host: "forge.test", protocol: "ssh", port: 22 };
  const trust = { action: "trust-origin", host: "worker", repository: "/local/repo" };
  expect(hostsAction({ ...trust, endpoint })).toBe(true);
  expect(hostsAction({ ...trust, endpoint: { ...endpoint, port: null } })).toBe(true);
  expect(hostsAction(trust)).toBe(false);
  expect(hostsAction({ ...trust, endpoint: { ...endpoint, port: "22" } })).toBe(false);
  expect(
    hostsAction({
      action: "trust-origin",
      host: "worker",
      repository: "/local/repo",
      origin: "bad",
    }),
  ).toBe(false);
  const request = {
    type: "open",
    id: "trust",
    request: 1,
    cols: 80,
    rows: 24,
    reattach: false,
    human: true,
    trustOrigin: "git@forge.test:team/repo.git",
  };
  expect(remoteRequest(request)).toBe(true);
  for (const patch of [
    { human: false },
    { reattach: true },
    { checkout: {} },
    { context: {} },
    { recipe: {} },
    { trustOrigin: "https://forge.test/repo" },
  ])
    expect(remoteRequest({ ...request, ...patch })).toBe(false);
});

test("saved host observations accept only bounded display facts and closed checks", () => {
  const result = { ok: true, facts };
  const preflight = {
    ssh: { state: "pass" },
    platform: { state: "not-checked" },
    artifact: { state: "fail", reason: "unreachable" },
    result,
    repositories: [{ repository: "/local/project", origin: { state: "pass" }, checkout: result }],
  };
  const observation = {
    checkedAt: 1700000000000,
    preflight,
    foreignSessions: 2,
    foreignWorktrees: 0,
  };
  const host = { host: "worker", codeFolder: "/remote/code", observation };
  expect(registeredHosts([host])).toBe(true);
  expect(
    registeredHosts([
      {
        ...host,
        observation: {
          checkedAt: 0,
          preflight: {
            ...preflight,
            sshRevision: 2,
            result: { ok: false, reason: "unreachable" },
          },
        },
      },
    ]),
  ).toBe(true);
  for (const invalid of [
    null,
    [],
    {},
    { ...observation, secret: "raw" },
    { ...observation, checkedAt: -1 },
    { ...observation, checkedAt: 1.5 },
    { ...observation, checkedAt: 8640000000000001 },
    { ...observation, foreignSessions: -1 },
    { ...observation, foreignWorktrees: "0" },
    { ...observation, preflight: null },
    { ...observation, preflight: { ...preflight, raw: "secret" } },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((sshRevision) => ({
      ...observation,
      preflight: { ...preflight, sshRevision },
    })),
    ...["ssh", "platform", "artifact"].map((key) => ({
      ...observation,
      preflight: { ...preflight, [key]: { state: "invalid" } },
    })),
    { ...observation, preflight: { ...preflight, result: { ok: false, reason: "raw secret" } } },
    {
      ...observation,
      preflight: { ...preflight, result: { ...result, inventory: { own: [], other: 0 } } },
    },
    ...[
      null,
      Array(1001).fill(preflight.repositories[0]),
      [null],
      [{ ...preflight.repositories[0], raw: "output" }],
      [{ ...preflight.repositories[0], repository: 1 }],
      [{ ...preflight.repositories[0], repository: "x".repeat(4097) }],
      [{ ...preflight.repositories[0], repository: "\n" }],
      [{ ...preflight.repositories[0], origin: null }],
      [{ ...preflight.repositories[0], checkout: null }],
    ].map((repositories) => ({ ...observation, preflight: { ...preflight, repositories } })),
  ])
    expect(registeredHosts([{ ...host, observation: invalid }])).toBe(false);
});

test("row selectors are closed and contain only bounded row identifiers", () => {
  for (const target of [
    { kind: "ssh" },
    { kind: "tool", tool: "codex" },
    { kind: "sign-in", tool: "gh" },
    { kind: "origin", repository: "/registered/repo" },
  ])
    expect(hostsAction({ action: "reload", host: "fixture", target })).toBe(true);
  for (const target of [
    { kind: "exec", command: "id" },
    { kind: "tool", tool: "../id" },
    { kind: "tool", tool: "codex", argv: [] },
    { kind: "origin", repository: "bad\0path" },
  ])
    expect(hostsAction({ action: "reload", host: "fixture", target })).toBe(false);
  expect(
    hostManagement({
      type: "manage",
      operation: "inspect",
      codeFolder: "~/code",
      readOnly: true,
      partial: true,
      target: { kind: "tool", tool: "codex" },
    }),
  ).toBe(true);
  expect(
    hostManagement({
      type: "manage",
      operation: "inspect",
      codeFolder: "~/code",
      readOnly: true,
      partial: true,
      target: { kind: "origin", repository: "/repo" },
    }),
  ).toBe(false);
  expect(
    hostManagement({
      type: "manage",
      operation: "inspect",
      codeFolder: "~/code",
      target: { kind: "folder" },
    }),
  ).toBe(false);
  expect(
    hostManagement({
      type: "manage",
      operation: "inspect",
      codeFolder: "~/code",
      readOnly: true,
      partial: true,
      target: { kind: "facts" },
    }),
  ).toBe(true);
});

test("add accepts only optional valid nicknames on its closed payload", () => {
  for (const nickname of [undefined, "", "🦖 dozer/gpu"])
    expect(hostsAction({ action: "add", host: "worker", codeFolder: "~/code", nickname })).toBe(
      true,
    );
  for (const nickname of [null, 5, "a\u2067b", " padded ", "x".repeat(41)])
    expect(hostsAction({ action: "add", host: "worker", codeFolder: "~/code", nickname })).toBe(
      false,
    );
  expect(
    hostsAction({ action: "test", host: "worker", codeFolder: "~/code", nickname: "Box" }),
  ).toBe(false);
  expect(
    hostsAction({
      action: "add",
      host: "worker",
      codeFolder: "~/code",
      nickname: "Box",
      command: "x",
    }),
  ).toBe(false);
});

test("agent detail fields and retained observations are bounded data; plugin actions accept only agy", () => {
  const details = {
    path: "/bin/agy",
    version: "1.4.12",
    capabilities: ["Hooks", "Resume"],
    plugin: "not-installed",
  };
  const result = {
    ok: true,
    facts: { ...facts, agents: [{ id: "agy", state: "ready", details }] },
  };
  expect(hostResult(result)).toBe(true);
  for (const invalid of [
    { ...details, path: "relative" },
    { ...details, version: "x\n" },
    { ...details, version: "x".repeat(129) },
    { ...details, capabilities: ["Execute"] },
    { ...details, plugin: "owned" },
    { ...details, extra: true },
  ])
    expect(
      hostResult({
        ...result,
        facts: { ...result.facts, agents: [{ id: "agy", state: "ready", details: invalid }] },
      }),
    ).toBe(false);
  expect(
    hostManagement({
      type: "manage",
      operation: "inspect",
      codeFolder: "/code",
      readOnly: true,
      agentDetails: true,
    }),
  ).toBe(true);
  expect(
    hostManagement({
      type: "manage",
      operation: "inspect",
      codeFolder: "/code",
      agentDetails: true,
    }),
  ).toBe(false);
  expect(
    hostsAction({ action: "recipe", host: "worker", tool: "agy", operation: "install-plugin" }),
  ).toBe(true);
  expect(
    hostsAction({ action: "recipe", host: "worker", tool: "codex", operation: "install-plugin" }),
  ).toBe(false);
  const observation = {
    checkedAt: 2,
    preflight: {
      ssh: { state: "pass" },
      platform: { state: "pass" },
      artifact: { state: "pass" },
      result: { ok: false, reason: "unreachable" },
      repositories: [],
    },
    lastAgents: { checkedAt: 1, result },
  };
  expect(registeredHosts([{ host: "worker", codeFolder: "/code", observation }])).toBe(true);
  for (const lastAgents of [
    { checkedAt: -1, result },
    { checkedAt: 1, result: { ok: false, reason: "unreachable" } },
    { checkedAt: 1, result, extra: 1 },
  ])
    expect(
      registeredHosts([
        { host: "worker", codeFolder: "/code", observation: { ...observation, lastAgents } },
      ]),
    ).toBe(false);
});

test.each(["preflight", "draft-preflight"])(
  "%s retains a closed selector and folder payload",
  (action) => {
    const request = { action, host: "worker", codeFolder: "~/code" };
    expect(hostsAction(request)).toBe(true);
    expect(hostsAction({ ...request, codeFolder: "relative" })).toBe(false);
    expect(hostsAction({ ...request, registered: false })).toBe(false);
    expect(hostsAction({ ...request, host: "-worker" })).toBe(false);
  },
);

test("host-key trust requests cannot carry answers or helper arguments", () => {
  expect(hostsAction({ action: "trust-host-key", host: "worker" })).toBe(true);
  expect(hostsAction({ action: "cancel-trust" })).toBe(true);
  for (const value of [
    { action: "trust-host-key", host: "worker", answer: "yes" },
    { action: "trust-host-key", host: "worker", prompt: "unknown host" },
    { action: "trust-host-key", host: "-options" },
    { action: "cancel-trust", host: "worker" },
  ])
    expect(hostsAction(value)).toBe(false);
});
