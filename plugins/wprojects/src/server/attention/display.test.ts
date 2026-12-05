import { expect,it } from 'vitest';
import { displayObservedEnding } from './display';
import type { DisplayObservation } from './host';
import { emptyRecord,type ThreadRecord } from './store';

const current={
  runId:'run', messageId:'message',messageRevision:4, finalText:'Write access is needed for the release checkout. Please grant it.',
};
const idle:Extract<DisplayObservation,{status:'ready'}>={
  status:'ready',historySeq:5,threadStatus:'idle',attentionAt:30,manualStop:false,ownerReplied:false,ownerReplyAccepted:false,
  runId:current.runId,runContinuationId:null,message:{id:current.messageId,revision:current.messageRevision},ending:current,
};
const record=(gate:string,classification:string,verdict:Partial<NonNullable<ThreadRecord['lastVerdict']>>={}):ThreadRecord=>({
  ...emptyRecord('thread'),lastEnding:current,lastState:'withheld',lastGate:gate,
  lastVerdict:{gate,classification,confidence:.95,action:'report',at:100,...verdict},
});
const view=(stored?:ThreadRecord,observed=idle)=>displayObservedEnding(stored,observed,20,30);
const pending:ThreadRecord={...record('nudge-scheduled','continue',{action:'nudge'}),lastState:'pending'};

it('shows a native manual Stop even before a run completed and without a judged record',()=>{
  expect(view(undefined,{...idle,ending:null,message:null,manualStop:true})).toMatchObject({kind:'stopped',attentionAt:30});
});

it('distinguishes operator-chosen waiting, service cancellation, and the off setting from a native stop',()=>{
  const waiting='Work stays paused until Jane reviews the checkout.';
  expect(view(record('finished','finished',{ending:'operator_chosen'}),{...idle,ending:{...current,finalText:waiting}})).toMatchObject({kind:'onHold',summary:waiting});
  expect(view({...pending,lastState:'cancelled',lastGate:'nudge-cancelled'})).toMatchObject({kind:'onHold'});
  expect(view({...pending,lastState:'cancelled',lastGate:'auto-continue-off'})).toMatchObject({kind:'off'});
});

it('carries the confirmed owner obstacle and preserves a pause when the recipient is unknown',()=>{
  expect(view(record('obstacle','permission',{ending:'report',waitsOn:'operator'}))).toMatchObject({kind:'request',summary:current.finalText});
  expect(view(record('obstacle','permission',{ending:'request'}))).toMatchObject({kind:'blocked',summary:current.finalText});
  expect(view(record('obstacle','uncertainty',{ending:'request'}))).toMatchObject({kind:'request',summary:current.finalText});
  expect(view(record('obstacle','permission',{ending:'report'}))).toMatchObject({kind:'blocked',summary:current.finalText});
  expect(view(record('obstacle','blocker',{ending:'report',waitsOn:'running'}))).toMatchObject({kind:'blocked',summary:current.finalText});
  const request=record('obstacle','permission',{ending:'request',waitsOn:'operator'});
  expect(view(request,{...idle,ownerReplied:true})).toMatchObject({kind:'request'});
  expect(view(request,{...idle,ownerReplied:true,ownerReplyAccepted:true})).toBeNull();
});

it('drops an old timer with the exact proved transition, even before the new message finishes',()=>{
  expect(view(pending,{...idle,threadStatus:'active',runId:'next',message:null,ending:null})).toMatchObject({kind:'transition',details:['Skipped · A newer turn started']});
  expect(view(pending,{...idle,message:{id:'message',revision:5},ending:null})).toMatchObject({kind:'transition',details:['Skipped · The answer changed']});
  expect(view(pending,{...idle,ownerReplied:true})).toBeNull();
  expect(view(pending,{...idle,runId:null,message:null,ending:null})).toBeNull();
});

it('does not borrow completion from an older response and shows actual sent-to-active transition',()=>{
  const next:typeof idle={...idle,threadStatus:'active',runId:'next',message:null,ending:null};
  const sent:ThreadRecord={...pending,lastState:'sent',lastSentAt:21};
  expect(view(sent)).toMatchObject({kind:'sent'});
  expect(view(sent,next)).toBeNull();
  expect(view(sent,{...next,runContinuationId:'attention:thread:run:message:4'})).toMatchObject({kind:'resumed'});
  expect(view(sent,{...next,threadStatus:'idle'})).toBeNull();
  const past=record('finished','finished',{ending:'report',boundary:'finished'});
  expect(view(past,{...idle,message:{id:'message',revision:6},ending:{...current,messageRevision:6}})).toBeNull();
});

it.each([['restart-unverified','unconfirmed'],['nudge-streak','exhausted']] as const)(
  'retains a proved %s check alongside a stock error but not for a different ending',(gate,kind)=>{
    const saved=record(gate,'continue');
    expect(view(saved,{...idle,threadStatus:'error'})).toMatchObject({kind});
    expect(view(saved,{...idle,threadStatus:'error',ending:{...current,messageRevision:5}})).toBeNull();
  },
);
