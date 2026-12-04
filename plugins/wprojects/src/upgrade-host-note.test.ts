import {describe,expect,it} from 'vitest';
import {createReceipt,recordCheck,recordColdReloadNote,finishReceipt} from '../e2e/upgrade-receipt';
const counts={normal:1,changed:0};
function complete(phase:'before'|'after-install'|'after') {const r=createReceipt('old','new',phase);for(const n of Object.keys(r.checks))recordCheck(r,n,'pass');return r;}
const evidence={pending:[] as unknown[],childStatus:'error',beforeNeedsYou:counts,afterNeedsYou:{normal:0,changed:0}};
describe('cold reload host notes',()=>{
 it('keeps install-only loss a real failure',()=>{const r=complete('after-install');recordCheck(r,'waiting-input','fail','Question lost');expect(()=>recordColdReloadNote(r,'waiting-input',complete('after-install'),evidence)).toThrow();expect(finishReceipt(r)).toBe(false);});
 it('accepts evidenced cold loss as a note, never PASS',()=>{const r=complete('after');const install=complete('after-install');for(const n of ['waiting-input','needs-you'])recordColdReloadNote(r,n,install,evidence);expect(r.checks['waiting-input']?.status).toBe('known-host-note');expect(finishReceipt(r)).toBe(true);});
 it('refuses missing or failed install observations',()=>{const r=complete('after'),install=complete('after-install');recordCheck(install,'needs-you','missing','No UI count');expect(()=>recordColdReloadNote(r,'needs-you',install,evidence)).toThrow();});
 it('refuses unrelated checks and mismatched commits',()=>{const r=complete('after'),install=complete('after-install');expect(()=>recordColdReloadNote(r,'reports',install,evidence)).toThrow();install.candidate='other';expect(()=>recordColdReloadNote(r,'needs-you',install,evidence)).toThrow();});
 it('refuses undocumented outcomes and unevidenced serialized notes',()=>{const r=complete('after');expect(()=>recordColdReloadNote(r,'needs-you',complete('after-install'),{...evidence,childStatus:'idle'})).toThrow();(r.checks['needs-you'] as any)={status:'known-host-note',detail:'Assumed'};expect(finishReceipt(r)).toBe(false);});
});
