import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { isMap, isScalar, parseDocument, visit } from "yaml";
import { checkoutGitDirectory } from "../../node-common/checkout-git-directory";
import { readOwnedBytes } from "../../node-common/owned-files";
import { ForgeExecutionError } from "./forge-process";

export interface NativeCredential {
  token: string;
  expiresAt?: number;
}

export class ForgeReauthenticationError extends ForgeExecutionError {
  constructor() {
    super("unauthenticated");
  }
}

export class ForgeGitLabRoutingError extends ForgeExecutionError {
  constructor() {
    super("unavailable");
  }
}

const routingEnvironment =
  /^(?:(?:GITLAB|GLAB|OAUTH2|CI_SERVER)_|(?:CI_JOB_TOKEN|GL_HOST|API_PROTOCOL|OAUTH_TOKEN|JOB_TOKEN|REFRESH_TOKEN|USE_KEYRING|PROXY|GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE)$)/iu;

export function gitLabNativeRestriction(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): "native-routing" | "native-windows" | undefined {
  if (platform === "win32") return "native-windows";
  if (
    Object.entries(environment).some(
      ([key, value]) =>
        value !== undefined &&
        (key === "GLAB_CONFIG_DIR" ? !isAbsolute(value) : routingEnvironment.test(key)),
    )
  )
    return "native-routing";
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw new ForgeGitLabRoutingError();
  }
}

/** A repository-local glab config is outside the single-file native policy. */
export async function ensureNoCheckoutConfig(checkouts: readonly string[]): Promise<void> {
  for (const checkout of new Set(checkouts)) {
    const directory = await checkoutGitDirectory(checkout).catch(() => {
      throw new ForgeGitLabRoutingError();
    });
    if (await exists(join(directory, "glab-cli", "config.yml")))
      throw new ForgeGitLabRoutingError();
  }
}

async function ensureSingleConfig(file: string, env: NodeJS.ProcessEnv): Promise<void> {
  const home = env["HOME"] || homedir();
  const mac = process.platform === "darwin";
  const xdgHome =
    env["XDG_CONFIG_HOME"] || join(home, mac ? "Library/Application Support" : ".config");
  const configuredDirs = env["XDG_CONFIG_DIRS"]?.split(delimiter).filter(Boolean);
  const defaultDirs = mac ? ["/Library/Application Support", "/etc/xdg"] : ["/etc/xdg"];
  const configDirs = configuredDirs?.length ? configuredDirs : defaultDirs;
  const candidates = [join(home, ".config"), xdgHome, ...configDirs];
  if (candidates.some((directory) => !isAbsolute(directory))) throw new ForgeGitLabRoutingError();
  for (const candidate of new Set(
    candidates.map((directory) => resolve(directory, "glab-cli/config.yml")),
  )) {
    if (candidate !== resolve(file) && (await exists(candidate)))
      throw new ForgeGitLabRoutingError();
  }
}

export const gitLabExpiryMarginMs = 5 * 60_000;

function rfc3339Expiry(value: unknown): number {
  if (typeof value !== "string") return NaN;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u.exec(
    value,
  );
  const wall = parts?.[1];
  const zone = parts?.[3];
  if (!wall || !zone) return NaN;
  const fraction = (parts[2] ?? "").padEnd(3, "0").slice(0, 3);
  const hour = Number(zone.slice(1, 3));
  const minute = Number(zone.slice(4, 6));
  if (hour > 23 || minute > 59) return NaN;
  const instant = Date.parse(`${wall}.${fraction}${zone}`);
  const offset = (zone.startsWith("-") ? -1 : 1) * (hour * 60 + minute) * 60_000;
  // Round-trip the wall time in its declared offset. Truncating sub-ms precision
  // can only make the deadline earlier.
  const normalized = `${wall}.${fraction}Z`;
  return Number.isFinite(instant) && new Date(instant + offset).toISOString() === normalized
    ? instant
    : NaN;
}

const unset = (value: unknown) => value === undefined || value === "";
const mayBeOAuth = (value: unknown) => !unset(value) && value !== false && value !== "false";
const shadowedConfigKeys =
  /^(?:hosts|api_protocol|token|use_keyring|is_oauth2|oauth2_expiry_date|oauth2_refresh_token|refresh_token)$/u;

/** Read literal fields under one exact host from a single private config snapshot. */
export async function readGitLabCredential(
  file: string,
  host: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<NativeCredential> {
  const override = environment["GLAB_CONFIG_DIR"];
  if (
    !isAbsolute(file) ||
    file.length > 4096 ||
    file.includes("\0") ||
    /[\r\n]/u.test(file) ||
    basename(file) !== "config.yml" ||
    (override && (!isAbsolute(override) || resolve(file) !== resolve(override, "config.yml")))
  )
    throw new ForgeExecutionError("unavailable");
  await ensureSingleConfig(file, environment);
  // Preserve every byte, including a BOM, before restricting the YAML input.
  const source = (await readOwnedBytes(file, 256 * 1024)).toString("latin1");
  signal.throwIfAborted();
  if (/[^ -~\t\n\r]/u.test(source)) throw new ForgeGitLabRoutingError();
  const document = parseDocument(source);
  if (document.errors.length || document.warnings.length)
    throw new ForgeExecutionError("unavailable");
  visit(document, {
    Alias() {
      throw new ForgeGitLabRoutingError();
    },
    Scalar(_, node) {
      // glab's FindEntry can match a scalar value as though it were a key.
      if (node.value === "api_host" || node.value === "subfolder" || node.value === "local")
        throw new ForgeGitLabRoutingError();
    },
    Pair(_, pair) {
      if (
        !isScalar(pair.key) ||
        typeof pair.key.value !== "string" ||
        (isScalar(pair.value) &&
          typeof pair.value.value === "string" &&
          shadowedConfigKeys.test(pair.value.value)) ||
        (pair.key.value === "api_protocol" &&
          (!isScalar(pair.value) || pair.value.value !== "https"))
      )
        throw new ForgeGitLabRoutingError();
    },
  });
  const entry = document.getIn(["hosts", host], true);
  if (!isMap(entry)) throw new ForgeExecutionError("unauthenticated");
  const literal = (value: unknown): unknown => {
    if (value === undefined) return undefined;
    if (!isScalar(value) || value.tag) throw new ForgeExecutionError("unavailable");
    return value.value;
  };
  const field = (key: string) => literal(entry.get(key, true));
  const setting = (key: string): unknown => {
    const value = field(key);
    return unset(value) ? literal(document.get(key, true)) : value;
  };
  const keyring = field("use_keyring");
  if (keyring === true || keyring === "true") throw new ForgeExecutionError("unavailable");
  const token = field("token");
  if (typeof token !== "string" || !/^[A-Za-z0-9_.~-]{20,255}$/u.test(token))
    throw new ForgeExecutionError("unauthenticated");
  const expiry = setting("oauth2_expiry_date");
  if (
    !mayBeOAuth(setting("is_oauth2")) &&
    unset(expiry) &&
    unset(setting("oauth2_refresh_token")) &&
    unset(setting("refresh_token"))
  )
    return { token };
  const expiresAt = rfc3339Expiry(expiry);
  if (!Number.isFinite(expiresAt) || expiresAt - Date.now() < gitLabExpiryMarginMs)
    throw new ForgeReauthenticationError();
  return { token, expiresAt };
}
