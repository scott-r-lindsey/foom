import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  buildLaunchEnvironment,
  EnvironmentStore,
  inheritedEnvironment,
  loginEnvironment,
  parseEnvironmentChange,
  safeStorageCipher,
} from "../../../../src/main/setup/environment";
import { IMPORTABLE } from "../../../../src/shared/environment-rules";

const dirs: string[] = [];
async function directory(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "foom-environment-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const cipher = {
  supported: () => true,
  available: () => true,
  encrypt: (text: string) => Buffer.from(`enc:${text}`).reverse(),
  decrypt: (data: Buffer) => {
    const text = Buffer.from(data).reverse().toString();
    if (!text.startsWith("enc:")) throw new Error("Undecryptable");
    return text.slice(4);
  },
};
const change = (name: string, value: string | null, extra: object = {}) => ({
  scope: "all",
  previous: null,
  name,
  value,
  secret: false,
  ...extra,
});

function countingCipher() {
  return {
    supported: cipher.supported,
    available: vi.fn(cipher.available),
    encrypt: vi.fn(cipher.encrypt),
    decrypt: vi.fn(cipher.decrypt),
  };
}

test("settings reads, plain edits, imports and launch layers never access an empty keychain", async () => {
  const counted = countingCipher();
  const dir = await directory();
  const store = await EnvironmentStore.open(dir, counted, {
    read: () => Promise.resolve({ NO_PROXY: ".corp" }),
  });
  for (let tab = 0; tab < 5; tab++) expect(store.state().secrets).toBe(true);
  await store.save(change("REGION", "west"));
  await store.readShell();
  await store.import(["NO_PROXY"]);
  store.layers("codex");
  store.redactions();
  await store.remove("all", "REGION");
  const reopened = await EnvironmentStore.open(dir, counted);
  expect(reopened.state().lists.all).toHaveLength(1);
  expect(counted.available).not.toHaveBeenCalled();
  expect(counted.encrypt).not.toHaveBeenCalled();
  expect(counted.decrypt).not.toHaveBeenCalled();
});

test("secret decisions probe once; status and unchanged ciphertext need no keychain", async () => {
  const counted = countingCipher();
  const dir = await directory();
  const store = await EnvironmentStore.open(dir, counted);
  await store.save(change("TOKEN", "one", { secret: true }));
  expect(counted.available).toHaveBeenCalledTimes(1);
  expect(counted.encrypt).toHaveBeenCalledTimes(1);
  await store.save(change("TOKEN2", "two", { secret: true, scope: "codex" }));
  expect(counted.available).toHaveBeenCalledTimes(2);
  expect(counted.encrypt).toHaveBeenCalledTimes(2);
  await store.save(change("PLAIN", "value"));
  await store.save(change("RENAMED", null, { previous: "TOKEN", secret: true }));
  await store.remove("all", "PLAIN");
  expect(counted.available).toHaveBeenCalledTimes(2);
  expect(counted.encrypt).toHaveBeenCalledTimes(2);
  const reopened = await EnvironmentStore.open(dir, counted);
  expect(counted.available).toHaveBeenCalledTimes(3);
  expect(counted.decrypt).toHaveBeenCalledTimes(2);
  reopened.state();
  reopened.state();
  expect(reopened.layers("codex")).toEqual([
    [{ name: "RENAMED", value: "one" }],
    [{ name: "TOKEN2", value: "two" }],
  ]);
  expect(counted.available).toHaveBeenCalledTimes(3);
  const locked = countingCipher();
  locked.available.mockReturnValue(false);
  await EnvironmentStore.open(dir, locked);
  expect(locked.available).toHaveBeenCalledOnce();
  expect(locked.decrypt).not.toHaveBeenCalled();
  locked.available.mockClear();
  locked.available.mockImplementation(() => {
    throw new Error("locked");
  });
  await EnvironmentStore.open(dir, locked);
  expect(locked.available).toHaveBeenCalledOnce();
  await reopened.remove("all", "RENAMED");
  expect(counted.encrypt).toHaveBeenCalledTimes(2);
});

