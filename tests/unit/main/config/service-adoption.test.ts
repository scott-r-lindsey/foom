import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { loadPlacements } from "../../../../src/main/window/window-placement";
import { SettingsStore } from "../../../../src/main/setup/settings";
import { ConfigFiles } from "../../../../src/main/config/files";
import { digest } from "../../../../src/main/config/layout";
import { fixture, palette, theme } from "./service-fixture";

async function saveLegacyWindow(profile: string) {
  await writeFile(
    join(profile, "windows.json"),
    JSON.stringify([
      {
        id: "board",
        display: 1,
        maximized: false,
        scale: 175,
        bounds: { x: 0, y: 0, width: 1000, height: 800 },
      },
    ]),
  );
}

async function startupConfig(profile: string, store: SettingsStore) {
  const placements = await loadPlacements(profile);
  const legacy = store.legacyConfig();
  const scale = legacy?.interfaceScale ?? placements[0]?.scale;
  return scale === undefined ? legacy : { ...legacy, interfaceScale: scale };
}

test("workspace backfill after config creation fails preserves window zoom on restart", async () => {
  const f = await fixture();
  const profile = join(f.root, "profile");
  await mkdir(profile);
  const file = join(profile, "settings.json");
  const metadata = { version: 1, remoteProfile: "a".repeat(32) };
  await writeFile(file, JSON.stringify({ ...metadata, settings: { setupComplete: true } }));
  await saveLegacyWindow(profile);
  await writeFile(f.folder, "config root is a file");
  const first = await SettingsStore.open(profile);
  await expect(f.service.initialize(await startupConfig(profile, first))).rejects.toThrow(
    "not a folder",
  );
  // initializeWorkspace records forge availability even when config could not attach.
  expect(first.get().showPullRequests).toBeUndefined();
  await first.update({ showPullRequests: false });
  const saved: unknown = JSON.parse(await readFile(file, "utf8"));

  // Stop before saving placements and restore config access for the next launch.
  await rm(f.folder);
  const store = await SettingsStore.open(profile);
  const values = await f.service.initialize(await startupConfig(profile, store));
  await store.attachConfig((patch) => f.service.write(patch), values, f.baseline());
  expect(store.get().interfaceScale).toBe(175);
  expect(store.get().showPullRequests).toBe(false);
  expect(saved).toEqual({
    ...metadata,
    settings: { setupComplete: true, showPullRequests: false },
  });
  expect(JSON.parse(await f.read("settings.json"))).toEqual({
    kind: "settings",
    interfaceScale: 175,
  });
});

test.each([
  { nickname: "Build\u3164Box", safe: false },
  { nickname: "Build Box", safe: true },
])(
  "interrupted v1 startup with safe nickname = $safe preserves window zoom",
  async ({ nickname, safe }) => {
    const f = await fixture();
    const profile = join(f.root, "profile");
    await mkdir(profile);
    const file = join(profile, "settings.json");
    const host = { host: "worker", codeFolder: "~/foom" };
    const named = { ...host, nickname };
    const metadata = { version: 1, remoteProfile: "a".repeat(32) };
    await writeFile(file, JSON.stringify({ ...metadata, settings: { registeredHosts: [named] } }));
    await saveLegacyWindow(profile);

    // Stop before config initialization, then start again from the saved profile.
    await SettingsStore.open(profile);
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    const store = await SettingsStore.open(profile);
    const values = await f.service.initialize(await startupConfig(profile, store));
    await store.attachConfig((patch) => f.service.write(patch), values, f.baseline());
    expect(store.get().interfaceScale).toBe(175);
    expect(JSON.parse(await f.read("settings.json"))).toEqual({
      kind: "settings",
      interfaceScale: 175,
    });
    expect(saved).toEqual({ ...metadata, settings: { registeredHosts: [safe ? named : host] } });
  },
);

for (const version of ["missing", "corrupt", 1, 2] as const) {
  test(`a ${String(version)} profile adopts existing bytes through ordinary approval`, async () => {
    const f = await fixture();
    const profile = join(f.root, "profile");
    await mkdir(profile);
    if (version !== "missing")
      await writeFile(
        join(profile, "settings.json"),
        version === "corrupt"
          ? "{"
          : JSON.stringify({
              version,
              settings: {
                interfaceTheme: "eclipse-light",
                interfaceScale: 110,
                agentArguments: { claude: ["--verbose"], codex: [], agy: [] },
              },
            }),
      );
    const store = await SettingsStore.open(profile);
    await mkdir(f.folder);
    const text =
      '{ "kind": "settings", "interfaceTheme": "eclipse-dark", "terminalFontSize": 19 }\n';
    await f.write("settings.json", text);
    const values = await f.service.initialize(store.legacyConfig());
    await store.attachConfig((patch) => f.service.write(patch), values, f.baseline());
    expect(await f.read("settings.json")).toBe(text);
    expect(store.get()).toMatchObject({
      interfaceTheme: "eclipse-dark",
      terminalFontSize: 19,
      interfaceScale: 100,
    });
    expect(f.baseline()).toBe(digest(text));
    expect(f.service.status().pending).toBeNull();
    expect(JSON.parse(await readFile(join(profile, "settings.json"), "utf8"))).toMatchObject({
      version: 2,
    });
  });
}

