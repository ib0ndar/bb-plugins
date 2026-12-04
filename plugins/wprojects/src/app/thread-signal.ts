import { RUNNING_CHILD_STATUSES, type OutcomeView, type ProjectThread } from '../types';
import type { OwnerState } from '../server/disposition';
import { STATE_WORD } from './StatusMark';
import { t } from './strings';
export type RowIndicator = OwnerState | null;
export const indicatorLabel = (signal:RowIndicator) => signal ? t(STATE_WORD[signal]) : '';
export function rowIndicator(thread:ProjectThread,outcome?:OutcomeView,resolved=false):RowIndicator {
 if(resolved || thread.archivedAt != null) return null;
 if(thread.hasPendingInteraction || thread.indicator==='waiting-for-input') return 'needsYou';
 if(RUNNING_CHILD_STATUSES.includes(thread.status) || outcome?.route?.retrying) return 'working';
 if(thread.indicator === 'unread-error' && thread.isUnread || thread.queuedWork === 'failed') return 'failed';
 if(thread.queuedWork === 'waiting' || (outcome?.route?.sendAt ?? 0) > Date.now()) return 'waiting';
 return null;
}
const RANK=['needsYou','failed','working','ready','waiting'] as const;
const highest=(signals:readonly RowIndicator[]):RowIndicator=>RANK.find(state=>signals.includes(state)) ?? null;
/** A root row stands for its subtree, which the sidebar does not list: a descendant that needs the owner or runs lifts the root.
 * Failure, unread and waiting stay the root's own, as in bb's collapsed parent rows. */
export function subtreeIndicator(thread:ProjectThread,descendants:readonly ProjectThread[],resolved=false):RowIndicator {
 const lifted=descendants.map(d=>rowIndicator(d)).filter(state=>state==='needsYou'||state==='working');
 return highest([rowIndicator(thread,undefined,resolved),...lifted]);
}
export function projectIndicator(threads:readonly ProjectThread[],outcomes:Readonly<Record<string,OutcomeView>>={},resolved:Readonly<Record<string,boolean>>={}):RowIndicator {
 const signals=threads.map(thread=>rowIndicator(thread,outcomes[thread.id],resolved[thread.id]));
 return highest(signals);
}
