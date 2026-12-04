import { describe, expect, it } from 'vitest';
import { createReceipt, finishReceipt, finishBaselineReceipt, recordCheck } from '../e2e/upgrade-receipt';

describe('upgrade acceptance receipt', () => {
  it('fails closed until all required checks pass', () => {
    const receipt = createReceipt('previous', 'candidate');
    expect(finishReceipt(receipt)).toBe(false);
    for (const name of Object.keys(receipt.checks)) recordCheck(receipt, name, 'pass');
    expect(finishReceipt(receipt)).toBe(true);
    recordCheck(receipt, 'reports', 'missing', 'RPC unavailable');
    expect(finishReceipt(receipt)).toBe(false);
    recordCheck(receipt, 'reports', 'fail', 'report missing');
    expect(finishReceipt(receipt)).toBe(false);
  });
  it('rejects unknown checks and unexplained exceptions', () => {
    const receipt = createReceipt('previous', 'candidate');
    expect(() => recordCheck(receipt, 'typo', 'pass')).toThrow();
    expect(() => recordCheck(receipt, 'reports', 'missing')).toThrow();
  });
 it('gates baseline screenshots, both states and real health, but can retain historical feature failures',()=>{
  const r=createReceipt('old','new');for(const n of ['screenshots','state-normal','state-changed','handler-errors'])recordCheck(r,n,'pass');
  recordCheck(r,'threads-changed','fail','Historical reproduction');expect(finishBaselineReceipt(r)).toBe(true);
  for(const n of ['screenshots','state-normal','state-changed','handler-errors']){recordCheck(r,n,'missing','Unavailable');expect(finishBaselineReceipt(r)).toBe(false);recordCheck(r,n,'pass');}
 });

});
