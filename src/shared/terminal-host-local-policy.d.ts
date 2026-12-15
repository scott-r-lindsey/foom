export interface LocalRead {
  launch: { epoch: string; id: string; generation: string };
  adapter: "control" | "mcp";
  input: Record<string, unknown>;
}

export interface LocalReply {
  status: 200 | 202 | 400 | 403 | 404 | 503;
  body?: unknown;
}
export type LocalReader = (request: LocalRead) => LocalReply | Promise<LocalReply>;
export interface LocalEffects {
  invoke(request: LocalRead, signal: AbortSignal): Promise<LocalReply>;
  reconcile(
    epoch: string,
    inventory: readonly (LocalRead["launch"] & { code?: number })[],
  ): Promise<void>;
  expire(launch: LocalRead["launch"]): Promise<void>;
  disconnect(): void;
}
