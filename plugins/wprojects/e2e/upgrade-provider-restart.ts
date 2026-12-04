import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import type {DatabaseSync} from 'node:sqlite';
import {finishReceipt} from './upgrade-receipt.ts';
import type {ProviderRestartWitness} from './upgrade-observations.ts';

/** Released8e/.140 also interrupts a live provider question on daemon restart.
 * This records the user-visible defect, not recovery or permission for other KV changes. */
export function collectProviderRestart(db:DatabaseSync,out:string,phase:string,observedAt:number):ProviderRestartWitness|undefined {
 if(phase!=='after')return;
 const read=(file:string)=>JSON.parse(readFileSync(`${out}/${file}.json`,'utf8'));
 const after=read('after-receipt');
 if(!['needs-you','waiting-input'].every(key=>after.checks[key]?.status==='known-host-note'))return;
 const installed=read('after-install-receipt');
 assert(installed.phase==='after-install'&&after.phase==='after'&&installed.previous===after.previous&&installed.candidate===after.candidate&&finishReceipt(installed)&&finishReceipt(after),'Restart witness requires passing install and phase-checked cold-loss receipts');
 const pending=read('pending-after-install');assert(Array.isArray(pending)&&pending.length===1,'Restart witness needs one original pending interaction');
 const original=pending[0];
 assert(typeof original.id==='string'&&original.id.startsWith('pint_')&&original.status==='pending'&&typeof original.turnId==='string','Restart witness needs the original pending provider turn');
 const installedChild=read('waiting-child-after-install'),child=read('waiting-child-after');
 assert(installedChild.id===original.threadId&&installedChild.status==='active'&&child.id===original.threadId&&child.status==='error','Restart witness child identity/status changed unexpectedly');
 assert.deepEqual(read('pending-after'),[],'Restart witness must observe the recorded pending loss');
 const startedAt=Date.parse(readFileSync(`${out}/after-start.txt`,'utf8').trim());
 assert(Number.isSafeInteger(startedAt)&&startedAt<=observedAt,'Restart witness needs the cold-reload phase window');
 const interaction=db.prepare("SELECT resolved_at AS resolvedAt FROM pending_interactions WHERE id=? AND thread_id=? AND turn_id=? AND origin_kind='provider' AND status='interrupted' AND status_reason=?").get(original.id,original.threadId,original.turnId,'Host daemon restarted while awaiting user interaction; retry the thread to continue');
 assert(interaction&&typeof interaction.resolvedAt==='number'&&interaction.resolvedAt>=startedAt,'Original provider interaction was not interrupted in this restart');
 const events=db.prepare("SELECT created_at AS at,data FROM events WHERE thread_id=? AND type='system/thread/interrupted' AND created_at>=? AND created_at<=? ORDER BY sequence").all(original.threadId,startedAt,observedAt).filter(row=>JSON.parse(String(row.data)).reason==='host-daemon-restarted');
 assert.equal(events.length,1,'Restart witness needs exactly one native daemon-restart interruption');
 const interruptedAt=events[0]!.at;assert(typeof interruptedAt==='number'&&interaction.resolvedAt<=interruptedAt,'Provider interruption must precede the native ended turn');
 return {phase:'after',threadId:original.threadId,turnId:original.turnId,interactionId:original.id,startedAt,interruptedAt,observedAt};
}
