import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink, copyFile, link } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { validateConfig } from "../../../src/cli/config";
import { ConfigFiles } from "../../../src/main/config/files";
import { execute } from "../../../src/cli/execute";
import { interfaceThemes } from "../../../src/shared/interface-themes";
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "foom-config-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function put(root: string, name: string, value: string | Uint8Array) {
  const file = join(root, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, value);
  return file;
}
function wav(seconds: number) {
  const bytes = Buffer.alloc(44 + Math.round(seconds * 8000) * 2);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}
test("validates individual files, reports content failures and I/O exit codes", async () => {
  const root = await fixture();
  const file = await put(root, "input.json", '{"kind":"settings"}');
  expect(await validateConfig(file)).toEqual({ problems: [], code: 0 });
  await writeFile(file, Buffer.from([0xff]));
  expect(await validateConfig(file)).toMatchObject({
    code: 1,
    problems: [{ reason: "malformed-json" }],
  });
  await writeFile(file, '\uFEFF{"kind":"settings"}');
  expect(await validateConfig(file)).toMatchObject({
    code: 1,
    problems: [{ reason: "malformed-json" }],
  });
  await writeFile(file, "{");
  expect(await validateConfig(file)).toEqual({
    problems: [{ file: "input.json", path: "$", reason: "malformed-json" }],
    code: 1,
  });
  await writeFile(file, " ".repeat(65537));
  expect(await validateConfig(file)).toMatchObject({
    code: 1,
    problems: [{ reason: "too-large" }],
  });
  expect(await validateConfig(join(root, "missing"))).toMatchObject({
    code: 2,
    problems: [{ reason: "unreadable" }],
  });
});
test("walks only the config layout, checks kind placement and rejects unexpected files/directories", async () => {
  const root = await fixture();
  await put(root, "settings.json", '{"kind":"settings"}');
  await mkdir(join(root, "themes"));
  await mkdir(join(root, "terminal-themes"));
  await mkdir(join(root, "sounds"));
  await mkdir(join(root, "sounds", "done"));
  const theme = interfaceThemes["eclipse-dark"];
  await put(
    join(root, "themes"),
    "mine/theme.json",
    JSON.stringify({ kind: "theme", name: theme.name, base: theme.base, colors: theme.colors }),
  );
  await put(join(root, "sounds", "done"), "tone.wav", wav(0.1));
  expect(await validateConfig(root)).toEqual({ problems: [], code: 0 });
  await put(join(root, "terminal-themes"), "wrong/theme.json", '{"kind":"settings"}');
  expect(await validateConfig(root)).toMatchObject({
    code: 1,
    problems: [{ file: "terminal-themes/wrong/theme.json", path: "$.kind" }],
  });
  await put(join(root, "themes"), ".hidden", "{}");
  await mkdir(join(root, "themes", "nested.json"));
  await mkdir(join(root, "sounds", "unknown"));
  expect((await validateConfig(root)).problems).toHaveLength(4);
  await rm(join(root, "terminal-themes"), { recursive: true });
  await rm(join(root, "sounds"), { recursive: true });
  await put(root, "unknown", "secret");
  expect((await validateConfig(root)).problems.some((problem) => problem.file === "unknown")).toBe(
    true,
  );
});
test("validates terminal palette selection colors offline", async () => {
  const root = await fixture();
  const name = "terminal-themes/custom/theme.json";
  const palette = {
    kind: "terminal-theme",
    name: "Custom",
    background: "#111111",
    foreground: "#eeeeee",
    cursor: "#ffffff",
    ansi: Array.from({ length: 16 }, () => "#444444"),
  };
  await put(root, name, JSON.stringify({ ...palette, selection: "#345678" }));
  expect(await validateConfig(root)).toEqual({ code: 0, problems: [] });
  await put(root, name, JSON.stringify({ ...palette, selection: "#34567880" }));
  expect(await validateConfig(root)).toEqual({
    code: 1,
    problems: [{ file: name, path: "$.selection", reason: "not-a-color" }],
  });
  await put(root, name, JSON.stringify({ ...palette, selectionBackground: "#345678" }));
  expect(await validateConfig(root)).toEqual({
    code: 1,
    problems: [{ file: name, path: "$", reason: "unknown-key" }],
  });
});
test("validates the config root while Foom holds a Settings lock", async () => {
  const root = await fixture();
  await put(root, "settings.json", '{"kind":"settings"}');
  const files = new ConfigFiles({ root });
  await files.withSettingsLock(async () => {
    const temporary = ".foom-12345678-1234-4321-abcd-123456789abc.tmp";
    await put(root, temporary, "incomplete");
    await put(root, ".foom-settings.lock.recovery.recovery", "internal");
    expect(await validateConfig(root)).toEqual({ problems: [], code: 0 });

    // A lookalike user file remains outside the config layout.
    await put(root, ".foom-settings.lock.backup", "{}");
    expect(await validateConfig(root)).toMatchObject({
      code: 1,
      problems: [{ file: ".foom-settings.lock.backup", reason: "unsafe-file" }],
    });
  });
});
test("rejects directories and symlinks at reserved transient paths", async () => {
  const root = await fixture();
  const outside = await fixture();
  await mkdir(join(root, ".foom-settings.lock"));
  const temporary = ".foom-12345678-1234-4321-abcd-123456789abc.tmp";
  const target = await put(outside, "ordinary", "regular file");
  await symlink(target, join(root, temporary));
  const result = await validateConfig(root);
  expect(result.code).toBe(1);
  expect(result.problems).toHaveLength(2);
  expect(result.problems).toEqual(
    expect.arrayContaining([
      { file: ".foom-settings.lock", path: "$", reason: "unsafe-file" },
      { file: temporary, path: "$", reason: "unsafe-file" },
    ]),
  );
});
test("caps folder counts including unexpected entries", async () => {
  const root = await fixture();
  const themes = join(root, "themes");
  await mkdir(themes);
  await Promise.all(Array.from({ length: 51 }, (_, index) => mkdir(join(themes, String(index)))));
  expect((await validateConfig(themes)).problems).toContainEqual({
    file: "themes",
    path: "$",
    reason: "too-many-themes",
  });
  const done = join(root, "done");
  await mkdir(done);
  await Promise.all(
    Array.from({ length: 101 }, (_, index) => put(done, `${String(index)}.wav`, wav(0.1))),
  );
  expect((await validateConfig(done)).problems).toContainEqual({
    file: "",
    path: "$",
    reason: "too-many-files",
  });
});
test("rejects symlink files and redirected folders without reading their target", async () => {
  const root = await fixture();
  const outside = await fixture();
  const target = await put(outside, "secret.json", "SECRET");
  await symlink(target, join(root, "settings.json"));
  await symlink(outside, join(root, "themes"), process.platform === "win32" ? "junction" : "dir");
  const result = await validateConfig(root);
  expect(result).toMatchObject({ code: 1 });
  expect(result.problems.map((p) => p.reason)).toEqual(["unsafe-file", "unsafe-file"]);
  expect(await validateConfig(join(root, "settings.json"))).toMatchObject({
    code: 1,
    problems: [{ reason: "unsafe-file" }],
  });
});
test("validates sound filenames, headers, size and shared duration boundaries offline", async () => {
  const root = await fixture();
  for (const kind of ["working", "done", "needs-you", "refusal"]) {
    const directory = join(root, kind);
    await mkdir(directory);
    const file = await put(directory, "tone.wav", wav(kind === "working" ? 1 : 0.1));
    expect(await validateConfig(file)).toEqual({ problems: [], code: 0 });
    await writeFile(file, wav(kind === "working" ? 0.5 : 2));
    expect(await validateConfig(file)).toMatchObject({
      code: 1,
      problems: [{ reason: "invalid-value" }],
    });
  }
  const directory = join(root, "done");
  for (const [name, bytes] of [
    ["bad.wav", Buffer.from("bad")],
    ["header.wav", Buffer.from("RIFF0000WAVE")],
    ["too-big.wav", Buffer.alloc(2 * 1024 * 1024 + 1)],
    [".hidden.wav", wav(0.1)],
  ] as const) {
    const file = await put(directory, name, bytes);
    expect((await validateConfig(file)).code).toBe(1);
  }
  await copyFile("src/sounds/done/typewriter-bell.ogg", join(directory, "real.ogg"));
  expect(await validateConfig(join(directory, "real.ogg"))).toEqual({ problems: [], code: 0 });
});
test("validates theme sound references in the manifest's own folder", async () => {
  const root = await fixture();
  const folder = join(root, "themes", "quiet");
  await put(
    folder,
    "theme.json",
    JSON.stringify({
      ...interfaceThemes["eclipse-dark"],
      version: 2,
      sounds: {
        working: { source: "builtin", file: "seagate-read-write.ogg" },
        done: { source: "user", file: "bell.wav" },
        refusal: { source: "user", file: "tap.wav" },
      },
    }),
  );
  await put(root, "bell.wav", wav(0.2));
  const otherCase = await put(folder, "Bell.wav", wav(0.2));
  const tap = await put(folder, "tap.wav", wav(0.5));
  expect(await validateConfig(folder)).toMatchObject({
    code: 1,
    problems: [
      { path: "$.sounds.done", reason: "unreadable" },
      { path: "$.sounds.refusal", reason: "invalid-value" },
    ],
  });
  await rm(otherCase);
  await put(folder, "bell.wav", wav(0.4));
  await writeFile(tap, wav(0.1));
  expect(await validateConfig(folder)).toEqual({ code: 0, problems: [] });
});
test("execute bypasses inherited credentials, pairing and profile discovery and preserves JSON/text parity", async () => {
  const root = await fixture();
  const file = await put(root, "input.json", '{"kind":"settings","agentBypassAcknowledged":{}}');
  const out = vi.fn<(text: string) => void>();
  const error = vi.fn();
  const io = {
    out,
    error,
    input: (async function* () {
      yield await Promise.resolve("");
    })(),
  };
  const env = {
    FOOM_CONTROL_URL: "bad",
    FOOM_CONTROL_TOKEN: "secret",
    FOOM_CONTROL_INSTANCE: "bad",
    HOME: join(root, "missing"),
  };
  expect(await execute(["config", "validate", file, "--json"], "1", io, env, "/foom")).toBe(1);
  expect(out).toHaveBeenLastCalledWith(
    '{"problems":[{"file":"input.json","path":"$.agentBypassAcknowledged","reason":"unknown-key"}],"agents":[]}\n',
  );
  expect(await execute(["config", "validate", file], "1", io, env, "/foom")).toBe(1);
  expect(out).toHaveBeenLastCalledWith('"input.json": $.agentBypassAcknowledged: unknown-key\n');
  expect(error).not.toHaveBeenCalled();
  for (const args of [
    ["config"],
    ["config", "other", file],
    ["config", "validate"],
    ["config", "validate", ""],
    ["config", "validate", "--bad"],
    ["config", "validate", "bad\0path"],
    ["config", "validate", file, "extra"],
  ])
    expect(await execute(args, "1", io, env, "/foom")).toBe(2);
  await writeFile(file, '{"kind":"settings"}');
  expect(await execute(["config", "validate", file, "--json"], "1", io, env, "/foom")).toBe(0);
  expect(out).toHaveBeenLastCalledWith('{"problems":[],"agents":[]}\n');
  expect(await execute(["config", "validate", join(root, "absent")], "1", io, env, "/foom")).toBe(
    2,
  );
});

