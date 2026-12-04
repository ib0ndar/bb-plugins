import {afterEach,expect,it,vi} from 'vitest';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {TOOL_NAMES} from '../types';
afterEach(async()=>{for(const job of cleanup.splice(0))await job();});

// R1: authority, target, membership and dispatch guards need host row facts only.
// `getThread` adds execution options and turn history (three RPCs on the real adapter).
it('send authority, target and dispatch checks read rows, never the enriched thread',async()=>{
 const f=await admissionFixture(true);
 const rows=vi.fn(async(id:string)=>f.rows.get(id)??null);
 f.a.threadRow=rows;
 f.a.forwardToChild=async(id,_text,sender)=>{expect(await f.p.router.checkDispatch('proj_queue',sender,id)).toBeNull();return {delivery:'sent'};};
 const enriched=vi.mocked(f.a.getThread);enriched.mockClear();
 expect(await f.p.invoke(TOOL_NAMES.send,{threadId:'d',text:'work'},f.ctx('c'))).toMatchObject({ok:true,delivery:'sent'});
 expect(rows).toHaveBeenCalled();
 expect(enriched).not.toHaveBeenCalled();
});
