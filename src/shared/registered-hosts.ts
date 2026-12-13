import { record, keys, remotePath, remoteReviewEvidence } from "./remote-agent-protocol";
import type {
  RegisteredHost,
  GitOriginEndpoint,
  HostManagement,
  HostResult,
  HostsAction,
  HostsState,
  HostRequirements,
  HostCheck,
  HostObservation,
  HostPreflight,
  LiveHostChecklist,
  HostCheckTarget,
} from "./registered-hosts.d";

export function recipeFailureMessage(reason: NonNullable<HostsState["recipeFailure"]>) {
  return reason === "host-update-required"
    ? "Update the host before installing agents."
    : "Recipe unavailable for this host";
}

export const HOST_CLONE_TIMEOUT_MS = 5 * 60 * 1000;
export const HOST_NETWORK_GIT_TIMEOUT_MS = 5 * 60 * 1000;
export const HOST_MANAGEMENT_TIMEOUT_MS = 7 * 60 * 1000;
export const HOST_PREPARATION_TIMEOUT_MS = 120000;
export const HOST_HANDSHAKE_TIMEOUT_MS = 10000;
export function hostProfile(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
}
export function hostAlias(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    !/\p{Cc}/u.test(value) &&
    /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value)
  );
}
export function codeFolder(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 4096 &&
    (value.startsWith("~/") ? remotePath(value.slice(1)) : remotePath(value)) &&
    !/[\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    !value.endsWith("/") &&
    !value.includes("//")
  );
}
const nicknameGraphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
const MAX_NICKNAME_UTF16 = 1024;
const visibleGrapheme = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+$/u;
const invisibleNicknameCharacter = /[\p{Default_Ignorable_Code_Point}\u2800]/u;
// These emoji properties admit ZWJ and VS16 without admitting format tags.
const emojiGrapheme = new RegExp(
  String.raw`^(?:\p{Basic_Emoji}|\p{Emoji_Keycap_Sequence}|\p{RGI_Emoji_ZWJ_Sequence})$`,
  "v",
);

function legacyHostName(value: string): boolean {
  return value.length <= 40 && value === value.trim() && /^[\p{L}\p{N} ._-]+$/u.test(value);
}

function validNickname(value: unknown, stored: boolean): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_NICKNAME_UTF16 ||
    value !== value.trim() ||
    (value.includes("  ") && !(stored && legacyHostName(value)))
  )
    return false;
  let count = 0;
  for (const { segment } of nicknameGraphemes.segment(value)) {
    if (
      ++count > 40 ||
      (!(visibleGrapheme.test(segment) && !invisibleNicknameCharacter.test(segment)) &&
        !emojiGrapheme.test(segment))
    )
      return false;
  }
  return true;
}

/** New nicknames are bounded literal display data, including in trusted confirmations. */
export function hostNickname(value: unknown): value is string {
  return validNickname(value, false);
}

function foldHostCharacter(character: string): string {
  if (character === "ı") return character;
  if (character === "ẞ") return "ss";
  // Cherokee folds to uppercase for Unicode's case-folding stability.
  if (/\p{Script=Cherokee}/u.test(character)) return character.toUpperCase();
  return character.toUpperCase().toLowerCase();
}

function foldHostName(value: string): string {
  // NFKC_Casefold maps each input code point before normalizing the result.
  // Whole-string NFKD can reorder a following accent ahead of U+037A's combining iota.
  let folded = "";
  for (const character of value) {
    if (/\p{Default_Ignorable_Code_Point}/u.test(character)) continue;
    for (const part of character.normalize("NFKD")) folded += foldHostCharacter(part);
  }
  return folded.normalize("NFC");
}

export function hostDisplayName(entry: Pick<RegisteredHost, "host" | "nickname">): string {
  const hostname = entry.host.slice(entry.host.lastIndexOf("@") + 1);
  return (
    entry.nickname ??
    (/^\d+(?:\.\d+){3}$/u.test(hostname) ? hostname : (hostname.split(".")[0] ?? hostname))
  );
}
export function hostNicknameError(
  hosts: readonly RegisteredHost[],
  host: string,
  nickname: string,
): string | undefined {
  if (nickname !== "" && !hostNickname(nickname))
    return "Use 1–40 visible characters. Use single spaces within the name.";
  return hostNameInUse(hosts, host, nickname, "edit") ? "Name already used" : undefined;
}

