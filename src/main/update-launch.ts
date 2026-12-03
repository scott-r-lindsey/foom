import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Stable releases and the exact CI nightly stamp. Bound the numeric parts before comparing.
const VERSION =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-nightly\.(\d{8})\+([a-f0-9]{7}))?$/;

function parseVersion(version: string): RegExpExecArray | undefined {
  const match = VERSION.exec(version);
  if (!match || match[0] !== version) return undefined;
  const stamp = match[4];
  if (stamp) {
    const day = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
    const date = new Date(`${day}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day)
      return undefined;
  }
  return match;
}

function commitTime(value: unknown, stamp: string): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return NaN;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10).replaceAll("-", "") === stamp
    ? date.getTime()
    : NaN;
}

export function newerLaunch(
  version: string,
  previous: string,
  nightlyDate?: unknown,
  previousNightlyDate?: unknown,
): boolean {
  const next = parseVersion(version);
  const last = parseVersion(previous);
  if (!next || !last) return false;
  for (let part = 1; part <= 3; part++) {
    const difference = Number(next[part]) - Number(last[part]);
    if (difference !== 0) return difference > 0;
  }
  if (!next[4]) return last[4] !== undefined;
  if (!last[4]) return false;
  if (next[4] !== last[4]) return next[4] > last[4];
  return (
    next[5] !== last[5] &&
    commitTime(nightlyDate, next[4]) > commitTime(previousNightlyDate, last[4])
  );
}

/** Reserve the notice on disk before presenting it, including after a crash or dashboard reload. */
export async function recordUpdateLaunch(
  userData: string,
  version: string,
  nightlyDate: unknown,
): Promise<string | undefined> {
  if (!parseVersion(version)) return undefined;
  const file = join(userData, "last-launched-version.json");
  let previous: unknown;
  try {
    previous = JSON.parse(await readFile(file, "utf8"));
  } catch {
    // Missing and unreadable records establish a baseline.
  }
  const upgrade =
    typeof previous === "object" &&
    previous !== null &&
    "version" in previous &&
    typeof previous.version === "string" &&
    newerLaunch(version, previous.version, nightlyDate, Reflect.get(previous, "nightlyDate"));
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporary,
      JSON.stringify({ version, ...(typeof nightlyDate === "string" ? { nightlyDate } : {}) }),
      { flag: "wx", mode: 0o600 },
    );
    await rename(temporary, file);
    return upgrade ? version : undefined;
  } catch {
    return undefined;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
