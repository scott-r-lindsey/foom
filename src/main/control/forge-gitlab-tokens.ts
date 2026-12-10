import { join } from "node:path";
import { atomicPrivate, privateDirectory, verifyPrivate } from "../../node-common/private-files";
import { readOwnedFile } from "../../node-common/owned-files";
import { exactForgeHostname } from "../../shared/forge-manifest";
import type { SecretCipher } from "../../shared/secret-cipher";
import { object } from "../../shared/control-validation";
import type { GitLabTokenState } from "../../shared/forge-gitlab";

const file = "tokens.json";
const directory = "gitlab";
export const validGitLabToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.~-]{20,255}$/u.test(value);

interface Entry {
  encrypted: string;
  rejected: boolean;
}

export interface GitLabCredential {
  token: string;
  entry: Entry;
}

/** The profile keeps only ciphertext. Reads decrypt into the caller's short-lived scope. */
export class GitLabTokens {
  private entries = new Map<string, Entry>();
  private pending: Promise<unknown> = Promise.resolve();
  private readonly rejected = new WeakSet<Entry>();

  private constructor(
    private readonly userData: string,
    private readonly cipher: SecretCipher,
  ) {}

  static async open(userData: string, cipher: SecretCipher): Promise<GitLabTokens> {
    const store = new GitLabTokens(userData, cipher);
    try {
      const target = join(userData, directory);
      await verifyPrivate(target, true);
      const data: unknown = JSON.parse(await readOwnedFile(join(target, file), 512 * 1024));
      for (const [host, row] of Object.entries(object(data))) {
        if (
          exactForgeHostname(host) &&
          row &&
          typeof row === "object" &&
          "encrypted" in row &&
          typeof row.encrypted === "string" &&
          /^[A-Za-z0-9+/]{1,4096}={0,2}$/u.test(row.encrypted) &&
          "rejected" in row &&
          typeof row.rejected === "boolean"
        )
          store.entries.set(host, { encrypted: row.encrypted, rejected: row.rejected });
      }
    } catch {
      // A missing or unreadable profile token file grants no native credential.
    }
    return store;
  }

  available(): boolean {
    try {
      return this.cipher.supported() && this.cipher.available();
    } catch {
      return false;
    }
  }

  state(host: string): GitLabTokenState {
    const entry = this.entries.get(host);
    return {
      present: entry !== undefined,
      rejected: entry !== undefined && (entry.rejected || this.rejected.has(entry)),
    };
  }

  credential(host: string, forReflection = false): GitLabCredential | undefined {
    const entry = this.entries.get(host);
    if (!entry || (!forReflection && (entry.rejected || this.rejected.has(entry)))) return;
    if (!this.available()) return;
    try {
      const plaintext = this.cipher.decrypt(Buffer.from(entry.encrypted, "base64"));
      // Bind ciphertext to its exact host even if a stored entry is moved.
      const prefix = `${host}\n`;
      const token = plaintext.slice(prefix.length);
      if (plaintext.startsWith(prefix) && validGitLabToken(token)) return { token, entry };
    } catch {
      // A missing OS key does not authorize fallback to a different native identity.
    }
  }

  set(host: string, token: string, beforeCommit: () => void): Promise<void> {
    if (!exactForgeHostname(host) || !validGitLabToken(token) || !this.available())
      return Promise.reject(new Error("Secure token storage unavailable"));
    const encrypted = this.cipher.encrypt(`${host}\n${token}`).toString("base64");
    return this.update((next) => {
      next.set(host, { encrypted, rejected: false });
      return true;
    }, beforeCommit);
  }

  remove(host: string, beforeCommit: () => void): Promise<void> {
    return this.update((next) => next.delete(host), beforeCommit);
  }

  retainAssigned(assignments: Readonly<Record<string, string>>): Promise<void> {
    return this.update((next) => {
      let removed = false;
      for (const host of next.keys()) {
        if (assignments[host] !== "gitlab") {
          next.delete(host);
          removed = true;
        }
      }
      return removed;
    });
  }

  async reject(host: string, { entry }: GitLabCredential): Promise<void> {
    if (this.entries.get(host) !== entry || entry.rejected || this.rejected.has(entry)) return;
    this.rejected.add(entry);
    await this.update((next) => {
      if (next.get(host) !== entry) return false;
      next.set(host, { ...entry, rejected: true });
      return true;
    });
  }

  private update(edit: (next: Map<string, Entry>) => boolean, beforeCommit?: () => void) {
    const work = this.pending
      .catch(() => undefined)
      .then(async () => {
        const next = new Map(this.entries);
        if (!edit(next)) return;
        const target = await privateDirectory(this.userData, directory);
        await atomicPrivate(target, file, Object.fromEntries(next), beforeCommit);
        this.entries = next;
      });
    this.pending = work;
    return work;
  }
}
