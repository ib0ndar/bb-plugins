// The e2e wait for an outcome move between sections (versioned-project-state 3.1, review round 2 finding 3).
import {expect,it} from 'vitest';
import {waitForMove} from '../e2e/versioned-state-wait';

const sections=(child:string,live:boolean)=>({delta:true,changed:['outcomes','settledOutcomes'],outcomes:live?{[child]:{since:1}}:{},settledOutcomes:live?{}:{[child]:{since:1,taskStatus:'done'}}});
it('keeps waiting through unchanged answers and other deltas until both sections move the child',async()=>{
 const answers=[{unchanged:true,sectionVersions:{v:1}},{delta:true,changed:['attention'],sectionVersions:{v:2}},{...sections('c',true),sectionVersions:{v:3}}];
 const sent:object[]=[];
 const read=(known:object)=>{sent.push(known);return answers.shift()!;};
 const moved=await waitForMove(read,{v:0},'c',true,async()=>{});
 expect(moved).toMatchObject(sections('c',true));
 // An unchanged answer keeps the versions; a delta of other sections advances them.
 expect(sent).toEqual([{v:0},{v:0},{v:2}]);
});
it('returns the last answer after the bounded rounds when nothing moves',async()=>{
 let reads=0;const read=()=>{reads++;return {unchanged:true};};
 expect(await waitForMove(read,{},'c',false,async()=>{},5)).toEqual({unchanged:true});
 expect(reads).toBe(5);
});
