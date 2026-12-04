// Disposable synthetic quiet/failure events; native questions are created by the real provider.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import type {upgradeLab} from './upgrade-lab.ts';
/** Only called on real native thread reads; diagnostics stay bounded and no retry/fallback occurs. */
export function assertNativeHealthy(thread:{id?:string;status?:string},diagnostics:()=>unknown):void {
 if(thread.status!=='error')return;
 const detail=JSON.stringify(diagnostics()).slice(0,1200);
 throw Error(`Native provider failed on ${thread.id??'fixture'}: ${detail}`);
}
/** Validate the normalized native payload (prompt, not provider-specific question). */
export function assertLongNativeForm(payload:{questions:Array<{prompt:string;options?:Array<{description?:string}>}>}):void {
 assert.equal(payload.questions.length,2,'Real provider must supply multi-question payload');
 assert(payload.questions[0]!.prompt.length>300,'Long native prompt missing');
 const options=payload.questions[0]!.options;
 assert(options&&options.length>=2&&options.every(option=>(option.description?.length??0)>300),'Long native options missing');
}
/** Validate the actual canonical interactions used by the installed runner. */
export function assertNativeFormPair(coordinator:{id:string;payload:Parameters<typeof assertLongNativeForm>[0]},child:{id:string;payload:Parameters<typeof assertLongNativeForm>[0]}):{longInteractionId:string} {
 assert.equal(coordinator.payload.questions.length,2,'Real provider must supply multi-question payload on coordinator');
 assertLongNativeForm(child.payload);
 return {longInteractionId:child.id};
}
/** Serializable DOM observation; called in the browser, never changes native state. */
export function coordinatorPlanPane(interactionId:string):{selector?:string;paneId?:string;reason?:string} {
 const owners=new Set<Element>();
 for(const question of Array.from(document.querySelectorAll('[data-plan-interaction]'))){
  if(question.getAttribute('data-plan-interaction')!==interactionId)continue;
  const chat=question.closest('[data-thread-chat]');
  if(!chat||chat.closest('[hidden],[aria-hidden="true"]'))continue;
  const pane=chat.closest('[data-split-pane-id]');if(pane)owners.add(pane);
 }
 if(owners.size!==1)return {reason:owners.size?'Ambiguous coordinator native panes':'Coordinator interaction has no eligible native owning pane'};
 const paneId=[...owners][0]!.getAttribute('data-split-pane-id')!;
 const escaped=paneId.replaceAll('\\','\\\\').replaceAll('"','\\"');
 return {paneId,selector:`[data-split-pane-id="${escaped}"]`};
}
export function nativePaneActionName(action:'maximize'|'restore'):RegExp {
 return new RegExp(`^${action==='maximize'?'Maximize pane':'Restore split'}(?: \\(.+\\))?$`);
}
export async function seedPlans(lab:ReturnType<typeof upgradeLab>,out:string,provider:string,model:string){
 const project=lab.project(process.env.WPROJECTS_E2E_PROJECT!);
 const native=(id:string)=>{const thread=lab.json(['thread','show',id,'--json'],project).thread;assertNativeHealthy(thread,()=>lab.json(['thread','log',id,'--json','--limit','12'],project).filter((e:any)=>/error/.test(e.type)));return thread;};
 const pending=(id:string)=>{native(id);return lab.json(['thread','interactions','list',id,'--json'],project).filter((i:any)=>i.status==='pending'&&i.payload?.kind==='user_question');};
 const db=new DatabaseSync(lab.data+'/bb.db');db.exec('PRAGMA busy_timeout=5000');
 const raw=(id:string)=>db.prepare("SELECT id,thread_id,sequence,type,item_kind,data FROM events WHERE thread_id=? AND id LIKE 'plan-fixture-%' ORDER BY sequence").all(id);
 const digest=(rows:unknown)=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');
 const file=out+'/plan-fixture.json';
 const waitFor=async(label:string,fn:()=>unknown,ms=180000)=>{const end=Date.now()+ms;while(Date.now()<end){if(fn())return;await new Promise(r=>setTimeout(r,1000));}throw Error('Timed out: '+label);};
 const started:string[]=[];
 try {
 const coordinator=lab.json(['wprojects','state',project,'--json'],project).config.coordinatorThreadId;started.push(coordinator);
 lab.cli(['thread','stop',coordinator],project);
 const parked=(title:string,parent=coordinator)=>{const id=lab.json(['thread','spawn','--project',project,'--parent-thread',parent,'--environment',lab.data+'/repo-e','--provider',provider,'--model',model,'--permission-mode','full','--title',title,'--prompt','Synthetic fixture parked.','--send-at','7d','--json'],project).id;started.push(id);for(const q of lab.json(['thread','queue','list',id,'--json'],project))lab.cli(['thread','queue','delete',id,q.id],project);return id;};
 const direction=parked('Improve onboarding'),child=parked('Choose rollout scope',direction),quiet=parked('Finish docs'),failed=parked('Repair upgrade gate');
 const seed=(id:string,planId:string,steps:any[],createdAt=Date.now())=>{const t=native(id),seq=Number((db.prepare('SELECT coalesce(max(sequence),0)+1 AS seq FROM events WHERE thread_id=?').get(id) as any).seq),eventId='plan-fixture-'+randomUUID(),itemId='plan:'+eventId;const data=JSON.stringify({providerThreadId:'fixture-provider',item:{type:'planSteps',id:itemId,planId,status:'completed',steps}});db.prepare('INSERT INTO events(id,thread_id,environment_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(eventId,id,t.environmentId??null,'turn','fixture-'+id,t.providerThreadId??null,seq,'item/completed',itemId,'planSteps',data,createdAt);};
 seed(quiet,'docs-previous',[{id:'prior',step:'Review earlier task',status:'completed',actor:'reviewer'}],Date.now()-86400000);
 seed(quiet,'docs-current',Array.from({length:6},(_,i)=>({id:'done-'+i,step:'Update docs and checks '+i,status:'completed'})),Date.now()-60000);
 seed(failed,'upgrade-current',[{id:'build',step:'Build isolated candidate',status:'completed'},{id:'gate',step:'Run upgrade gate',status:'failed',note:'Fixture unavailable',actor:'builder'},{id:'ship',step:'Prepare handoff',status:'pending'}]);
 const value={project,coordinator,direction,child,quiet,failed,createdAt:Date.now(),digests:Object.fromEntries([quiet,failed].map(id=>[id,digest(raw(id))]))};writeFileSync(file,JSON.stringify(value,null,2));
 const longNote='Review the complete rollout constraints, accessibility expectations and ownership boundaries before choosing. '.repeat(6);
 const ask=(id:string,planId:string,question:string)=>{
  const input={questions:[
   {header:'Scope',question:`${question} ${longNote}`,multiSelect:false,options:[{label:'Small',description:longNote},{label:'Full',description:longNote}]},
   {header:'Checks',question:'Confirm the safety checks?',multiSelect:false,options:[{label:'Proceed',description:'Run all safety checks before rollout.'},{label:'Hold',description:'Wait for another review before rollout.'}]}
  ]};
  return lab.cli(['thread','tell',id,`Synthetic native plan acceptance fixture. First call bb_update_plan with planId ${planId} and exactly six stable steps: inspect (completed, Inspect current flow), assess (completed, Assess accessibility), stage (completed, Prepare rollout), choose (in_progress, Choose rollout scope with a long descriptive title explaining the rollout and accessibility constraints, note ${longNote}, actor reviewer), implement (pending, Implement chosen scope), verify (pending, Run checks). Then call native AskUserQuestion ONCE with this literal JSON payload, copying every question, label and description VERBATIM, without summarizing or shortening: ${JSON.stringify(input)}. Keep free text available. Wait for native pending answers. Do not finish before answering. After the answer update the SAME planId and stable step ids: all completed except verify in_progress; then run Bash command sleep 45 once (no file edits) to provide a factual executing progress glyph for reduced-motion observation. Then mark verify completed and reply FIXTURE_ANSWERED only. No files, spawning or messaging.`,'--model',model],project);
 };
 ask(coordinator,'coordinator-scope','Choose the project rollout scope?');
 lab.cli(['thread','tell',child,'Synthetic fixture warmup. Reply FIXTURE_READY only. No tools, files, spawning or messaging.','--model',model],project);
 await waitFor('child warmup',()=>native(child).status==='idle');
 ask(child,'child-scope','Choose the helper rollout scope?');
 for(const id of [coordinator,child])await waitFor('native question '+id,()=>pending(id).some((i:any)=>i.payload.kind==='user_question'));
 writeFileSync(out+'/pending-before.json',JSON.stringify(Object.fromEntries([coordinator,child].map(id=>[id,pending(id)])),null,2));
 console.log(JSON.stringify(value));

 return {...value,pending:Object.fromEntries([coordinator,child].map(id=>[id,pending(id)]))};
 } catch(error){for(const id of started)try{lab.cli(['thread','stop',id],project);}catch{}throw error;} finally {db.close();}
}
