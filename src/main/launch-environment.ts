import type { EnvironmentVariable } from "../shared/environment";
import {
  LOOPBACK,
  environmentProblem,
  foldName,
  isPathName,
  isProxyName,
} from "../shared/environment-rules";

export interface LaunchEnvironment {
  /** Variables for the terminal spec, over the inherited environment. */
  env: Record<string, string>;
  /** Names Foom set from Environment settings and the loopback bypass. Never values. */
  names: string[];
}

/**
 * Layers, each overriding the previous: the inherited (scrubbed) environment, then each
 * of `layers` in order, then `foom`, which no layer can override. PATH entries only
 * prepend, later layers first. With any proxy set, NO_PROXY and no_proxy keep every
 * existing entry and gain the loopback addresses. Every variable is validated again.
 */
export function buildLaunchEnvironment({
  layers,
  base,
  path,
  pathFirst,
  foom = {},
  windows = process.platform === "win32",
}: {
  layers: readonly (readonly EnvironmentVariable[])[];
  base: Readonly<Record<string, string>>;
  /** A PATH to set even without layers, such as the login shell's; inherited by default. */
  path?: string | undefined;
  /** Foom's own directories, ahead of every layer's. */
  pathFirst?: string | undefined;
  foom?: Readonly<Record<string, string>>;
  windows?: boolean;
}): LaunchEnvironment {
  const env: Record<string, string> = {};
  const names = new Set<string>();
  // Reuse the inherited spelling on Windows, so a layer replaces rather than duplicates.
  const key = (name: string) =>
    windows
      ? (Object.keys(env).find((entry) => foldName(entry, true) === foldName(name, true)) ??
        Object.keys(base).find((entry) => foldName(entry, true) === foldName(name, true)) ??
        name)
      : name;
  const prefixes: string[] = [];
  for (const layer of layers) {
    const prefix: string[] = [];
    for (const { name, value } of layer) {
      const problem = environmentProblem(name, value, windows);
      if (problem) throw new Error(problem);
      if (isPathName(name)) prefix.push(value);
      else env[key(name)] = value;
      names.add(key(name));
    }
    prefixes.unshift(...prefix);
  }
  if (pathFirst) prefixes.unshift(pathFirst);
  const tail = path ?? base[key("PATH")];
  if (prefixes.length)
    env[key("PATH")] = [...prefixes, ...(tail ? [tail] : [])].join(windows ? ";" : ":");
  else if (path !== undefined) env[key("PATH")] = path;
  const merged = { ...base, ...env };
  const values = (test: (name: string) => boolean) =>
    Object.entries(merged)
      .filter(([name]) => test(name))
      .map(([, value]) => value);
  if (values(isProxyName).some((value) => value !== "")) {
    const entries: string[] = [];
    for (const value of values((name) => name.toLowerCase() === "no_proxy"))
      for (const entry of value.split(",").map((part) => part.trim()))
        if (entry && !entries.includes(entry)) entries.push(entry);
    for (const entry of LOOPBACK) if (!entries.includes(entry)) entries.push(entry);
    for (const name of windows ? ["NO_PROXY"] : ["NO_PROXY", "no_proxy"]) {
      env[key(name)] = entries.join(",");
      names.add(key(name));
    }
  }
  return { env: { ...env, ...foom }, names: [...names] };
}
