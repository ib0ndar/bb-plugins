// Who acts after a report (P1). Dependency-free: the app bundle reads it through work-outcome-view.
export const OUTCOME_NEXT = ['parent', 'self', 'helper', 'owner'] as const;
export type OutcomeNext = typeof OUTCOME_NEXT[number];
/** Progress: a `result` whose next holder is the thread itself or its helper. It wakes nobody. */
export const isProgress = (r: { kind: string; next?: OutcomeNext }) => r.kind === 'result' && (r.next === 'self' || r.next === 'helper');