test("changed secret edits and imports replace ciphertext and survive reopening", async () => {
  const counted = countingCipher();
  const dir = await directory();
  const store = await EnvironmentStore.open(dir, counted, {
    read: () => Promise.resolve({ HTTPS_PROXY: "http://user:new@proxy:80", NO_PROXY: ".corp" }),
  });
  await store.save(change("HTTPS_PROXY", "http://user:old@proxy:80"));
  await store.save(change("TOKEN", "old", { secret: true }));
  await store.save(change("TOKEN", "new", { secret: true, previous: "TOKEN" }));
  expect(counted.available).toHaveBeenCalledTimes(3);
  expect(counted.encrypt).toHaveBeenCalledTimes(3);
  await store.readShell();
  await store.import(["HTTPS_PROXY", "NO_PROXY"]);
  expect(counted.available).toHaveBeenCalledTimes(4);
  expect(counted.encrypt).toHaveBeenCalledTimes(4);
  await store.readShell();
  await store.import(["HTTPS_PROXY", "NO_PROXY"]);
  expect(counted.available).toHaveBeenCalledTimes(4);
  expect(counted.encrypt).toHaveBeenCalledTimes(4);
  const reopened = await EnvironmentStore.open(dir, counted);
  expect(reopened.layers("shell")).toEqual([
    [
      { name: "HTTPS_PROXY", value: "http://user:new@proxy:80" },
      { name: "TOKEN", value: "new" },
      { name: "NO_PROXY", value: ".corp" },
    ],
  ]);
  await reopened.save(change("TOKEN", "plain", { previous: "TOKEN" }));
  expect(reopened.state().lists.all[1]).toEqual({ name: "TOKEN", value: "plain", secret: false });
  const stored = await readFile(path.join(dir, "environment.json"), "utf8");
  expect(stored).not.toContain("user:new");
  expect(counted.encrypt).toHaveBeenCalledTimes(4);
});

test("advertised secret support still refuses unavailable encryption without persisting", async () => {
  const counted = countingCipher();
  counted.available.mockReturnValue(false);
  const dir = await directory();
  const store = await EnvironmentStore.open(dir, counted);
  expect(store.state().secrets).toBe(true);
  await expect(store.save(change("TOKEN", "private", { secret: true }))).rejects.toThrow(
    "Secrets need the system keychain, which is unavailable",
  );
  expect(counted.available).toHaveBeenCalledOnce();
  expect(counted.encrypt).not.toHaveBeenCalled();
  expect(store.state().lists.all).toEqual([]);
  await expect(readFile(path.join(dir, "environment.json"))).rejects.toThrow();
  counted.available.mockReturnValue(true);
  await store.save(change("TOKEN", "private", { secret: true }));
  expect(counted.available).toHaveBeenCalledTimes(2);
});

test("safeStorage support reporting never probes encryption on any platform", () => {
  for (const platform of ["darwin", "win32", "linux"] as const) {
    for (const backend of ["basic_text", "unknown", "gnome_libsecret", "kwallet6"]) {
      const storage = {
        isEncryptionAvailable: vi.fn(() => true),
        getSelectedStorageBackend: vi.fn(() => backend),
        encryptString: vi.fn((value: string) => Buffer.from(value)),
        decryptString: vi.fn((value: Buffer) => value.toString()),
      };
      const adapter = safeStorageCipher(storage, platform);
      expect(adapter.supported()).toBe(
        platform !== "linux" || ["gnome_libsecret", "kwallet6"].includes(backend),
      );
      expect(storage.isEncryptionAvailable).not.toHaveBeenCalled();
      expect(storage.encryptString).not.toHaveBeenCalled();
      expect(storage.decryptString).not.toHaveBeenCalled();
      expect(adapter.available()).toBe(platform !== "linux" || backend !== "basic_text");
    }
  }
  const storage = {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  };
  expect(safeStorageCipher(storage, "linux").supported()).toBe(false);
  expect(safeStorageCipher(storage, "darwin").available()).toBe(false);
});

test("a global proxy reaches shells and agents; agent layers override and stay their own", async () => {
  const store = await EnvironmentStore.open(await directory(), cipher, { windows: false });
  await store.save(change("HTTPS_PROXY", "http://proxy.corp:8080"));
  await store.save(change("SHARED", "global"));
  await store.save(change("SHARED", "codex", { scope: "codex" }));
  await store.save(change("CODEX_ONLY", "1", { scope: "codex" }));
  const base = { PATH: "/usr/bin", HOME: "/home/me" };
  const shell = buildLaunchEnvironment({ layers: store.layers("shell"), base, windows: false });
  const claude = buildLaunchEnvironment({ layers: store.layers("claude"), base, windows: false });
  const codex = buildLaunchEnvironment({ layers: store.layers("codex"), base, windows: false });
  for (const { env } of [shell, claude, codex])
    expect(env["HTTPS_PROXY"]).toBe("http://proxy.corp:8080");
  expect(shell.env["SHARED"]).toBe("global");
  expect(claude.env["SHARED"]).toBe("global");
  expect(codex.env["SHARED"]).toBe("codex");
  expect(claude.env["CODEX_ONLY"]).toBeUndefined();
  expect(codex.env["CODEX_ONLY"]).toBe("1");
  expect(shell.env["PATH"]).toBeUndefined();
  expect(codex.names.sort()).toEqual(
    ["CODEX_ONLY", "HTTPS_PROXY", "NO_PROXY", "SHARED", "no_proxy"].sort(),
  );
});

