// Independent lab-only observation helpers. Never imports core or changes locks/storage.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {requireLabEndpoints,requiredProject} from '../../safety.ts';

export function verifiedLab(expectedRuntimeHash) {
  requireLabEndpoints(process.env);
  requiredProject(process.env.WPROJECTS_E2E_PROJECT);
  assert.match(expectedRuntimeHash??'',/^[a-f0-9]{64}$/);
  const env={...process.env,BB_THREAD_ID:process.env.WPROJECTS_LAB_THREAD};
  delete env.BB_CLI; delete env.WPROJECTS_LAB_BB;
  const raw=execFileSync(resolve(import.meta.dirname,'../../../../../scripts/lab.sh'),['env'],{env,encoding:'utf8',timeout:30000});
  const identity=Object.fromEntries(raw.trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
  for(const key of ['BB_SERVER_URL','BB_HOST_DAEMON_PORT','WPROJECTS_LAB_THREAD','WPROJECTS_LAB_ROOT','WPROJECTS_LAB_DATA','WPROJECTS_LAB_UNIT']) assert.equal(identity[key],process.env[key],key);
  const entry=realpathSync(identity.WPROJECTS_LAB_RUNTIME_ENTRY);
  const hash=createHash('sha256').update(readFileSync(entry)).digest('hex');
  assert.equal(hash,expectedRuntimeHash,'Runtime byte hash, not source SHA');
  assert.equal(identity.WPROJECTS_LAB_RUNTIME_SHA256,hash);
  return {...identity,entry,hash};
}

// Call before the UI send. Marker is synthetic fixture content only, never the
// correlation key: queue/request/submission identity must come from server receipts.
// root/item selectors MUST be inspected on the final packaged native/embedded UI.
export async function observeContinuity(page,{rootSelector,itemSelector,marker,maxSamples=20000,key='__pendingProof'}) {
  assert(marker?.startsWith('pending-proof-'),'Synthetic marker required');
  assert(rootSelector && itemSelector);
  await page.evaluate(({rootSelector,itemSelector,marker,maxSamples,key})=>{
    if(window[key]) throw new Error('Observer already active');
    let active=true,seen=false,submitted=false,overflow=false,frame=0,nextNode=0;
    const nodes=new WeakMap(),samples=[];
    const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none'&&!el.closest('[inert],[aria-hidden="true"]');};
    const sample=(kind,extra={})=>{
      if(samples.length>=maxSamples){overflow=true;return;}
      const root=document.querySelector(rootSelector);
      // Native queue details portal outside chat-root. Only the chosen root's
      // Queue disclosure can grant ownership; unrelated page rows never count.
      const panels=root?[...root.querySelectorAll('[role="toolbar"][aria-label="Thread context summary"] button[data-context-category="queue"][aria-controls]')].flatMap(button=>{
        const matches=[...document.querySelectorAll(`[id=${JSON.stringify(button.getAttribute('aria-controls'))}]`)];
        return matches.length===1&&matches[0].matches('[role="region"][aria-label="Thread context"]')?matches:[];
      }):[];
      const candidates=root?[...root.querySelectorAll(itemSelector),...panels.flatMap(panel=>[...panel.querySelectorAll('[data-queued-message-row]')].filter(el=>el.matches(itemSelector)))]:[];
      const items=[...new Set(candidates)].filter(el=>visible(el)&&el.textContent.includes(marker));
      const identities=items.map(el=>{if(!nodes.has(el))nodes.set(el,++nextNode);return {node:nodes.get(el),attributes:Object.fromEntries([...el.attributes].filter(a=>a.name.startsWith('data-')).map(a=>[a.name,a.value])),rect:el.getBoundingClientRect().toJSON()};});
      seen ||= items.length>0;
      samples.push({at:performance.now(),wall:Date.now(),kind,frame,count:items.length,seen,submitted,visibility:document.visibilityState,identities,focus:document.activeElement?.tagName,scroll:root?.scrollTop,rootPresent:!!root,...extra});
    };
    const onSend=event=>{if(!submitted&&event.key==='Enter'&&!event.shiftKey&&event.target instanceof Element&&event.target.closest('[contenteditable="true"]')&&event.target.closest(rootSelector)){submitted=true;sample('submit');}};
    const onVisibility=()=>sample('visibility');
    const onInterruption=event=>sample('interruption',{event:event.type});
    const onMutations=records=>sample('mutation',{mutationRecords:records.length});
    const observer=new MutationObserver(onMutations);observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
    document.addEventListener('keydown',onSend,true);document.addEventListener('visibilitychange',onVisibility);
    window.addEventListener('pagehide',onInterruption);document.addEventListener('freeze',onInterruption);document.addEventListener('resume',onInterruption);
    sample('initial');
    const tick=()=>{if(!active)return;frame++;sample('frame');requestAnimationFrame(tick);};requestAnimationFrame(tick);
    window[key]={mark:name=>sample('mark',{name}),finish:()=>{
      const remaining=observer.takeRecords();if(remaining.length)onMutations(remaining);
      sample('final');active=false;observer.disconnect();document.removeEventListener('keydown',onSend,true);document.removeEventListener('visibilitychange',onVisibility);
      window.removeEventListener('pagehide',onInterruption);document.removeEventListener('freeze',onInterruption);document.removeEventListener('resume',onInterruption);
      const result={samples,overflow,seen,visibility:document.visibilityState};delete window[key];return result;
    }};
  },{rootSelector,itemSelector,marker,maxSamples,key});
}
export async function continuityMark(page,name){await page.evaluate(name=>window.__pendingProof.mark(name),name);}
export async function finishContinuity(page,key='__pendingProof'){return page.evaluate(key=>window[key].finish(),key);}
export function assertContinuous(trace,{maxVisibleFrameGapMs=250}={}){
  assert.equal(trace.overflow,false,'Truncated trace cannot pass');
  assert.equal(trace.visibility,'visible','Hidden documents cannot prove painted frames');
  assert(trace.seen,'No actual owner content observed');
  const all=trace.samples;
  assert.equal(all[0]?.kind,'initial','Missing observer start boundary');
  assert.equal(all.at(-1)?.kind,'final','Missing observer finish boundary');
  assert(all.every((s,i)=>Number.isFinite(s.at)&&['visible','hidden'].includes(s.visibility)&&(!i||s.at>=all[i-1].at)),'Missing/nonmonotonic coverage metadata');
  assert(!all.some(s=>s.kind==='interruption'),'Observer blind interval: pagehide/freeze/resume');
  const start=all.findIndex(s=>s.kind==='submit');assert(start>=0,'Missing actual submit boundary');
  const samples=all.slice(start),final=samples.at(-1);
  assert.equal(final.count,1,'Final representation');
  const frames=samples.filter(s=>s.kind==='frame'&&s.visibility==='visible');
  assert(frames.length>=2,'Need multiple foreground frame opportunities');
  assert.deepEqual(frames.filter(s=>s.count!==1),[],'Owner content vanished or duplicated in a frame');
  // Background rAF is suspended. Check every observed hidden DOM mutation and
  // visibility boundary; this is DOM callback evidence, never painted-frame proof.
  const hidden=samples.filter(s=>s.visibility==='hidden'&&s.kind!=='submit');
  assert.deepEqual(hidden.filter(s=>s.count!==1),[],'Owner content vanished or duplicated during hidden DOM observation');
  const intervals=[];let begin=samples[0],members=[begin];
  for(const sample of samples.slice(1)){
    if(sample.visibility!==begin.visibility){
      assert.equal(sample.kind,'visibility','Unrecorded visibility transition: blind interval');
      intervals.push({begin,end:sample,members});begin=sample;members=[sample];
    }else members.push(sample);
  }
  intervals.push({begin,end:final,members});
  const coverage=intervals.map(({begin,end,members})=>{
    const frameTimes=members.filter(s=>s.kind==='frame').map(s=>s.at),points=[begin.at,...frameTimes,end.at];
    const gaps=points.slice(1).map((at,i)=>at-points[i]);
    const samplePoints=[begin.at,...members.map(s=>s.at),end.at];
    const maxSampleGapMs=Math.max(0,...samplePoints.slice(1).map((at,i)=>at-samplePoints[i]));
    if(begin.visibility==='visible')assert(gaps.every(ms=>ms<=maxVisibleFrameGapMs),'Observer blind interval: foreground frame gap exceeds '+maxVisibleFrameGapMs+'ms');
    return {visibility:begin.visibility,startAt:begin.at,endAt:end.at,durationMs:end.at-begin.at,frameSamples:frameTimes.length,mutationSamples:members.filter(s=>s.kind==='mutation').length,maxSampleGapMs,frameGapsMs:gaps,proof:begin.visibility==='visible'?'foreground-rAF-samples':'hidden-DOM-mutation-callbacks-only'};
  });
  // Timestamp gaps remain explicit even when callbacks observe a stable DOM.
  // Hidden compositor frames and changes invisible to MutationObserver are unproved.
  return {frames:frames.length,mutationSamples:samples.filter(s=>s.kind==='mutation').length,coverage:{maxVisibleFrameGapMs,intervals:coverage,foregroundMs:coverage.filter(s=>s.visibility==='visible').reduce((n,s)=>n+s.durationMs,0),hiddenMs:coverage.filter(s=>s.visibility==='hidden').reduce((n,s)=>n+s.durationMs,0),backgroundPaintedFramesProved:false}};
}
export async function realLockSnapshot(page){
  return page.evaluate(async()=>({at:performance.now(),wall:Date.now(),locks:await navigator.locks.query(),navigation:performance.getEntriesByType('navigation').map(e=>({type:e.type,startTime:e.startTime})),ua:navigator.userAgent}));
}