function hostNameInUse(
  hosts: readonly RegisteredHost[],
  host: string,
  nickname: string,
  source: "edit" | "list" | "disk",
): boolean {
  const name = nickname || hostDisplayName({ host });
  const folded = foldHostName(name);
  // Canonical equivalents may put combining iota on different sides of an accent.
  const canonical = foldHostName(name.normalize("NFD"));
  return hosts.some((entry) => {
    if (entry.host === host || (nickname === "" && entry.nickname === undefined)) return false;
    const other = hostDisplayName(entry);
    if (foldHostName(other) !== folded && foldHostName(other.normalize("NFD")) !== canonical)
      return false;
    // Before #1446 the entire name was decomposed before folding. Only restore
    // a newly colliding pair from disk if that comparison distinguished it.
    if (
      source === "disk" &&
      foldHostName(other.normalize("NFKD")) !== foldHostName(name.normalize("NFKD"))
    )
      return false;
    // Keep pairs that could coexist before compatibility folding was introduced.
    return !(
      source !== "edit" &&
      (!nickname || legacyHostName(nickname)) &&
      (entry.nickname === undefined || legacyHostName(entry.nickname)) &&
      other.toLowerCase() !== name.toLowerCase()
    );
  });
}
function registeredHost(entry: unknown): entry is RegisteredHost {
  return (
    record(entry) &&
    keys(entry, ["host", "codeFolder", "nickname", "observation"]) &&
    (entry["observation"] === undefined || hostObservation(entry["observation"])) &&
    (entry["nickname"] === undefined || validNickname(entry["nickname"], true)) &&
    hostAlias(entry["host"]) &&
    codeFolder(entry["codeFolder"])
  );
}

/** Recover display labels from disk before the settings patch is validated. */
export function recoverStoredHostNicknames(value: unknown): unknown {
  if (!Array.isArray(value) || value.length > 32) return value;
  const hosts = value.map((entry: unknown) => {
    if (!record(entry) || entry["nickname"] === undefined || validNickname(entry["nickname"], true))
      return entry;
    const host = { ...entry };
    delete host["nickname"];
    return host;
  });
  if (!hosts.every(registeredHost) || hosts.every((host, index) => host === value[index]))
    return value;

  for (const [index, host] of hosts.entries()) {
    if (host === value[index] || !hostNameInUse(hosts, host.host, "", "list")) continue;
    // Leave five characters for the largest possible suffix among 32 hosts.
    const prefix = hostDisplayName(host).slice(0, 35);
    let suffix = 2;
    let nickname = `${prefix} (${String(suffix)})`;
    while (hostNameInUse(hosts, host.host, nickname, "edit"))
      nickname = `${prefix} (${String(++suffix)})`;
    hosts[index] = { ...host, nickname };
  }
  return hosts;
}

export function registeredHosts(value: unknown): value is RegisteredHost[] {
  return validHostList(value, "list");
}

/** Only for loading existing profile registrations and importing legacy JSON. */
export function storedRegisteredHosts(value: unknown): value is RegisteredHost[] {
  return validHostList(value, "disk");
}

