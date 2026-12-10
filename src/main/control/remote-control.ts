import { controlErrorBody, legacyLaunchRefusalResult } from "../../shared/control-errors";
import { randomUUID } from "node:crypto";
import type { Principal } from "./types";
import type { ControlService } from "./service";
import { ControlError, exact, object } from "../../shared/control-validation";
import {
  remoteControlResult,
  remotePublicResult,
  REMOTE_ORCHESTRATOR_METHODS,
} from "../../shared/remote-agent-protocol";
import type { RemoteControlResult } from "../../shared/remote-agent";

/** Captured by the hub's launch capability, never looked up from a remote-selected ID. */
export function remoteChildControl(service: ControlService, actor: () => Principal) {
  const alias = randomUUID();
  return async (method: string, params: unknown): Promise<RemoteControlResult> => {
    let release: (() => void) | undefined;
    try {
      const principal = actor();
      service.assertActive(principal);
      if (
        principal.role !== "agent" ||
        principal.parentId === null ||
        !service.capabilities(principal).includes("handoff")
      )
        return { type: "error", error: "no_parent" };
      release = service.reserve(principal);
      if (!["whoami", "manual", "handoff", "mcp_connected"].includes(method))
        return { type: "error", error: "phase_2_restricted" };
      if (method === "whoami" || method === "mcp_connected") exact(object(params), []);
      // The hub identity result is deliberately discarded.
      const value = await service.call(principal, {
        version: 1,
        instanceId: service.instanceId,
        method: method === "mcp_connected" ? "whoami" : method,
        params,
      });
      service.assertActive(principal);
      let result: unknown;
      if (method === "mcp_connected") service.mcpConnected(principal);
      if (method === "whoami" || method === "mcp_connected")
        result = {
          type: "identity",
          alias,
          role: "child",
          capabilities: ["whoami", "manual", "handoff"],
        };
      else if (method === "manual") result = { type: "manual", value };
      else
        result =
          typeof value === "object" && value !== null ? { ...value, type: "handoff" } : undefined;
      if (!remoteControlResult(result)) return { type: "error", error: "unavailable" };
      // Defense in depth: no future service field or static manual page can leak
      // this launch's daemon takeover ID or its parent's hub identity.
      const serialized = JSON.stringify(result);
      if ([principal.terminalId, principal.parentId].some((id) => serialized.includes(id)))
        return { type: "error", error: "unavailable" };
      return result;
    } catch (error) {
      const code = error instanceof ControlError ? error.code : "unavailable";
      return {
        type: "error",
        error:
          code === "unauthorized" || code === "no_parent" || code === "invalid_request"
            ? code
            : "unavailable",
      };
    } finally {
      release?.();
    }
  };
}

/** A dispatcher-launched remote parent retains the same repository-scoped hub checks. */
export function remoteOrchestratorControl(service: ControlService, actor: () => Principal) {
  const alias = randomUUID();
  return async (
    method: string,
    params: unknown,
    signal?: AbortSignal,
    launchRefusals = false,
    launchRefusalReceipts = false,
  ): Promise<RemoteControlResult> => {
    const waitSignal = method === "wait_for" ? signal : undefined;
    let release: (() => void) | undefined;
    try {
      const principal = actor();
      service.assertActive(principal);
      if (principal.role !== "orchestrator" || principal.parentId !== null)
        throw new ControlError("forbidden");
      const capabilities = service
        .capabilities(principal)
        .filter((name) => REMOTE_ORCHESTRATOR_METHODS.includes(name));
      const connecting = method === "mcp_connected";
      if (connecting) exact(object(params), []);
      if (!connecting && !capabilities.includes(method)) throw new ControlError("forbidden");
      if (waitSignal?.aborted) throw new ControlError("unavailable", "request-cancelled");
      release = service.reserve(principal);
      waitSignal?.addEventListener("abort", release, { once: true });
      const value = await service.call(
        principal,
        {
          version: 1,
          instanceId: service.instanceId,
          method: connecting ? "whoami" : method,
          params,
        },
        waitSignal,
      );
      service.assertActive(principal);
      if (connecting) service.mcpConnected(principal);
      if (connecting || method === "whoami") {
        const identity = { type: "identity", alias, role: "orchestrator", capabilities } as const;
        const { removalReasons, launchReasons } = object(value);
        if (removalReasons === undefined) return identity;
        const sanitized = object(remotePublicResult(identity));
        return {
          type: "orchestrator-result",
          payload: JSON.stringify({ ...sanitized, removalReasons, launchReasons }),
        };
      }
      const result = {
        type: "orchestrator-result",
        // The current helper knows the individual client's opt-ins. Keep the
        // legacy fallback on this private relay until that helper projects it.
        payload: JSON.stringify(
          launchRefusals && launchRefusalReceipts
            ? value
            : legacyLaunchRefusalResult(value, launchRefusals),
        ),
      };
      if (!remoteControlResult(result)) throw new ControlError("capacity");
      return result;
    } catch (error) {
      // The relay's existing error-code grammar uses underscores.
      if (error instanceof ControlError && error.code === "no-commits")
        return { type: "orchestrator-error", error: launchRefusals ? "no_commits" : "not_found" };
      // Existing remote daemons accept the code but validate a fixed set of detail fields.
      const body = controlErrorBody(
        error instanceof ControlError ? error : new ControlError("unavailable"),
      );
      delete body.agent;
      return { type: "orchestrator-error", ...body };
    } finally {
      if (release) {
        waitSignal?.removeEventListener("abort", release);
        release();
      }
    }
  };
}