test("loopback joins NO_PROXY and no_proxy, keeping the user's entries, only with a proxy", () => {
  const proxied = buildLaunchEnvironment({
    layers: [[{ name: "NO_PROXY", value: ".corp, 10.0.0.0/8,localhost" }]],
    base: { HTTP_PROXY: "http://proxy:1", no_proxy: "internal" },
    windows: false,
  });
  expect(proxied.env["NO_PROXY"]).toBe("internal,.corp,10.0.0.0/8,localhost,127.0.0.1,::1");
  expect(proxied.env["no_proxy"]).toBe(proxied.env["NO_PROXY"]);
  const direct = buildLaunchEnvironment({ layers: [[{ name: "A", value: "1" }]], base: {} });
  expect(direct.env).toEqual({ A: "1" });
  // An empty agent value turns an inherited proxy off for that agent.
  const off = buildLaunchEnvironment({
    layers: [[{ name: "HTTPS_PROXY", value: "" }]],
    base: { HTTPS_PROXY: "http://proxy:1" },
    windows: false,
  });
  expect(off.env).toEqual({ HTTPS_PROXY: "" });
});

test("PATH layers only prepend, after Foom's directory; reserved variables win", () => {
  const { env, names } = buildLaunchEnvironment({
    layers: [[{ name: "PATH", value: "/global/a:/global/b" }], [{ name: "PATH", value: "/agent" }]],
    base: { PATH: "/usr/bin" },
    path: "/login/bin",
    pathFirst: "/foom/cli",
    foom: { FOOM_SESSION: "s" },
    windows: false,
  });
  expect(env["PATH"]).toBe("/foom/cli:/agent:/global/a:/global/b:/login/bin");
  expect(env["FOOM_SESSION"]).toBe("s");
  expect(names).toEqual(["PATH"]);
  expect(
    buildLaunchEnvironment({ layers: [], base: { PATH: "/usr/bin" }, path: "/login" }).env,
  ).toEqual({ PATH: "/login" });
});

test("launch validates every variable again", () => {
  for (const layer of [
    [{ name: "FOOM_TOKEN", value: "x" }],
    [{ name: "NODE_OPTIONS", value: "--require x" }],
    [{ name: "PATH", value: "relative" }],
    [{ name: "HTTPS_PROXY", value: "proxy:8080" }],
  ])
    expect(() => buildLaunchEnvironment({ layers: [layer], base: {}, windows: false })).toThrow();
});

test("Windows names are case-insensitive and reuse the inherited spelling", async () => {
  const { env, names } = buildLaunchEnvironment({
    layers: [
      [
        { name: "https_proxy", value: "http://p:1" },
        { name: "PATH", value: "C:\\Tools" },
      ],
    ],
    base: { Path: "C:\\Windows", HTTPS_PROXY: "http://old:1", No_Proxy: "corp" },
    windows: true,
  });
  expect(env).toEqual({
    HTTPS_PROXY: "http://p:1",
    Path: "C:\\Tools;C:\\Windows",
    No_Proxy: "corp,localhost,127.0.0.1,::1",
  });
  expect(names).toEqual(["HTTPS_PROXY", "Path", "No_Proxy"]);
  const store = await EnvironmentStore.open(await directory(), cipher, { windows: true });
  await store.save(change("Proxy_Name", "1"));
  await expect(store.save(change("PROXY_NAME", "2"))).rejects.toThrow("already in this list");
  expect((await store.remove("all", "proxy_name")).lists.all).toEqual([]);
});

