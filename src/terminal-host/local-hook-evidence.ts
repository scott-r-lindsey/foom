import { reduceV2, type V2HookState } from "../shared/agent-hook-events";
import type { ManifestChannel } from "../shared/agent-manifest-v2";
import type { HookSignal } from "../shared/hooks";

const retained = 64;
type Observation = { sequence: number; signal: HookSignal };

/** One invocation, one host cursor across all of its provider channels. */
export class LocalHookEvidence {
  private readonly state: V2HookState;
  private readonly events: Observation[] = [];
  private through = 0;
  private lastSourceGap = 0;

  constructor(launchFacts?: Readonly<Record<string, unknown>>) {
    this.state = launchFacts ? { launchFacts } : {};
  }

  receive(
    channel: ManifestChannel,
    terminalId: string,
    agent: string,
    input: unknown,
    event: unknown,
    sequence: unknown,
  ) {
    // The reducer advances a channel's counter only for accepted observations.
    const previous = this.state.channels?.get(channel.id)?.sequence ?? 0;
    const signal = reduceV2(channel, this.state, terminalId, agent, input, event, sequence);
    if (!signal) return;
    const accepted = this.state.channels?.get(channel.id)?.sequence;
    this.through++;
    if (accepted !== undefined && accepted !== previous + 1) this.lastSourceGap = this.through;
    if (this.events.length === retained) this.events.shift();
    this.events.push({ sequence: this.through, signal });
  }

  read(after: number) {
    if (!Number.isSafeInteger(after) || after < 0 || after > this.through)
      throw new Error("Invalid hook cursor");
    const overflow = after < this.through - this.events.length;
    const sourceGap = after < this.lastSourceGap;
    const latest = this.events.at(-1);
    const snapshot = {
      through: this.through,
      latest: latest ? { ...latest.signal } : undefined,
      overflow,
      sourceGap,
    };
    // Never feed a suffix across missing evidence to a turn classifier.
    if (overflow || sourceGap) return { ...snapshot, continuity: "unknown" as const };
    const events = this.events
      .filter((entry) => entry.sequence > after)
      .map(({ sequence, signal }) => ({ sequence, signal: { ...signal } }));
    return { ...snapshot, continuity: "contiguous" as const, events };
  }
}
