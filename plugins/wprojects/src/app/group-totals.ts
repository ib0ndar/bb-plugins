import type {BoardGroup} from '../tasks-board';
import type {EnabledProjectState} from '../types';
export type GroupTotals=Partial<Record<BoardGroup|'pinned',number>>;
const valid=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
/**
 * Header totals. Status groups are the canonical jqzr Board counts used as-is (pinned roots are
 * included in their status group even when their row renders under Pinned); nothing is subtracted
 * and no native snapshot is consulted. Pinned is an extra projection with its own total, present
 * only when the caller proves the pin inventory complete. Absent entries render the label alone.
 */
export function groupTotals(counts:EnabledProjectState['agents'],pinned?:number):GroupTotals{
 const totals:GroupTotals={};
 if(counts)for(const group of ['needsYou','failed','unread','working','waiting','idle','resolved'] as const){
  const n=counts[group==='idle'?'ready':group];
  if(valid(n))totals[group]=n;
 }
 if(valid(pinned))totals.pinned=pinned;
 return totals;
}
