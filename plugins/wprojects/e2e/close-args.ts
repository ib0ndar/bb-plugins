// close-custody-check: every coordinator close needs a receipt and names each live reference it keeps.
// Fixture closes are not custody tests: run the read-only check, require every lab-local source checked
// (a broken live source must fail the gate, not be overridden), mark the real hits false positives, log them.
import assert from 'node:assert/strict';
import {CUSTODY_SOURCES} from '../src/server/close-custody.ts';

type Invoke=(name:string,args:object)=>any;
export const FIXTURE_RECEIPT={none:'e2e fixture: nothing shipped'} as const;

/** The read-only check; fails on any `unchecked:*` hit and unless all sources were checked (labs have one host). */
export function custodyCheck(invoke:Invoke,threadId:string):{ref:string;kind:string}[]{
 const check=invoke('resolve',{threadId,check:true});
 assert(check?.ok&&check.check===true,`custody check refused: ${JSON.stringify(check)}`);
 const unchecked=(check.hits as {ref:string;kind:string}[]).filter(h=>h.kind==='unchecked'||h.ref.startsWith('unchecked:'));
 assert.deepEqual(unchecked,[],`custody sources unchecked on ${threadId}: ${JSON.stringify(unchecked)}`);
 assert.deepEqual([...check.checked].sort(),[...CUSTODY_SOURCES].sort(),`custody check of ${threadId} did not check every source`);
 return check.hits;
}
export function closeArgs(invoke:Invoke,threadId:string):{custody:{ref:string;falsePositive:true;reason:string}[];receipt:typeof FIXTURE_RECEIPT}{
 const hits=custodyCheck(invoke,threadId);
 if(hits.length)console.log(`custody hits on fixture close ${threadId}: ${hits.map(h=>h.ref).join(', ')}`);
 return {custody:hits.map(h=>({ref:h.ref,falsePositive:true as const,reason:'e2e fixture close; custody is not under test here'})),receipt:FIXTURE_RECEIPT};
}
