import type * as Fs from "node:fs/promises";
import { legacyBypassIdentities } from "../../../../src/main/agents/providers/bundled";
import { interfaceThemes } from "../../../../src/shared/interface-themes";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  parseSettingsPatch,
  SettingsStore,
} from "../../../../src/main/setup/settings";
import type { ConfigWriter } from "../../../../src/main/setup/settings";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return { ...actual, link: vi.fn(actual.link), writeFile: vi.fn(actual.writeFile) };
});

const dirs: string[] = [];
async function directory(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "foom-settings-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test.each([1, 2])("startup repairs preserve sparse version %s settings", async (version) => {
  const dir = await directory();
  const file = path.join(dir, "settings.json");
  const settings = { setupComplete: true, agentBypassAcknowledged: { claude: true } };
  await writeFile(
    file,
    JSON.stringify({
      version,
      settings: { ...settings, inferenceTimeoutMs: 5000, autoRemoveMergedWorktrees: [] },
    }),
  );
  const store = await SettingsStore.open(dir);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    version,
    remoteProfile: store.profileTag(),
    settings: {
      ...settings,
      autoRemoveMergedWorktrees: false,
      agentBypassIdentities: { claude: legacyBypassIdentities["claude"] },
    },
  });
});

test("assigning a profile tag preserves omitted fields and an explicit default scale", async () => {
  const dir = await directory();
  const file = path.join(dir, "settings.json");
  const settings = { interfaceScale: 100 };
  await writeFile(file, JSON.stringify({ version: 1, settings }));
  const store = await SettingsStore.open(dir);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    version: 1,
    remoteProfile: store.profileTag(),
    settings,
  });
  expect((await SettingsStore.open(dir)).legacyConfig()).toEqual(settings);
});

test("baseline updates leave sparse v1 settings intact until config attaches", async () => {
  const dir = await directory();
  const file = path.join(dir, "settings.json");
  const original = JSON.stringify({
    version: 1,
    remoteProfile: "a".repeat(32),
    settings: { hooks: false },
  });
  await writeFile(file, original);
  const store = await SettingsStore.open(dir);
  const text = '{"kind":"settings","hooks":false}';
  await store.setConfigBaseline("b".repeat(64), text);
  await store.setThemeDigest("themes/example", "c".repeat(64));
  expect(await readFile(file, "utf8")).toBe(original);
  await store.attachConfig(async () => {}, { hooks: false }, store.configDigest());
  const reopened = await SettingsStore.open(dir);
  expect(reopened.configText()).toBe(text);
  expect(reopened.themeDigest("themes/example")).toBe("c".repeat(64));
});

test.each([1, 2])("profile version %s drops the retired source directory once", async (version) => {
  const root = await directory();
  const codeFolder = await directory();
  const file = path.join(root, "settings.json");
  await writeFile(
    file,
    JSON.stringify({
      version,
      settings: { codeFolder, setupComplete: true, sourceDirectory: { invalid: true } },
    }),
  );
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const saved = (await SettingsStore.open(root)).get();
    expect(saved).toMatchObject({ codeFolder, setupComplete: true });
    expect(saved).not.toHaveProperty("sourceDirectory");
    expect(await readFile(file, "utf8")).not.toContain("sourceDirectory");
    expect((await SettingsStore.open(root)).get().codeFolder).toBe(codeFolder);
    expect(log).toHaveBeenCalledExactlyOnceWith("Removed the retired sourceDirectory setting.");
    expect(() => parseSettingsPatch({ sourceDirectory: null })).toThrow("Invalid settings");
  } finally {
    log.mockRestore();
  }
});

test.each([
  [{}, { terminalCursorStyle: "block", terminalCursorBlink: true }],
  [
    { terminalCursorStyle: "beam", terminalCursorBlink: false },
    { terminalCursorStyle: "block", terminalCursorBlink: false },
  ],
  [
    { terminalCursorStyle: "underline", terminalCursorBlink: 0 },
    { terminalCursorStyle: "underline", terminalCursorBlink: true },
  ],
])(
  "loads cursor preferences independently from a stored profile (%j)",
  async (stored, expected) => {
    const root = await directory();
    await writeFile(
      path.join(root, "settings.json"),
      JSON.stringify({
        version: 2,
        settings: { setupComplete: true, ...stored },
      }),
    );
    const store = await SettingsStore.open(root);
    expect(store.get()).toMatchObject({ setupComplete: true, ...expected });
    await store.update({ terminalCursorStyle: "bar", terminalCursorBlink: false });
    expect((await SettingsStore.open(root)).get()).toMatchObject({
      setupComplete: true,
      terminalCursorStyle: "bar",
      terminalCursorBlink: false,
    });
  },
);

test("validates cursor preferences in main Settings patches", () => {
  for (const terminalCursorStyle of ["block", "bar", "underline"])
    expect(parseSettingsPatch({ terminalCursorStyle, terminalCursorBlink: false })).toEqual({
      terminalCursorStyle,
      terminalCursorBlink: false,
    });
  expect(() => parseSettingsPatch({ terminalCursorStyle: "beam" })).toThrow("Invalid settings");
  expect(() => parseSettingsPatch({ terminalCursorBlink: "false" })).toThrow("Invalid settings");
});

test("a profile write can be superseded after its temporary file is staged", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  const before = store.get();
  const file = path.join(root, "settings.json");
  const oldContents = await readFile(file, "utf8");
  const write = (await vi.importActual<typeof Fs>("node:fs/promises")).writeFile;
  const patch = { registeredHosts: [{ host: "worker", codeFolder: "/code" }] };
  Object.defineProperty(patch, "registeredHosts", { enumerable: false });
  let current = true;
  vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
    await write(...args);
    current = false;
  });
  await expect(store.update(patch, () => current)).resolves.toEqual(before);
  expect(await readFile(file, "utf8")).toBe(oldContents);
  expect(await readdir(root)).toEqual(["settings.json"]);
  await store.update(patch, () => true);
  expect((await SettingsStore.open(root)).get().registeredHosts).toEqual(patch.registeredHosts);
});

test("a scan cancelled after staging its folder leaves the profile untouched", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  const write = (await vi.importActual<typeof Fs>("node:fs/promises")).writeFile;
  const controller = new AbortController();
  vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
    await write(...args);
    controller.abort();
  });
  await store.update({ codeFolder: root }, () => !controller.signal.aborted);
  expect(store.get().codeFolder).toBeNull();
  expect((await SettingsStore.open(root)).get().codeFolder).toBeNull();
});

test("sound edits in a profile without config apply to the latest queued settings", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  await Promise.all([
    store.editSound((sound) => ({ ...sound, volume: 0.75 })),
    store.editSound((sound) => ({ ...sound, alertVolume: 0.2 })),
  ]);
  expect((await SettingsStore.open(root)).get().sound).toMatchObject({
    volume: 0.75,
    alertVolume: 0.2,
  });
});

test("agent toggles in a profile without config preserve other queued agent edits", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  await Promise.all([store.editAgent("claude", true), store.editAgent("codex", false)]);
  expect((await SettingsStore.open(root)).get().agents).toEqual({ claude: true, codex: false });
});

test("an attached config writer receives one provider's choice", async () => {
  const store = await SettingsStore.open(await directory());
  const writer = vi.fn<ConfigWriter>().mockResolvedValue(undefined);
  await store.attachConfig(writer, { agents: { claude: true, codex: true } }, null);
  await store.editAgent("codex", false);
  expect(writer).toHaveBeenCalledExactlyOnceWith({
    agentEnablement: { id: "codex", enabled: false },
  });
});

test("guarded writes reject mixed patches before applying any settings", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  const patch = {
    registeredHosts: [{ host: "worker", codeFolder: "/code" }],
    setupComplete: true,
  };
  const guard = vi.fn(() => false);
  // @ts-expect-error Mixed patches cannot use a commit guard.
  const rejected = store.update(patch, guard);
  await expect(rejected).rejects.toThrow(
    "A commit guard requires a registeredHosts-only, agentPermissions-only or codeFolder-only patch",
  );
  expect(guard).not.toHaveBeenCalled();
  expect((await SettingsStore.open(root)).get()).toEqual(DEFAULT_SETTINGS);
  await store.update(patch);
  expect((await SettingsStore.open(root)).get()).toMatchObject(patch);
});

