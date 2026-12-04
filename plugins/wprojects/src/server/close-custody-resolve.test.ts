// close-custody-check § 3: the wprojects_resolve contract (check, refusal, record, pointer, result).
import {afterEach,expect,it,vi} from 'vitest';
import {admissionFixture,cleanup} from './admission-simulation-fixture';
import {closeFixture} from './verified-close-fence-fixture';
import {CUSTODY_SOURCES,type CustodyHit,type CustodyReport,type CustodySubject} from './close-custody';
import {CLOSE_RECEIPT} from './close-custody-fixture';
import {CLOSE_KEYS,KV_KEYS,TOOL_NAMES,type ServerAdapter} from '../types';

afterEach(async()=>{for(const fn of cleanup.splice(0))await fn();vi.restoreAllMocks();});
const automation:CustodyHit={ref:'automation:auto_1',kind:'automation',threadId:'d',detail:'enabled automation auto_1 targets d'};
const unit:CustodyHit={ref:'unit:run-r9.service',kind:'unit',transient:true,token:'h',detail:'transient user unit run-r9.service names h'};

/** Real Protocol over the in-memory admission host; `hits` are what the custody port reports for the subtree. */
async function fixture(hits:CustodyHit[]=[]){
 const f=await admissionFixture(true);
 const report=(s:CustodySubject):CustodyReport=>({subtree:s.members,checked:[...CUSTODY_SOURCES],hits:structuredClone(hits),info:[],storageRoots:{},existing:{}});
 const custodyFacts=vi.fn(async(s:CustodySubject)=>report(s));
 // The adapter's patch semantics: a close carries its keys, every other close key is cleared; a reopen clears them all.
 const markResolved=vi.fn(async(id:string,resolved:boolean,_by?:unknown,extra?:Record<string,unknown>)=>{
  const m:Record<string,unknown>={...f.metadata.get(id),resolved,...extra};
  for(const k of CLOSE_KEYS)if(!resolved||extra?.[k]===undefined)delete m[k];
  f.metadata.set(id,m);
 });
 Object.assign(f.a,{custodyFacts,markResolved} satisfies Partial<ServerAdapter>);
 const close=(args:Record<string,unknown>)=>f.p.invoke(TOOL_NAMES.resolve,{threadId:'d',...args},f.ctx('c'));
 const records=()=>[...f.kv.keys()].filter(k=>k.startsWith(KV_KEYS.closeCustodyPrefix));
 return {...f,custodyFacts,markResolved,close,records};
}

it('schema: check is read-only, custody and receipt are for closure, and a close without receipt names the new inputs',async()=>{
 const f=await fixture();
 expect(await f.close({check:true,resolved:false})).toMatchObject({ok:false,refusal:'invalid-args',message:expect.stringContaining('check:true is read-only')});
 expect(await f.close({check:true,...CLOSE_RECEIPT})).toMatchObject({ok:false,message:expect.stringContaining('check:true is read-only')});
 expect(await f.close({resolved:false,reason:'x',...CLOSE_RECEIPT})).toMatchObject({ok:false,message:expect.stringContaining('closure only')});
 expect(await f.close({receipt:{items:[]}})).toMatchObject({ok:false,refusal:'invalid-args',message:expect.stringMatching(/^Resolve arguments: receipt/)});
 const bare=await f.close({resolved:true});
 expect(bare).toMatchObject({ok:false,refusal:'failed'});
 expect((bare as {message:string}).message).toMatch(/receipt:.*items.*none.*check:true.*custody/s);
 expect(f.custodyFacts).not.toHaveBeenCalled();expect(f.markResolved).not.toHaveBeenCalled();expect(f.records()).toEqual([]);
});

it('check:true reports hits for the subtree and writes and publishes nothing',async()=>{
 const f=await fixture([automation,unit]);
 vi.mocked(f.a.kvSet).mockClear();vi.mocked(f.a.publishStateChanged).mockClear();
 const r=await f.close({check:true});
 expect(r).toMatchObject({ok:true,check:true,subtree:['d','h'],checked:CUSTODY_SOURCES,hits:[automation,unit]});
 expect(f.custodyFacts).toHaveBeenCalledWith(expect.objectContaining({projectId:'proj_queue',rootThreadId:'d',members:['d','h'],brainDir:f.brain.path('proj_queue'),paths:[]}));
 expect(f.markResolved).not.toHaveBeenCalled();expect(f.a.kvSet).not.toHaveBeenCalled();expect(f.a.publishStateChanged).not.toHaveBeenCalled();
});

