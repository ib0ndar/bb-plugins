// Shared by delivery, offline replay and the strip-only isolated-lab runner (erasable TypeScript only).
export interface CoordinatorCadence {
    /** Question, failure, scope-change and any `next: owner` record are due this long after they were filed (D4). */
    readonly fast: number;
    readonly routineAge: number;
    readonly routineCount: number;
    readonly ownerQuiet: number;
    readonly starvation: number;
    /** A routine result held only behind pending helper delivery becomes eligible after this long, with a note. */
    readonly helperHold: number;
}
export const COORDINATOR_CADENCE: CoordinatorCadence = Object.freeze({ fast: 10_000, routineAge: 180_000, routineCount: 5, ownerQuiet: 180_000, starvation: 1_800_000, helperHold: 1_800_000 });
/** The one cadence source. Daily has no setting, so it always runs the frozen defaults; only an isolated harness passes an override. */
export function coordinatorCadence(override?: Partial<CoordinatorCadence>): CoordinatorCadence {
    return override ? Object.freeze({ ...COORDINATOR_CADENCE, ...override }) : COORDINATOR_CADENCE;
}
