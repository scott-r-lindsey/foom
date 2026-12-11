import fs from "node:fs";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitSync } from "../../../helpers/git.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreviewBroker, PREVIEW_LIMITS } from "../../../../src/main/control/previews";
import type {
  AgentPreview,
  PreviewAudit,
  PreviewBackend,
} from "../../../../src/main/control/previews";
import type { Principal } from "../../../../src/main/control/types";
import { ControlError, identifier, object } from "../../../../src/shared/control-validation";

import type { PreviewPlacement } from "../../../../src/shared/previews";

class Board implements PreviewBackend {
  landing: string | null = "t2";
  empty = ["t2", "t3"];
  focused = "t1";
  previews = new Map<string, { preview: AgentPreview; tile: string | null }>();
  open(_actor: Principal, preview: AgentPreview, sidebar: boolean): Promise<PreviewPlacement> {
    if (this.visible(preview.previewId)) return Promise.resolve("existing");
    const tile = sidebar ? null : (this.landing ?? this.empty[0] ?? null);
    const placement = tile === null ? "sidebar" : tile === this.landing ? "landing" : "empty";
    if (tile) {
      this.empty = this.empty.filter((id) => id !== tile);
      if (tile === this.landing) this.landing = null;
    }
    this.previews.set(preview.previewId, { preview, tile });
    return Promise.resolve(placement);
  }
  close(id: string) {
    const tile = this.previews.get(id)?.tile;
    if (tile) {
      this.empty.push(tile);
      this.landing = tile;
    }
    this.previews.delete(id);
    return Promise.resolve();
  }
  visible(id: string) {
    return this.previews.get(id)?.tile != null;
  }
  has(id: string) {
    return this.previews.has(id);
  }
}
let root: string;
let tree: string;
let actor: Principal;
let board: Board;
let events: PreviewAudit[];
let now: number;
let active: ReturnType<typeof vi.fn<(actor: Principal) => void>>;
let audit: ReturnType<typeof vi.fn<(event: PreviewAudit) => Promise<void>>>;
let broker: PreviewBroker;
const open = (path: string, who = actor) => broker.call(who, "open_preview", { path });
const id = (result: unknown) => identifier(object(result)["previewId"]);
const list = (who = actor) => broker.call(who, "list_previews", {});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "foom-preview-broker-"));
  tree = join(root, "tree");
  mkdirSync(join(tree, "docs"), { recursive: true });
  mkdirSync(join(root, "other"));
  gitSync(["init", "-q"], { cwd: tree });
  writeFileSync(join(tree, "docs", "plan.md"), "# plan");
  writeFileSync(join(tree, "mockup.html"), "<h1>mock</h1>");
  for (let i = 0; i < 8; i++) writeFileSync(join(tree, `p${String(i)}.md`), `# ${String(i)}`);
  writeFileSync(join(tree, "notes.txt"), "text");
  writeFileSync(join(tree, ".env.md"), "SECRET=1");
  writeFileSync(join(root, "other", "secret.md"), "outside");
  actor = {
    grantedAt: "2026-10-15T00:00:00.000Z",
    generation: "g1",
    sessionId: "s1",
    role: "agent",
    terminalId: "t1",
    parentId: null,
    repository: tree,
    worktree: tree,
  };
  board = new Board();
  events = [];
  now = 0;
  active = vi.fn();
  audit = vi.fn((event) => {
    events.push(event);
    return Promise.resolve();
  });
  broker = new PreviewBroker(board, audit, active, () => now);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
