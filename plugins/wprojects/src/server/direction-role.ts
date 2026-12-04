/** The one direction predicate: a managed thread whose parent is the coordinator recorded in its own metadata; anything deeper is a helper, and a helper's spawn-time `parentRole` stays on it if it is moved under the coordinator. */
export const isDirection = (t:{parentThreadId:string|null},meta:{projectChild?:boolean;coordinatorThreadId?:string|null;parentRole?:string}) => !!meta.projectChild && !!meta.coordinatorThreadId && !meta.parentRole && t.parentThreadId === meta.coordinatorThreadId;

/** Spawn-time role remains authoritative when a helper is reparented. Project membership is checked by the caller. */
export const isHelper = (meta: {projectChild?: boolean; coordinatorThreadId?: string | null; parentRole?: string}) => !!meta.projectChild && !!meta.coordinatorThreadId && !!meta.parentRole;