test.each(["guarded", "unguarded"] as const)(
  "%s writes own a deep copy of registered hosts",
  async (mode) => {
    const root = await directory();
    const store = await SettingsStore.open(root);
    const preflight = {
      ssh: { state: "pass" as const },
      sshRevision: 1,
      platform: { state: "not-checked" as const },
      artifact: { state: "fail" as const, reason: "artifact-unavailable" as const },
      result: { ok: false as const, reason: "artifact-unavailable" as const },
      repositories: [],
    };
    const host = { host: "worker", codeFolder: "/code", observation: { checkedAt: 1, preflight } };
    const patch = { registeredHosts: [host] };
    const expected = structuredClone(patch.registeredHosts);

    if (mode === "guarded") await store.update(patch, () => true);
    else await store.update(patch);
    patch.registeredHosts.pop();
    host.codeFolder = "/changed";
    preflight.sshRevision = 2;
    expect(store.get().registeredHosts).toEqual(expected);

    // Another profile write must not pick up the caller's mutations.
    await store.update({ setupComplete: true });
    expect((await SettingsStore.open(root)).get().registeredHosts).toEqual(expected);
  },
);

test.each(["update", "attachConfig", "setConfig"] as const)(
  "%s takes ownership of nested settings before returning",
  async (method) => {
    const root = await directory();
    const store = await SettingsStore.open(root);
    const sound = structuredClone(DEFAULT_SETTINGS.sound);
    sound.volume = 0.7;
    const expected = structuredClone(sound);
    const values = { sound };
    const pending =
      method === "attachConfig"
        ? store.attachConfig(async () => {}, values, null)
        : store[method](values);
    sound.choices.done.file = "changed.ogg";
    await pending;
    sound.volume = 0.2;
    expect(store.get().sound).toEqual(expected);

    await store.update({ setupComplete: true });
    const reopened = await SettingsStore.open(root);
    // Only an explicit profile edit should save sound alongside setupComplete.
    expect(reopened.get().sound).toEqual(method === "update" ? expected : DEFAULT_SETTINGS.sound);
  },
);

test("settings snapshots and legacy arguments cannot be changed through returned values", async () => {
  const root = await directory();
  let store = await SettingsStore.open(root);
  const written = await store.update({
    sound: DEFAULT_SETTINGS.sound,
    agentArguments: { codex: ["--oss"] },
  });
  const expected = structuredClone(written);
  expect(Reflect.set(written.sound.choices.done, "file", "changed.ogg")).toBe(false);
  expect(Reflect.set(written.agentArguments, "codex", [])).toBe(false);
  expect(store.get()).toEqual(expected);

  store = await SettingsStore.open(root);
  const current = store.get();
  const legacy = store.legacyConfig();
  expect(legacy).toMatchObject({ sound: expected.sound, agentArguments: { codex: ["--oss"] } });
  if (!legacy?.agentArguments?.["codex"]) throw new Error("Missing legacy Codex arguments");
  expect(Reflect.set(current, "setupComplete", true)).toBe(false);
  expect(Reflect.set(current.sound.choices.done, "file", "changed.ogg")).toBe(false);
  expect(Reflect.set(legacy, "agentArguments", {})).toBe(false);
  expect(Reflect.set(legacy.agentArguments, "codex", [])).toBe(false);
  expect(Reflect.set(legacy.agentArguments["codex"], "0", "--changed")).toBe(false);
  expect(store.get()).toEqual(expected);

  await store.update({ checkForUpdates: false });
  expect((await SettingsStore.open(root)).get()).toEqual({ ...expected, checkForUpdates: false });
});

test.each(["hidden host property", "mutating getter"] as const)(
  "guarded writes reject a %s before invoking the config writer",
  async (shape) => {
    const root = await directory();
    const store = await SettingsStore.open(root);
    const writer = vi.fn(() => Promise.resolve());
    await store.attachConfig(writer, { hooks: true }, null);
    const before = await readFile(path.join(root, "settings.json"), "utf8");
    const patch = { registeredHosts: [] };
    const getter = vi.fn(() => {
      Object.assign(patch, { hooks: false });
      return [];
    });
    if (shape === "hidden host property") {
      Object.defineProperty(patch, "registeredHosts", { enumerable: false });
      Object.assign(patch, { hooks: false });
    } else {
      Object.defineProperty(patch, "registeredHosts", { get: getter });
    }

    const guard = vi.fn(() => false);
    await expect(store.update(patch, guard)).rejects.toThrow(
      "A commit guard requires a registeredHosts-only, agentPermissions-only or codeFolder-only patch",
    );
    expect(getter).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
    expect(store.get().hooks).toBe(true);
    expect(await readFile(path.join(root, "settings.json"), "utf8")).toBe(before);
  },
);

test("patches copy only known, well-formed fields", () => {
  expect(
    parseSettingsPatch({
      setupComplete: true,
      hooks: false,
      worktreeLocation: "adjacent",
      agents: { claude: true, codex: false, agy: true },
      interfaceTheme: "eclipse-dark",
      interfaceScale: 120,
      terminalFontSize: 18,
      codeFolder: "/home/me/code",
    }),
  ).toEqual({
    codeFolder: "/home/me/code",
    terminalFontSize: 18,
    interfaceTheme: "eclipse-dark",
    interfaceScale: 120,
    setupComplete: true,
    hooks: false,
    worktreeLocation: "adjacent",
    agents: { claude: true, codex: false, agy: true },
  });
  expect(parseSettingsPatch({})).toEqual({});
  for (const interfaceScale of [175, 200, 250, 300])
    expect(parseSettingsPatch({ interfaceScale })).toEqual({ interfaceScale });
  for (const bad of [
    null,
    [],
    "hooks",
    { hooks: "yes" },
    { setupComplete: 1 },
    { worktreeLocation: "elsewhere" },
    { agents: { claude: true, codex: true, agy: "yes" } },
    { agents: { claude: true, codex: true, agy: true, "../other": true } },
    { agents: [] },
    { extra: true },
    { inferenceTimeoutMs: 999 },
    { inferenceTimeoutMs: 30_001 },
    { inferenceTimeoutMs: 5000.5 },
    { inferenceTimeoutMs: "5000" },
    { colorMode: "sepia" },
    { interfaceScale: 105 },
    { interfaceScale: 160 },
    { interfaceScale: 400 },
    { interfaceScale: "100" },
    ...[9, 33, 14.5, "14", null, NaN, Infinity].map((terminalFontSize) => ({ terminalFontSize })),
    { codeFolder: "relative/code" },
    { codeFolder: "/bad\0path" },
    { codeFolder: `/${"x".repeat(4096)}` },
    { codeFolder: 7 },
  ])
    expect(() => parseSettingsPatch(bad), JSON.stringify(bad)).toThrow("Invalid settings");
  expect(() => parseSettingsPatch({ inference: { kind: "claude" } })).toThrow("Invalid settings");
});

test("a missing, corrupt or unsupported file starts from defaults", async () => {
  const dir = await directory();
  expect((await SettingsStore.open(dir)).get()).toBe(DEFAULT_SETTINGS);
  expect((await SettingsStore.open(dir)).legacyConfig()).toEqual({});
  const file = path.join(dir, "settings.json");
  for (const contents of [
    "not json",
    JSON.stringify({ version: 3, settings: { setupComplete: true } }),
    JSON.stringify({ version: 1, settings: { setupComplete: "yes" } }),
    JSON.stringify({ version: 1 }),
    JSON.stringify([]),
  ]) {
    await writeFile(file, contents);
    expect((await SettingsStore.open(dir)).get(), contents).toEqual(DEFAULT_SETTINGS);
  }
  // A partial but valid file keeps defaults for everything it omits.
  await writeFile(file, JSON.stringify({ version: 1, settings: { setupComplete: true } }));
  expect((await SettingsStore.open(dir)).get()).toEqual({
    ...DEFAULT_SETTINGS,
    setupComplete: true,
  });
});

test("updates are private, atomic, serialized and survive a restart", async () => {
  const root = await directory();
  const dir = path.join(root, "user-data");
  const store = await SettingsStore.open(dir);
  const [first, second] = await Promise.all([
    store.update({ hooks: false }),
    store.update({
      worktreeLocation: "adjacent",
      terminalFontSize: 32,
      terminalFont: "Missing Mono",
    }),
  ]);
  expect(first.hooks).toBe(false);
  expect(second).toMatchObject({
    hooks: false,
    worktreeLocation: "adjacent",
    terminalFontSize: 32,
    terminalFont: "Missing Mono",
  });
  expect(await readdir(dir)).toEqual(["settings.json"]);
  const file = path.join(dir, "settings.json");
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    version: 1,
    remoteProfile: store.profileTag(),
    settings: {
      hooks: false,
      worktreeLocation: "adjacent",
      terminalFontSize: 32,
      terminalFont: "Missing Mono",
    },
  });
  expect((await SettingsStore.open(dir)).get()).toEqual(second);
});

test("a failed write leaves settings unchanged and later writes still work", async () => {
  const root = await directory();
  const dir = path.join(root, "blocked");
  const store = await SettingsStore.open(dir);
  await rm(dir, { recursive: true, force: true });
  await writeFile(dir, "a file where the folder should be");
  await expect(store.update({ setupComplete: true, interfaceScale: 100 })).rejects.toThrow();
  expect(store.get().setupComplete).toBe(false);
  expect(store.legacyConfig()).toEqual({});
  await rm(dir);
  await expect(store.update({ setupComplete: true })).resolves.toMatchObject({
    setupComplete: true,
  });
});

