import {t} from './strings';
import {STATE_SECTIONS,STATE_SECTION_FIELDS,type EnabledProjectState,type KnownSections,type ProjectState,type ProjectStateAnswer,type ProjectStateResult,type SectionVersions,type StateSection} from '../types';
type Snapshot=Omit<ProjectStateResult,'refresh'>;
const unknown:Snapshot={status:'loading',state:null};
/** Sections and versions behind one displayed state (`versioned-project-state`); `state` is the reassembled display value. */
export type Held={version:string;versions:SectionVersions;sections:Record<StateSection,Record<string,unknown>>;state:EnabledProjectState};
/** A read answer resolved against the held sections: the display state, and what to hold for the next versioned read. */
export type Merged={state:ProjectState|null;held?:Held};
const NOT_CONTENT=new Set(['nextChangeInMs','nextChangeKey','version','sectionVersions','delta','changed','unchanged']);
const sectionOf=(field:string):StateSection=>field==='settledOutcomes'?'settledOutcomes':(STATE_SECTION_FIELDS as Record<string,StateSection|undefined>)[field]??'summary';
/** One display state from held sections; `outcomes` is the union of the live and settled sections. */
function reassemble(sections:Record<StateSection,Record<string,unknown>>,version:string,versions:SectionVersions):EnabledProjectState{
 const state:Record<string,unknown>={};
 for(const name of STATE_SECTIONS)if(name!=='outcomes'&&name!=='settledOutcomes')Object.assign(state,sections[name]);
 const live=sections.outcomes.outcomes as Record<string,unknown>|undefined,settled=sections.settledOutcomes.settledOutcomes as Record<string,unknown>|undefined;
 if(live||settled)state.outcomes={...live,...settled};
 return {...state,version,sectionVersions:versions} as unknown as EnabledProjectState;
}
/**
 * Applies one answer to the held sections. A full answer replaces them; `unchanged` keeps the held state object; a delta
 * replaces exactly the sections it names. `undefined` means the answer does not fit what is held (unknown version or field,
 * or a section it omits whose version differs), and the caller re-reads.
 */
export function mergeAnswer(held:Held|undefined,answer:ProjectStateAnswer|null):Merged|undefined{
 if(!answer)return {state:null};
 if(answer.enabled&&'unchanged' in answer)return held&&held.version===answer.version?{state:held.state,held}:undefined;
 if(!answer.enabled||!('delta' in answer)){const {nextChangeInMs:_d,nextChangeKey:_k,...state}=answer;return {state:state as ProjectState};}
 // Section names come from a closed list; an answer naming any other does not fit.
 if(!Array.isArray(answer.changed)||answer.changed.some(name=>!(STATE_SECTIONS as readonly string[]).includes(name)))return undefined;
 const changed=new Set(answer.changed),sections={} as Record<StateSection,Record<string,unknown>>;
 for(const name of STATE_SECTIONS){
  if(changed.has(name))sections[name]={};
  else if(held&&held.versions[name]===answer.sectionVersions[name])sections[name]=held.sections[name];
  else return undefined;
 }
 for(const [field,value] of Object.entries(answer)){
  if(NOT_CONTENT.has(field)||value===undefined)continue;
  const name=sectionOf(field);
  // `enabled` and `projectId` head every answer; they are summary content only when the summary is sent.
  if((field==='enabled'||field==='projectId')&&!changed.has(name))continue;
  if(!changed.has(name))return undefined;
  sections[name][field]=value;
 }
 const state=held&&held.version===answer.version?held.state:reassemble(sections,answer.version,answer.sectionVersions);
 return {state,held:{version:answer.version,versions:answer.sectionVersions,sections,state}};
}
/** Display equality without serializing: the same object, equal content versions, or (unversioned states) equal JSON. */
function sameState(a:ProjectState|null|undefined,b:ProjectState|null|undefined){
 if(a===b)return true;
 if(!a||!b)return false;
 const av=a.enabled?a.version:undefined,bv=b.enabled?b.version:undefined;
 if(av!==undefined||bv!==undefined)return av===bv;
 return JSON.stringify(a)===JSON.stringify(b);
}
const sameSnapshot=(a:Snapshot|undefined,b:Snapshot)=>!!a&&a.status===b.status&&a.error===b.error&&a.readError===b.readError&&a.displayFreshness===b.displayFreshness&&sameState(a.state,b.state);
/** Transient coordinator-scoped facts, with request ordering shared by all consumers. */
export function createProjectFacts(){
 const values=new Map<string,Snapshot>(),listeners=new Set<()=>void>(),held=new Map<string,Held>();
 let sequence=0;
 const latest=new Map<string,number>();
 let receipts=new WeakMap<Promise<unknown>,number>();
 const publish=(id:string,value:Snapshot)=>{if(sameSnapshot(values.get(id),value))return;values.set(id,value);listeners.forEach(fn=>fn());};
 const current=(id:string,receipt?:number)=>receipt===undefined||receipt===latest.get(id);
 return {clear(){values.clear();held.clear();latest.clear();receipts=new WeakMap();},
 begin(id:string,promise:Promise<unknown>,pending=false){let receipt=receipts.get(promise);if(receipt===undefined){receipt=++sequence;receipts.set(promise,receipt);latest.set(id,receipt);if(pending&&values.has(id))publish(id,{...values.get(id)!,status:'loading'});}return receipt;},
 get:(id:string)=>values.get(id)??unknown,
 subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
 set(id:string,value:Snapshot,receipt?:number){if(!current(id,receipt))return;publish(id,value);},
 /** Versions to send with the next read: the held ones, or `{}` (understood, none held). */
 known:(id:string):KnownSections=>held.get(id)?.versions??{},
 merge:(id:string,answer:ProjectStateAnswer|null)=>mergeAnswer(held.get(id),answer),
 /** Drops held versions; the next versioned read receives every section. */
 forget(id:string){held.delete(id);},
 /** Publishes a merged answer and holds its sections, unless a later read has fenced this one. */
 commit(id:string,merged:Merged,receipt?:number){
  if(!current(id,receipt))return;
  if(merged.held)held.set(id,merged.held);else held.delete(id);
  publish(id,{status:'ready',state:merged.state});
 }};
}
export const projectFacts=createProjectFacts();

/** Describes retained display counts without changing request status or action authority. */
export function aggregateStatusLabel(snapshot:Snapshot):string {
 if(!snapshot.state?.enabled||!snapshot.state.agents)return t('pulse.unavailable');
 return snapshot.status==='error'?t('pulse.stale'):snapshot.displayFreshness==='disconnected'?t('pulse.disconnected'):snapshot.status==='loading'||snapshot.displayFreshness==='recovering'?t('pulse.updating'):'';
}

/** Visible, touch-readable qualifier for the retained aggregate; detailed copy stays in titles/labels. */
export function aggregateStatusBadge(snapshot:Snapshot):string {
 if(!snapshot.state?.enabled||!snapshot.state.agents)return '';
 return snapshot.status==='error'||snapshot.displayFreshness==='disconnected'?t('pulse.lastKnown'):snapshot.status==='loading'||snapshot.displayFreshness==='recovering'?t('pulse.updatingShort'):'';
}
