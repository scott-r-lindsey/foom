import { acl } from "./local-acl-fixture";
import { randomBytes } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { localEnrollment } from "../../../../src/main/terminals/local-enrollment";
import { safeStorageCipher } from "../../../../src/main/setup/environment";

describe.skipIf(process.platform === "win32")("local profile enrollment", () => {
  const roots: string[] = [];
  async function temporaryProfile() {
    const path = await realpath(await mkdtemp(join(tmpdir(), "p")));
    roots.push(path);
    return path;
  }
  let profile: string;
  let directory: string;
  let file: string;
  const vault = new Map<string, string>();
  const storage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (text: string) => {
      const bytes = randomBytes(64);
      vault.set(bytes.toString("hex"), text);
      return bytes;
    },
    decryptString: (bytes: Buffer) => vault.get(bytes.toString("hex")) ?? "",
  };
  const cipher = safeStorageCipher(storage, "linux");
  beforeEach(async () => {
    profile = await temporaryProfile();
    directory = join(profile, "local-host");
    file = join(directory, "identity");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    acl.denied.clear();
    vault.clear();
    for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
  });

  test("reopens only the original profile and persists only ciphertext", async () => {
    const first = await localEnrollment(profile, cipher);
    expect(first.secret).toHaveLength(32);
    expect(first.socket).toBe(join(directory, "h.sock"));
    expect(await localEnrollment(profile, cipher)).toEqual(first);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const bytes = await readFile(file);
    expect(vault.has(bytes.toString("hex"))).toBe(true);
    expect(bytes.includes(first.secret)).toBe(false);
    expect(bytes.includes(first.secret.toString("hex"))).toBe(false);
    for (let i = 0; i < 3; i++) {
      const other = await temporaryProfile();
      const next = await localEnrollment(other, cipher);
      expect(next.profileId).not.toBe(first.profileId);
      expect(next.secret).not.toEqual(first.secret);
      await copyFile(file, join(other, "local-host", "identity"));
      await expect(localEnrollment(other, cipher)).rejects.toThrow("unavailable");
    }
  });

  test("racing first enrollment never replaces the winning key", async () => {
    const results = await Promise.allSettled([
      localEnrollment(profile, cipher),
      localEnrollment(profile, cipher),
    ]);
    const winner = await localEnrollment(profile, cipher);
    expect(results).toContainEqual({ status: "fulfilled", value: winner });
    for (const result of results)
      if (result.status === "fulfilled") expect(result.value).toEqual(winner);
    expect(vault.size).toBe(1);
  });

  test("refuses insecure or locked keychains and redacts failures", async () => {
    for (const overrides of [
      { getSelectedStorageBackend: () => "basic_text" },
      { getSelectedStorageBackend: () => "unknown" },
      { isEncryptionAvailable: () => false },
      {
        encryptString: () => {
          throw new Error("sensitive detail");
        },
      },
    ]) {
      await expect(
        localEnrollment(profile, safeStorageCipher({ ...storage, ...overrides }, "linux")),
      ).rejects.toThrow(/^Local host enrollment unavailable$/u);
    }
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a plaintext round trip never creates a credential file", async () => {
    const unsafe = {
      ...cipher,
      encrypt: (text: string) => Buffer.from(text),
      decrypt: (bytes: Buffer) => bytes.toString(),
    };
    await expect(localEnrollment(profile, unsafe)).rejects.toThrow("unavailable");
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("checks path bytes, canonical ownership and permissions before writing", async () => {
    await expect(localEnrollment(join(profile, "界".repeat(35)), cipher)).rejects.toThrow(
      "shorter",
    );
    const alias = await temporaryProfile();
    await rm(alias, { recursive: true });
    await symlink(profile, alias);
    await expect(localEnrollment(alias, cipher)).rejects.toThrow("unavailable");
    await chmod(profile, 0o777);
    await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
    await chmod(profile, 0o700);
    vi.spyOn(process, "getuid").mockReturnValue(-1);
    await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
    expect(vault.size).toBe(0);
  });

  test("macOS checks the entire profile chain before creation and private files on reopen", async () => {
    const platform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      for (let path = profile; ; path = dirname(path)) {
        acl.denied.add(path);
        await expect(localEnrollment(profile, cipher)).rejects.toThrow(
          /^Local host enrollment unavailable$/u,
        );
        await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
        acl.denied.clear();
        if (dirname(path) === path) break;
      }
      const first = await localEnrollment(profile, cipher);
      for (const path of [directory, file]) {
        acl.denied.add(path);
        await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
        acl.denied.clear();
      }
      expect(await localEnrollment(profile, cipher)).toEqual(first);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  test("group write requires a sticky ancestor and is never allowed on the profile", async () => {
    const child = join(profile, "p");
    await mkdir(child, { mode: 0o700 });
    await chmod(profile, 0o775);
    await expect(localEnrollment(child, cipher)).rejects.toThrow("unavailable");
    await chmod(profile, 0o1775);
    await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
    await expect(localEnrollment(child, cipher)).resolves.toHaveProperty("profileId");
  });

  test("refuses linked, public or incomplete host directories", async () => {
    await symlink(profile, directory);
    await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
    await rm(directory);
    await mkdir(directory, { mode: 0o700 });
    await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
    await chmod(directory, 0o755);
    await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
    expect(vault.size).toBe(0);
  });

  test.each(["public", "linked", "symlink", "oversized", "corrupt", "empty"])(
    "refuses %s credential without rotation",
    async (kind) => {
      await localEnrollment(profile, cipher);
      if (kind === "public") await chmod(file, 0o644);
      if (kind === "linked") await link(file, join(profile, "link"));
      if (kind === "symlink") {
        await rm(file);
        await symlink(profile, file);
      }
      if (kind === "oversized") await writeFile(file, Buffer.alloc(4097));
      if (kind === "corrupt") await writeFile(file, "corrupt");
      if (kind === "empty") await writeFile(file, "");
      await expect(localEnrollment(profile, cipher)).rejects.toThrow("unavailable");
      expect(vault.size).toBe(1);
    },
  );
});