test("interface themes persist, preserve legacy modes and reject invalid portable colors", async () => {
  const dir = await directory();
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({ version: 1, settings: { colorMode: "dark" } }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.get()).toMatchObject({ interfaceTheme: "eclipse-dark" });
  await store.update(parseSettingsPatch({ interfaceTheme: "deep-field" }));
  expect((await SettingsStore.open(dir)).get().interfaceTheme).toBe("deep-field");
  const custom = { ...interfaceThemes.moonlight, name: "My Moonlight" };
  await store.update(parseSettingsPatch({ interfaceTheme: custom }));
  expect((await SettingsStore.open(dir)).get().interfaceTheme).toEqual(custom);
  expect(() => parseSettingsPatch({ interfaceTheme: { colors: { bg: "url(x)" } } })).toThrow();
});

test("sound choices, mutes and volumes persist after reopening", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  const sound = {
    ...DEFAULT_SETTINGS.sound,
    working: true,
    alerts: false,
    volume: 0.4,
    muted: true,
    workingVolume: 0.3,
    alertVolume: 0.7,
  };
  await store.update(parseSettingsPatch({ sound }));
  expect((await SettingsStore.open(dir)).get().sound).toEqual(sound);
  expect(() => parseSettingsPatch({ sound: { ...sound, alertVolume: 2 } })).toThrow();
  for (const volume of [-1, 2, NaN, Infinity, "1", null])
    expect(() => parseSettingsPatch({ sound: { ...sound, volume } })).toThrow();
  expect(() => parseSettingsPatch({ sound: { ...sound, muted: "yes" } })).toThrow();
});

test("stores default argv and per-agent acknowledgement and migrates old profiles", async () => {
  const dir = await directory();
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({ version: 1, settings: { setupComplete: true } }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.get().agentArguments).toEqual({});
  const patch = parseSettingsPatch({
    agentArguments: { claude: ["--model", "a model"], codex: [], agy: [] },
    agentBypassAcknowledged: { claude: true, codex: false, agy: false },
    agentBypassIdentities: { claude: "a".repeat(64), opencode: "b".repeat(64) },
  });
  await store.update(patch);
  expect((await SettingsStore.open(dir)).get()).toEqual(store.get());
  expect(parseSettingsPatch({ agentBypassAcknowledged: { claude: true } })).toEqual({
    agentBypassAcknowledged: { claude: true },
  });
  for (const identities of [
    null,
    [],
    { opencode: true },
    { opencode: "x" },
    { "bad/id": "a".repeat(64) },
    Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [`a${String(index)}`, "a".repeat(64)]),
    ),
  ])
    expect(() => parseSettingsPatch({ agentBypassIdentities: identities })).toThrow();
  expect(() =>
    parseSettingsPatch({ agentArguments: { claude: ["--settings"], codex: [], agy: [] } }),
  ).toThrow("reserved");
});

test.each([1, 2])(
  "legacy profile v%s consent pins only historically reserved build identities",
  async (version) => {
    const dir = await directory();
    await writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({
        version,
        settings: {
          agentBypassAcknowledged: {
            claude: true,
            codex: true,
            agy: true,
            opencode: true,
            copilot: true,
            pi: true,
          },
        },
      }),
    );
    const store = await SettingsStore.open(dir);
    expect(store.get().agentBypassIdentities).toEqual(legacyBypassIdentities);
    for (const id of ["opencode", "copilot", "pi"])
      expect(store.get().agentBypassIdentities?.[id]).toBeUndefined();
    expect((await SettingsStore.open(dir)).get().agentBypassIdentities).toEqual(
      legacyBypassIdentities,
    );
    const stale = "0".repeat(64);
    await store.update({ agentBypassIdentities: { claude: stale } });
    expect((await SettingsStore.open(dir)).get().agentBypassIdentities?.["claude"]).toBe(stale);
  },
);

test("legacy consent migration preserves the profile identity-map limit", async () => {
  const dir = await directory();
  const identities = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`saved${String(index)}`, "a".repeat(64)]),
  );
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({
      version: 2,
      settings: {
        setupComplete: true,
        agentBypassAcknowledged: { claude: true, codex: true, agy: true },
        agentBypassIdentities: identities,
      },
    }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.get().setupComplete).toBe(true);
  expect(store.get().agentBypassIdentities).toEqual(identities);
});

test.each([
  { claude: ["--bare"], codex: ["--model", "saved model"], agy: ["--mode", "plan"] },
  { claude: ["--settings={}"], codex: ["--model", "saved model"], agy: ["--mode", "plan"] },
])(
  "a newly reserved argument discards only that agent's stored defaults",
  async (agentArguments) => {
    const dir = await directory();
    const settings = {
      ...DEFAULT_SETTINGS,
      setupComplete: true,
      interfaceTheme: "moonlight",
      agentBypassAcknowledged: { claude: true, codex: true, agy: false },
      agentArguments,
    };
    await writeFile(path.join(dir, "settings.json"), JSON.stringify({ version: 1, settings }));
    const store = await SettingsStore.open(dir);
    expect(store.get()).toEqual({
      ...settings,
      agentArguments: { ...agentArguments, claude: [] },
      agentBypassIdentities: {
        claude: legacyBypassIdentities["claude"],
        codex: legacyBypassIdentities["codex"],
      },
    });
    await store.update({ terminalFontSize: 16 });
    expect((await SettingsStore.open(dir)).get()).toEqual(store.get());
    expect(() => parseSettingsPatch({ agentArguments })).toThrow("reserved");
  },
);

test.each([null, [], "invalid", { codex: ["--model", "x"], agy: [42] }])(
  "malformed stored defaults preserve unrelated settings: %j",
  async (agentArguments) => {
    const dir = await directory();
    await writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({
        version: 1,
        settings: { colorMode: "dark", setupComplete: true, agentArguments },
      }),
    );
    const settings = (await SettingsStore.open(dir)).get();
    expect(settings.interfaceTheme).toBe("eclipse-dark");
    expect(settings.setupComplete).toBe(true);
    expect(settings.agentArguments["claude"] ?? []).toEqual([]);
    expect(settings.agentArguments["agy"] ?? []).toEqual([]);
  },
);

test("legacy soundscape migrates on disk without changing switches or volumes", async () => {
  const dir = await directory();
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        sound: {
          soundscape: "soft",
          working: true,
          workingVolume: 0.23,
          alerts: false,
          alertVolume: 0.42,
        },
      },
    }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.get().sound).toEqual({
    ...DEFAULT_SETTINGS.sound,
    working: true,
    workingVolume: 0.23,
    alerts: false,
    alertVolume: 0.42,
  });
  expect(() =>
    parseSettingsPatch({
      sound: {
        soundscape: "soft",
        working: true,
        workingVolume: 0.23,
        alerts: false,
        alertVolume: 0.42,
      },
    }),
  ).toThrow();
});

test("panel color validates and defaults to vivid", () => {
  expect(DEFAULT_SETTINGS.panelColor).toBe("vivid");
  for (const panelColor of ["vivid", "subtle", "plain"])
    expect(parseSettingsPatch({ panelColor })).toEqual({ panelColor });
  for (const panelColor of [null, "bright", 0])
    expect(() => parseSettingsPatch({ panelColor })).toThrow();
});

test("legacy sources and limits are dropped and ciphertext is removed idempotently", async () => {
  const dir = await directory();
  const file = path.join(dir, "settings.json");
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      settings: {
        setupComplete: true,
        hooks: false,
        interfaceScale: 120,
        inference: { kind: "openai", model: "saved-model" },
        inferenceTimeoutMs: 15000,
      },
    }),
  );
  for (const provider of ["anthropic", "openai", "google"])
    await writeFile(path.join(dir, `inference-${provider}.key`), Buffer.from([0, 128, 255]));
  const temporary = "inference-openai.key.12345678-1234-4234-8234-123456789abc.tmp";
  await writeFile(path.join(dir, temporary), Buffer.from([0, 128, 255]));
  const unrelated = [
    "unrelated.key",
    "inference-openai.key.not-a-uuid.tmp",
    "inference-other.key.12345678-1234-4234-8234-123456789abc.tmp",
  ];
  for (const file of unrelated) await writeFile(path.join(dir, file), "keep");
  for (let attempt = 0; attempt < 2; attempt++) {
    const store = await SettingsStore.open(dir);
    expect(store.get()).toMatchObject({ setupComplete: true, hooks: false, interfaceScale: 120 });
    expect(store.get()).not.toHaveProperty("inference");
    expect(store.get()).not.toHaveProperty("inferenceTimeoutMs");
    expect(await readdir(dir)).toEqual(expect.arrayContaining(["settings.json", "unrelated.key"]));
    expect((await readdir(dir)).sort()).toEqual(
      ["settings.json", "settings-before-optional-agents.json", ...unrelated].sort(),
    );
    for (const file of unrelated) expect(await readFile(path.join(dir, file), "utf8")).toBe("keep");
    expect(await readFile(file, "utf8")).not.toContain("inference");
  }
  for (const patch of [{ inference: { kind: "rules" } }, { inferenceTimeoutMs: 5000 }])
    expect(() => parseSettingsPatch(patch)).toThrow("Invalid settings");
});

