// Shared freshness policy for the server activity counts and sidebar SDK equivalents.
export const BACKGROUND_QUIET_WINDOW_MS = 30 * 60_000;
export const BACKGROUND_RUNNING_REASON = 'background command running';

export function hasFreshBackgroundWork(input: {
  backgroundCommands: number; backgroundAgents?: number; updatedAt: number; backgroundActivityAt?: number;
}, now = Date.now()): boolean {
  return (input.backgroundCommands > 0 || (input.backgroundAgents ?? 0) > 0)
    && now - Math.max(input.updatedAt, input.backgroundActivityAt ?? input.updatedAt) < BACKGROUND_QUIET_WINDOW_MS;
}

/** Polling alone never renews freshness. Initial observations inherit the host timestamp. */
export class BackgroundActivityTracker {
  private readonly observed = new Map<string, {commands:number;agents:number;at:number}>();
  observe(id:string, commands:number, agents:number, updatedAt:number, now=Date.now()):number {
    const previous=this.observed.get(id);
    const at=previous
      ? Math.max(updatedAt, previous.commands !== commands || previous.agents !== agents ? now : previous.at)
      : updatedAt;
    this.observed.delete(id);
    this.observed.set(id,{commands,agents,at});
    // Eviction fails closed on a later observation with an old host timestamp.
    if (this.observed.size > 2000) this.observed.delete(this.observed.keys().next().value!);
    return at;
  }
}
