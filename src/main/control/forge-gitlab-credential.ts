import { basename, isAbsolute, resolve } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import { readOwnedFile } from "../../node-common/owned-files";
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

/** Read literal fields under one exact host from a single private config snapshot. */
export async function readGitLabCredential(
  file: string,
  host: string,
  override: string | undefined,
  signal: AbortSignal,
): Promise<NativeCredential> {
  if (
    !isAbsolute(file) ||
    file.length > 4096 ||
    file.includes("\0") ||
    /[\r\n]/u.test(file) ||
    basename(file) !== "config.yml" ||
    (override && (!isAbsolute(override) || resolve(file) !== resolve(override, "config.yml")))
  )
    throw new ForgeExecutionError("unavailable");
  const source = await readOwnedFile(file, 256 * 1024);
  signal.throwIfAborted();
  const document = parseDocument(source);
  if (document.errors.length || document.warnings.length)
    throw new ForgeExecutionError("unavailable");
  const entry = document.getIn(["hosts", host], true);
  if (!isMap(entry)) throw new ForgeExecutionError("unauthenticated");
  const literal = (value: unknown): unknown => {
    if (value === undefined) return undefined;
    if (!isScalar(value) || value.tag) throw new ForgeExecutionError("unavailable");
    return value.value;
  };
  const field = (key: string) => literal(entry.get(key, true));
  const setting = (key: string) => field(key) || literal(document.get(key, true));
  const apiHost = setting("api_host");
  const protocol = setting("api_protocol");
  const subfolder = setting("subfolder");
  const keyring = field("use_keyring");
  if (keyring === true || keyring === "true") throw new ForgeExecutionError("unavailable");
  if ((apiHost && apiHost !== host) || (protocol && protocol !== "https") || subfolder)
    throw new ForgeExecutionError("unavailable");
  const token = field("token");
  if (typeof token !== "string" || !/^[A-Za-z0-9_.~-]{20,255}$/u.test(token))
    throw new ForgeExecutionError("unauthenticated");
  const oauth = field("is_oauth2");
  if (oauth !== true && oauth !== "true") return { token };
  const expiry = field("oauth2_expiry_date");
  const expiresAt = typeof expiry === "string" ? Date.parse(expiry) : NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw new ForgeReauthenticationError();
  return { token, expiresAt };
}