test("key cleanup fails closed without recursively deleting unexpected directories", async () => {
  const dir = await directory();
  const unexpected = path.join(dir, "inference-openai.key");
  await mkdir(unexpected);
  await writeFile(path.join(unexpected, "keep"), "keep");
  await expect(SettingsStore.open(dir)).rejects.toThrow();
  expect(await readFile(path.join(unexpected, "keep"), "utf8")).toBe("keep");
});

test("key migration reports unreadable profile directories", async () => {
  const dir = await directory();
  const file = path.join(dir, "not-a-directory");
  await writeFile(file, "keep");
  await expect(SettingsStore.open(file)).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe("keep");
});

test("attaching Foom config moves agent-editable values out of the profile exactly once", async () => {
  const dir = await directory();
  const file = path.join(dir, "settings.json");
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      settings: {
        setupComplete: true,
        terminalFontSize: 18,
        hooks: false,
        worktreeLocation: "adjacent",
      },
    }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.legacyConfig()).toEqual({ terminalFontSize: 18, hooks: false });
  expect(store.configDigest()).toBeNull();
  const writes: unknown[] = [];
  const writer = (patch: object) => {
    writes.push(patch);
    store.setConfig({ ...store.get(), ...patch, agents: store.get().agents });
    return Promise.resolve();
  };
  await store.attachConfig(writer, { terminalFontSize: 18, hooks: false }, "a".repeat(64));
  const stored = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  expect(stored).toEqual({
    version: 2,
    remoteProfile: store.profileTag(),
    settings: expect.not.objectContaining({ terminalFontSize: 18 }) as unknown,
    configDigest: "a".repeat(64),
  });
  expect(stored["settings"]).toMatchObject({ setupComplete: true, worktreeLocation: "adjacent" });
  expect(stored["settings"]).not.toHaveProperty("hooks");
  expect(store.get()).toMatchObject({ terminalFontSize: 18, hooks: false });

  // Reopening finds nothing left to migrate; config keys come only from the file.
  const reopened = await SettingsStore.open(dir);
  expect(reopened.legacyConfig()).toBeUndefined();
  expect(reopened.configDigest()).toBe("a".repeat(64));
  // Theme baselines persist per folder, and only valid entries survive a reopen.
  await reopened.setThemeDigest("themes/mine", "b".repeat(64));
  await reopened.setThemeDigest("themes/mine", "b".repeat(64));
  expect((await SettingsStore.open(dir)).themeDigest("themes/mine")).toBe("b".repeat(64));
  await reopened.setThemeDigest("themes/mine", null);
  expect((await SettingsStore.open(dir)).themeDigest("themes/mine")).toBeNull();
  const bitmapApproval = {
    decoded: true as const,
    digest: "a".repeat(64),
    jsonDigest: "b".repeat(64),
    sources: { board: "c".repeat(64) },
  };
  const paletteApproval = {
    paletteDigest: "d".repeat(64),
    attentionConflicts: { "colors:attention~ink": 0, "sidebar:gradient[2]~attention": 24.6 },
  };
  await reopened.setConfigBaseline("a".repeat(64), '{"kind":"settings"}', {
    file: "themes/art",
    digest: paletteApproval,
  });
  expect((await SettingsStore.open(dir)).themeDigest("themes/art")).toEqual(paletteApproval);
  const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  await writeFile(
    file,
    JSON.stringify({
      ...raw,
      themeDigests: {
        "themes/ok": "c".repeat(64),
        "themes/art": bitmapApproval,
        "themes/bad-palette": { paletteDigest: "not-a-hash" },
        "themes/extra-palette": { paletteDigest: paletteApproval.paletteDigest, extra: true },
        "themes/bad-conflicts": { ...paletteApproval, attentionConflicts: [] },
        "themes/bad-conflict-key": { ...paletteApproval, attentionConflicts: { ink: 20 } },
        "themes/bad-distance": {
          ...paletteApproval,
          attentionConflicts: { "colors:attention~ink": 40 },
        },
        "themes/bad-assets": { ...bitmapApproval, sources: { sidebar: "not-a-hash" } },
        "themes/bad-slot": { ...bitmapApproval, sources: { terminal: "a".repeat(64) } },
        "themes/old-bitmap": {
          digest: bitmapApproval.digest,
          jsonDigest: bitmapApproval.jsonDigest,
          sources: bitmapApproval.sources,
        },
        "agents/old.json": "c".repeat(64),
        "../x": "c".repeat(64),
        "themes/y": 1,
      },
    }),
  );
  const filtered = await SettingsStore.open(dir);
  expect(filtered.themeDigest("themes/ok")).toBe("c".repeat(64));
  expect(filtered.themeDigest("themes/art")).toBe(bitmapApproval.jsonDigest);
  expect(filtered.themeDigest("themes/bad-palette")).toBeNull();
  expect(filtered.themeDigest("themes/extra-palette")).toBeNull();
  expect(filtered.themeDigest("themes/bad-conflicts")).toBeNull();
  expect(filtered.themeDigest("themes/bad-conflict-key")).toBeNull();
  expect(filtered.themeDigest("themes/bad-distance")).toBeNull();
  expect(filtered.themeDigest("themes/bad-assets")).toBeNull();
  expect(filtered.themeDigest("themes/bad-slot")).toBeNull();
  expect(filtered.themeDigest("themes/old-bitmap")).toBeNull();
  // Plugin approvals were removed in #539; their old digests are dropped.
  expect(filtered.themeDigest("agents/old.json")).toBeNull();
  expect(filtered.themeDigest("../x")).toBeNull();
  expect(filtered.themeDigest("themes/y")).toBeNull();
  await writeFile(file, JSON.stringify(raw));
  expect(reopened.get()).toMatchObject({ terminalFontSize: 14, hooks: true, setupComplete: true });

  // Updates split: config keys go to the writer, profile keys to the profile.
  await store.update({ terminalFontSize: 22, setupComplete: false });
  expect(writes).toEqual([{ terminalFontSize: 22 }]);
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    version: 2,
    settings: { setupComplete: false },
  });
  await store.update({ panelColor: "plain" });
  expect(writes).toHaveLength(2);
  expect(store.configText()).toBeNull();
  const text = '{"kind":"settings"}';
  await store.setConfigBaseline("b".repeat(64), text);
  await store.setConfigBaseline("b".repeat(64), text);
  await store.setConfigBaseline("d".repeat(64), "x".repeat(65537));
  const persisted = await SettingsStore.open(dir);
  expect(persisted.configDigest()).toBe("b".repeat(64));
  expect(persisted.configText()).toBe(text);
  store.setConfig({});
  expect(store.get().terminalFontSize).toBe(14);
});

test("a version 2 profile ignores stray config keys and invalid digests", async () => {
  const dir = await directory();
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({
      version: 2,
      settings: { setupComplete: true, hooks: false, sound: { bad: true } },
      configDigest: "not-a-digest",
      configText: 7,
    }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.get()).toMatchObject({ setupComplete: true, hooks: true });
  expect(store.get().sound).toEqual(DEFAULT_SETTINGS.sound);
  expect(store.configDigest()).toBeNull();
  expect(store.configText()).toBeNull();
  expect(store.legacyConfig()).toBeUndefined();
});

test("a failed attach keeps the version 1 profile for the next launch", async () => {
  const root = await directory();
  const dir = path.join(root, "blocked");
  const store = await SettingsStore.open(dir);
  await rm(dir, { recursive: true, force: true });
  await writeFile(dir, "a file where the folder should be");
  await expect(store.attachConfig(async () => {}, { hooks: false }, null)).rejects.toThrow();
  expect(store.legacyConfig()).toEqual({});
  expect(store.get().hooks).toBe(true);
});

test("session restore defaults on, validates boolean patches and isolates an invalid stored value", async () => {
  expect(DEFAULT_SETTINGS.restoreSessions).toBe(true);
  expect(parseSettingsPatch({ restoreSessions: false })).toEqual({ restoreSessions: false });
  for (const value of [null, 1, "true", []])
    expect(() => parseSettingsPatch({ restoreSessions: value })).toThrow();
  const dir = await directory();
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: { restoreSessions: "bad", hooks: false, interfaceScale: 120 },
    }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.get()).toMatchObject({ restoreSessions: true, hooks: false, interfaceScale: 120 });
});

