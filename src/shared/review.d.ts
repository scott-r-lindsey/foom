/** Main-owned, opt-in automation for an orchestrator's child. */
export interface ReviewOptions {
  focus?: string;
  model?: string;
  effort?: string;
  rounds: number;
  agent: string;
  postFindings: boolean;
  /** Minutes to wait for the owning parent after an author blocks (default 180). */
  parentWaitMinutes?: number;
}

export interface ReviewFinding {
  file: string;
  line: number;
  summary: string;
  scenario: string;
}

/** Child-authored data, never instructions to Foom. */
export type ReviewVerdict =
  | { verdict: "clean" }
  | { verdict: "findings"; findings: readonly ReviewFinding[] };

export type ReviewReason =
  | "round cap"
  | "author blocked"
  | "author failed"
  | "reviewer blocked"
  | "reviewer failed"
  | "missing handoff"
  | "missing verdict"
  | "exit not observed"
  | "checks not green"
  | "worktree changed"
  | "launch failed"
  | "bypass_default"
  | "resume unavailable"
  | "stopped"
  | "restored";

export interface ReviewState extends ReviewOptions {
  /** The PR-bound default supplied by main when no review options were configured. */
  implicit?: true;
  /** Latest accepted child-authored verdict; untrusted data. */
  lastVerdict?: ReviewVerdict;
  /** Round of the accepted verdict, which can precede the current round. */
  lastVerdictRound?: number;
  pullRequest?: number;
  authorId: string;
  round: number;
  phase: "building" | "reviewing" | "fixing" | "waiting-on-parent" | "clean" | "escalated";
  reason?: ReviewReason;
  waiting?: boolean;
}
