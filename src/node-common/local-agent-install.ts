import { bundledAgentData } from "../shared/bundled-agent-data";
import { parseAgentManifest } from "../shared/agent-plugin-parser";
import { runVendorScript, installerEnvironment } from "./vendor-install";
import { platformScript } from "../shared/registered-host-recipes";
import { hostDistro } from "../shared/host-system";
import { access } from "node:fs/promises";
import { constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { spawn } from "node:child_process";

function localLinuxDistro() {
  try {
    return hostDistro(readFileSync("/etc/os-release", "utf8"));
  } catch {
    return "unknown";
  }
}

/** Availability and the helper independently select from bundled data. */
export function localInstallers() {
  if (process.platform !== "linux" && process.platform !== "darwin") return [];
  // Keep selection synchronous so the preflight reservation precedes any yield.
  const distro = process.platform === "darwin" ? "darwin" : localLinuxDistro();
  return bundledAgentData.flatMap((data) => {
    const { id, hostSetup } = parseAgentManifest(JSON.stringify(data), "bundled").model;
    if (!hostSetup?.script) return [];
    // Preserve #1071's generic local Linux installer outside the remote distro families.
    const script =
      distro === "unknown" ? hostSetup.script : platformScript(hostSetup.script, distro);
    return script
      ? [{ id, script, brew: distro === "darwin" ? hostSetup.install?.darwin : undefined }]
      : [];
  });
}

/** Internal Settings helper. No discovery, pairing, agent configuration or control grant. */
export async function installLocalAgent(id: string | undefined): Promise<number> {
  // Accidental-use guard only: same-user processes can set this, so it is not authorization.
  if (process.env["FOOM_SETTINGS_INSTALL"] !== "1") return 2;
  const installer = localInstallers().find((item) => item.id === id);
  if (!installer) return 2;
  const env = installerEnvironment(homedir(), process.env);
  const argv = installer.brew;
  if (argv) {
    for (const directory of ["/opt/homebrew/bin", "/usr/local/bin"]) {
      if (!(env["PATH"] ?? "").split(":").includes(directory)) continue;
      const command = `${directory}/brew`;
      try {
        await access(command, constants.X_OK);
      } catch {
        continue;
      }
      process.stdout.write(`${[command, ...argv.slice(1)].join(" ")}\n`);
      return new Promise<number>((resolve) => {
        const child = spawn(command, argv.slice(1), {
          cwd: homedir(),
          env,
          shell: false,
          stdio: "inherit",
        });
        child.once("error", () => {
          resolve(1);
        });
        child.once("exit", (code) => {
          resolve(code ?? 1);
        });
      });
    }
  }
  return runVendorScript(installer.script, homedir(), env);
}