function validHostList(value: unknown, source: "list" | "disk"): value is RegisteredHost[] {
  return (
    Array.isArray(value) &&
    value.length <= 32 &&
    value.every(registeredHost) &&
    new Set(value.map((entry: RegisteredHost) => entry.host)).size === value.length &&
    value.every(
      (entry: RegisteredHost) => !hostNameInUse(value, entry.host, entry.nickname ?? "", source),
    )
  );
}
/** Persist only closed, bounded observations, never session identities or terminal output. */
export function hostObservation(value: unknown): value is HostObservation {
  if (
    !record(value) ||
    !keys(value, ["checkedAt", "preflight", "foreignSessions", "foreignWorktrees", "lastAgents"])
  )
    return false;
  const preflight = value["preflight"];
  const displayResult = (result: unknown) =>
    hostResult(result) &&
    (!result.ok || (result.inventory === undefined && result.worktree === undefined));
  return (
    Number.isSafeInteger(value["checkedAt"]) &&
    Number(value["checkedAt"]) >= 0 &&
    Number(value["checkedAt"]) <= 8640000000000000 &&
    [value["foreignSessions"], value["foreignWorktrees"]].every(
      (count) => count === undefined || (Number.isSafeInteger(count) && Number(count) >= 0),
    ) &&
    (value["lastAgents"] === undefined ||
      (record(value["lastAgents"]) &&
        keys(value["lastAgents"], ["checkedAt", "result"]) &&
        Number.isSafeInteger(value["lastAgents"]["checkedAt"]) &&
        Number(value["lastAgents"]["checkedAt"]) >= 0 &&
        Number(value["lastAgents"]["checkedAt"]) <= 8640000000000000 &&
        displayResult(value["lastAgents"]["result"]) &&
        record(value["lastAgents"]["result"]) &&
        value["lastAgents"]["result"]["ok"] === true)) &&
    record(preflight) &&
    keys(preflight, ["ssh", "sshRevision", "platform", "artifact", "result", "repositories"]) &&
    (preflight["sshRevision"] === undefined ||
      (Number.isSafeInteger(preflight["sshRevision"]) && Number(preflight["sshRevision"]) >= 0)) &&
    hostCheck(preflight["ssh"]) &&
    hostCheck(preflight["platform"]) &&
    hostCheck(preflight["artifact"]) &&
    displayResult(preflight["result"]) &&
    Array.isArray(preflight["repositories"]) &&
    preflight["repositories"].length <= 1000 &&
    preflight["repositories"].every(
      (repo: unknown) =>
        record(repo) &&
        keys(repo, ["repository", "origin", "originEndpoint", "checkout"]) &&
        typeof repo["repository"] === "string" &&
        repo["repository"].length <= 4096 &&
        !/\p{Cc}/u.test(repo["repository"]) &&
        hostCheck(repo["origin"]) &&
        (repo["originEndpoint"] === undefined || validGitOriginEndpoint(repo["originEndpoint"])) &&
        displayResult(repo["checkout"]),
    )
  );
}
function parseGitOrigin(value: unknown) {
  // No local paths, command protocols, URL credentials or control/shell syntax.
  if (typeof value !== "string" || value.length > 2048 || /\p{Cc}/u.test(value)) return undefined;
  const url =
    /^(https|ssh):\/\/(?:(?<account>[a-zA-Z0-9_][a-zA-Z0-9_.-]*)@)?(?<host>[a-zA-Z0-9][a-zA-Z0-9.-]*)(?::(?<port>[0-9]{1,5}))?\/[a-zA-Z0-9_./~-]+$/u.exec(
      value,
    );
  if (url?.groups?.["host"]) {
    const protocol = url[1] === "https" ? "https" : "ssh";
    const account = url.groups["account"];
    if (protocol === "https" && account) return undefined;
    return { protocol, host: url.groups["host"], account, port: url.groups["port"] } as const;
  }
  const scp =
    /^(?:(?<account>[a-zA-Z0-9_][a-zA-Z0-9_.-]*)@)?(?<host>[a-zA-Z0-9][a-zA-Z0-9.-]*):[a-zA-Z0-9_./~-]+$/u.exec(
      value,
    );
  if (!value.includes("://") && scp?.groups?.["host"])
    return {
      protocol: "ssh",
      host: scp.groups["host"],
      account: scp.groups["account"],
      port: undefined,
    } as const;
  return undefined;
}
export function gitOrigin(value: unknown): value is string {
  return parseGitOrigin(value) !== undefined;
}
export function gitOriginEndpoint(value: unknown): GitOriginEndpoint | undefined {
  const origin = parseGitOrigin(value);
  if (!origin) return undefined;
  return {
    host: origin.host.toLowerCase(),
    protocol: origin.protocol,
    port:
      origin.port === undefined ? (origin.protocol === "ssh" ? null : 443) : Number(origin.port),
  };
}
export function sameGitOriginEndpoint(
  left: GitOriginEndpoint | undefined,
  right: GitOriginEndpoint,
): boolean {
  return left?.host === right.host && left.protocol === right.protocol && left.port === right.port;
}
function validGitOriginEndpoint(value: unknown): value is GitOriginEndpoint {
  return (
    record(value) &&
    keys(value, ["host", "protocol", "port"]) &&
    typeof value["host"] === "string" &&
    /^[a-z0-9][a-z0-9.-]{0,2047}$/u.test(value["host"]) &&
    (value["protocol"] === "ssh" || value["protocol"] === "https") &&
    (value["port"] === null ||
      (typeof value["port"] === "number" &&
        Number.isInteger(value["port"]) &&
        value["port"] >= 0 &&
        value["port"] <= 99999))
  );
}
/** Only validated SSH origins can select this human-owned command. */
export function originSshArgs(origin: unknown): string[] | undefined {
  const parsed = parseGitOrigin(origin);
  if (parsed?.protocol !== "ssh") return undefined;
  const port = parsed.port === undefined ? undefined : Number(parsed.port);
  if (port !== undefined && port > 65535) return undefined;
  return [
    "-T",
    "-o",
    "StrictHostKeyChecking=ask",
    "-o",
    "BatchMode=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "ClearAllForwardings=yes",
    ...(port === undefined ? [] : ["-p", String(port)]),
    "--",
    `${parsed.account ? `${parsed.account}@` : ""}${parsed.host}`,
  ];
}

