import { redactTail } from "../../shared/terminal-tail";

/** Likely-secret redaction, not a guarantee for arbitrary unlabelled secrets. */
let secrets: readonly string[] = [];

/**
 * Adds literal values to remove from every tail: Environment secrets and proxy URL
 * credentials. Values are kept for the life of the app, because running sessions and
 * their output keep a secret after Settings replaces or removes it.
 */
export function addTailSecrets(values: readonly string[]): void {
  secrets = [...new Set([...secrets, ...values.filter((value) => value !== "")])].sort(
    (a, b) => b.length - a.length,
  );
}

/** For tests only: forget every literal secret. */
export function clearTailSecrets(): void {
  secrets = [];
}

export function prepareTail(tail: readonly string[]): string {
  return redactTail(tail, secrets);
}