test("secrets are encrypted at rest, masked in replies, renamed without reading, and redacted", async () => {
  const dir = await directory();
  const store = await EnvironmentStore.open(dir, cipher, { windows: false });
  const state = await store.save(change("HTTPS_PROXY", "http://sam:hunter2@proxy:3128"));
  expect(state.lists.all).toEqual([{ name: "HTTPS_PROXY", value: null, secret: true }]);
  await store.save(change("API_TOKEN", "tok-123456", { secret: true }));
  await store.save(change("API_KEY", null, { previous: "API_TOKEN", secret: true }));
  await expect(store.save(change("API_KEY", null, { previous: "API_KEY" }))).rejects.toThrow(
    "Enter a value",
  );
  await expect(store.save(change("NEW", null))).rejects.toThrow("Enter a value");
  const file = await readFile(path.join(dir, "environment.json"), "utf8");
  expect(file).not.toContain("hunter2");
  expect(file).not.toContain("tok-123456");
  expect(JSON.stringify(store.state())).not.toContain("hunter2");
  expect(store.redactions()).toEqual(
    expect.arrayContaining([
      "http://sam:hunter2@proxy:3128",
      "sam:hunter2",
      "hunter2",
      "tok-123456",
    ]),
  );
  expect(store.redactions()).not.toContain("sam");
  await store.save(change("TOKEN_URL", "http://tok%21en@h", { scope: "codex" }));
  expect(store.redactions()).toEqual(expect.arrayContaining(["tok%21en", "tok!en"]));
  await store.remove("codex", "TOKEN_URL");
  const reopened = await EnvironmentStore.open(dir, cipher, { windows: false });
  expect(reopened.layers("shell")).toEqual([
    [
      { name: "HTTPS_PROXY", value: "http://sam:hunter2@proxy:3128" },
      { name: "API_KEY", value: "tok-123456" },
    ],
  ]);
});

test("secrets are refused without OS encryption, and a failed write changes nothing", async () => {
  const dir = await directory();
  const unavailable = { ...cipher, supported: () => false, available: () => false };
  const store = await EnvironmentStore.open(dir, unavailable, { windows: false });
  expect(store.state().secrets).toBe(false);
  await expect(store.save(change("A", "x", { secret: true }))).rejects.toThrow("keychain");
  await expect(store.save(change("P", "http://u:p@h:1"))).rejects.toThrow("keychain");
  expect(store.state().lists.all).toEqual([]);
  await store.save(change("A", "plain"));
  expect(store.state().lists.all).toEqual([{ name: "A", value: "plain", secret: false }]);
  await rm(dir, { recursive: true });
  await writeFile(dir, "not a directory");
  await expect(store.save(change("B", "x"))).rejects.toThrow();
  expect(store.state().lists.all).toHaveLength(1);
});

test("loading drops invalid, duplicate, plain-credential and undecryptable rows", async () => {
  const dir = await directory();
  await writeFile(
    path.join(dir, "environment.json"),
    JSON.stringify({
      version: 1,
      lists: {
        all: [
          { name: "GOOD", value: "1" },
          { name: "GOOD", value: "2" },
          { name: "LD_PRELOAD", value: "/x.so" },
          { name: "LEAK", value: "http://u:p@h:1" },
          { name: "BROKEN", secret: true, cipher: "AAAA" },
          { name: "NUMBER", value: 3 },
          "nonsense",
        ],
        codex: "nonsense",
        claude: [{ name: "S", secret: true, cipher: cipher.encrypt("v").toString("base64") }],
      },
    }),
  );
  const store = await EnvironmentStore.open(dir, cipher, { windows: false });
  expect(store.state().lists).toEqual({
    all: [{ name: "GOOD", value: "1", secret: false }],
    claude: [{ name: "S", value: null, secret: true }],
    codex: [],
  });
  const locked = await EnvironmentStore.open(dir, { ...cipher, available: () => false });
  expect(locked.state().lists["claude"]).toEqual([]);
  await writeFile(path.join(dir, "environment.json"), "{");
  expect((await EnvironmentStore.open(dir, cipher)).state().lists.all).toEqual([]);
  await writeFile(path.join(dir, "environment.json"), JSON.stringify({ version: 2, lists: {} }));
  expect((await EnvironmentStore.open(dir, cipher)).state().lists.all).toEqual([]);
});

test("edits replace in place, refuse stale rows and full lists, and serialize", async () => {
  const dir = await directory();
  const store = await EnvironmentStore.open(dir, cipher, { windows: false });
  await Promise.all([store.save(change("A", "1")), store.save(change("B", "2"))]);
  await store.save(change("A2", "3", { previous: "A" }));
  expect(store.state().lists.all.map((row) => row.name)).toEqual(["A2", "B"]);
  await expect(store.save(change("C", "1", { previous: "GONE" }))).rejects.toThrow(
    "GONE is no longer in this list",
  );
  await expect(store.save(change("B", "1"))).rejects.toThrow("B is already in this list");
  for (let index = 2; index < 64; index++) await store.save(change(`V${String(index)}`, "x"));
  await expect(store.save(change("FULL", "x"))).rejects.toThrow("at most 64");
  expect((await readdir(dir)).filter((file) => file.endsWith(".tmp"))).toEqual([]);
});

