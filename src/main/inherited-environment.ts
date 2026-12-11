/**
 * The environment the terminal host passes on before layers: Foom's own process
 * environment without npm, Electron, Foom and parent-agent variables.
 */
export function inheritedEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && !/^(npm_|ELECTRON_|FOOM_|CLAUDECODE$)/i.test(key))
      result[key] = value;
  return result;
}