it('a blocking hit refuses with zero metadata writes; a named owner outside the subtree passes',async()=>{
 const f=await fixture([automation]);
 const refused=await f.close(CLOSE_RECEIPT);
 expect(refused).toMatchObject({ok:false,refusal:'failed',message:expect.stringContaining('automation:auto_1'),hits:[automation]});
 expect(await f.close({custody:[{ref:automation.ref,owner:'h',reason:'helper keeps it'}],...CLOSE_RECEIPT})).toMatchObject({ok:false,message:expect.stringContaining('inside the closing subtree')});
 f.metadata.set('d2',{resolved:true});
 expect(await f.close({custody:[{ref:automation.ref,owner:'d2',reason:'moved to d2'}],...CLOSE_RECEIPT})).toMatchObject({ok:false,message:expect.stringContaining('d2 is resolved')});
 expect(await f.close({custody:[{ref:'automation:gone',falsePositive:true,reason:'x'}],...CLOSE_RECEIPT})).toMatchObject({ok:false,message:expect.stringContaining('did not report')});
 expect(f.markResolved).not.toHaveBeenCalled();expect(f.records()).toEqual([]);
 f.metadata.delete('d2');
 expect(await f.close({custody:[{ref:automation.ref,owner:'d2',reason:'moved to d2'}],...CLOSE_RECEIPT})).toMatchObject({ok:true});
 expect(f.markResolved.mock.calls.map(c=>c[0])).toEqual(['h','d']);
});

it('an owner thread in another project counts (D3); a missing one does not',async()=>{
 const f=await fixture([automation]);
 f.rows.set('ws',{...f.row('ws',null),projectId:'proj_wsystems'});
 expect(await f.close({custody:[{ref:automation.ref,owner:'nope',reason:'x'}],...CLOSE_RECEIPT})).toMatchObject({ok:false,message:expect.stringContaining('nope does not exist')});
 const r=await f.close({custody:[{ref:automation.ref,owner:'ws',reason:'WSystems runs the nightly check'}],receipt:{items:[{item:'Badge',seen:{ownerMessage:'ws#msg=3'},owner:'ws'}]}}) as Record<string,any>;
 expect(r).toMatchObject({ok:true,custody:{overrides:['automation:auto_1 — owner: @thread:ws — WSystems runs the nightly check'],receipt:['Badge — seen: @thread:ws#msg=3 — owner: @thread:ws']}});
});

it('the close returns receipt lines, overrides with transient marks and checked sources, and records them',async()=>{
 const f=await fixture([automation,unit]);
 const receipt={items:[{item:'Tasks board badge',seen:{ownerMessage:'c#msg=12'},owner:'c'},{item:'Lab migration',seen:{notVisible:'lab is down'},owner:'d2'}]};
 const r=await f.close({custody:[{ref:automation.ref,owner:'d2',reason:'d2 runs the nightly check'},{ref:unit.ref,falsePositive:true,reason:'a finished sleep'}],receipt}) as Record<string,any>;
 expect(r).toMatchObject({ok:true,custody:{delivery:'partial',checked:CUSTODY_SOURCES,
  receipt:['Tasks board badge — seen: @thread:c#msg=12 — owner: @thread:c','Lab migration — seen: not visible (lab is down) — delivery partial — owner: @thread:d2'],
  overrides:['automation:auto_1 — owner: @thread:d2 — d2 runs the nightly check','unit:run-r9.service — false positive — a finished sleep — transient: lost on reboot']}});
 const id=r.custody.recordId as string;
 expect(id).toMatch(/^d\/\d+$/);expect(f.records()).toEqual([KV_KEYS.closeCustodyPrefix+id]);
 expect(f.kv.get(KV_KEYS.closeCustodyPrefix+id)).toMatchObject({version:1,id,by:'c',rootThreadId:'d',subtree:['d','h'],hits:[{ref:automation.ref,kind:'automation'},{ref:unit.ref,kind:'unit'}],receipt,overrides:[{ref:automation.ref,owner:'d2'},{ref:unit.ref,falsePositive:true,transient:true}]});
 expect(f.metadata.get('d')).toMatchObject({resolved:true,closeCustodyId:id});expect(f.metadata.get('h')?.closeCustodyId).toBeUndefined();
 // A reopen clears the pointer and keeps the record.
 await f.p.resolveThread('d',()=>f.p.setResolved('d',false));
 expect(f.metadata.get('d')?.closeCustodyId).toBeUndefined();expect(f.records()).toEqual([KV_KEYS.closeCustodyPrefix+id]);
});

it('a refusal inside the claim (busy helper) leaves no custody record',async()=>{
 const f=await fixture();
 f.rows.set('h',{...f.row('h','d'),status:'active'});
 expect(await f.close(CLOSE_RECEIPT)).toMatchObject({ok:false});
 expect(f.records()).toEqual([]);expect(f.markResolved).not.toHaveBeenCalled();
});

