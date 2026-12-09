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

export class ForgeGitLabApiHostError extends ForgeExecutionError {
  constructor() {
    super("unavailable");
  }
}

export function gitLabNativeRestriction(
  host: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): "native-api-host" | "native-windows" | undefined {
  if (platform === "win32") return "native-windows";
  const apiHosts = [
    environment["GITLAB_API_HOST"],
    environment["GLAB_ENABLE_CI_AUTOLOGIN"] && environment["CI_SERVER_FQDN"],
  ];
  const protocols = [environment["GLAB_API_PROTOCOL"], environment["API_PROTOCOL"]];
  if (
    apiHosts.some((value) => value && value !== host) ||
    protocols.some((value) => value && value !== "https") ||
    environment["GITLAB_SUBFOLDER"]
  )
    return "native-api-host";
}

const unset = (value: unknown) => value === undefined || value === "";
const mayBeOAuth = (value: unknown) => !unset(value) && value !== false && value !== "false";

/** Read literal fields under one exact host from a single private config snapshot. */
export async function readGitLabCredential(
  file: string,
  host: string,
  override: string | undefined,
  signal: AbortSignal,
  oauthOverride?: string,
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
  const setting = (key: string): unknown => {
    const value = field(key);
    return unset(value) ? literal(document.get(key, true)) : value;
  };
  const apiHost = setting("api_host");
  const protocol = setting("api_protocol");
  const subfolder = setting("subfolder");
  const keyring = field("use_keyring");
  if (keyring === true || keyring === "true") throw new ForgeExecutionError("unavailable");
  if (
    (!unset(apiHost) && apiHost !== host) ||
    (!unset(protocol) && protocol !== "https") ||
    !unset(subfolder)
  )
    throw new ForgeGitLabApiHostError();
  const token = field("token");
  if (typeof token !== "string" || !/^[A-Za-z0-9_.~-]{20,255}$/u.test(token))
    throw new ForgeExecutionError("unauthenticated");
  const expiry = setting("oauth2_expiry_date");
  if (
    !mayBeOAuth(setting("is_oauth2")) &&
    !mayBeOAuth(oauthOverride) &&
    unset(expiry) &&
    unset(setting("oauth2_refresh_token")) &&
    unset(setting("refresh_token"))
  )
    return { token };
  const expiresAt = typeof expiry === "string" ? Date.parse(expiry) : NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw new ForgeReauthenticationError();
  return { token, expiresAt };
}