test.each([1, 2])(
  "version %i arguments survive profile writes until migrated, then use the config writer",
  async (version) => {
    const dir = await directory();
    const file = path.join(dir, "settings.json");
    const args = {
      claude: ["--settings", "{}"],
      codex: ["--model", "literal spaces"],
      agy: ["--verbose"],
    };
    const recovered = { ...args, claude: [] };
    await writeFile(
      file,
      JSON.stringify({ version, settings: { agentArguments: args, setupComplete: true } }),
    );
    const store = await SettingsStore.open(dir);
    expect(store.legacyConfig()?.agentArguments).toEqual(recovered);
    await store.setConfigBaseline("a".repeat(64), '{"kind":"settings"}');
    // Baseline persistence during config initialization must not drop the arguments.
    const reopened = await SettingsStore.open(dir);
    expect(reopened.get().agentArguments).toEqual(recovered);
    const writer = vi.fn<ConfigWriter>((patch) => {
      if (typeof patch !== "function" && "agentEnablement" in patch)
        throw new Error("Unexpected agent enablement edit");
      store.setConfig(typeof patch === "function" ? { sound: patch(store.get().sound) } : patch);
      return Promise.resolve();
    });
    await store.attachConfig(writer, { agentArguments: recovered }, "b".repeat(64));
    expect(store.legacyConfig()).toBeUndefined();
    const stored: unknown = JSON.parse(await readFile(file, "utf8"));
    expect(stored).toHaveProperty(
      "settings",
      expect.not.objectContaining({ agentArguments: expect.anything() as unknown }) as unknown,
    );
    expect((await SettingsStore.open(dir)).legacyConfig()).toBeUndefined();
    const next = { claude: [], codex: ["--ask-for-approval", "never"], agy: [] };
    await store.update({ agentArguments: next });
    expect(writer).toHaveBeenCalledExactlyOnceWith({ agentArguments: next });
    expect(store.get().agentArguments).toEqual(next);
    // Repeated argument-only and mixed updates must never restore the profile copy.
    for (const patch of [
      { agentArguments: next },
      { agentArguments: next, setupComplete: false },
      { setupComplete: true },
      {},
    ]) {
      await store.update(patch);
      expect(store.legacyConfig()).toBeUndefined();
      const persisted: unknown = JSON.parse(await readFile(file, "utf8"));
      expect(persisted).not.toHaveProperty("settings.agentArguments");
      const restarted = await SettingsStore.open(dir);
      expect(restarted.legacyConfig()).toBeUndefined();
      await restarted.attachConfig(writer, { agentArguments: next }, "b".repeat(64));
      await restarted.update({ setupComplete: true });
      expect((await SettingsStore.open(dir)).legacyConfig()).toBeUndefined();
    }
    expect(writer).toHaveBeenCalledTimes(3);
  },
);

test.each([1, 2])("version %i empty arguments need no migration", async (version) => {
  const dir = await directory();
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({ version, settings: { agentArguments: DEFAULT_SETTINGS.agentArguments } }),
  );
  expect((await SettingsStore.open(dir)).legacyConfig()?.agentArguments).toBeUndefined();
});

test("plugin offer answers persist and invalid stored answers are rejected", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().agyPluginOfferAnswered).toBe(false);
  expect(parseSettingsPatch({ agyPluginOfferAnswered: true })).toEqual({
    agyPluginOfferAnswered: true,
  });
  expect(() => parseSettingsPatch({ agyPluginOfferAnswered: "yes" })).toThrow("Invalid settings");
  await store.update({ agyPluginOfferAnswered: true });
  expect((await SettingsStore.open(dir)).get().agyPluginOfferAnswered).toBe(true);
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({ version: 1, settings: { agyPluginOfferAnswered: "yes" } }),
  );
  expect((await SettingsStore.open(dir)).get().agyPluginOfferAnswered).toBe(false);
});

test("General validates and persists concurrency and review limits", async () => {
  expect(DEFAULT_SETTINGS.concurrentChildren).toBe(4);
  expect(DEFAULT_SETTINGS.reviewRounds).toBe(5);
  for (const reviewRounds of [1, 5, 10])
    expect(parseSettingsPatch({ reviewRounds })).toEqual({ reviewRounds });
  for (const reviewRounds of [0, 11, 1.5, "5", true, null])
    expect(() => parseSettingsPatch({ reviewRounds })).toThrow();
  for (const concurrentChildren of [1, 4, 16])
    expect(parseSettingsPatch({ concurrentChildren })).toEqual({ concurrentChildren });
  for (const concurrentChildren of [0, 17, -1, 1.5, "4", null, true, NaN, Infinity, {}, []])
    expect(() => parseSettingsPatch({ concurrentChildren })).toThrow();
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  await store.update(parseSettingsPatch({ concurrentChildren: 2, reviewRounds: 10 }));
  expect((await SettingsStore.open(dir)).get()).toMatchObject({
    concurrentChildren: 2,
    reviewRounds: 10,
  });
  const writer = vi.fn(() => Promise.resolve());
  await store.attachConfig(writer, { concurrentChildren: 2, reviewRounds: 10 }, null);
  await store.update(parseSettingsPatch({ concurrentChildren: 16, reviewRounds: 7 }));
  expect(writer).toHaveBeenCalledWith({ concurrentChildren: 16, reviewRounds: 7 });
  store.setConfig({ concurrentChildren: 16, reviewRounds: 7 });
  expect(store.get().concurrentChildren).toBe(16);
  store.setConfig({});
  expect(store.get()).toMatchObject({ concurrentChildren: 4, reviewRounds: 5 });
});

test("auto-removal is a boolean, off by default and stored only in the profile", async () => {
  expect(DEFAULT_SETTINGS.autoRemoveMergedWorktrees).toBe(false);
  for (const value of [true, false])
    expect(parseSettingsPatch({ autoRemoveMergedWorktrees: value })).toEqual({
      autoRemoveMergedWorktrees: value,
    });
  for (const value of [null, {}, [], ["/repo"], "true", 1])
    expect(() => parseSettingsPatch({ autoRemoveMergedWorktrees: value })).toThrow();
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  await store.update({ autoRemoveMergedWorktrees: true });
  expect((await SettingsStore.open(dir)).get().autoRemoveMergedWorktrees).toBe(true);
  const writer = vi.fn(() => Promise.resolve());
  await store.attachConfig(writer, {}, null);
  await store.update({ autoRemoveMergedWorktrees: false });
  expect(writer).not.toHaveBeenCalled();
  expect((await SettingsStore.open(dir)).get().autoRemoveMergedWorktrees).toBe(false);
});

test.each([1, 2])(
  "migrates version %s auto-removal lists to a persisted boolean",
  async (version) => {
    const dir = await directory();
    for (const value of [
      undefined,
      [],
      [path.join(dir, "repo")],
      [path.join(dir, "repo"), path.join(dir, "other")],
      true,
      false,
    ]) {
      const expected = Array.isArray(value) ? value.length > 0 : value === true;
      await writeFile(
        path.join(dir, "settings.json"),
        JSON.stringify({
          version,
          settings: { setupComplete: true, autoRemoveMergedWorktrees: value },
        }),
      );
      const store = await SettingsStore.open(dir);
      expect(store.get().autoRemoveMergedWorktrees).toBe(expected);
      expect(store.get().setupComplete).toBe(true);
      expect((await SettingsStore.open(dir)).get().autoRemoveMergedWorktrees).toBe(expected);
      if (Array.isArray(value)) {
        const saved: unknown = JSON.parse(await readFile(path.join(dir, "settings.json"), "utf8"));
        expect(saved).toMatchObject({ version, settings: { autoRemoveMergedWorktrees: expected } });
      }
    }
  },
);

test.each(["true", 1, null, {}, ["relative"], ["/bad\0path"], [42], Array(1001).fill("/repo")])(
  "refuses malformed saved auto-removal value %j",
  async (value) => {
    const dir = await directory();
    await writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({ version: 2, settings: { autoRemoveMergedWorktrees: value } }),
    );
    expect((await SettingsStore.open(dir)).get().autoRemoveMergedWorktrees).toBe(false);
  },
);

test("per-agent hook preferences and plugin enablement persist as bounded validated data", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  await store.update(
    parseSettingsPatch({
      agentHooks: { claude: false, fixture: true },
      agents: { claude: true, codex: true, agy: true, fixture: false },
      agentArguments: { claude: [], codex: [], agy: [], fixture: ["--config", "literal"] },
      agentBypassAcknowledged: { claude: false, codex: false, agy: false, fixture: true },
    }),
  );
  const reopened = (await SettingsStore.open(dir)).get();
  expect(reopened.agentHooks).toEqual({ claude: false, fixture: true });
  expect(reopened.agents["fixture"]).toBe(false);
  expect(reopened.agentArguments["fixture"]).toEqual(["--config", "literal"]);
  expect(reopened.agentBypassAcknowledged["fixture"]).toBe(true);
  for (const agentHooks of [
    null,
    [],
    { fixture: "yes" },
    { "../fixture": false },
    { constructor: true },
    Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`a${String(i)}`, false])),
  ])
    expect(() => parseSettingsPatch({ agentHooks })).toThrow("Invalid settings");
});