it('a receipt screenshot must exist outside the closing storage',async()=>{
 const f=await fixture();
 f.custodyFacts.mockImplementation(async s=>({subtree:s.members,checked:[...CUSTODY_SOURCES],hits:[],info:[],storageRoots:{h:'/data/thread-storage/h'},existing:{'/data/thread-storage/h/shot.png':'/data/thread-storage/h/shot.png','/srv/shots/ok.png':'/srv/shots/ok.png'}}));
 const shot=(screenshot:string)=>({receipt:{items:[{item:'Badge',seen:{screenshot},owner:'c'}]}});
 expect(await f.close(shot('/srv/shots/missing.png'))).toMatchObject({ok:false,message:expect.stringContaining('existing absolute path')});
 expect(await f.close(shot('/data/thread-storage/h/shot.png'))).toMatchObject({ok:false,message:expect.stringContaining("h's storage")});
 expect(f.custodyFacts).toHaveBeenLastCalledWith(expect.objectContaining({paths:['/data/thread-storage/h/shot.png']}));
 expect(await f.close(shot('/srv/shots/ok.png'))).toMatchObject({ok:true,custody:{delivery:'complete',receipt:['Badge — seen: /srv/shots/ok.png — owner: @thread:c']}});
});

it('without the port every source is unchecked and blocks; a failing port fails closed the same way',async()=>{
 const f=await fixture();
 delete (f.a as {custodyFacts?:unknown}).custodyFacts;
 const r=await f.close(CLOSE_RECEIPT) as unknown as {hits:CustodyHit[];checked:string[]};
 expect(r.hits.map(h=>h.ref)).toEqual(CUSTODY_SOURCES.map(s=>`unchecked:${s}`));expect(r.checked).toEqual([]);
 Object.assign(f.a,{custodyFacts:vi.fn(async()=>{throw Error('boom');})});
 expect(await f.close(CLOSE_RECEIPT)).toMatchObject({ok:false,hits:expect.arrayContaining([expect.objectContaining({ref:'unchecked:automations'})])});
 expect(await f.close({custody:CUSTODY_SOURCES.map(s=>({ref:`unchecked:${s}`,falsePositive:true as const,reason:'owner checked by hand'})),...CLOSE_RECEIPT})).toMatchObject({ok:true});
});

it('a verified close with invalid custody refuses without falling back; the owner path never runs the check',async()=>{
 const f=await fixture([automation]);
 const verified=vi.spyOn(f.p.verifiedClose,'close'),sha='a'.repeat(40);
 const proof={outcomeId:'o',latestWorkTurn:'t',revision:'b'.repeat(64),subject:{kind:'git',digest:sha},gates:{class:'logic',receipts:['unit','typecheck','build'].map(name=>({name,status:'PASS',subject:sha,command:name,href:'/checks.log'}))},release:{required:false,reason:'DoD requires no release'}};
 expect(await f.close({verification:{outcomeId:'o'},...CLOSE_RECEIPT})).toMatchObject({ok:false});
 expect(await f.close({verification:proof,...CLOSE_RECEIPT})).toMatchObject({ok:false,message:expect.stringContaining('automation:auto_1')});
 expect(verified).not.toHaveBeenCalled();expect(f.markResolved).not.toHaveBeenCalled();
 // Owner native Resolve / root Chat resolve: the same resolution service, no custody port, no record.
 await f.p.resolveThread('d',()=>f.p.setResolved('d',true,undefined,undefined,'unknown'));
 expect(f.custodyFacts).toHaveBeenCalledTimes(1);expect(f.markResolved).toHaveBeenCalledWith('d',true,'unknown');expect(f.records()).toEqual([]);
});

it('a verified close writes the record with its operation id after every check, right before the root mark, and points the root only at it',async()=>{
 const f=closeFixture();
 const custody=vi.fn(async(closedAt:number,operationId:string)=>{f.order.push('custody');return {closeCustodyId:`d/${closedAt}#${operationId.slice(0,4)}`};});
 const r=await f.service.close(f.ctx,'d',await f.request(),custody);
 expect(r).toMatchObject({ok:true,status:'complete'});
 expect(custody).toHaveBeenCalledWith(10,r.operationId);
 expect(f.order.slice(0,4)).toEqual(['audit','h','custody','d']);
 expect(f.meta.get('d')).toMatchObject({verifiedCloseId:r.operationId,closeCustodyId:expect.stringMatching(/^d\/10#/)});
 expect(f.meta.get('h')?.closeCustodyId).toBeUndefined();
});
