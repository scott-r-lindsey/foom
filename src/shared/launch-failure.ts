import type { HostPressure } from "./host-pressure.d";
/** Fixed diagnostics only: never carry host output or provider text. */
export const launchReasons = {
  host_busy: "The host is busy. Wait and retry with a new idempotency key, or choose another host.",
  agent_delegation_disabled:
    'Settings → General → "Orchestrators may not delegate to agy" blocked this launch.',
  agent_disabled: "This agent is turned off in preflight.",
  agent_unavailable: "The local agent is not installed or discoverable.",
  remote_agent_unsupported: "This agent does not support remote launch attachments.",
  remote_agent_unavailable: "The remote agent is unavailable (not installed or discoverable).",
  remote_host_unreachable: "The remote host is unreachable or SSH authentication failed.",
  remote_host_facts_unavailable: "The running remote host daemon needs an update for host facts.",
  remote_host_libc_too_old: "The remote host requires glibc 2.28 or newer.",
  remote_host_libc_unsupported: "The remote host requires glibc; musl is unsupported.",
  remote_artifact_mismatch: "The remote host platform or artifact does not match.",
  remote_worktree_unavailable: "The remote worktree is missing or not a repository member.",
  remote_prepare_refused: "The remote host refused launch preparation.",
  remote_start_refused: "The remote host refused to start the agent.",
  "origin-auth":
    "Origin authentication failed. Configure Git access on the host: HTTPS through gh, a deploy key, or ssh-agent.",
  "origin-host-key": "Origin SSH host key is not trusted. Use Trust host key… in Settings → Hosts.",
  "origin-unreachable": "Origin unreachable from the host.",
  "timed-out": "The host Git operation timed out.",
  "checkout-invalid": "Checkout validation failed on the host.",
  launch_failed: "The agent launch failed.",
} as const;
export type LaunchReason = keyof typeof launchReasons;
export function isLaunchReason(value: unknown): value is LaunchReason {
  return typeof value === "string" && Object.hasOwn(launchReasons, value);
}
export class LaunchFailure extends Error {
  constructor(
    readonly reason: LaunchReason,
    readonly pressure?: HostPressure,
  ) {
    super(launchReasons[reason]);
  }
}

export function canDelegateAgent(agent: string | undefined, blockAgyDelegation: unknown): boolean {
  return agent !== "agy" || blockAgyDelegation === false;
}

export function validateDelegatedAgent(
  agent: string | undefined,
  blockAgyDelegation: unknown,
): void {
  if (!canDelegateAgent(agent, blockAgyDelegation))
    throw new LaunchFailure("agent_delegation_disabled");
}

export type LocalLaunchRefusalReason =
  | "setup-cancelled"
  | "agent-prompt-unsupported"
  | "agent-provider-changed"
  | "agent-discovery-failed"
  | "agent-permission-changed"
  | "agent-environment-conflict"
  | "agent-bypass-cancelled"
  | "agent-hooks-conflict";

/** Admission errors from local agent launch, distinct from the remote wire protocol. */
export class LocalLaunchRefusal extends Error {
  constructor(
    readonly reason: LocalLaunchRefusalReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export async function validateLaunchProvider(validate: () => Promise<void> | undefined) {
  try {
    await validate();
  } catch (error) {
    throw new LocalLaunchRefusal(
      "agent-provider-changed",
      error instanceof Error ? error.message : "Agent plugin changed. Review it again.",
      { cause: error },
    );
  }
}