test("a folder Foom set up validates, including its docs, schemas, .gitkeep and a user's own .git", async () => {
  const root = await fixture();
  const { ConfigService } = await import("../../../src/main/config/service");
  const { configPart } = await import("../../../src/main/config/approval");
  const { DEFAULT_SETTINGS } = await import("../../../src/main/setup/settings");
  const folder = join(root, "config");
  const service = new ConfigService({
    root: folder,
    defaults: configPart(DEFAULT_SETTINGS),
    apply: () => {},
    baseline: { get: () => null, set: () => Promise.resolve() },
    themeBaseline: { get: () => null, set: () => Promise.resolve() },
    watch: () => ({ close: () => {} }),
  });
  await service.initialize({ terminalFontSize: 16 });
  await service.dispose();
  await mkdir(join(folder, ".git"));
  await put(folder, ".git/HEAD", "ref: refs/heads/main\n");
  expect(await validateConfig(folder)).toEqual({ problems: [], code: 0 });
  expect(await validateConfig(join(folder, "sounds"))).toEqual({ problems: [], code: 0 });
  // Unknown entries are still refused.
  await put(folder, "notes.txt", "x");
  expect((await validateConfig(folder)).problems).toEqual([
    { file: "notes.txt", path: "$", reason: "unsafe-file" },
  ]);
});