test("adoption holds off switches and arguments without rewriting or approving the file", async () => {
  const f = await fixture();
  await mkdir(f.folder);
  const text = JSON.stringify({
    kind: "settings",
    hooks: false,
    agentArguments: { claude: [], codex: ["--model", "proposal"], agy: [] },
  });
  await f.write("settings.json", text);
  expect(
    await f.service.initialize({
      interfaceTheme: "eclipse-light",
      agentArguments: { claude: ["--verbose"], codex: [], agy: [] },
    }),
  ).toEqual({});
  expect(f.service.status().pending?.detail).toBe("hooks: on → off, agentArguments.codex");
  expect(await f.read("settings.json")).toBe(text);
  expect(f.baseline()).toBeNull();
  await f.decide("keep");
  expect(JSON.parse(await f.read("settings.json"))).toEqual({ kind: "settings" });
});

test("adoption holds attention-conflicting theme selection", async () => {
  const f = await fixture();
  await mkdir(join(f.folder, "themes"), { recursive: true });
  const text = JSON.stringify({ kind: "settings", interfaceTheme: "user:warned" });
  await f.write("settings.json", text);
  await f.write(
    "themes/warned",
    theme("Warned", { ...palette.colors, attention: palette.colors.ink }),
  );
  expect(await f.service.initialize()).toEqual({});
  expect(f.service.status().pending?.detail).toBe("interfaceTheme: attention-distinctness");
  expect(await f.read("settings.json")).toBe(text);
  expect(f.baseline()).toBeNull();
});

test("another profile creating settings during initialization wins byte for byte", async () => {
  const f = await fixture();
  const text = '{ "kind": "settings", "interfaceTheme": "eclipse-dark" }\n';
  const files = new ConfigFiles({ root: f.folder });
  const create = files.createFile.bind(files);
  const publish = vi
    .spyOn(ConfigFiles.prototype, "createFile")
    .mockImplementationOnce(async (relative, content) => {
      await f.write("settings.json", text);
      return create(relative, content);
    });
  try {
    expect(await f.service.initialize({ interfaceTheme: "eclipse-light" })).toEqual({
      interfaceTheme: "eclipse-dark",
    });
    expect(await f.read("settings.json")).toBe(text);
  } finally {
    publish.mockRestore();
  }
});

test("failed initial publication cleans its private temporary file", async () => {
  const f = await fixture();
  await mkdir(f.folder);
  const files = new ConfigFiles({ root: f.folder });
  await expect(files.createFile("missing/settings.json", "{}")).rejects.toThrow();
  await expect(files.createFile("x".repeat(300), "{}")).rejects.toThrow();
  const { readdir } = await import("node:fs/promises");
  expect(await readdir(f.folder)).toEqual([]);
});

test("argument migration never rewrites a replacement captured while reading the approved baseline", async () => {
  const original = '{ "kind": "settings", "terminalFontSize": 19 }\n';
  const proposal = '{ "kind": "settings", "interfaceTheme": "eclipse-dark", "hooks": false }\n';
  const agentArguments = { claude: [], codex: ["--model", "approved"], agy: [] };
  const f = await fixture({ baseline: digest(original), appliedText: original });
  await mkdir(f.folder);
  await f.write("settings.json", original);
  const { rename } = await import("node:fs/promises");
  const files = new ConfigFiles({ root: f.folder });
  const read = files.read.bind(files);
  let settingsReads = 0;
  const reader = vi.spyOn(ConfigFiles.prototype, "read").mockImplementation(async (relative) => {
    const bytes = await read(relative);
    if (relative === "settings.json" && ++settingsReads === 2) {
      await f.write("replacement.tmp", proposal);
      await rename(join(f.folder, "replacement.tmp"), join(f.folder, "settings.json"));
    }
    return bytes;
  });
  try {
    expect(await f.service.initialize({ agentArguments })).toEqual({
      terminalFontSize: 19,
      agentArguments,
    });
    expect(await f.read("settings.json")).toBe(proposal);
    expect(f.service.status().pending).toMatchObject({
      id: digest(proposal),
      detail: "hooks: on → off, agentArguments.codex",
    });
    expect(JSON.parse(f.copy() ?? "null")).toMatchObject({ agentArguments });
  } finally {
    reader.mockRestore();
  }
});
