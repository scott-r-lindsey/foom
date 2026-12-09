export interface GitLabTokenState {
  present: boolean;
  rejected: boolean;
}

export type GitLabTokenOutcome =
  | "success"
  | "invalid"
  | "token-rejected"
  | "access-denied"
  | "unreachable"
  | "server-error"
  | "insufficient-scope"
  | "storage-unavailable";

export interface GitLabTokenApi {
  gitLabTokenState(host: string): Promise<GitLabTokenState>;
  saveGitLabToken(host: string, token: string): Promise<GitLabTokenOutcome>;
  removeGitLabToken(host: string): Promise<void>;
}