test("import offers only valid proxy and certificate variables and adds only picked ones", async () => {
  const read = vi.fn(() =>
    Promise.resolve({
      HTTPS_PROXY: "http://me:pw@proxy:8080",
      https_proxy: "http://other:1",
      HTTP_PROXY: "not a url",
      NO_PROXY: ".corp",
      SSL_CERT_FILE: "/certs/root.pem",
      AWS_SECRET_ACCESS_KEY: "never",
    }),
  );
  const store = await EnvironmentStore.open(await directory(), cipher, { windows: true, read });
  await store.save(change("NO_PROXY", ".corp"));
  await store.save(change("SSL_CERT_FILE", "/old.pem"));
  await expect(store.import(["HTTPS_PROXY"])).rejects.toThrow("Read the login shell again");
  await store.save(change("HTTPS_PROXY", "http://me:pw@proxy:8080"));
  expect((await store.readShell())[0]).toEqual({
    name: "HTTPS_PROXY",
    display: "••••••••",
    status: "same",
  });
  await store.remove("all", "HTTPS_PROXY");
  expect(await store.readShell()).toEqual([
    { name: "HTTPS_PROXY", display: "http://me:••••@proxy:8080", status: "new" },
    { name: "NO_PROXY", display: ".corp", status: "same" },
    { name: "SSL_CERT_FILE", display: "/certs/root.pem", status: "replaces" },
  ]);
  await expect(store.import(["AWS_SECRET_ACCESS_KEY"])).rejects.toThrow("Read the login shell");
  await expect(store.import("HTTPS_PROXY")).rejects.toThrow("Invalid import");
  const state = await store.import(["HTTPS_PROXY", "SSL_CERT_FILE"]);
  expect(state.lists.all).toEqual([
    { name: "NO_PROXY", value: ".corp", secret: false },
    { name: "SSL_CERT_FILE", value: "/certs/root.pem", secret: false },
    { name: "HTTPS_PROXY", value: null, secret: true },
  ]);
  await expect(store.import(["NO_PROXY"])).rejects.toThrow("Read the login shell again");
  read.mockRejectedValueOnce(new Error("secret detail"));
  await expect(store.readShell()).rejects.toThrow("Unable to read the login shell");
});

test("the login shell runs one fixed program and only importable names come back", async () => {
  const run = vi.fn(
    (_file: string, args: readonly string[], _options: object): Promise<{ stdout: string }> => {
      expect(args[0]).toBe("-ilc");
      expect(args[1]).not.toMatch(/AWS|PATH/);
      const values = IMPORTABLE.map((name) => (name === "HTTPS_PROXY" ? "http://p:1" : ""));
      return Promise.resolve({ stdout: `motd\0FOOM_ENV\0${values.join("\0")}\0` });
    },
  );
  if (process.platform !== "win32")
    expect(await loginEnvironment(run, "linux")).toEqual({ HTTPS_PROXY: "http://p:1" });
  run.mockResolvedValueOnce({ stdout: "no marker" });
  if (process.platform !== "win32") await expect(loginEnvironment(run, "linux")).rejects.toThrow();
  expect(
    await loginEnvironment(run, "win32", { https_proxy: "http://w:1", OTHER: "x", NO_PROXY: "" }),
  ).toEqual({ HTTPS_PROXY: "http://w:1" });
});

test("helpers: change parsing, inherited scrub and the safeStorage adapter", () => {
  expect(() => parseEnvironmentChange({ ...change("A", "1"), name: 1 })).toThrow();
  expect(() =>
    parseEnvironmentChange({ ...change("A", "1"), previous: "x".repeat(300) }),
  ).toThrow();
  expect(parseEnvironmentChange(change("A", null, { previous: "B" }))).toMatchObject({
    previous: "B",
    value: null,
  });
  expect(
    inheritedEnvironment({ A: "1", npm_x: "2", ELECTRON_RUN: "3", FOOM_X: "4", CLAUDECODE: "1" }),
  ).toEqual({ A: "1" });
  const storage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "basic_text",
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (data: Buffer) => data.toString(),
  };
  const adapter = safeStorageCipher(storage);
  expect(adapter.available()).toBe(process.platform !== "linux");
  expect(
    safeStorageCipher({
      ...storage,
      getSelectedStorageBackend: () => "gnome_libsecret",
    }).available(),
  ).toBe(true);
  expect(adapter.decrypt(adapter.encrypt("x"))).toBe("x");
});

