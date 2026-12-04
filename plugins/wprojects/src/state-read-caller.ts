// Closed, content-free diagnostic vocabulary shared by app and server.
export const STATE_READ_CALLERS=['poll','event','mutation','explicit','roster','cli','other'] as const;
export type StateReadCaller=typeof STATE_READ_CALLERS[number];
export const stateReadCaller=(value:unknown):StateReadCaller=>STATE_READ_CALLERS.includes(value as StateReadCaller)?value as StateReadCaller:'other';

// Recovery attribution is independent of the public caller vocabulary; no new scheduler.
export const STATE_RECOVERY_CAUSES=['mount','reconnect','visibility','retry','deadline'] as const;
export type StateRecoveryCause=typeof STATE_RECOVERY_CAUSES[number];