test("pull request privacy preference is boolean, profile-only and survives restart", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  expect(store.get().showPullRequests).toBeUndefined();
  for (const value of [null, "true", 1, {}])
    expect(() => parseSettingsPatch({ showPullRequests: value })).toThrow();
  await store.update({ showPullRequests: false });
  expect((await SettingsStore.open(root)).get().showPullRequests).toBe(false);
  await store.update({ showPullRequests: true });
  expect((await SettingsStore.open(root)).get().showPullRequests).toBe(true);
});

test("unread child minutes validates bounded integers and persists only in the profile", async () => {
  expect(DEFAULT_SETTINGS.unreadChildMinutes).toBe(5);
  for (const unreadChildMinutes of [0, 1, 5, 1440])
    expect(parseSettingsPatch({ unreadChildMinutes })).toEqual({ unreadChildMinutes });
  for (const unreadChildMinutes of [-1, 1441, 0.5, "5", null, true, NaN, Infinity, {}, []])
    expect(() => parseSettingsPatch({ unreadChildMinutes })).toThrow();
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  await store.update({ unreadChildMinutes: 0 });
  expect((await SettingsStore.open(dir)).get().unreadChildMinutes).toBe(0);
});

test("recent repository days validates, migrates defaults and persists through config", async () => {
  expect(DEFAULT_SETTINGS.recentRepositoryDays).toBe(30);
  for (const recentRepositoryDays of [1, 30, 365])
    expect(parseSettingsPatch({ recentRepositoryDays })).toEqual({ recentRepositoryDays });
  for (const recentRepositoryDays of [0, 366, -1, 1.5, "30", null, true, NaN, Infinity, {}, []])
    expect(() => parseSettingsPatch({ recentRepositoryDays })).toThrow();
  const dir = await directory();
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({ version: 1, settings: { hooks: false } }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.get().recentRepositoryDays).toBe(30);
  await store.update({ recentRepositoryDays: 90 });
  expect((await SettingsStore.open(dir)).get().recentRepositoryDays).toBe(90);
  const writer = vi.fn(async () => {});
  await store.attachConfig(writer, { recentRepositoryDays: 90 }, null);
  await store.update({ recentRepositoryDays: 7 });
  expect(writer).toHaveBeenCalledWith({ recentRepositoryDays: 7 });
  store.setConfig({ recentRepositoryDays: 7 });
  expect(store.get().recentRepositoryDays).toBe(7);
  store.setConfig({});
  expect(store.get().recentRepositoryDays).toBe(30);
});

test.each([1, 2])(
  "ignores stored Codex notifier acknowledgement in profile version %s",
  async (version) => {
    const dir = await directory();
    await writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({
        version,
        settings: {
          setupComplete: true,
          codexNotifierAcknowledged: true,
          agyPluginOfferAnswered: true,
        },
      }),
    );
    const store = await SettingsStore.open(dir);
    expect(store.get()).toMatchObject({ setupComplete: true, agyPluginOfferAnswered: true });
    expect(store.get()).not.toHaveProperty("codexNotifierAcknowledged");
    await store.update({});
    expect(await readFile(path.join(dir, "settings.json"), "utf8")).not.toContain(
      "codexNotifierAcknowledged",
    );
  },
);

test("child placement migrates booleans and round-trips all modes", async () => {
  expect(DEFAULT_SETTINGS.showNewChildren).toBe("always");
  for (const value of [false, true])
    expect(parseSettingsPatch({ showNewChildren: value })).toEqual({
      showNewChildren: value ? "always" : "never",
    });
  for (const showNewChildren of ["always", "never", "orchestrator"])
    expect(parseSettingsPatch({ showNewChildren })).toEqual({ showNewChildren });
  for (const value of [null, 0, 1, "false", {}, []])
    expect(() => parseSettingsPatch({ showNewChildren: value })).toThrow();
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  await store.update({ showNewChildren: "never" });
  expect((await SettingsStore.open(dir)).get().showNewChildren).toBe("never");
  const writer = vi.fn();
  await store.attachConfig(writer, { showNewChildren: "never" }, null);
  await store.update({ showNewChildren: "always" });
  expect(writer).toHaveBeenCalledWith({ showNewChildren: "always" });
  store.setConfig({ showNewChildren: "never" });
  expect(store.get().showNewChildren).toBe("never");
  store.setConfig({});
  expect(store.get().showNewChildren).toBe("always");
});

test("nested repository names default off, validate booleans and persist in the profile", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().showNestedRepositoryNames).toBe(false);
  for (const value of [null, "true", 1, {}])
    expect(() => parseSettingsPatch({ showNestedRepositoryNames: value })).toThrow(
      "Invalid settings",
    );
  await store.update(parseSettingsPatch({ showNestedRepositoryNames: true }));
  expect((await SettingsStore.open(dir)).get().showNestedRepositoryNames).toBe(true);
  await store.update(parseSettingsPatch({ showNestedRepositoryNames: false }));
  expect((await SettingsStore.open(dir)).get().showNestedRepositoryNames).toBe(false);
});

test("update checks default on, persist in the profile, and reject non-booleans", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().checkForUpdates).toBe(true);
  const writer = vi.fn();
  await store.attachConfig(writer, {}, null);
  await store.update({ checkForUpdates: false });
  expect((await SettingsStore.open(dir)).get().checkForUpdates).toBe(false);
  expect(writer).not.toHaveBeenCalled();
  expect(parseSettingsPatch({ checkForUpdates: false })).toEqual({ checkForUpdates: false });
  expect(() => parseSettingsPatch({ checkForUpdates: "off" })).toThrow("Invalid settings");
});

test("close finished agents defaults on and round-trips a boolean", async () => {
  expect(DEFAULT_SETTINGS.closeFinishedAgents).toBe(true);
  for (const closeFinishedAgents of [false, true])
    expect(parseSettingsPatch({ closeFinishedAgents })).toEqual({ closeFinishedAgents });
  for (const value of [null, 0, 1, "false", {}, []])
    expect(() => parseSettingsPatch({ closeFinishedAgents: value })).toThrow();
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  await store.update({ closeFinishedAgents: false });
  expect((await SettingsStore.open(dir)).get().closeFinishedAgents).toBe(false);
  const writer = vi.fn();
  await store.attachConfig(writer, { closeFinishedAgents: false }, null);
  await store.update({ closeFinishedAgents: true });
  expect(writer).toHaveBeenCalledWith({ closeFinishedAgents: true });
  store.setConfig({ closeFinishedAgents: false });
  expect(store.get().closeFinishedAgents).toBe(false);
  store.setConfig({});
  expect(store.get().closeFinishedAgents).toBe(true);
});

test("middle-click paste default off, validate booleans and persist in the profile", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().middleClickPaste).toBe(false);
  for (const value of [null, "true", 1, {}])
    expect(() => parseSettingsPatch({ middleClickPaste: value })).toThrow("Invalid settings");
  await store.update(parseSettingsPatch({ middleClickPaste: true }));
  expect((await SettingsStore.open(dir)).get().middleClickPaste).toBe(true);
  await store.update(parseSettingsPatch({ middleClickPaste: false }));
  expect((await SettingsStore.open(dir)).get().middleClickPaste).toBe(false);
});

test("copy on select default off, validate booleans and persist in the profile", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().copyOnSelect).toBe(false);
  for (const value of [null, "true", 1, {}])
    expect(() => parseSettingsPatch({ copyOnSelect: value })).toThrow("Invalid settings");
  await store.update(parseSettingsPatch({ copyOnSelect: true }));
  expect((await SettingsStore.open(dir)).get().copyOnSelect).toBe(true);
  await store.update(parseSettingsPatch({ copyOnSelect: false }));
  expect((await SettingsStore.open(dir)).get().copyOnSelect).toBe(false);
});

