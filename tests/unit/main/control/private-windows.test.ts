import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { ForgeTracking } from "../../../../src/main/control/forge-tracking";
import {
  privateDirectory,
  createPrivateFile,
  atomicPrivate,
  readDiscovery,
  verifyLegacyProfileFile,
} from "../../../../src/node-common/private-files";

const run = vi.hoisted(() =>
  vi.fn((_file: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) =>
    Promise.resolve({ stdout: "", stderr: "" }),
  ),
);
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FsPromises>();
  return { ...actual, realpath: vi.fn(actual.realpath) };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<Record<string, unknown>>();
  const execFile = vi.fn();
  Object.defineProperty(execFile, Symbol.for("nodejs.util.promisify.custom"), { value: run });
  return { ...actual, execFile };
});
let root: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  run.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
  if (root) await rm(root, { recursive: true, force: true });
});
it("uses a fixed DACL program with data-only paths and refuses ACL verification failures", async () => {
  root = await mkdtemp(join(tmpdir(), "foom-windows-acl-"));
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const canonical = await realpath(root);
  // Resolve both lookups before the first caller finishes directory provisioning.
  vi.mocked(realpath).mockResolvedValueOnce(canonical).mockResolvedValueOnce(canonical);
  const [directory, concurrent] = await Promise.all([
    privateDirectory(root),
    privateDirectory(root),
  ]);
  expect(concurrent).toBe(directory);
  expect(run).toHaveBeenCalledTimes(2);
  const args: unknown[] = run.mock.calls[0] ?? [];
  expect(args[0]).toBe("powershell.exe");
  expect(args[1]).toEqual([
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    expect.stringContaining("ReparsePoint"),
  ]);
  expect(args[2]).toHaveProperty("env.FOOM_PRIVATE_PATH", directory);
  expect(args[2]).toHaveProperty("env.FOOM_PRIVATE_CREATE", "1");
  const metadata = {
    version: 1,
    endpoint: "http://127.0.0.1:54321/control/v1",
    instanceId: "instance",
  };
  await atomicPrivate(directory, "discovery.json", metadata);
  expect(await readDiscovery(directory)).toEqual(metadata);
  const refused = join(directory, "refused.json");
  run.mockRejectedValueOnce(new Error("owner refused"));
  await expect(createPrivateFile(refused)).rejects.toThrow("owner refused");
  await expect(stat(refused)).rejects.toMatchObject({ code: "ENOENT" });
  run.mockRejectedValueOnce(new Error("DACL refused"));
  await expect(privateDirectory(root)).rejects.toThrow("DACL refused");
});

it("checks legacy profile ownership without changing inherited ACLs and fails closed on denial", async () => {
  root = await mkdtemp(join(tmpdir(), "foom-profile-acl-"));
  const file = join(root, "health.json");
  await writeFile(file, "{}");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  await verifyLegacyProfileFile(file);
  const args: unknown[] = run.mock.calls.at(-1) ?? [];
  expect(args[0]).toBe("powershell.exe");
  expect(args[1]).toContainEqual(expect.stringContaining("S-1-5-32-544"));
  expect(args[2]).toHaveProperty("env.FOOM_PRIVATE_PATH", file);
  expect(args[2]).toHaveProperty("env.FOOM_PRIVATE_CREATE", "0");
  expect(args[2]).toHaveProperty("env.FOOM_PRIVATE_PROFILE", "1");
  run.mockRejectedValueOnce(new Error("other account"));
  await expect(verifyLegacyProfileFile(file)).rejects.toThrow("other account");
});

it("recovers an existing directory after Windows ACL setup times out before applying the DACL", async () => {
  root = await mkdtemp(join(tmpdir(), "foom-acl-retry-"));
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const directory = join(await realpath(root), "control");
  let protectedAcl = false;
  run
    .mockRejectedValueOnce(new Error("PowerShell timed out before SetAccessControl"))
    .mockImplementation((_file, _args, { env }) => {
      if (env["FOOM_PRIVATE_PATH"] === directory) {
        if (env["FOOM_PRIVATE_CREATE"] !== "0") protectedAcl = true;
        if (!protectedAcl) return Promise.reject(new Error("inherited access"));
      }
      return Promise.resolve({ stdout: "", stderr: "" });
    });

  await expect(privateDirectory(root)).rejects.toThrow("PowerShell timed out");
  expect((await stat(directory)).isDirectory()).toBe(true);
  await expect(atomicPrivate(directory, "forge.json", {})).rejects.toThrow("inherited access");
  await expect(stat(join(directory, "forge.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(privateDirectory(root)).resolves.toBe(directory);
  await atomicPrivate(directory, "forge.json", { version: 1, entries: [] });
  expect(await readFile(join(directory, "forge.json"), "utf8")).toBe('{"version":1,"entries":[]}');
});

it.each([false, true])(
  "preserves an existing forge cache after Windows ACL verification times out (new observations: %s)",
  async (trackNew) => {
    root = await mkdtemp(join(tmpdir(), "foom-forge-acl-"));
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const directory = await privateDirectory(root);
    const file = join(directory, "forge.json");
    const saved = {
      version: 1,
      entries: [
        { repository: root, path: join(root, "original"), identity: "owned", branch: "old" },
      ],
    };
    await atomicPrivate(directory, "forge.json", saved);
    run.mockClear().mockRejectedValueOnce(new Error("PowerShell verification timed out"));
    const tracker = await ForgeTracking.open(root, () => Promise.resolve(undefined), vi.fn());
    expect(
      run.mock.calls.map(([command, , { env }]) => [
        command,
        env["FOOM_PRIVATE_PATH"],
        env["FOOM_PRIVATE_CREATE"],
      ]),
    ).toEqual([["powershell.exe", directory, "0"]]);
    if (trackNew)
      tracker.track({ repository: root, path: join(root, "new"), identity: "new", branch: "new" });
    await tracker.close();
    expect(await readFile(file, "utf8")).toBe(JSON.stringify(saved));
  },
);
