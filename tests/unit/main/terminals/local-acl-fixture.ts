import type * as childProcess from "node:child_process";
import { vi } from "vitest";

// Unit runners have no bundled console. Native ACL reads run in the Darwin
// helper tests and the built Electron fixture.
const acl = vi.hoisted(() => ({
  denied: new Set<string>(),
  execFile: vi.fn(
    (_file: string, args: string[], _options: unknown, done: (error: Error | null) => void) => {
      done(args.some((path) => acl.denied.has(path)) ? new Error("private ACL detail") : null);
    },
  ),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
  execFile: acl.execFile,
}));
export { acl };
