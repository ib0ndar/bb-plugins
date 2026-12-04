import type { OwnerState } from '../server/disposition';
import { t } from './strings';
export type AgentCounts = Record<OwnerState, number>&{unread?:number};
export type RunningSlots = {used:number;cap?:number};
export function pulseItems(agents?:AgentCounts,running?:RunningSlots) {
 const items:{state:OwnerState|'unread';count:number;text:string;short?:string;muted?:boolean}[]=[];
 for(const state of ['needsYou','failed','unread','working'] as const) {
  const count=agents?.[state] ?? 0;
  if(count>0)items.push({state,count,text:t(`pulse.${state}`,{n:count})});
 }
 // Capacity is an admission limit, not an execution count. Occupancy remains in the status guide.
 if(running?.cap !== undefined)items.push({state:'waiting',count:running.used,text:t('pulse.running',{cap:running.cap}),short:`≤${running.cap}`,muted:running.used>=running.cap});
 return items;
}
export function taskCountItems(agents?:AgentCounts) {
 return (['ready','unread','working','needsYou','failed'] as const).flatMap(state=>{
  const count=agents?.[state] ?? 0;
  return count>0?[{state,count,text:t(state==='ready'?'pulse.idle':`pulse.${state}`,{n:count})}]:[];
 });
}
export function pulseLabel(agents?:AgentCounts,running?:RunningSlots,countsOnly=false) {
 const text=(countsOnly?taskCountItems(agents):pulseItems(agents,running)).map(item=>item.text).join(', ');
 if(!agents)return `${t('pulse.empty')}, task counts unavailable`;
 return text ? `${t('pulse.empty')}, ${text}` : t('pulse.empty');
}
