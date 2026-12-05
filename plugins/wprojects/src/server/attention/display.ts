import type { JudgedEnding } from '../../thread-turn';
import { endingFact, sameEnding } from '../../ending-fact';
import { resultPreview } from '../report-message';
import type { DisplayObservation } from './host';
import { CHECK_IN_MS, NUDGE_DELAY_MS } from './schedule';
import { SERVICE_CLOSED } from './admission';
import type { ThreadRecord } from './store';
import { continuationDeliveryId } from './watcher';

type ReadyObservation = Extract<DisplayObservation,{status:'ready'}>;

function skipped(record:ThreadRecord, observed:ReadyObservation):string|undefined {
  const ending=record.lastEnding;
  const verdict=record.lastVerdict;
  if(!ending || !verdict || (verdict.action!=='nudge'&&verdict.action!=='check-in'))return;
  const gate=record.lastGate;
  // At read time the timer may not have made its admission decision yet.
  const stillScheduled = record.lastState==='pending'&&gate===verdict.gate;
  if(!stillScheduled&&gate!=='superseded'&&gate!=='message-changed'&&gate!=='owner-replied'&&gate!=='no-ending')return;
  if(observed.runId===null)return;
  if(observed.runId!==ending.runId)return 'Skipped · A newer turn started';
  if(observed.message && observed.message.revision>ending.messageRevision)return 'Skipped · The answer changed';
}

/** A native interrupt and a newer attempt are meaningful even without a completed message.
 * A verdict or countdown, unlike those transitions, belongs only to its exact ending. */
export function displayObservedEnding(record:ThreadRecord|undefined, observed:ReadyObservation,
  messageAt:number, attentionAt:number):JudgedEnding|null {
  const base={messageAt,attentionAt};
  if(observed.manualStop&&observed.threadStatus!=='active')return {...base,kind:'stopped'};
  if(!record?.lastEnding)return null;

  const details=skipped(record,observed);
  if(details)return {...base,kind:'transition',details:[details]};
  if(observed.threadStatus==='active'&&record.lastState==='sent'&&
      observed.runContinuationId===continuationDeliveryId(record.threadId,record.lastEnding))return {...base,kind:'resumed'};

  const current=observed.ending;
  if(!current||!sameEnding(record.lastEnding,current)||observed.ownerReplyAccepted)return null;
  if(observed.threadStatus==='idle'||observed.threadStatus==='error'){
    if(record.lastGate==='restart-unverified')return {...base,kind:'unconfirmed'};
    if(record.lastGate==='nudge-streak')return {...base,kind:'exhausted'};
  }
  if(observed.threadStatus!=='idle')return null;
  if(record.lastGate==='auto-continue-off'||(record.lastGate==='nudge-cancelled'&&record.autoContinue===false))return {...base,kind:'off'};
  if(record.lastGate==='paused')return {...base,kind:'onHold',summary:'Automatic follow-up is paused'};
  if(record.lastGate==='nudge-cancelled'||record.lastGate===SERVICE_CLOSED.gate)return {...base,kind:'onHold',summary:'Automatic follow-up was cancelled'};
  if(record.lastState==='sent')return {...base,kind:'sent'};

  const verdict=record.lastVerdict;
  if(!verdict||verdict.gate!==record.lastGate)return null;
  const summary=resultPreview(current.finalText.replace(/\s+/g,' ').trim()) || undefined;
  const result=endingFact(record,current);
  if(result){
    const plan=result==='finished'&&observed.completedPlan;
    return {...base,kind:result,summary,...(plan&&sameEnding(plan,current)?{completedPlan:plan}:{})};
  }
  if(verdict.classification==='permission'){
    return verdict.waitsOn==='operator'
      ? {...base,kind:'request',permissionRequired:true,summary}
      : {...base,kind:'blocked',summary};
  }
  if(verdict.waitsOn==='operator'||verdict.ending==='request')return {...base,kind:'request',summary};
  if(verdict.classification==='blocker')return {...base,kind:'blocked',summary};
  if(!observed.ownerReplied&&record.lastState==='pending'&&(verdict.action==='nudge'||verdict.action==='check-in')){
    const delay=verdict.action==='nudge'?NUDGE_DELAY_MS:CHECK_IN_MS * 2 ** record.streak;
    return {...base,kind:'scheduled',dueAt:verdict.at+delay};
  }
  return null;
}
