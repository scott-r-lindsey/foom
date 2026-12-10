import type { HostPressure } from "./host-pressure.d";
/** Fixed diagnostics only: never carry host output or provider text. */
export const launchReasons = {
  host_busy: "The host is busy. Wait and retry with a new idempotency key, or choose another host.",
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
export const launchRefusals = {
  "no-commits":
    "This repository has no commits yet. Make an initial commit on the default branch first.",
  bypass_default:
    "Settings › Agents default arguments contain a permission bypass. Children and reviewers refuse it. Remove it, or use a permission level.",
  pr_head_mismatch:
    "The checkout HEAD differs from the pull request head. Push the intended commits to the PR branch or reset the checkout to the PR head.",
  forbidden: "Current orchestration policy refused the launch.",
  pr_binding_unresolved: "Foom could not verify the checkout's binding to the pull request.",
  pr_not_open: "The pull request is no longer open.",
  pr_from_fork: "The pull request comes from another repository.",
  invalid_branch: "The pull request branch could not be validated.",
  review_worktree_changed: "The checkout changed during review preparation.",
  host_unavailable: "The selected host is no longer available for this launch.",
  conflict: "The checkout or session state conflicts with the launch.",
  capacity: "The launch exceeds an orchestration limit.",
  unavailable: "A service required for launch is unavailable.",
  remote_review_unsupported: "This placement does not support the requested review.",
} as const;

export function isLaunchRefusal(code: unknown): code is keyof typeof launchRefusals {
  return typeof code === "string" && Object.hasOwn(launchRefusals, code);
}

/** These operation reasons were previously recorded as generic refusals. */
export function isDetailedLaunchRefusal(
  code: unknown,
): code is Exclude<
  keyof typeof launchRefusals,
  "no-commits" | "bypass_default" | "pr_head_mismatch"
> {
  return (
    isLaunchRefusal(code) &&
    code !== "no-commits" &&
    code !== "bypass_default" &&
    code !== "pr_head_mismatch"
  );
}

export type LaunchReason = keyof typeof launchReasons;
export function isLaunchReason(value: unknown): value is LaunchReason {
  return typeof value === "string" && Object.hasOwn(launchReasons, value);
}
export class LaunchFailure extends Error {
  constructor(
    readonly reason: LaunchReason,
    readonly pressure?: HostPressure,
    options?: ErrorOptions,
  ) {
    super(launchReasons[reason], options);
  }
}

/** Main-side review guard deferral. Never sent over the host protocol. */
export class ReviewChecksPending extends Error {}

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