test("manifest-only agent environment persists encrypted secrets and applies only to that agent", async () => {
  const dir = await directory();
  const store = await EnvironmentStore.open(dir, cipher);
  await store.save(change("REGION", "global"));
  await store.save(change("REGION", "plugin", { scope: "fixture-agent" }));
  const saved = await store.save(
    change("API_TOKEN", "private-value", { scope: "fixture-agent", secret: true }),
  );
  expect(saved.lists["fixture-agent"]).toEqual([
    { name: "REGION", value: "plugin", secret: false },
    { name: "API_TOKEN", value: null, secret: true },
  ]);
  expect(await readFile(path.join(dir, "environment.json"), "utf8")).not.toContain("private-value");
  const reopened = await EnvironmentStore.open(dir, cipher);
  expect(reopened.layers("fixture-agent")).toEqual([
    [{ name: "REGION", value: "global" }],
    [
      { name: "REGION", value: "plugin" },
      { name: "API_TOKEN", value: "private-value" },
    ],
  ]);
  expect(reopened.layers("other-agent")).toEqual([[{ name: "REGION", value: "global" }], []]);
  expect(reopened.redactions()).toContain("private-value");
  for (const scope of ["../fixture", "constructor", "__proto__", "shell"])
    await expect(reopened.save(change("BAD", "value", { scope }))).rejects.toThrow(
      "Invalid environment list",
    );
  await reopened.remove("fixture-agent", "API_TOKEN");
  expect(reopened.redactions()).not.toContain("private-value");
});

test.each(["claude", "codex", "agy", "copilot", "opencode", "pi", "custom-agent"])(
  "%s uses the same optional Environment storage and retains ciphertext on unrelated edits",
  async (id) => {
    const root = await directory();
    const counted = countingCipher();
    const encrypted = cipher.encrypt("private-value").toString("base64");
    const lists = { [id]: [{ name: "TOKEN", secret: true, cipher: encrypted }] };
    const file = path.join(root, "environment.json");
    await writeFile(file, JSON.stringify({ version: 1, lists }));
    const store = await EnvironmentStore.open(root, counted);
    expect(Object.keys(store.state().lists).sort()).toEqual(["all", id].sort());
    expect(store.state().lists[id]).toEqual([{ name: "TOKEN", secret: true, value: null }]);
    expect(store.layers(id)[1]).toEqual([{ name: "TOKEN", value: "private-value" }]);
    expect(store.layers("unconfigured")[1]).toEqual([]);
    await store.save(change("PLAIN", "value"));
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    expect(saved).toEqual({
      version: 1,
      lists: { ...lists, all: [{ name: "PLAIN", value: "value" }] },
    });
    expect(counted.encrypt).not.toHaveBeenCalled();
    const reopened = await EnvironmentStore.open(root, counted);
    expect(reopened.layers(id)).toEqual(store.layers(id));
  },
);

test("row revisions reject stale edits and removals without affecting other rows", async () => {
  const store = await EnvironmentStore.open(await directory(), cipher);
  await store.save(change("REGION", "west"));
  await store.save(change("SERVICE_TOKEN", "fixture-secret", { secret: true }));
  const [region, secret] = store.state(true).lists.all;
  if (region?.revision === undefined || secret?.revision === undefined)
    throw new Error("Expected revisions for both saved rows");
  expect(secret).toMatchObject({ value: null, secret: true });
  expect(store.state().lists.all[0]).not.toHaveProperty("revision");
  const first = store.save(
    change("REGION", "east", { previous: "REGION", revision: region.revision }),
  );
  const stale = store.remove("all", "REGION", region.revision);
  await expect(stale).rejects.toThrow("foom-error:settings-edit-conflict");
  await first;
  await store.remove("all", "SERVICE_TOKEN", secret.revision);
  await expect(store.remove("all", "REGION", -1)).rejects.toThrow("Invalid environment revision");
  await expect(
    store.save(change("REGION", "north", { previous: "REGION", revision: -1 })),
  ).rejects.toThrow("Invalid environment revision");
  expect(store.state().lists.all).toEqual([{ name: "REGION", value: "east", secret: false }]);
});
