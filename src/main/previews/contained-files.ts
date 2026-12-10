import { countSpawn, runGitProcess } from "../process-spawns";
import { validImage } from "./image";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  contentType,
  fileLimit,
  inside,
  pathnameFor,
  responseHeaders,
  segmentsFor,
  type Refusal,
} from "./policy";

export interface OpenedFile {
  status: 200;
  handle: FileHandle;
  real: string;
  relative: string;
  size: number;
  type: string;
}
export type ReadFile = Omit<OpenedFile, "handle"> & { body: Buffer };

export interface CanonicalRoot {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Canonical directory root, captured once when the preview opens. */
export function canonicalRoot(root: string): CanonicalRoot {
  const real = fs.realpathSync.native(root);
  if (hasGitSegment(root) || hasGitSegment(real)) throw new Error("Git metadata is hidden");
  const stat = fs.statSync(real, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Preview root is not a directory");
  return { path: real, dev: stat.dev, ino: stat.ino };
}

export function documentWithin(directory: string, document: string): boolean {
  const child = path.relative(directory, document);
  return child !== ".." && !child.startsWith(`..${path.sep}`) && !path.isAbsolute(child);
}

const DOCUMENT_EXTENSION = /\.(md|markdown|html|htm|png|jpe?g|webp)$/i;

export function documentPathname(relative: string): string {
  return `/${relative.split("/").map(encodeURIComponent).join("/")}`;
}

function pathSegments(absolute: string): string[] {
  return absolute
    .slice(path.parse(absolute).root.length)
    .split(process.platform === "win32" ? /[\\/]/ : "/");
}

function hasGitSegment(absolute: string): boolean {
  return pathSegments(absolute).some((name) => name.toLowerCase() === ".git");
}

function documentPathRefusal(absolute: string): Refusal | undefined {
  if (hasGitSegment(absolute)) return { status: 400, reason: "hidden" };
  if (
    pathSegments(absolute).some(
      (name) =>
        name.toLowerCase() === "__foom__" || (process.platform === "win32" && /:|[. ]$/.test(name)),
    )
  )
    return { status: 403, reason: "reserved" };
  return undefined;
}

const execute = promisify(execFile);
const MAX_GIT_FILE_BYTES = 16 * 1024;

function revParse(directory: string, metadata: string, ...args: string[]) {
  const deadline = performance.now() + 5000;
  return runGitProcess(() => {
    countSpawn("git", ["rev-parse"]);
    return execute(
      "git",
      [
        "-C",
        directory,
        `--git-dir=${metadata}`,
        "-c",
        "core.fsmonitor=false",
        "rev-parse",
        ...args,
      ],
      {
        cwd: path.dirname(process.execPath),
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
          ),
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        timeout: Math.max(1, Math.ceil(deadline - performance.now())),
        maxBuffer: MAX_GIT_FILE_BYTES,
        encoding: "utf8",
        windowsHide: true,
      },
    );
  }, AbortSignal.timeout(5000));
}

async function gitConfirmsCheckout(directory: string): Promise<boolean> {
  const { stdout } = await revParse(directory, ".git", "--show-toplevel");
  const top = stdout.replace(/\r?\n$/, "");
  // Compare Git's answer without following a path supplied by repository config.
  return (
    path.isAbsolute(top) && !/[\p{Cc}\p{Cs}]/u.test(top) && path.relative(directory, top) === ""
  );
}

async function statEntry(entry: string, follow = false): Promise<fs.BigIntStats | undefined> {
  try {
    const stat = follow ? fs.promises.stat : fs.promises.lstat;
    return await stat(entry, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function boundaryAt(directory: string): Promise<"checkout" | "stop" | "none"> {
  const dotGit = await statEntry(path.join(directory, ".git"));
  if (dotGit) {
    return dotGit.isDirectory() ||
      dotGit.isSymbolicLink() ||
      (dotGit.isFile() && dotGit.size <= MAX_GIT_FILE_BYTES)
      ? "checkout"
      : "stop";
  }
  return (await isBareMetadata(directory)) ? "stop" : "none";
}

async function isBareMetadata(directory: string): Promise<boolean> {
  const head = await statEntry(path.join(directory, "HEAD"));
  if (
    !head?.isFile() ||
    head.size > MAX_GIT_FILE_BYTES ||
    !(await statEntry(path.join(directory, "objects"), true))?.isDirectory() ||
    !(await statEntry(path.join(directory, "refs"), true))?.isDirectory()
  )
    return false;
  // --resolve-git-dir validates metadata without loading repository config.
  try {
    await revParse(directory, directory, "--resolve-git-dir", ".");
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 128) return false;
    throw error;
  }
}

async function captureDirectory(directory: string): Promise<CanonicalRoot> {
  const stat = await fs.promises.lstat(directory, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Preview root is not a directory");
  return { path: directory, dev: stat.dev, ino: stat.ino };
}

async function confirmedCheckout(directory: string): Promise<CanonicalRoot | undefined> {
  const walked: CanonicalRoot[] = [];
  for (let current = directory; ; current = path.dirname(current)) {
    const candidate = await captureDirectory(current);
    walked.push(candidate);
    const boundary = await boundaryAt(current);
    if (boundary === "stop") return undefined;
    if (boundary === "checkout") {
      if (!(await gitConfirmsCheckout(current))) return undefined;
      for (const previous of walked) {
        const expected = previous === candidate ? "checkout" : "none";
        const currentBoundary = await boundaryAt(previous.path);
        const { dev, ino } = await captureDirectory(previous.path);
        if (dev !== previous.dev || ino !== previous.ino || currentBoundary !== expected)
          return undefined;
      }
      return candidate;
    }
    if (path.dirname(current) === current) return undefined;
  }
}

async function previewRoot(directory: string): Promise<CanonicalRoot> {
  try {
    const checkout = await confirmedCheckout(directory);
    if (checkout) return checkout;
  } catch {
    // Standalone files remain usable when Git is unavailable or rejects discovery.
  }
  return captureDirectory(directory);
}

async function pickerRelativePath(root: string, file: string): Promise<string | undefined> {
  if (documentWithin(root, file)) return path.relative(root, file);
  // Retain the suffix at its outermost checkout prefix. A deeper link can also
  // resolve to the root and still be part of the entry that needs watching.
  let relative: string | undefined;
  try {
    for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
      if (path.relative(root, await fs.promises.realpath(parent)) === "")
        relative = path.relative(parent, file);
      if (parent === path.dirname(parent)) break;
    }
  } catch {
    // A missing or unreadable prefix cannot supply an entry path.
  }
  return relative;
}

const nativeRealpath = promisify(fs.realpath.native);
type WatchEntry = { directory: string; name: string };
type WalkResult = { watches: WatchEntry[]; missing: boolean } | { status: 403; reason: string };

async function sameCanonicalDirectory(left: string, right: string): Promise<boolean> {
  const [resolvedLeft, resolvedRight] = await Promise.all([
    fs.promises.realpath(left),
    fs.promises.realpath(right),
  ]);
  return resolvedLeft === resolvedRight;
}

async function posixLinkSuffix(
  root: string,
  rootSegments: string[],
  segments: string[],
): Promise<string[] | undefined> {
  // A system path such as /var may point directly to a canonical ancestor.
  // Inspect the link itself so a route through an unrelated directory cannot
  // qualify just because it eventually resolves back to the preview root.
  const mismatch = rootSegments.findIndex((name, index) => name !== segments[index]);
  const name = segments[mismatch];
  if (!name || name === "..") return undefined;
  const alias = path.join(path.sep, ...segments.slice(0, mismatch + 1));
  if (!(await statEntry(alias))?.isSymbolicLink()) return undefined;
  const target = await fs.promises.readlink(alias);
  if (pathSegments(target).includes("..")) return undefined;
  const ancestor = path.resolve(path.dirname(alias), target);
  if (ancestor === root || !inside(ancestor, root, path.sep)) return undefined;
  const tail = rootSegments.slice(pathSegments(ancestor).filter(Boolean).length);
  if (!tail.every((segment, index) => segment === segments[mismatch + 1 + index])) return undefined;
  const depth = mismatch + 1 + tail.length;
  const prefix = path.join(path.sep, ...segments.slice(0, depth));
  if (await sameCanonicalDirectory(prefix, root)) return segments.slice(depth);
  return undefined;
}

async function absoluteLinkPath(root: string, target: string): Promise<string[] | undefined> {
  const absolute =
    process.platform === "win32"
      ? target.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
      : target;
  const segments = pathSegments(absolute).filter((name) => name !== "" && name !== ".");
  const rootSegments = pathSegments(root).filter(Boolean);
  const depth = rootSegments.length;
  const prefixSegments = segments.slice(0, depth);
  // Preserve the suffix's ".." components for the same walk used by relative
  // links. Resolving them here would skip directories and links on the route.
  const remaining = segments.slice(depth);
  const prefix = path.join(path.parse(absolute).root, ...prefixSegments);
  if (root === prefix && !prefixSegments.includes("..")) return remaining;
  if (process.platform !== "win32") return posixLinkSuffix(root, rootSegments, segments);
  if (segments.length < depth || prefixSegments.includes("..")) return undefined;

  // Short Windows spellings change the name of a directory at the same depth.
  // Check the prefix itself even when the junction points straight to the root.
  for (let directory = prefix; ; directory = path.dirname(directory)) {
    if (!(await statEntry(directory))?.isDirectory()) return undefined;
    if (directory === path.dirname(directory)) break;
  }
  // A case-sensitive Windows directory may have a distinct case-variant sibling.
  if (await sameCanonicalDirectory(prefix, root)) return remaining;
  return undefined;
}

/** Inspect each link and directory before serving bytes or registering a watch. */
export async function walkPreviewPath(root: string, file: string): Promise<WalkResult> {
  const initial = targetRefusal(root, file);
  if (initial) return initial;
  const watches: WatchEntry[] = [];
  let directory = root;
  let pending = path.relative(root, file).split(path.sep);
  let links = 0;
  try {
    if (!(await statEntry(root))?.isDirectory()) return { status: 403, reason: "escape" };
    if (hasGitSegment(root) || (await isBareMetadata(root)))
      return { status: 403, reason: "metadata" };
    for (let index = 0; index < pending.length; index++) {
      const name = pending[index];
      if (!name || name === ".") continue;
      if (name === "..") {
        if (directory === root) return { status: 403, reason: "escape" };
        directory = path.dirname(directory);
        continue;
      }
      const entry = path.join(directory, name);
      const refused = targetRefusal(root, entry);
      if (refused) return refused;
      const stat = await statEntry(entry);
      if (!stat || stat.isSymbolicLink() || index === pending.length - 1)
        watches.push({ directory, name });
      if (!stat) return { watches, missing: true };
      if (stat.isSymbolicLink()) {
        if (++links > 40) return { watches, missing: true };
        const link = await fs.promises.readlink(entry);
        if (path.isAbsolute(link)) {
          if (hasGitSegment(link)) return { status: 403, reason: "target-hidden" };
          const relative = await absoluteLinkPath(root, link);
          if (relative === undefined) return { status: 403, reason: "escape" };
          directory = root;
          pending = [...relative, ...pending.slice(index + 1)];
        } else {
          if (path.parse(link).root) return { status: 403, reason: "escape" };
          pending = [
            ...link.split(process.platform === "win32" ? /[\\/]/ : "/"),
            ...pending.slice(index + 1),
          ];
        }
        index = -1;
      } else if (stat.isDirectory()) {
        directory = process.platform === "win32" ? await nativeRealpath(entry) : entry;
        const resolvedRefusal = targetRefusal(root, directory);
        if (resolvedRefusal) return resolvedRefusal;
        if (await isBareMetadata(directory)) return { status: 403, reason: "metadata" };
      } else if (index < pending.length - 1) {
        return { watches, missing: true };
      }
    }
    return { watches, missing: false };
  } catch {
    return { status: 403, reason: "unavailable-path" };
  }
}

/** Resolve the document before selecting the scope of its browser origin. */
export async function resolveDocument(
  file: string,
  preserveAlias = false,
): Promise<
  | {
      status: 200;
      root: CanonicalRoot;
      real: string;
      relative: string;
      type: string;
      image?: Buffer;
    }
  | Refusal
> {
  if (
    !path.isAbsolute(file) ||
    file.length > 4096 ||
    /[\p{Cc}\p{Cs}]/u.test(file) ||
    (process.platform === "win32" &&
      (/^[\\/]{2}[?.][\\/]/.test(file) ||
        (!path.parse(file).root.includes(":") && !/^[\\/]{2}/.test(file)))) ||
    !DOCUMENT_EXTENSION.test(file)
  )
    return { status: 400, reason: "invalid-path" };
  const requestedRefusal = documentPathRefusal(file);
  if (requestedRefusal) return requestedRefusal;
  const named = segmentsFor(documentPathname(path.basename(file)));
  if ("error" in named) return { status: 403, reason: named.error };

  let root: CanonicalRoot;
  let real: string;
  try {
    real = await fs.promises.realpath(file);
    const directory = fs.realpathSync.native(path.dirname(real));
    const targetRefusal = documentPathRefusal(real) ?? documentPathRefusal(directory);
    if (targetRefusal) return targetRefusal;
    if (!(await fs.promises.stat(real)).isFile()) return { status: 403, reason: "not-file" };
    root = await previewRoot(directory);
  } catch {
    return { status: 404, reason: "unreadable" };
  }
  let relative = path.relative(root.path, real);
  if (preserveAlias) {
    const picked = await pickerRelativePath(root.path, file);
    if (picked !== undefined) {
      const route = await walkPreviewPath(root.path, path.join(root.path, picked));
      if ("watches" in route && !route.missing) relative = picked;
    }
  }
  relative = relative.split(path.sep).join("/");
  const opened = await openDocument(root, documentPathname(relative));
  if (opened.status !== 200) return opened;
  try {
    if (opened.real !== real || (await fs.promises.realpath(file)) !== real)
      return { status: 403, reason: "changed" };
  } catch {
    return { status: 404, reason: "unreadable" };
  }
  if (/\.(png|jpe?g|webp)$/i.test(file) && !opened.type.startsWith("image/"))
    return { status: 400, reason: "invalid-image" };
  return {
    status: 200,
    root,
    real,
    relative,
    type: opened.type,
    ...(opened.body && { image: opened.body }),
  };
}

function targetRefusal(root: string, real: string): { status: 403; reason: string } | undefined {
  if (!inside(root, real, path.sep)) return { status: 403, reason: "escape" };
  const relative = path.relative(root, real);
  // Symlinks and replaced ancestors can land on names the URL could not name.
  const parsed = segmentsFor(`/${relative.split(path.sep).map(encodeURIComponent).join("/")}`);
  if ("error" in parsed) return { status: 403, reason: `target-${parsed.error}` };
  return undefined;
}

/**
 * Open a file for one request. Returns `{ status, ... }`. On success the caller
 * owns `handle` and must close it. The file is opened by its resolved real path and
 * checked against its descriptor, post-open target, and captured root identity.
 */
export async function openInside(
  root: CanonicalRoot,
  pathname: unknown,
  recordMissing?: (file: string) => void | Promise<void>,
): Promise<OpenedFile | Refusal> {
  const parsed = segmentsFor(pathname);
  if ("error" in parsed) return { status: 400, reason: parsed.error };
  let candidate = path.join(root.path, ...parsed.segments);
  let real: string;
  const initial = await walkPreviewPath(root.path, candidate);
  if ("status" in initial) return initial;
  try {
    real = await fs.promises.realpath(candidate);
    if (!inside(root.path, real, path.sep)) return { status: 403, reason: "escape" };
    if ((await fs.promises.stat(real)).isDirectory()) {
      candidate = path.join(candidate, "index.html");
      const indexRoute = await walkPreviewPath(root.path, candidate);
      if ("status" in indexRoute) return indexRoute;
      real = await fs.promises.realpath(candidate);
      if (!inside(root.path, real, path.sep)) return { status: 403, reason: "escape" };
    }
  } catch {
    await recordMissing?.(candidate);
    return { status: 404, reason: "missing" };
  }
  const recheck = targetRefusal(root.path, real);
  if (recheck) return recheck;
  let handle: FileHandle | undefined;
  let transferred = false;
  try {
    // Check the type first: opening a FIFO or device could block or have effects.
    const named = await fs.promises.stat(real, { bigint: true });
    if (!named.isFile()) return { status: 403, reason: "not-file" };
    // Node does not expose O_NOFOLLOW or O_NONBLOCK on Windows. Use zero for
    // those unavailable flags there; the descriptor type/dev/ino check remains.
    handle = await fs.promises.open(real, openFlags(fs.constants));
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.ino !== named.ino || stat.dev !== named.dev) {
      return { status: 403, reason: "not-file" };
    }
    // Linux's fd link names the opened object rather than traversing the request
    // again. Never fall back to a pathname if procfs is missing or inaccessible.
    // Node exposes no equivalent on macOS/Windows: re-resolve, authorize, and
    // compare identity instead. Repeated root flips remain a documented limit.
    const verified =
      process.platform === "linux"
        ? await fs.promises.readlink(`/proc/self/fd/${String(handle.fd)}`)
        : await fs.promises.realpath(candidate);
    const refusal = targetRefusal(root.path, verified);
    if (refusal) {
      return refusal;
    }
    if (process.platform !== "linux") {
      const current = await fs.promises.stat(verified, { bigint: true });
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) {
        return { status: 403, reason: "not-file" };
      }
    }
    for (const file of new Set([candidate, verified])) {
      const route = await walkPreviewPath(root.path, file);
      if ("status" in route) return route;
      if (route.missing) return { status: 404, reason: "missing" };
    }
    const currentRoot = await fs.promises.stat(root.path, { bigint: true });
    if (
      !currentRoot.isDirectory() ||
      currentRoot.dev !== root.dev ||
      currentRoot.ino !== root.ino
    ) {
      return { status: 403, reason: "escape" };
    }
    real = verified;
    const relative = path.relative(root.path, real);
    const type = contentType(real);
    const limit = fileLimit(type);
    if (stat.size > limit) {
      return { status: 413, reason: "too-large" };
    }
    transferred = true;
    return { status: 200, handle, real, relative, size: Number(stat.size), type };
  } catch {
    await recordMissing?.(real);
    return { status: 404, reason: "unreadable" };
  } finally {
    if (!transferred) await handle?.close();
  }
}

export async function readInside(
  root: CanonicalRoot,
  pathname: unknown,
  recordMissing?: (file: string) => void | Promise<void>,
): Promise<ReadFile | Refusal> {
  const opened = await openInside(root, pathname, recordMissing);
  if (opened.status !== 200) return opened;
  return readOpened(opened);
}

async function readOpened(opened: OpenedFile): Promise<ReadFile> {
  try {
    const body = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const { bytesRead: read } = await opened.handle.read({
        buffer: body,
        offset,
        length: opened.size - offset,
        position: offset,
      });
      if (read === 0) break;
      offset += read;
    }
    return {
      status: 200,
      real: opened.real,
      relative: opened.relative,
      size: offset,
      type: opened.type,
      body: body.subarray(0, offset),
    };
  } finally {
    await opened.handle.close();
  }
}

