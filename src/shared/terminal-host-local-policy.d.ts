export interface LocalRead {
  launch: { epoch: string; id: string; generation: string };
  adapter: "control" | "mcp";
  input: Record<string, unknown>;
}

// Only synchronous reads can use this lane. No deferred work or retry.
export type LocalReader = (request: LocalRead) => {
  status: 200 | 202 | 400 | 403 | 503;
  body?: unknown;
};
