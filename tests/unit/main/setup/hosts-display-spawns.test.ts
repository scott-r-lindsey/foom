import type * as childProcess from "node:child_process";
import { expect, test, vi } from "vitest";
import { invalidateLoginPath } from "../../../../src/main/agents/agents";
import { Hosts } from "../../../../src/main/setup/hosts";
import { DEFAULT_SETTINGS } from "../../../../src/main/setup/settings";

const fixture = vi.hoisted(() => ({
  shell: vi.fn(() => Promise.resolve({ stdout: "\0FOOM_PATH\0/fixture/bin\0", stderr: "" })),
  origin: vi.fn(() => Promise.resolve({ stdout: "https://github.com/fixture/repo.git" })),
}));
vi.mock("../../../../src/main/login-shell", () => ({ readLoginShell: fixture.shell }));
vi.mock("../../../../src/main/control/forge-process", () => ({
  resolveForgeExecutable: () => Promise.resolve({ executable: "fixture-git" }),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
  execFile: Object.assign(vi.fn(), {
    [Symbol.for("nodejs.util.promisify.custom")]: fixture.origin,
  }),
}));

test.skipIf(process.platform === "win32")(
  "seven repositories and two hosts share one login shell across all origin checks",
  async () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      registeredHosts: ["alpha", "beta"].map((host) => ({ host, codeFolder: "/code" })),
    };
    const repositories = Array.from({ length: 7 }, (_, index) => ({
      path: `/code/repo-${String(index)}`,
      name: `repo-${String(index)}`,
    }));
    const run = vi.fn(() =>
      Promise.resolve({ ok: false as const, reason: "unreachable" as const }),
    );
    const hosts = new Hosts(
      { get: () => settings, update: vi.fn(() => Promise.resolve(settings)) },
      () => repositories,
      "0.1.0",
      run,
      "a".repeat(32),
    );
    invalidateLoginPath();
    try {
      await Promise.all(repositories.map((repo) => hosts.worktrees(repo.path)));
      expect(fixture.origin).toHaveBeenCalledTimes(21);
      expect(fixture.shell).toHaveBeenCalledTimes(1);
    } finally {
      invalidateLoginPath();
      hosts.dispose();
    }
  },
);
