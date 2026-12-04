export const DEFAULT_SPAWNS_PER_WINDOW = 60;

/** Next capacity after enough active reservations expire; zero cannot recover with time. */
export function nextWindowSlot(times: number[], cap: number, duration: number): number | null {
  if (cap === 0 || times.length < cap) return null;
  return [...times].sort((a, b) => a - b)[times.length - cap]! + duration;
}