test("theme warnings print with fixed severity and exit successfully", async () => {
  const root = await fixture();
  const base = interfaceThemes["eclipse-dark"];
  const file = await put(
    root,
    "personal/theme.json",
    JSON.stringify({ ...base, version: 2, colors: { ...base.colors, ink: "#ffb23e" } }),
  );
  const result = await validateConfig(dirname(file));
  expect(result.code).toBe(0);
  expect(result.problems).toContainEqual({
    file: "personal/theme.json",
    path: "$.colors.ink",
    reason: "reserved-color",
    severity: "warning",
  });
  const out = vi.fn<(text: string) => void>();
  const io = {
    out,
    error: vi.fn(),
    input: (async function* () {
      yield await Promise.resolve("");
    })(),
  };
  expect(await execute(["config", "validate", dirname(file)], "1", io, {}, "/foom")).toBe(0);
  expect(out).toHaveBeenCalledWith(
    '"personal/theme.json": $.colors.ink: warning: reserved-color\n',
  );
});

test("offline validation accepts literal defaults and reports fixed per-line reserved errors", async () => {
  const root = await fixture();
  const file = await put(
    root,
    "settings.json",
    JSON.stringify({
      kind: "settings",
      agentArguments: { claude: [], codex: ["--ask-for-approval", "never"], agy: [] },
    }),
  );
  expect(await validateConfig(file)).toEqual({ code: 0, problems: [] });
  await writeFile(
    file,
    JSON.stringify({
      kind: "settings",
      agentArguments: {
        claude: [],
        codex: ["--model", "not echoed", "-c", "notify=not echoed either"],
        agy: [],
      },
    }),
  );
  const result = await validateConfig(file);
  expect(result).toEqual({
    code: 1,
    problems: [
      {
        file: "settings.json",
        path: "$.agentArguments",
        reason: "invalid-value",
        detail: "Codex, line 3: These arguments are reserved for Foom session actions.",
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("not echoed");
  const out = vi.fn<(text: string) => void>();
  await execute(
    ["config", "validate", file],
    "1",
    { out, error: vi.fn(), input: (async function* () {})() },
    {},
    "/foom",
  );
  expect(out).toHaveBeenLastCalledWith(expect.stringContaining("Codex, line 3:"));
});

test("validates agent manifests offline and reports malformed or mismatched plugin files", async () => {
  const { default: manifest } = await import("../../fixtures/agent-plugin.json");
  const folder = await mkdtemp(join(tmpdir(), "foom-plugin-validation-"));
  roots.push(folder);
  const agents = join(folder, "agents");
  await mkdir(agents);
  const file = join(agents, `${manifest.id}.json`);
  await writeFile(file, JSON.stringify(manifest));
  expect(await validateConfig(folder)).toMatchObject({
    problems: [],
    code: 0,
    agents: [{ id: manifest.id }],
  });
  expect(await validateConfig(agents)).toMatchObject({
    problems: [],
    code: 0,
    agents: [{ id: manifest.id }],
  });
  await writeFile(file, JSON.stringify({ ...manifest, capabilities: ["codex-hooks"] }));
  expect(await validateConfig(agents)).toMatchObject({
    code: 1,
    problems: [{ path: "$", reason: "invalid-value", detail: "unknown-key" }],
  });
  await writeFile(file, JSON.stringify({ ...manifest, id: "mismatch" }));
  expect(await validateConfig(agents)).toMatchObject({
    code: 1,
    problems: [{ reason: "invalid-value" }],
  });
});

test("a theme-named agent validates from both the config root and its catalog", async () => {
  const { default: manifest } = await import("../../fixtures/agent-plugin.json");
  const root = await fixture();
  await put(root, "agents/theme.json", JSON.stringify({ ...manifest, id: "theme" }));
  for (const directory of [root, join(root, "agents")]) {
    expect(await validateConfig(directory)).toMatchObject({
      code: 0,
      problems: [],
      agents: [{ id: "theme" }],
    });
  }
});

test("validates v2 agents offline and reports parser reasons without probing", async () => {
  const root = await fixture();
  const agents = join(root, "agents");
  await mkdir(agents);
  const draft = await import("../../fixtures/agent-plugins-v2/claude.json");
  const file = join(agents, "offline-agent.json");
  await writeFile(file, JSON.stringify({ ...draft.default, id: "offline-agent" }));
  expect(await validateConfig(agents)).toMatchObject({
    problems: [],
    code: 0,
    agents: [{ id: "offline-agent" }],
  });
  await writeFile(
    file,
    JSON.stringify({
      ...draft.default,
      id: "offline-agent",
      launch: { ...draft.default.launch, order: Array(9).fill("resume") },
    }),
  );
  const invalid = await validateConfig(agents);
  expect(invalid.code).toBe(1);
  expect(invalid.problems).toEqual([
    {
      file: "offline-agent.json",
      path: "$.launch.order",
      reason: "invalid-value",
      detail: "duplicate-id",
    },
  ]);
  await writeFile(file, JSON.stringify({ ...draft.default, id: "different-id" }));
  expect((await validateConfig(agents)).problems[0]?.reason).toBe("invalid-value");
});

test("CLI emits sanitized capabilities and non-failing warnings in text and JSON", async () => {
  const root = await fixture();
  const { default: base } = await import("../../fixtures/agent-plugin-v2.json");
  const file = await put(
    root,
    `${base.id}.json`,
    JSON.stringify({
      ...base,
      attention: { minimumEngineVersion: 1, rules: [] },
      conversation: { resumePin: "first-event", restoreControl: false },
    }),
  );
  const out = vi.fn<(text: string) => void>();
  const io = { out, error: vi.fn(), input: (async function* () {})() };
  expect(await execute(["config", "validate", file, "--json"], "1", io, {}, "/foom")).toBe(0);
  expect(JSON.parse(out.mock.calls[0]?.[0] ?? "")).toMatchObject({
    problems: [],
    agents: [
      {
        id: base.id,
        attention: { rules: 0 },
        resume: "paste only",
        warnings: [
          "No attention signal",
          "Resume declared with no ID source; paste a conversation ID",
        ],
      },
    ],
  });
  out.mockClear();
  expect(await execute(["config", "validate", file], "1", io, {}, "/foom")).toBe(0);
  expect(out).toHaveBeenCalledWith(expect.stringContaining("Attention: none"));
  expect(out).toHaveBeenCalledWith(expect.stringContaining("Warning: No attention signal"));
  expect(JSON.stringify(out.mock.calls)).not.toContain("FIXTURE_BYPASS");
});

test("offline config validation reports each launch environment entry diagnostic", async () => {
  const { default: manifest } = await import("../../fixtures/agent-plugin-v2.json");
  const root = await fixture();
  for (const [entry, path, reason] of [
    [
      { name: "NODE_OPTIONS", value: "private" },
      "$.launch.environment[0].name",
      "reserved-environment",
    ],
    [
      { name: "AGENT_CONFIG", value: "$HOME" },
      "$.launch.environment[0].value",
      "environment-reference",
    ],
    [
      { name: "AGENT_CONFIG", value: "{file:missing}" },
      "$.launch.environment[0].value",
      "dangling-reference",
    ],
  ] as const) {
    const file = await put(
      root,
      "agent.json",
      JSON.stringify({ ...manifest, launch: { ...manifest.launch, environment: [entry] } }),
    );
    expect(await validateConfig(file)).toMatchObject({
      code: 1,
      problems: [{ file: "agent.json", path, reason: "invalid-value", detail: reason }],
    });
  }
});

test("offline theme validation reports new bounded fields and fixed gradient errors", async () => {
  const root = await fixture();
  const base = interfaceThemes["eclipse-dark"];
  const value = {
    ...base,
    version: 2,
    type: { family: "system", scale: 1.1 },
    areas: {
      sidebar: {
        bg: "#000000",
        gradient: {
          angle: 45,
          stops: [
            ["#000000", 0],
            ["#020202", 100],
          ],
        },
      },
    },
  };
  const file = await put(root, "gradient/theme.json", JSON.stringify(value));
  expect(await validateConfig(dirname(file))).toEqual({ problems: [], code: 0 });
  const out = vi.fn<(text: string) => void>();
  const io = {
    out,
    error: vi.fn(),
    input: (async function* () {
      yield await Promise.resolve("");
    })(),
  };
  await writeFile(file, JSON.stringify({ ...value, type: { family: "url(private)" } }));
  expect(await execute(["config", "validate", dirname(file)], "1", io, {}, "/foom")).toBe(1);
  expect(out).toHaveBeenCalledWith('"gradient/theme.json": $.type.family: invalid-value\n');
  out.mockClear();
  await writeFile(file, JSON.stringify({ ...value, areas: { tiles: value.areas.sidebar } }));
  expect(await execute(["config", "validate", dirname(file)], "1", io, {}, "/foom")).toBe(1);
  expect(out).toHaveBeenCalledWith(
    '"gradient/theme.json": $.areas.tiles.gradient: gradient-not-allowed\n',
  );
});

test("offline bitmap checks report folder-relative files and count artwork in the folder limit", async () => {
  const root = await fixture();
  const themes = join(root, "themes", "gallery");
  await mkdir(themes, { recursive: true });
  const manifest = (blend: string) =>
    JSON.stringify({
      ...interfaceThemes["eclipse-dark"],
      version: 2,
      images: {
        empty: { blend: "multiply", files: ["private.png", { file: "other.png", blend }] },
      },
    });
  const file = await put(themes, "theme.json", manifest("screen"));
  await put(themes, "other.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(await validateConfig(file)).toMatchObject({
    code: 1,
    problems: [{ reason: "theme-folder-required" }],
  });
  expect(await validateConfig(themes)).toEqual({
    code: 1,
    problems: [
      {
        file: "gallery/private.png",
        path: "$.images.empty",
        reason: "image-unavailable",
        severity: "error",
      },
    ],
  });
  await put(themes, "private.png", "GIF89a");
  expect(await validateConfig(themes)).toMatchObject({
    code: 1,
    problems: [{ file: "gallery/private.png", path: "$.images.empty", reason: "image-format" }],
  });
  await put(themes, "private.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(await validateConfig(themes)).toEqual({ code: 0, problems: [] });
  await writeFile(file, manifest("overlay"));
  expect(await validateConfig(themes)).toMatchObject({
    code: 1,
    problems: [
      { file: "gallery/theme.json", path: "$.images.empty.files.blend", reason: "invalid-value" },
    ],
  });
  await writeFile(file, manifest("screen"));
  for (let i = 0; i < 48; i++) await put(themes, `unused-${String(i)}.jpeg`, "");
  expect((await validateConfig(themes)).problems).toContainEqual({
    file: "gallery",
    path: "$",
    reason: "too-many-files",
  });
});

test("flat files inside a theme catalog and standalone themes use the same refusal", async () => {
  const root = await fixture();
  const theme = { ...interfaceThemes["eclipse-dark"], kind: "theme" };
  for (const name of ["flat.json", "terminal-themes/flat.json"]) {
    const file = await put(root, name, JSON.stringify(theme));
    expect(await validateConfig(file)).toMatchObject({
      code: 1,
      problems: [
        {
          reason: "theme-folder-required",
          detail: "Theme must be a folder containing theme.json.",
        },
      ],
    });
  }
});

test("the validator refuses a nested theme directory and requires a direct manifest", async () => {
  const root = await fixture();
  const theme = join(root, "themes", "main");
  await mkdir(theme, { recursive: true });
  expect(await validateConfig(theme)).toMatchObject({
    code: 1,
    problems: [{ file: "main/theme.json", reason: "missing-key" }],
  });
  await put(
    theme,
    "theme.json",
    JSON.stringify({ ...interfaceThemes["eclipse-dark"], version: 2 }),
  );
  await mkdir(join(theme, "nested"));
  expect(await validateConfig(theme)).toMatchObject({
    code: 1,
    problems: [{ file: "main/nested", reason: "unsafe-file" }],
  });
});

test("a flat theme.json in either catalog is refused when validating the config root", async () => {
  const root = await fixture();
  const text = JSON.stringify({ ...interfaceThemes["eclipse-dark"], version: 2 });
  for (const catalog of ["themes", "terminal-themes"]) {
    await put(root, `${catalog}/theme.json`, text);
    const expected = {
      code: 1,
      problems: [{ file: `${catalog}/theme.json`, reason: "theme-folder-required" }],
    };
    expect(await validateConfig(root)).toMatchObject(expected);
    await rm(join(root, catalog), { recursive: true });
  }
});

test.each([
  ["themes", { ...interfaceThemes["eclipse-dark"], version: 2 }],
  [
    "terminal-themes",
    {
      kind: "terminal-theme",
      name: "Standalone terminal",
      background: "#000000",
      foreground: "#ffffff",
      cursor: "#ffffff",
      ansi: Array.from({ length: 16 }, () => "#808080"),
    },
  ],
])(
  "offline validation accepts a standalone theme and a catalog both named %s",
  async (name, theme) => {
    const root = await fixture();
    const text = JSON.stringify(theme);
    await put(root, `export/${name}/theme.json`, text);
    await put(root, `${name}/example/theme.json`, text);
    expect(await validateConfig(join(root, name))).toEqual({ problems: [], code: 0 });
    expect(await validateConfig(join(root, "export", name))).toEqual({ problems: [], code: 0 });
  },
);

test("offline terminal themes refuse sound siblings both standalone and in the catalog", async () => {
  const root = await fixture();
  const theme = JSON.stringify({
    kind: "terminal-theme",
    name: "Example",
    background: "#000000",
    foreground: "#ffffff",
    cursor: "#ffffff",
    ansi: Array.from({ length: 16 }, () => "#808080"),
  });
  for (const name of ["export/example", "terminal-themes/example"]) {
    await put(root, `${name}/theme.json`, theme);
    const folder = join(root, name);
    expect(await validateConfig(folder)).toEqual({ problems: [], code: 0 });
    await put(folder, "bell.wav", wav(0.2));
    expect(await validateConfig(folder)).toEqual({
      code: 1,
      problems: [{ file: "example/bell.wav", path: "$", reason: "unsafe-file" }],
    });
  }
  expect(await validateConfig(join(root, "terminal-themes"))).toEqual({
    code: 1,
    problems: [{ file: "terminal-themes/example/bell.wav", path: "$", reason: "unsafe-file" }],
  });
});

test.each(["night.json", ".night"])(
  "a standalone theme folder refuses the reserved name %s",
  async (name) => {
    const root = await fixture();
    const text = JSON.stringify({ ...interfaceThemes["eclipse-dark"], version: 2 });
    await put(root, `${name}/theme.json`, text);
    await put(root, `themes/${name}/theme.json`, text);
    const expected = {
      code: 1,
      problems: [{ file: name, path: "$", reason: "unsafe-file" }],
    };
    expect(await validateConfig(join(root, name))).toEqual(expected);
    expect(await validateConfig(join(root, "themes", name))).toEqual(expected);
  },
);

test("offline theme validation refuses hard links even when the manifest does not reference them", async () => {
  const root = await fixture();
  const theme = join(root, "gallery");
  await put(
    theme,
    "theme.json",
    JSON.stringify({ ...interfaceThemes["eclipse-dark"], version: 2 }),
  );
  const outside = await put(root, "outside.png", "");
  await link(outside, join(theme, "unused.png"));
  expect(await validateConfig(theme)).toEqual({
    code: 1,
    problems: [{ file: "gallery/unused.png", path: "$", reason: "unsafe-file" }],
  });
});