export function hostBranch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\p{Cc}\p{Cf}\s]/u.test(value) &&
    !value.startsWith("-") &&
    !value.includes("@{")
  );
}
function agentId(value: unknown): value is string {
  return (
    typeof value === "string" && !/\p{Cc}/u.test(value) && /^[a-z][a-z0-9-]{0,63}$/u.test(value)
  );
}
/** A closed row selector; executable names and remote paths remain main-owned. */
export function hostCheckTarget(value: unknown): value is HostCheckTarget {
  if (!record(value)) return false;
  if (value["kind"] === "tool" || value["kind"] === "sign-in")
    return keys(value, ["kind", "tool"]) && agentId(value["tool"]);
  if (value["kind"] === "origin" || value["kind"] === "checkout")
    return (
      keys(value, ["kind", "repository"]) &&
      typeof value["repository"] === "string" &&
      value["repository"].length <= 4096 &&
      !/\p{Cc}/u.test(value["repository"])
    );
  return (
    keys(value, ["kind"]) &&
    typeof value["kind"] === "string" &&
    ["ssh", "platform", "artifact", "folder", "command-line-tools", "power"].includes(value["kind"])
  );
}
export function hostManagement(value: unknown): value is HostManagement {
  if (!record(value) || value["type"] !== "manage" || !codeFolder(value["codeFolder"]))
    return false;
  if (
    value["agents"] !== undefined &&
    (!Array.isArray(value["agents"]) ||
      value["agents"].length > 100 ||
      !value["agents"].every(
        (agent: unknown) =>
          record(agent) &&
          keys(agent, ["id", "executables"]) &&
          agentId(agent["id"]) &&
          Array.isArray(agent["executables"]) &&
          agent["executables"].length >= 1 &&
          agent["executables"].length <= 8 &&
          agent["executables"].every(
            (name: unknown) =>
              typeof name === "string" &&
              !/\p{Cc}/u.test(name) &&
              /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(name),
          ),
      ))
  )
    return false;
  if (value["operation"] === "list-worktrees")
    return (
      keys(value, ["type", "operation", "codeFolder", "agents", "profile"]) &&
      hostProfile(value["profile"])
    );
  if (value["operation"] === "create-folder")
    return keys(value, ["type", "operation", "codeFolder", "agents"]);
  if (value["operation"] === "inspect")
    return (
      keys(value, [
        "type",
        "operation",
        "codeFolder",
        "agents",
        "readOnly",
        "partial",
        "target",
        "agentDetails",
        "codexApprovalCheck",
      ]) &&
      (value["agentDetails"] === undefined ||
        (value["agentDetails"] === true && value["readOnly"] === true)) &&
      (value["codexApprovalCheck"] === undefined ||
        (value["codexApprovalCheck"] === true && value["agentDetails"] === true)) &&
      (value["target"] === undefined ||
        (((hostCheckTarget(value["target"]) && !("repository" in value["target"])) ||
          (record(value["target"]) &&
            keys(value["target"], ["kind"]) &&
            value["target"]["kind"] === "facts")) &&
          value["readOnly"] === true &&
          value["partial"] === true)) &&
      (value["readOnly"] === undefined || value["readOnly"] === true) &&
      (value["partial"] === undefined || (value["partial"] === true && value["readOnly"] === true))
    );
  if (
    value["operation"] === "create-worktree" ||
    value["operation"] === "inspect-worktree" ||
    value["operation"] === "snapshot-worktree" ||
    value["operation"] === "remove-worktree"
  ) {
    const common = ["type", "operation", "codeFolder", "directory", "origin", "agents", "profile"];
    if (!hostProfile(value["profile"])) return false;
    if (
      !hostManagement({
        type: "manage",
        operation: "repository",
        codeFolder: value["codeFolder"],
        directory: value["directory"],
        origin: value["origin"],
      })
    )
      return false;
    if (value["operation"] === "create-worktree")
      return (
        keys(value, [...common, "branch", "fromOrigin"]) &&
        hostBranch(value["branch"]) &&
        (value["fromOrigin"] === undefined || typeof value["fromOrigin"] === "boolean")
      );
    return (
      keys(value, [...common, "path", "identity", "changes"]) &&
      remotePath(value["path"]) &&
      typeof value["identity"] === "string" &&
      /^[a-f0-9]{64}$/u.test(value["identity"]) &&
      (value["changes"] === undefined ||
        (typeof value["changes"] === "string" && value["changes"].length <= 65536))
    );
  }
  return (
    (value["operation"] === "repository" ||
      value["operation"] === "clone" ||
      value["operation"] === "origin") &&
    keys(value, ["type", "operation", "codeFolder", "directory", "origin", "agents"]) &&
    typeof value["directory"] === "string" &&
    !/\p{Cc}/u.test(value["directory"]) &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(value["directory"]) &&
    gitOrigin(value["origin"])
  );
}
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
function closed(value: unknown, values: readonly string[]): boolean {
  return typeof value === "string" && values.includes(value);
}
export function hostRequirements(value: unknown): value is HostRequirements {
  return (
    record(value) &&
    keys(value, ["distro", "libc", "packageManager", "mac"]) &&
    closed(value["distro"], ["debian", "rhel", "arch", "darwin", "unknown"]) &&
    closed(value["libc"], ["supported", "too-old", "unsupported"]) &&
    closed(value["packageManager"], ["apt", "dnf", "pacman", "brew", "none"]) &&
    (value["mac"] === undefined ||
      (record(value["mac"]) &&
        keys(value["mac"], ["commandLineTools", "staysAwake", "protectedFolder"]) &&
        typeof value["mac"]["commandLineTools"] === "boolean" &&
        typeof value["mac"]["staysAwake"] === "boolean" &&
        typeof value["mac"]["protectedFolder"] === "boolean"))
  );
}
function hostSignIn(value: unknown): boolean {
  return value === "signed-in" || value === "signed-out" || value === "unknown";
}
export function hostCheck(value: unknown): value is HostCheck {
  return (
    record(value) &&
    (((value["state"] === "pass" || value["state"] === "not-checked") && keys(value, ["state"])) ||
      (value["state"] === "fail" &&
        keys(value, ["state", "reason"]) &&
        hostResult({ ok: false, reason: value["reason"] })))
  );
}
export function hostResult(value: unknown): value is HostResult {
  if (!record(value)) return false;
  if (value["connection"] !== undefined) {
    const connection = value["connection"];
    if (
      !record(connection) ||
      !keys(connection, ["ssh", "platform", "artifact"]) ||
      !hostCheck(connection["ssh"]) ||
      !hostCheck(connection["platform"]) ||
      !hostCheck(connection["artifact"])
    )
      return false;
  }
  if (value["ok"] === false)
    return (
      keys(value, ["ok", "reason", "connection"]) &&
      typeof value["reason"] === "string" &&
      [
        "unreachable",
        "host-key-unknown",
        "host-key-changed",
        "login-rejected",
        "version-mismatch",
        "provider-invalid",
        "configuration-changed",
        "invalid-reply",
        "cancelled",
        "unsupported",
        "facts-unavailable",
        "libc-too-old",
        "libc-unsupported",
        "artifact-unavailable",
        "folder-missing",
        "folder-refused",
        "unsafe-folder",
        "origin-unavailable",
        "origin-auth",
        "origin-host-key",
        "origin-unreachable",
        "timed-out",
        "checkout-invalid",
        "clone-failed",
        "checkout-refused",
      ].includes(value["reason"])
    );
  const facts = value["facts"];
  const checkout = value["checkout"];
  return (
    value["ok"] === true &&
    keys(value, ["ok", "facts", "checkout", "worktree", "inventory", "connection"]) &&
    (value["inventory"] === undefined ||
      (record(value["inventory"]) &&
        keys(value["inventory"], ["own", "other"]) &&
        Number.isSafeInteger(value["inventory"]["other"]) &&
        Number(value["inventory"]["other"]) >= 0 &&
        Array.isArray(value["inventory"]["own"]) &&
        value["inventory"]["own"].length <= 128 &&
        value["inventory"]["own"].every(
          (tree: unknown) =>
            record(tree) &&
            keys(tree, ["repository", "path", "branch", "identity", "origin"]) &&
            remotePath(tree["repository"]) &&
            remotePath(tree["path"]) &&
            hostBranch(tree["branch"]) &&
            typeof tree["identity"] === "string" &&
            /^[a-f0-9]{64}$/u.test(tree["identity"]) &&
            gitOrigin(tree["origin"]),
        ))) &&
    (value["worktree"] === undefined ||
      (record(value["worktree"]) &&
        keys(value["worktree"], [
          "path",
          "branch",
          "identity",
          "changes",
          "head",
          "origin",
          "snapshot",
        ]) &&
        remotePath(value["worktree"]["path"]) &&
        (value["worktree"]["snapshot"] === undefined ||
          remoteReviewEvidence(value["worktree"]["snapshot"])) &&
        (value["worktree"]["head"] === undefined ||
          (typeof value["worktree"]["head"] === "string" &&
            /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(value["worktree"]["head"]))) &&
        (value["worktree"]["origin"] === undefined || gitOrigin(value["worktree"]["origin"])) &&
        hostBranch(value["worktree"]["branch"]) &&
        typeof value["worktree"]["identity"] === "string" &&
        /^[a-f0-9]{64}$/u.test(value["worktree"]["identity"]) &&
        typeof value["worktree"]["changes"] === "string" &&
        value["worktree"]["changes"].length <= 65536)) &&
    record(facts) &&
    keys(facts, [
      "codeFolder",
      "folder",
      "version",
      "sessions",
      "cores",
      "load",
      "memoryTotal",
      "memoryAvailable",
      "agents",
      "requirements",
      "tools",
    ]) &&
    (facts["folder"] === undefined || hostCheck(facts["folder"])) &&
    (facts["requirements"] === undefined || hostRequirements(facts["requirements"])) &&
    (facts["tools"] === undefined ||
      (Array.isArray(facts["tools"]) &&
        facts["tools"].length <= 2 &&
        facts["tools"].every(
          (tool: unknown) =>
            record(tool) &&
            keys(tool, ["id", "state", "signIn"]) &&
            closed(tool["id"], ["git", "gh"]) &&
            closed(tool["state"], ["ready", "missing", "unable"]) &&
            hostSignIn(tool["signIn"]),
        ))) &&
    codeFolder(facts["codeFolder"]) &&
    remotePath(facts["codeFolder"]) &&
    typeof facts["version"] === "string" &&
    facts["version"].length <= 128 &&
    !/\p{Cc}/u.test(facts["version"]) &&
    /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u.test(facts["version"]) &&
    number(facts["sessions"]) &&
    Number.isSafeInteger(facts["sessions"]) &&
    number(facts["cores"]) &&
    Number.isSafeInteger(facts["cores"]) &&
    Array.isArray(facts["load"]) &&
    facts["load"].length === 3 &&
    facts["load"].every(number) &&
    number(facts["memoryTotal"]) &&
    Number.isSafeInteger(facts["memoryTotal"]) &&
    number(facts["memoryAvailable"]) &&
    Number.isSafeInteger(facts["memoryAvailable"]) &&
    Number(facts["memoryAvailable"]) <= Number(facts["memoryTotal"]) &&
    Array.isArray(facts["agents"]) &&
    facts["agents"].length <= 100 &&
    facts["agents"].every(
      (agent: unknown) =>
        record(agent) &&
        keys(agent, ["id", "state", "signIn", "details", "codexApprovals"]) &&
        (agent["codexApprovals"] === undefined ||
          (agent["id"] === "codex" &&
            closed(agent["codexApprovals"], ["may-prompt", "disabled", "unknown"]))) &&
        (agent["details"] === undefined ||
          (record(agent["details"]) &&
            keys(agent["details"], ["path", "version", "capabilities", "plugin"]) &&
            (agent["details"]["plugin"] === undefined ||
              closed(agent["details"]["plugin"], ["present", "not-installed", "unavailable"])) &&
            remotePath(agent["details"]["path"]) &&
            typeof agent["details"]["version"] === "string" &&
            agent["details"]["version"].length <= 128 &&
            !/[\p{Cc}\p{Cf}]/u.test(agent["details"]["version"]) &&
            Array.isArray(agent["details"]["capabilities"]) &&
            agent["details"]["capabilities"].length <= 4 &&
            agent["details"]["capabilities"].every(
              (item: unknown) =>
                typeof item === "string" && ["Hooks", "MCP", "Resume", "Inline"].includes(item),
            ))) &&
        (agent["signIn"] === undefined || hostSignIn(agent["signIn"])) &&
        agentId(agent["id"]) &&
        typeof agent["state"] === "string" &&
        ["ready", "missing", "unable"].includes(agent["state"]),
    ) &&
    (checkout === undefined ||
      (record(checkout) &&
        keys(checkout, ["path", "state"]) &&
        remotePath(checkout["path"]) &&
        typeof checkout["state"] === "string" &&
        ["clean", "changed", "absent"].includes(checkout["state"])))
  );
}
export function hostsAction(value: unknown): value is HostsAction {
  if (!record(value)) return false;
  if (
    value["action"] === "list" ||
    value["action"] === "locations" ||
    value["action"] === "progress" ||
    value["action"] === "cancel-trust"
  )
    return keys(value, ["action"]);
  if (!hostAlias(value["host"])) return false;
  if (value["action"] === "setup-agent") {
    const repositories: unknown = value["repositories"];
    return (
      keys(value, ["action", "host", "registrationId", "codeFolder", "agent", "repositories"]) &&
      typeof value["registrationId"] === "string" &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value["registrationId"]) &&
      codeFolder(value["codeFolder"]) &&
      agentId(value["agent"]) &&
      Array.isArray(repositories) &&
      repositories.length > 0 &&
      repositories.length <= 1000 &&
      Array.from(repositories).every(
        (path: unknown) =>
          typeof path === "string" &&
          path.length > 0 &&
          path.length <= 4096 &&
          !/\p{Cc}/u.test(path),
      ) &&
      new Set(repositories).size === repositories.length
    );
  }
  if (value["action"] === "show-setup-agent")
    return (
      keys(value, ["action", "host", "id"]) &&
      typeof value["id"] === "string" &&
      /^[a-zA-Z0-9_-]{1,200}$/u.test(value["id"])
    );
  if (value["action"] === "reload")
    return keys(value, ["action", "host", "target"]) && hostCheckTarget(value["target"]);
  if (value["action"] === "rename")
    return (
      keys(value, ["action", "host", "nickname"]) &&
      (value["nickname"] === "" || hostNickname(value["nickname"]))
    );
  if (value["action"] === "recipe")
    return (
      keys(value, ["action", "host", "tool", "operation"]) &&
      agentId(value["tool"]) &&
      ((value["operation"] === "install-sign-in" && value["tool"] === "gh") ||
        value["operation"] === "install" ||
        value["operation"] === "sign-in" ||
        (value["operation"] === "install-plugin" && value["tool"] === "agy"))
    );
  if (
    value["action"] === "trust-host-key" ||
    value["action"] === "refresh" ||
    value["action"] === "remove" ||
    value["action"] === "end" ||
    value["action"] === "create-folder"
  )
    return keys(value, ["action", "host"]);
  if (value["action"] === "add")
    return (
      keys(value, ["action", "host", "codeFolder", "nickname"]) &&
      codeFolder(value["codeFolder"]) &&
      (value["nickname"] === undefined ||
        value["nickname"] === "" ||
        hostNickname(value["nickname"]))
    );
  if (
    value["action"] === "test" ||
    value["action"] === "preflight" ||
    value["action"] === "draft-preflight" ||
    value["action"] === "change-folder"
  )
    return keys(value, ["action", "host", "codeFolder"]) && codeFolder(value["codeFolder"]);
  return (
    ((value["action"] === "clone" && keys(value, ["action", "host", "repository"])) ||
      (value["action"] === "trust-origin" &&
        keys(value, ["action", "host", "repository", "endpoint"]) &&
        validGitOriginEndpoint(value["endpoint"]) &&
        value["endpoint"].protocol === "ssh")) &&
    typeof value["repository"] === "string" &&
    value["repository"].length <= 4096
  );
}

export function completedHostCheck(
  host: RegisteredHost,
  checklist?: LiveHostChecklist,
  commandCheck?: HostPreflight,
): HostPreflight | undefined {
  return checklist?.preflight ?? commandCheck ?? host.observation?.preflight;
}

export function hostKeyUntrusted(ssh: HostCheck | undefined): boolean {
  return (
    ssh?.state === "fail" &&
    (ssh.reason === "host-key-unknown" || ssh.reason === "host-key-changed")
  );
}