/** Session-independent request adapter. No protocol or scheme is registered here. */
export async function readPreview(
  root: CanonicalRoot,
  url: unknown,
  origin: string,
  record?: (file: string) => void | Promise<void>,
  network = false,
): Promise<(ReadFile | Refusal) & { headers: Record<string, string> }> {
  const parsed = pathnameFor(url, origin);
  const result = "pathname" in parsed ? await readInside(root, parsed.pathname, record) : parsed;
  if ("pathname" in parsed && (result.status === 200 || result.status === 404)) {
    const segments = segmentsFor(parsed.pathname);
    if ("segments" in segments) await record?.(path.join(root.path, ...segments.segments));
    if (result.status === 200) await record?.(result.real);
  }
  return {
    ...result,
    headers: responseHeaders(
      result.status === 200 ? result.type : "text/plain; charset=utf-8",
      network,
    ),
  };
}

/** Node's declarations list POSIX flags even where the runtime omits them. */
export function openFlags(constants: {
  O_RDONLY: number;
  O_NOFOLLOW?: number;
  O_NONBLOCK?: number;
}): number {
  return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
}

/** Entry validation retains the contained descriptor checks and bounds image decoding. */
export async function openDocument(
  root: CanonicalRoot,
  pathname: string,
): Promise<(Omit<OpenedFile, "handle"> & { body?: Buffer }) | Refusal> {
  const opened = await openInside(root, pathname);
  if (opened.status !== 200) return opened;
  if (/\.(png|jpe?g|webp)$/i.test(pathname) && !/^image\/(png|jpeg|webp)$/.test(opened.type)) {
    await opened.handle.close();
    return { status: 400, reason: "invalid-image" };
  }
  if (!/^(text\/(html|markdown);|image\/(png|jpeg|webp)$)/.test(opened.type)) {
    await opened.handle.close();
    return { status: 400, reason: "unsupported-type" };
  }
  if (/^image\/(png|jpeg|webp)$/.test(opened.type)) {
    const image = await readOpened(opened);
    if (!(await validImage(image.body, image.type)))
      return { status: 400, reason: "invalid-image" };
    return image;
  }
  const { handle, ...metadata } = opened;
  await handle.close();
  return metadata;
}
