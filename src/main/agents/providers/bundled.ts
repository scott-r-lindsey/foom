import { createHash } from "node:crypto";
import opencode from "../../../shared/bundled-agents/opencode.json";
import pi from "../../../shared/bundled-agents/pi.json";
import agy from "../../../shared/bundled-agents/agy.json";
import copilot from "../../../shared/bundled-agents/copilot.json";
import codex from "../../../shared/bundled-agents/codex.json";
import claude from "../../../shared/bundled-agents/claude.json";
import { parseAgentManifest } from "../../../shared/agent-plugin-parser";
import type { AgentProvider } from "./provider";
import { v2Provider } from "./v2";

/** Build-owned lock: JSON cannot nominate itself as bundled or supply its own digest. */
export function bundledProvider(data: unknown, id: string, digest: string): AgentProvider {
  const source = JSON.stringify(data);
  if (createHash("sha256").update(source).digest("hex") !== digest)
    throw new Error("Bundled agent manifest integrity mismatch");
  const parsed = parseAgentManifest(source, "bundled");
  if (parsed.model.id !== id) throw new Error("Invalid bundled agent manifest identity");
  return {
    ...v2Provider(parsed.model, () => Promise.resolve()),
    origin: "bundled",
  };
}

// Versioned with the application. Update the lock only alongside reviewed manifest changes.
export const bundledProviders: readonly AgentProvider[] = [
  bundledProvider(
    claude,
    "claude",
    "a71bdf93219a2e9c1417d1a0a8790a6b98c6597a092d74352ecc239e237c216c",
  ),
  bundledProvider(
    codex,
    "codex",
    "e24249e8c35b7aa1b34d1bfd36282fe371ac7f8a2e1a0c6f8d7611a18428a6d8",
  ),
  bundledProvider(agy, "agy", "4315da29588871790382621fedbb6faf6b7e8ecc23cfd4641f0c68b7e649669f"),
  bundledProvider(
    copilot,
    "copilot",
    "0b5375a1aff86cca1c1ec53e23516b92a8dfd6cde1b2675254e4d7f30c1f37e0",
  ),
  bundledProvider(
    opencode,
    "opencode",
    "2d5afb24d6bba7d891a0fbfe43611ee77d9e780f6fbfa1e39454d49a02dd8627",
  ),
  bundledProvider(pi, "pi", "a56cf834e5c10075d04ea89662f4ecea8bb70a39fc7931b0089a945ac8ee1596"),
];

/** Build-owned migrations: retain old config rows, but require an explicit bundled resume. */
export const formerConfigAgentIds: readonly string[] = ["opencode", "pi"];

/** Historical build identities: these IDs were reserved before config providers existed.
 * Never extend this attestation to a newly bundled ID or repin it for a changed policy.
 */
export const legacyBypassIdentities: Readonly<Record<string, string>> = {
  claude: "54a71151ba88212c7996eba9db23c45f1e4f76f39fa46021e84c8d59b2224951",
  codex: "922ba73e610b0e13d165e3302b1b202da3bb06c9a61354c56d1e9d81faa00b4b",
  agy: "2beab2f2d06ceab9a39cb0fe33726e15928ce610ce56028d93acc1a3ac929c21",
};
