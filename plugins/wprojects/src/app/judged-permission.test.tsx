// @vitest-environment jsdom
import {afterEach,expect,it} from 'vitest';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {displayObservedEnding} from '../server/attention/display';
import {createJudge} from '../server/attention/judge';
import {RECORD_PREFIX,readRecord,type Kv} from '../server/attention/store';
import {createAttention,type AttentionObservation} from '../server/attention/watcher';
import {Overview} from './Overview';
import {makeAdapter,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';

afterEach(()=>{cleanup();uiStore.reset();});

function choice(value:string,values:readonly string[],confidence=1) {
  return {type:'choice',choice:value,confidence,
    probabilities:Object.fromEntries(values.map(key=>[key,key===value?confidence:(1-confidence)/(values.length-1)]))};
}

it.each([
  ['operator',1],['operator',.6],['operator',.599],
  ['assistant',1],['running',1],['nothing',1],[undefined,1],
] as const)(
  'renders a permission verdict after loading waits_on=%s at confidence %f',async (waitsOn,confidence)=>{
    const confirmed=confidence>=.6?waitsOn:undefined;
    const ending={runId:'run',messageId:'message',messageRevision:4,finalText:'The release checkout is read-only.'};
    const thread=makeThread({id:'thr_release',title:'Release checkout',parentId:null,latestAttentionAt:30});
    const observation:AttentionObservation={
      ...ending,threadId:thread.id,excluded:null,status:'idle',knownStop:false,ownerReplied:false,waitingOn:null,
    };
    const rows=new Map<string,string>();
    const get=async <T,>(key:string):Promise<T|undefined>=>{
      const value=rows.get(key);
      return value===undefined?undefined:JSON.parse(value) as T;
    };
    const noWrite=async ()=>{throw new Error('The reader must not modify the stored verdict');};
    const kv:Kv={
      get,async set(key,value){rows.set(key,JSON.stringify(value));},delete:noWrite,async list(){return [...rows.keys()];},
    };
    const judge=createJudge({apiKey:'test',fetch:async (_url,init)=>{
      expect(JSON.parse(String(init?.body)).state).toEqual({final_assistant_message:ending.finalText});
      return Response.json({model:'test',answers:{
        obstacle:choice('permission',['none','blocker','permission','uncertainty']),
        boundary:choice('continue',['continue','finished','uncertainty']),
        ending:choice(waitsOn===undefined?'request':'report',['request','operator_chosen','report']),
        ...(waitsOn===undefined?{}:{waits_on:choice(waitsOn,['assistant','running','operator','nothing'],confidence)}),
      }});
    }});
    const engine=createAttention({judge:()=>judge,host:{
      kv,enabled:async()=>true,paused:async()=>false,observe:async()=>observation,exclusion:()=>null,
      after:()=>{throw new Error('A permission must not schedule a continuation');},
      send:async()=>{throw new Error('A permission must not send a continuation');},
      now:()=>100,log:()=>{},
    }});
    expect(await engine.observe(observation)).toMatchObject({action:'report',gate:'obstacle'});
    await engine.dispose();
    const key=RECORD_PREFIX+thread.id;
    const snapshot=rows.get(key)!;
    const raw=JSON.parse(snapshot);
    expect(raw).toMatchObject({version:1,lastGate:'obstacle',lastVerdict:{classification:'permission'}});
    if(confirmed===undefined)expect(raw.lastVerdict).not.toHaveProperty('waitsOn');
    else expect(raw.lastVerdict.waitsOn).toBe(confirmed);
    expect(snapshot).not.toContain(ending.finalText);

    const read=await readRecord({...kv,set:noWrite},thread.id);
    const fact=displayObservedEnding(read,{
      status:'ready',historySeq:ending.messageRevision,threadStatus:'idle',attentionAt:30,runId:ending.runId,runContinuationId:null,
      manualStop:false,ownerReplied:false,ownerReplyAccepted:false,message:{id:ending.messageId,revision:ending.messageRevision},ending,
    },20,30);
    expect(fact).not.toBeNull();
    const {adapter,calls}=makeAdapter(makeWorld({threads:[thread]}));
    adapter.useJudgedEndings=()=>({status:'ready',data:{[thread.id]:fact!}});
    render(withAdapter(adapter,<Overview coordinatorId="coord"/>));

    const group=screen.getByRole('region',{name:confirmed==='operator'?'Your turn':'On hold'});
    // On hold starts collapsed.
    const head=within(group).getByRole('button',{name:/^(Your turn|On hold)/});if(head.getAttribute('aria-expanded')==='false')fireEvent.click(head);
    expect(within(group).getByRole('button',{name:thread.title})).toBeTruthy();
    if(confirmed==='operator') {
      expect(within(group).getByText('Permission needed from you · '+ending.finalText)).toBeTruthy();
      // The whole row is the action: it opens the thread that needs the permission.
      expect(within(group).queryByTestId('row-action')).toBeNull();
      fireEvent.click(within(group).getByTestId('row'));
      expect(calls.open).toHaveBeenLastCalledWith(thread.id,expect.objectContaining({target:'auto'}));
      expect(screen.queryByRole('region',{name:'On hold'})).toBeNull();
    } else {
      // Outside Your turn the glyph is the state: no reason line, and the final text stays in the thread.
      expect(within(group).queryByTestId('row-reason')).toBeNull();
      expect(within(group).queryByText(ending.finalText)).toBeNull();
      expect(within(group).queryByTestId('row-fold')).toBeNull();
      expect(screen.queryByRole('region',{name:'Your turn'})).toBeNull();
    }
    expect(rows.get(key)).toBe(snapshot);
  },
);
