import type { ServerAdapter } from '../types';

export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_RESOLVED_ARCHIVE_DAYS = 3;
export interface SweepResult { stamped: number; archived: number; reopened: number; skipped: number; failed: string[]; blocked: {threadId:string;reason:string;at?:number}[] }

/** P4 transition: no unguarded archive, including owner-resolved threads.
 * The existing timer remains the single scheduling owner. Discovery is an explicit
 * read-only sweep section. Native confirmation/closure/effect guards are absent;
 * no resolution clock, blocked metadata, approval or recovery is inferred here.
 * Reopening/restoration remains with ResolutionService and the native owner path.
 */
export async function sweepResolvedChats(_adapter: ServerAdapter, _days: number | 'never', _now = Date.now(),
  _isCoordinator: (projectId: string, threadId: string) => Promise<boolean> = async () => false,
  _coordinatorFor: (projectId: string) => Promise<string | null> = async () => null,
  _queueChanged: (projectId:string)=>void = ()=>{}): Promise<SweepResult> {
  return { stamped: 0, archived: 0, reopened: 0, skipped: 0, failed: [], blocked: [] };
}