test("registered hosts persist only validated profile-owned folders, including pending home expansion", async () => {
  const dir = await directory();
  const hosts = [{ host: "me@worker", codeFolder: "/home/me/foom" }];
  const store = await SettingsStore.open(dir);
  await store.update(parseSettingsPatch({ registeredHosts: hosts }));
  hosts[0] = { host: "mutated", codeFolder: "/changed" };
  expect(store.get().registeredHosts).toEqual([{ host: "me@worker", codeFolder: "/home/me/foom" }]);
  expect((await SettingsStore.open(dir)).get().registeredHosts).toEqual(
    store.get().registeredHosts,
  );
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: { registeredHosts: [{ host: "-bad", codeFolder: "../outside" }] },
    }),
  );
  expect((await SettingsStore.open(dir)).get().registeredHosts).toBeUndefined();
  await store.update(
    parseSettingsPatch({ registeredHosts: [{ host: "worker", codeFolder: "~/foom" }] }),
  );
  expect((await SettingsStore.open(dir)).get().registeredHosts).toEqual([
    { host: "worker", codeFolder: "~/foom" },
  ]);
});
test("profile reload preserves previously distinct nicknames without relaxing new patches", async () => {
  const dir = await directory();
  const registeredHosts = [
    { host: "worker", codeFolder: "~/code", nickname: "host\u037a\u0301" },
    { host: "other", codeFolder: "/code", nickname: "host ί" },
  ];
  const settings = { registeredHosts, setupComplete: true, restoreSessions: false };
  await writeFile(path.join(dir, "settings.json"), JSON.stringify({ version: 1, settings }));
  const store = await SettingsStore.open(dir);
  expect(store.get()).toMatchObject(settings);
  expect(() => parseSettingsPatch({ registeredHosts })).toThrow("Invalid settings");
  await store.update({ showPullRequests: true });
  expect((await SettingsStore.open(dir)).get()).toMatchObject({
    ...settings,
    showPullRequests: true,
  });
});

test.each([
  { otherNickname: "Compiler", recoveredNickname: undefined },
  { otherNickname: "worker", recoveredNickname: "worker (2)" },
])(
  "profile load recovers an unsafe host nickname when the other host is named $otherNickname",
  async ({ otherNickname, recoveredNickname }) => {
    const dir = await directory();
    const file = path.join(dir, "settings.json");
    const worker = { host: "me@worker.example", codeFolder: "~/foom" };
    const other = { host: "other", codeFolder: "/code", nickname: otherNickname };
    const registeredHosts = [{ ...worker, nickname: "Build\u3164Box" }, other];
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        remoteProfile: "a".repeat(32),
        settings: { registeredHosts, setupComplete: true, restoreSessions: false },
      }),
    );
    const expected = {
      registeredHosts: [
        recoveredNickname ? { ...worker, nickname: recoveredNickname } : worker,
        other,
      ],
      setupComplete: true,
      restoreSessions: false,
    };
    const store = await SettingsStore.open(dir);
    expect(store.get()).toMatchObject(expected);
    expect(store.get().registeredHosts).toEqual(expected.registeredHosts);
    expect(() => parseSettingsPatch({ registeredHosts })).toThrow("Invalid settings");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      remoteProfile: "a".repeat(32),
      settings: expected,
    });
    await store.update({ showPullRequests: true });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      remoteProfile: "a".repeat(32),
      settings: { ...expected, showPullRequests: true },
    });
    expect((await SettingsStore.open(dir)).get()).toMatchObject(expected);
  },
);

test.each([
  [{ interfaceTheme: "follow", colorMode: "system" }, "follow"],
  [{ interfaceTheme: "follow", colorMode: "light" }, "eclipse-light"],
  [{ interfaceTheme: "follow", colorMode: "dark" }, "eclipse-dark"],
  [{ colorMode: "light" }, "eclipse-light"],
  [{}, "follow"],
  [{ interfaceTheme: "follow" }, "follow"],
  [{ interfaceTheme: "moonlight", colorMode: "dark" }, "moonlight"],
  [{ interfaceTheme: "user:custom", colorMode: "light" }, "user:custom"],
  [{ interfaceTheme: interfaceThemes.graphite, colorMode: "light" }, interfaceThemes.graphite],
])(
  "migrates profile appearance %j and never stores the retired mode",
  async (settings, expected) => {
    const dir = await directory();
    await writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({ version: 1, settings: { ...settings, terminalTheme: "dracula" } }),
    );
    const store = await SettingsStore.open(dir);
    expect(store.get().interfaceTheme).toEqual(expected);
    expect(store.get().terminalTheme).toBe("dracula");
    expect(store.get()).not.toHaveProperty("colorMode");
    await store.update({});
    expect((await SettingsStore.open(dir)).get().interfaceTheme).toEqual(expected);
    expect(JSON.parse(await readFile(path.join(dir, "settings.json"), "utf8"))).not.toHaveProperty(
      "settings.colorMode",
    );
  },
);

test.each([null, false, {}, [], 3, "auto"])(
  "rejects invalid stored legacy mode %j",
  async (colorMode) => {
    const dir = await directory();
    await writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({ version: 1, settings: { colorMode, setupComplete: true } }),
    );
    expect((await SettingsStore.open(dir)).get()).toEqual(DEFAULT_SETTINGS);
  },
);

test("remote profile tags are opaque, stable, private metadata and cannot be set by a patch", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.profileTag()).toMatch(/^[a-f0-9]{32}$/u);
  expect((await SettingsStore.open(dir)).profileTag()).toBe(store.profileTag());
  expect(store.get()).not.toHaveProperty("remoteProfile");
  expect(() => parseSettingsPatch({ remoteProfile: store.profileTag() })).toThrow();
  expect((await SettingsStore.open(await directory())).profileTag()).not.toBe(store.profileTag());
});

test("terminal clipboard writes default off, validate booleans and persist in the profile", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().terminalClipboardWrites).toBe(false);
  for (const value of [null, "true", 1, {}])
    expect(() => parseSettingsPatch({ terminalClipboardWrites: value })).toThrow(
      "Invalid settings",
    );
  await store.update(parseSettingsPatch({ terminalClipboardWrites: true }));
  expect((await SettingsStore.open(dir)).get().terminalClipboardWrites).toBe(true);
  await store.update(parseSettingsPatch({ terminalClipboardWrites: false }));
  expect((await SettingsStore.open(dir)).get().terminalClipboardWrites).toBe(false);
});

test("default agent is opt-in, persists and can be cleared without choosing another provider", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().defaultAgent).toBeNull();
  for (const defaultAgent of [
    "claude",
    "codex",
    "agy",
    "copilot",
    "opencode",
    "pi",
    "custom-provider",
    null,
  ]) {
    await store.update({ defaultAgent });
    expect((await SettingsStore.open(dir)).get().defaultAgent).toBe(defaultAgent);
  }
  for (const defaultAgent of ["", "shell", "--bad", 7, {}, false])
    expect(() => parseSettingsPatch({ defaultAgent })).toThrow();
});

test.each(["claude", "codex", "agy", "copilot", "opencode", "pi", "custom-agent"])(
  "optional %s settings survive profile migration without adding other agents",
  async (id) => {
    const root = await directory();
    const file = path.join(root, "settings.json");
    const maps = { agents: { [id]: true }, agentArguments: { [id]: ["--model", "example"] } };
    expect(parseSettingsPatch(maps)).toEqual(maps);
    await writeFile(
      file,
      JSON.stringify({ version: 1, settings: { ...maps, setupComplete: true } }),
    );
    const store = await SettingsStore.open(root);
    expect(store.get().agents).toEqual(maps.agents);
    expect(store.legacyConfig()).toMatchObject(maps);
    const writer = vi.fn<() => Promise<void>>().mockResolvedValue();
    await store.attachConfig(writer, maps, "a".repeat(64));
    await store.update({ checkForUpdates: false });
    const reopened = await SettingsStore.open(root);
    await reopened.attachConfig(writer, maps, "a".repeat(64));
    expect(reopened.get().agents).toEqual(maps.agents);
    expect(reopened.get().agentArguments).toEqual(maps.agentArguments);
    expect(reopened.get().agentBypassAcknowledged).toEqual({});
  },
);

test("empty agent maps are valid and new profile writes do not add provider keys", async () => {
  expect(
    parseSettingsPatch({ agents: {}, agentArguments: {}, agentBypassAcknowledged: {} }),
  ).toEqual({ agents: {}, agentArguments: {}, agentBypassAcknowledged: {} });
  const root = await directory();
  const store = await SettingsStore.open(root);
  const maps = { agents: {}, agentArguments: {}, agentBypassAcknowledged: {} };
  await store.update(maps);
  await store.update({ setupComplete: true });
  const saved: unknown = JSON.parse(await readFile(path.join(root, "settings.json"), "utf8"));
  expect(saved).toMatchObject({ settings: { ...maps, setupComplete: true } });
});