it("fills landing then empty then sidebar without changing focus or adding tiles", async () => {
  expect(await open("mockup.html")).toMatchObject({
    placement: "landing",
    kind: "html",
    reused: false,
  });
  expect(await open("docs/plan.md")).toMatchObject({ placement: "empty", kind: "markdown" });
  expect(await open("p0.md")).toMatchObject({ placement: "sidebar" });
  expect(board.focused).toBe("t1");
  expect(board.empty).toEqual([]);
  expect(await list()).toMatchObject({
    previews: [{ visible: true }, { visible: true }, { visible: false }],
  });
});
it("reuses canonical file identity without moving any tile", async () => {
  const first = id(await open("docs/plan.md"));
  for (const spelling of ["./docs/plan.md", "docs//plan.md", join(tree, "docs", "plan.md")])
    expect(await open(spelling)).toEqual({
      previewId: first,
      path: "docs/plan.md",
      kind: "markdown",
      placement: "existing",
      reused: true,
    });
  expect(board.previews.size).toBe(1);
  expect(board.empty).toEqual(["t3"]);
});
it("places a reused sidebar preview without creating a new identity", async () => {
  board.landing = null;
  board.empty = [];
  const first = id(await open("docs/plan.md"));
  board.empty = ["available"];
  expect(await open("docs/plan.md")).toMatchObject({
    previewId: first,
    placement: "empty",
    reused: true,
  });
  expect(board.previews.size).toBe(1);
  expect(board.visible(first)).toBe(true);
});
it("reopens a human-closed preview visibly with a new identity", async () => {
  const first = id(await open("docs/plan.md"));
  broker.humanClose(first);
  await board.close(first);
  const reopened = await open("docs/plan.md");
  const second = id(reopened);
  expect(second).not.toBe(first);
  expect(reopened).toMatchObject({ placement: "landing", reused: false });
  expect(board.visible(second)).toBe(true);
  expect(await list()).toMatchObject({ previews: [{ previewId: second, visible: true }] });
  expect(await open("docs/plan.md")).toMatchObject({
    previewId: second,
    placement: "existing",
    reused: true,
  });
  expect(board.focused).toBe("t1");
});
it("falls back to the sidebar after close only while the board has no room", async () => {
  const first = id(await open("docs/plan.md"));
  broker.humanClose(first);
  await board.close(first);
  board.landing = null;
  board.empty = [];
  const reopened = await open("docs/plan.md");
  const second = id(reopened);
  expect(reopened).toMatchObject({ placement: "sidebar", reused: false });
  expect(await list()).toMatchObject({ previews: [{ previewId: second, visible: false }] });
  board.empty = ["available"];
  expect(await open("docs/plan.md")).toMatchObject({
    previewId: second,
    placement: "empty",
    reused: true,
  });
  expect(board.visible(second)).toBe(true);
});
it("validates reuse after asynchronous placement and maps backend failures", async () => {
  board.landing = null;
  board.empty = [];
  await open("docs/plan.md");
  vi.spyOn(board, "open").mockRejectedValueOnce(new Error("failed"));
  await expect(open("docs/plan.md")).rejects.toMatchObject({ code: "unavailable" });
  vi.spyOn(board, "open").mockRejectedValueOnce(new ControlError("capacity"));
  await expect(open("docs/plan.md")).rejects.toMatchObject({ code: "capacity" });
  vi.spyOn(board, "open").mockImplementationOnce(async (who, preview, sidebar) => {
    await Board.prototype.open.call(board, who, preview, sidebar);
    broker.revoke(actor);
    return "empty";
  });
  await expect(open("docs/plan.md")).rejects.toMatchObject({ code: "not_found" });
});
it("opens absolute and relative paths outside the launch checkout, including under another checkout", async () => {
  const outside = join(root, "other", "secret.md");
  const first = id(await open("../other/secret.md"));
  expect(await open(outside)).toMatchObject({ previewId: first, path: "secret.md", reused: true });
  expect(board.previews.get(first)?.preview.worktree).toBe(fs.realpathSync(join(root, "other")));
  const child = join(root, "child");
  mkdirSync(join(child, "docs"), { recursive: true });
  gitSync(["init", "-q", "--separate-git-dir", join(root, "metadata"), child], { cwd: root });
  writeFileSync(join(child, "docs", "page.html"), "<h1>Child</h1>");
  const second = id(
    await open(join(child, "docs", "page.html"), { ...actor, role: "orchestrator" }),
  );
  expect(board.previews.get(second)?.preview).toMatchObject({
    worktree: fs.realpathSync(child),
    path: "docs/page.html",
    kind: "html",
  });
});
it("refuses hidden names, unsupported types, missing files and malformed input", async () => {
  broker = new PreviewBroker(board, audit, active, () => now, { ...PREVIEW_LIMITS, burst: 100 });
  await expect(open(".env.md")).rejects.toMatchObject({ code: "forbidden" });
  for (const input of [
    null,
    [],
    {},
    { path: "" },
    { path: "a\nb.md" },
    { path: 7 },
    { path: `${"a".repeat(1024)}.md` },
    { path: "p0.md", worktree: "/" },
    { path: "notes.txt" },
  ])
    await expect(broker.call(actor, "open_preview", input)).rejects.toMatchObject({
      code: "invalid_request",
    });
  await expect(open("missing.md")).rejects.toMatchObject({ code: "not_found" });
  mkdirSync(join(tree, "directory.md"));
  writeFileSync(join(tree, "directory.md", "index.html"), "directory");
  await expect(open("directory.md")).rejects.toMatchObject({ code: "forbidden" });
  const big = join(tree, "big.md");
  const fd = openSync(big, "w");
  closeSync(fd);
  truncateSync(big, 2 * 1024 * 1024 + 1);
  await expect(open("big.md")).rejects.toMatchObject({ code: "invalid_request" });
  rmSync(tree, { recursive: true });
  await expect(open("p0.md")).rejects.toMatchObject({ code: "not_found" });
});
it.skipIf(process.platform === "win32")(
  "reuses aliases to canonical entries and refuses hidden and unsupported targets",
  async () => {
    symlinkSync(join(root, "other", "secret.md"), join(tree, "escape.md"));
    symlinkSync(join(tree, ".env.md"), join(tree, "hidden-link.md"));
    symlinkSync(join(tree, "notes.txt"), join(tree, "text-link.md"));
    symlinkSync(join(tree, "docs", "plan.md"), join(tree, "link.md"));
    const outside = id(await open("escape.md"));
    expect(await open("../other/secret.md")).toMatchObject({ previewId: outside, reused: true });
    await expect(open("hidden-link.md")).rejects.toMatchObject({ code: "forbidden" });
    await expect(open("text-link.md")).rejects.toMatchObject({ code: "invalid_request" });
    const first = id(await open("link.md"));
    expect(await open("docs/plan.md")).toMatchObject({ previewId: first, reused: true });
  },
);
it("isolates owners by generation, with foreign IDs indistinguishable from unknown", async () => {
  const other = { ...actor, generation: "g2", sessionId: "s2", role: "orchestrator" as const };
  const mine = id(await open("p0.md"));
  const theirs = id(await open("p0.md", other));
  expect(mine).not.toBe(theirs);
  expect(await list()).toMatchObject({ previews: [{ previewId: mine }] });
  for (const previewId of [theirs, "unknown", 4])
    await expect(broker.call(actor, "close_preview", { previewId })).rejects.toMatchObject({
      code: "not_found",
    });
  await expect(
    broker.call(actor, "close_preview", { previewId: mine, extra: true }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  expect(await broker.call(actor, "close_preview", { previewId: mine })).toEqual({
    previewId: mine,
    closed: true,
  });
  expect(await list(other)).toMatchObject({ previews: [{ previewId: theirs }] });
  await expect(broker.call(actor, "list_previews", { extra: true })).rejects.toMatchObject({
    code: "invalid_request",
  });
});
it("refuses count and rate limits, counting reuse and preserving every preview", async () => {
  for (let i = 0; i < PREVIEW_LIMITS.perAgent; i++) await open(`p${String(i)}.md`);
  await expect(open("p5.md")).rejects.toMatchObject({ code: "capacity" });
  await open("p0.md");
  await expect(open("p0.md")).rejects.toMatchObject({ code: "capacity" });
  expect(board.previews.size).toBe(4);
  now = 9999;
  await expect(open("p0.md")).rejects.toMatchObject({ code: "capacity" });
  now = 10000;
  expect(await open("p0.md")).toMatchObject({ reused: true });
  now += 1000000;
  for (let i = 0; i < 6; i++) await open("p0.md");
  await expect(open("p0.md")).rejects.toMatchObject({ code: "capacity" });
});
it("uses live ownership for capacity after filesystem resolution", async () => {
  const first = id(await open("p0.md"));
  for (let i = 1; i < PREVIEW_LIMITS.perAgent; i++) await open(`p${String(i)}.md`);
  let started = () => {};
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const realpath = fs.promises.realpath;
  vi.spyOn(fs.promises, "realpath").mockImplementationOnce(async (file) => {
    started();
    await gate;
    return realpath(file);
  });
  const opening = open("p5.md");
  const result = expect(opening).resolves.toMatchObject({ path: "p5.md", reused: false });
  try {
    await entered;
    broker.humanClose(first);
    await board.close(first);
    expect(board.previews.size).toBe(PREVIEW_LIMITS.perAgent - 1);
  } finally {
    release();
    await result;
  }
  expect(board.previews.size).toBe(PREVIEW_LIMITS.perAgent);
  expect(await list()).toMatchObject({
    previews: [{ path: "p1.md" }, { path: "p2.md" }, { path: "p3.md" }, { path: "p5.md" }],
  });
  await expect(open("p6.md")).rejects.toMatchObject({ code: "capacity" });
});
it("enforces an instance cap even after ownership transfers", async () => {
  for (let generation = 0; generation < 3; generation++) {
    const who = { ...actor, generation: String(generation) };
    for (let i = 0; i < 4; i++) await open(`p${String(i)}.md`, who);
    broker.revoke(who);
  }
  await expect(open("p0.md")).rejects.toMatchObject({ code: "capacity" });
  expect(board.previews.size).toBe(12);
});
it("places previews again after either human or agent close", async () => {
  const first = id(await open("mockup.html"));
  broker.humanClose(first);
  await board.close(first);
  expect(await open("mockup.html")).toMatchObject({ placement: "landing" });
  expect(board.landing).toBeNull();
  const second = id(await open("p0.md"));
  await broker.call(actor, "close_preview", { previewId: second });
  expect(await open("p0.md")).toMatchObject({ placement: "landing" });
  broker.humanClose("missing");
});
it("releases ownership on exit or takeover, and drops removed worktree records", async () => {
  const first = id(await open("mockup.html"));
  broker.takeOver("other", [actor]);
  expect(await list()).toMatchObject({ previews: [{ previewId: first }] });
  broker.takeOver(actor.terminalId, [actor]);
  expect(await list()).toEqual({ previews: [] });
  await expect(broker.call(actor, "close_preview", { previewId: first })).rejects.toMatchObject({
    code: "not_found",
  });
  expect(board.previews.size).toBe(1);
  await board.close(first);
  expect(await list()).toEqual({ previews: [] });
});
it("audits fixed fields before presentation and refuses failed writes or inactive grants", async () => {
  audit.mockImplementationOnce((event) => {
    expect(board.previews.size).toBe(0);
    events.push(event);
    return Promise.resolve();
  });
  const first = id(await open("docs/plan.md"));
  expect(Object.keys(events[0] ?? {}).sort()).toEqual([
    "action",
    "outcome",
    "path",
    "preview",
    "session",
  ]);
  expect(JSON.stringify(events)).not.toContain("# plan");
  audit.mockRejectedValueOnce(new Error("disk"));
  await expect(open("p0.md")).rejects.toMatchObject({ code: "unavailable" });
  expect(board.previews.size).toBe(1);
  audit.mockRejectedValueOnce(new Error("disk"));
  await expect(broker.call(actor, "close_preview", { previewId: first })).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(board.has(first)).toBe(true);
  vi.spyOn(board, "close").mockRejectedValueOnce(new Error("host close failed"));
  await expect(broker.call(actor, "close_preview", { previewId: first })).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(board.has(first)).toBe(true);
  active.mockImplementationOnce(() => {
    throw new Error("revoked");
  });
  await expect(list()).rejects.toThrow("revoked");
});
it("refuses CLI callers, unknown methods, backend failure and authority lost during placement", async () => {
  await expect(
    broker.call({ ...actor, role: "cli" }, "open_preview", { path: "p0.md" }),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(broker.call(actor, "other", {})).rejects.toMatchObject({ code: "forbidden" });
  vi.spyOn(board, "open").mockRejectedValueOnce(new Error("host"));
  await expect(open("p0.md")).rejects.toMatchObject({ code: "unavailable" });
  expect(await list()).toEqual({ previews: [] });
  vi.spyOn(board, "open").mockImplementationOnce(async (who, preview, sidebar) => {
    await Board.prototype.open.call(board, who, preview, sidebar);
    broker.revoke(who);
    active.mockImplementationOnce(() => {
      throw new Error("revoked");
    });
    return "landing";
  });
  await expect(open("p0.md")).rejects.toMatchObject({ code: "unavailable" });
  expect(await list()).toEqual({ previews: [] });
  expect(board.previews.size).toBe(1);
});

it("returns not_found if a document disappears between containment validation and registration", async () => {
  const openFile = fs.promises.open;
  vi.spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
    const handle = await openFile(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      rmSync(join(tree, "docs", "plan.md"));
    };
    return handle;
  });
  await expect(open("docs/plan.md")).rejects.toMatchObject({ code: "not_found" });
  expect(board.previews.size).toBe(0);
  expect(events).toEqual([]);
});

it("refuses an in-flight close after takeover while the grant remains live", async () => {
  const previewId = id(await open("mockup.html"));
  audit.mockImplementationOnce(() => {
    broker.revoke(actor);
    return Promise.resolve();
  });
  await expect(broker.call(actor, "close_preview", { previewId })).rejects.toMatchObject({
    code: "not_found",
  });
  expect(board.has(previewId)).toBe(true);
  expect(await list()).toEqual({ previews: [] });
});

it("refuses reuse after ownership release and a human close during the audit write", async () => {
  const previewId = id(await open("mockup.html"));
  audit.mockImplementationOnce(() => {
    broker.revoke(actor);
    return Promise.resolve();
  });
  await expect(open("mockup.html")).rejects.toMatchObject({ code: "not_found" });
  expect(board.has(previewId)).toBe(true);
  const next = id(await open("mockup.html"));
  audit.mockImplementationOnce(() => {
    broker.humanClose(next);
    return Promise.resolve();
  });
  await expect(broker.call(actor, "close_preview", { previewId: next })).rejects.toMatchObject({
    code: "not_found",
  });
});
it("refuses a result if its view disappears during placement", async () => {
  vi.spyOn(board, "open").mockImplementationOnce(async (who, preview, sidebar) => {
    await Board.prototype.open.call(board, who, preview, sidebar);
    await board.close(preview.previewId);
    return "landing";
  });
  await expect(open("mockup.html")).rejects.toMatchObject({ code: "not_found" });
  expect(await list()).toEqual({ previews: [] });
});

it("rolls back a new preview when completion auditing fails, while preserving a takeover", async () => {
  audit
    .mockImplementationOnce((event) => {
      events.push(event);
      return Promise.resolve();
    })
    .mockRejectedValueOnce(new Error("completion audit"));
  await expect(open("mockup.html")).rejects.toMatchObject({ code: "unavailable" });
  expect(board.previews.size).toBe(0);
  expect(await list()).toEqual({ previews: [] });
  audit
    .mockImplementationOnce((event) => {
      events.push(event);
      return Promise.resolve();
    })
    .mockImplementationOnce(() => {
      broker.revoke(actor);
      return Promise.reject(new Error("completion audit"));
    });
  await expect(open("mockup.html")).rejects.toMatchObject({ code: "unavailable" });
  expect(board.previews.size).toBe(1);
  expect(await list()).toEqual({ previews: [] });
});
it("refuses completion failures and preserves a live record when rollback itself fails", async () => {
  audit
    .mockImplementationOnce((event) => {
      events.push(event);
      return Promise.resolve();
    })
    .mockRejectedValueOnce(new Error("completion audit"));
  vi.spyOn(board, "close").mockRejectedValueOnce(new Error("rollback"));
  await expect(open("mockup.html")).rejects.toMatchObject({ code: "unavailable" });
  expect(board.previews.size).toBe(1);
  const previewId = id(await open("mockup.html"));
  audit
    .mockImplementationOnce((event) => {
      events.push(event);
      return Promise.resolve();
    })
    .mockRejectedValueOnce(new Error("closed audit"));
  await expect(broker.call(actor, "close_preview", { previewId })).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(board.previews.size).toBe(0);
});

it("keeps bounded successful open history after human dismissal, with terminal identity and no contents", async () => {
  const changed = vi.fn();
  broker = new PreviewBroker(
    board,
    audit,
    active,
    () => now,
    { ...PREVIEW_LIMITS, burst: 300 },
    changed,
  );
  const preview = id(await open("docs/plan.md"));
  broker.humanClose(preview);
  await board.close(preview);
  expect(broker.history).toEqual([
    { id: broker.history[0]?.id, terminalId: "t1", path: "docs/plan.md", at: 0 },
  ]);
  for (let index = 0; index < 256; index++) {
    now = index + 1;
    await open("docs/plan.md");
  }
  expect(broker.history).toHaveLength(256);
  expect(broker.history[0]?.at).toBe(1);
  expect(broker.history[255]?.at).toBe(256);
  expect(changed).toHaveBeenCalledTimes(257);
  audit.mockRejectedValueOnce(new Error("audit"));
  await expect(open("mockup.html")).rejects.toMatchObject({ code: "unavailable" });
  expect(broker.history).toHaveLength(256);
});

it("rechecks the live grant after asynchronous containment validation before auditing or placement", async () => {
  const openFile = fs.promises.open;
  vi.spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
    const handle = await openFile(...args);
    active.mockImplementation(() => {
      throw new ControlError("forbidden");
    });
    return handle;
  });
  await expect(open("docs/plan.md")).rejects.toMatchObject({ code: "forbidden" });
  expect(board.previews.size).toBe(0);
  expect(events).toEqual([]);
});

it("agent image opens validate content and report image kind through the shared broker", async () => {
  const sharp = (await import("sharp")).default;
  const body = await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } })
    .webp()
    .toBuffer();
  writeFileSync(join(tree, "image.webp"), body);
  expect(await open("image.webp")).toMatchObject({ kind: "image", path: "image.webp" });
  writeFileSync(join(tree, "fake.png"), body);
  await expect(open("fake.png")).rejects.toMatchObject({ code: "invalid_request" });
  writeFileSync(join(tree, "unsafe.svg"), '<svg onload="evil()"/>');
  await expect(open("unsafe.svg")).rejects.toMatchObject({ code: "invalid_request" });
});
