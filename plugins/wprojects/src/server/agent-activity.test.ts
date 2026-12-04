import {it,expect,vi} from 'vitest';
import {activityFromEvents,createActivityReader} from './agent-activity';
it('maps latest descending event and no events',()=>{expect(activityFromEvents([])).toEqual({});expect(activityFromEvents([{type:'item/started',createdAt:20,data:{item:{type:'commandExecution'}}},{type:'turn/started',createdAt:10,data:{}}])).toEqual({turnStartedAt:10,activity:'Running command'});});
it('one read per visible row, coalesced and cached for 15s, partial failures, 40 cap',async()=>{let now=0;const read=vi.fn(async(id:string)=>{if(id==='bad')throw Error();return {turnStartedAt:10};});const batch=createActivityReader(read,()=>now);const ids=Array.from({length:40},(_,i)=>String(i));await Promise.all([batch(ids),batch(ids)]);expect(read).toHaveBeenCalledTimes(40);await batch(ids);expect(read).toHaveBeenCalledTimes(40);now=15000;await batch(ids);expect(read).toHaveBeenCalledTimes(80);expect(await batch(['bad','0'])).toEqual({'0':{turnStartedAt:10}});await batch(Array.from({length:60},(_,i)=>'new'+i));expect(read).toHaveBeenCalledTimes(121);});

it('does not carry an activity label across work turns',()=>{
 expect(activityFromEvents([{type:'turn/started',createdAt:30,data:{}},{type:'item/started',createdAt:20,data:{item:{type:'commandExecution'}}}])).toEqual({turnStartedAt:30});
});