test("migration preserves a private original profile for downgrade recovery without retired secrets", async () => {
  const root = await directory();
  const file = path.join(root, "settings.json");
  const original = {
    version: 1,
    settings: {
      agents: { claude: true, codex: false, agy: true },
      agentArguments: { claude: [], codex: ["--model", "example"], agy: [] },
      agentBypassAcknowledged: { claude: false, codex: false, agy: false },
      setupComplete: true,
      registeredHosts: [{ host: "worker", codeFolder: "/code" }],
    },
  };
  await writeFile(
    file,
    JSON.stringify({
      ...original,
      settings: {
        ...original.settings,
        inference: { key: "retired-secret" },
        inferenceTimeoutMs: 5000,
      },
    }),
  );
  const store = await SettingsStore.open(root);
  const backup = path.join(root, "settings-before-optional-agents.json");
  expect(JSON.parse(await readFile(backup, "utf8"))).toEqual(original);
  if (process.platform !== "win32") expect((await stat(backup)).mode & 0o777).toBe(0o600);
  await store.update({ agentBypassAcknowledged: {}, agents: { opencode: true } });
  await SettingsStore.open(root);
  expect(JSON.parse(await readFile(backup, "utf8"))).toEqual(original);
  // Restore before reopening the current version: no registered hosts or configured values are lost.
  await writeFile(file, await readFile(backup));
  expect((await SettingsStore.open(root)).get()).toMatchObject(original.settings);
});

test("a failed downgrade backup stops before rewriting the original profile", async () => {
  const root = await directory();
  const file = path.join(root, "settings.json");
  const text = JSON.stringify({ version: 1, settings: { setupComplete: true } });
  await writeFile(file, text);
  const linking = vi
    .spyOn(await import("node:fs/promises"), "link")
    .mockRejectedValueOnce(new Error("disk full"));
  try {
    await expect(SettingsStore.open(root)).rejects.toThrow("disk full");
    expect(await readFile(file, "utf8")).toBe(text);
  } finally {
    linking.mockRestore();
  }
  expect(await readdir(root)).toEqual(["settings.json"]);
});

test("wake is off by default and its profile-only interval is bounded", () => {
  expect(DEFAULT_SETTINGS.wakeOrchestrator).toBe(false);
  expect(DEFAULT_SETTINGS.wakeIntervalMinutes).toBe(3);
  expect(parseSettingsPatch({ wakeOrchestrator: true, wakeIntervalMinutes: 1 })).toEqual({
    wakeOrchestrator: true,
    wakeIntervalMinutes: 1,
  });
  expect(parseSettingsPatch({ wakeIntervalMinutes: 1440 })).toEqual({ wakeIntervalMinutes: 1440 });
  for (const bad of [0, 1441, 1.5, "3", NaN])
    expect(() => parseSettingsPatch({ wakeIntervalMinutes: bad })).toThrow("Invalid settings");
});

test("permission preferences merge by scope and are purged when a host is removed", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  const worker = { host: "worker", codeFolder: "/code" };
  const other = { host: "other", codeFolder: "/code" };
  await store.update({ registeredHosts: [worker, other] });
  const global = { codex: { level: "workspace" as const } };
  const permission = {
    "host:worker": { codex: { level: "full" as const, identity: "a".repeat(64) } },
  };
  await store.update({ agentPermissions: { global } });
  await expect(store.update({ agentPermissions: permission }, () => false)).resolves.toMatchObject({
    agentPermissions: { global },
  });
  expect(store.get().agentPermissions).toEqual({ global });
  await store.update({ agentPermissions: permission }, () => true);
  expect((await SettingsStore.open(root)).get().agentPermissions).toEqual({
    global,
    ...permission,
  });
  await store.update({ registeredHosts: [other] });
  await expect(store.update({ agentPermissions: permission })).rejects.toThrow(
    "no longer registered",
  );
  await store.update({ registeredHosts: [worker, other] });
  expect(store.get().agentPermissions).toEqual({ global });
  await store.update({ agentPermissions: { global: { codex: null } } });
  expect(store.get().agentPermissions).toEqual({});
  for (const invalid of [
    null,
    [],
    { global: [] },
    { invalid: {} },
    {
      global: { codex: { level: "ask", identity: "a".repeat(64) } },
    },
  ])
    expect(() => parseSettingsPatch({ agentPermissions: invalid })).toThrow("Invalid settings");
});

test("profile-only argument baselines reject a stale queued edit", async () => {
  const store = await SettingsStore.open(await directory());
  await store.update({ agentArguments: { codex: ["old"] } });
  const baseline = { id: "codex", args: ["old"] };
  const first = store.update({ agentArguments: { codex: ["first"] } }, undefined, baseline);
  const stale = store.update({ agentArguments: { codex: ["second"] } }, undefined, baseline);
  await expect(stale).rejects.toThrow("foom-error:settings-edit-conflict");
  expect((await first).agentArguments["codex"]).toEqual(["first"]);
});

test("concurrent permission edits cannot commit a scope the profile parser rejects", async () => {
  const root = await directory();
  const store = await SettingsStore.open(root);
  const level = { level: "ask" as const };
  const global = Object.fromEntries(
    Array.from({ length: 99 }, (_, index) => [`fixture-${index.toString()}`, level]),
  );
  await store.update({ setupComplete: true, agentPermissions: { global } });

  const first = store.update({ agentPermissions: { global: { "fixture-first": level } } });
  const overflow = store.update({ agentPermissions: { global: { "fixture-overflow": level } } });
  await expect(overflow).rejects.toThrow("Too many agent permission choices");
  const saved = await first;
  expect((await SettingsStore.open(root)).get()).toMatchObject({
    setupComplete: true,
    agentPermissions: saved.agentPermissions,
  });
  expect(Object.keys(saved.agentPermissions?.["global"] ?? {})).toHaveLength(100);
  await store.update({ agentPermissions: { global: { "fixture-first": null } } });
  await store.update({ agentPermissions: { global: { "fixture-overflow": level } } });
  expect((await SettingsStore.open(root)).get().agentPermissions?.["global"]).toHaveProperty(
    "fixture-overflow",
    level,
  );
});

test("legacy flat approvals leave room for folder approvals when a profile reopens", async () => {
  const dir = await directory();
  const themeDigests = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`themes/old-${String(index)}.json`, "a".repeat(64)]),
  );
  const existing = { paletteDigest: "b".repeat(64) };
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({
      version: 2,
      settings: {},
      themeDigests: { ...themeDigests, "themes/existing": existing },
    }),
  );
  const store = await SettingsStore.open(dir);
  const approved = { paletteDigest: "c".repeat(64) };
  const config = JSON.stringify({ kind: "settings", interfaceTheme: "user:sky" });
  await store.setConfigBaseline("d".repeat(64), config, { file: "themes/sky", digest: approved });
  const reopened = await SettingsStore.open(dir);
  expect(reopened.configText()).toBe(config);
  expect(reopened.themeDigest("themes/sky")).toEqual(approved);
  expect(reopened.themeDigest("themes/existing")).toEqual(existing);
  expect(reopened.themeDigest("themes/old-0.json")).toBeNull();
});

test("new explicit theme approvals evict the oldest at the profile limit", async () => {
  const dir = await directory();
  const original = { paletteDigest: "a".repeat(64) };
  const themeDigests = Object.fromEntries(
    Array.from({ length: 101 }, (_, index) => [`themes/old-${String(index)}`, original]),
  );
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({ version: 2, settings: {}, themeDigests }),
  );
  const store = await SettingsStore.open(dir);
  expect(store.themeDigest("themes/old-0")).toBeNull();
  expect(store.themeDigest("themes/old-1")).toEqual(original);
  expect(store.themeDigest("themes/old-100")).toEqual(original);
  const approved = { paletteDigest: "b".repeat(64) };
  await store.setThemeDigest("themes/old-1", approved);
  await store.setConfigBaseline("c".repeat(64), '{"kind":"settings"}', {
    file: "themes/new",
    digest: approved,
  });
  const reopened = await SettingsStore.open(dir);
  expect(reopened.themeDigest("themes/old-1")).toEqual(approved);
  expect(reopened.themeDigest("themes/old-2")).toBeNull();
  expect(reopened.themeDigest("themes/old-3")).toEqual(original);
  expect(reopened.themeDigest("themes/old-100")).toEqual(original);
  expect(reopened.themeDigest("themes/new")).toEqual(approved);
});

test("only a main-eligible profile can opt into the persistent shell host", async () => {
  const dir = await directory();
  const store = await SettingsStore.open(dir);
  expect(store.get().persistentShells).toBeFalsy();
  expect(() => parseSettingsPatch({ persistentShells: "true" })).toThrow();
  expect(() => parseSettingsPatch({ localHostAvailable: true })).toThrow();
  await expect(store.update({ persistentShells: true })).rejects.toThrow("unavailable");
  store.setLocalHostAvailable(true);
  await store.update(parseSettingsPatch({ persistentShells: true }));
  expect(store.get()).toMatchObject({ persistentShells: true, localHostAvailable: true });
  const reopened = await SettingsStore.open(dir);
  expect(reopened.get().persistentShells).toBe(true);
  expect(reopened.get().localHostAvailable).toBeUndefined();
  await reopened.update({ persistentShells: false });
  expect((await SettingsStore.open(dir)).get().persistentShells).toBe(false);
});
