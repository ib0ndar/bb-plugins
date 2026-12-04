// close-custody: before a coordinator close, the live references that would outlive the subtree,
// the overrides that name their custody, and the owner receipt (openspec/specs/close-custody).
// Pure rules only. Host reads come through `CustodyIO` (adapter `custodyFacts`); text is matched in
// memory and only file names, ids and matched tokens leave this module.
import {isAbsolute,resolve,sep} from 'node:path';
import {z} from 'zod';

export type CustodySource='questions'|'worktree'|'storage'|'storage-ref'|'automations'|'systemd';
export const CUSTODY_SOURCES:readonly CustodySource[]=['questions','worktree','storage','storage-ref','automations','systemd'];
export type HitKind='automation'|'unit'|'question'|'worktree'|'storage-ref'|'unchecked';
/** `ref` is the stable key an override copies from `check: true`. Never carries file content. */
export interface CustodyHit {ref:string;kind:HitKind;detail:string;threadId?:string;token?:string;transient?:true;files?:string[]}
export interface CustodyReport {subtree:string[];checked:CustodySource[];hits:CustodyHit[];info:CustodyHit[];storageRoots:Record<string,string>;
 /** Receipt screenshot paths that exist, each mapped to its symlink-resolved path. */
 existing:Record<string,string>}
export interface CustodySubject {projectId:string;rootThreadId:string;members:string[];brainDir:string;paths:string[];signal?:AbortSignal}

/** Default check budget (D5): inside the tool's active budget, leaving room for the close itself. */
export const CUSTODY_BUDGET_MS=4000;
export const MEMBER_READS_IN_FLIGHT=4;
const LISTED_FILES=20;

// ---- Matching (D2) ----
export interface Tokens {ids:readonly string[];roots:readonly string[]}
const ID_TAIL=/[A-Za-z0-9_-]/,ROOT_TAIL=/[A-Za-z0-9_.-]/;
const bounded=(text:string,token:string,tail:RegExp)=>{
 for(let at=text.indexOf(token);at>=0;at=text.indexOf(token,at+1)){
  const before=text[at-1],after=text[at+token.length];
  if((before===undefined||!ID_TAIL.test(before))&&(after===undefined||!tail.test(after)))return true;
 }
 return false;
};
/** Subtree ids and storage roots named in `text`. Repository scans pass `ids:false`: repositories cite ids as provenance. */
export function matchTokens(text:string,tokens:Tokens,ids=true):string[]{
 return [...new Set([...(ids?tokens.ids.filter(id=>bounded(text,id,ID_TAIL)):[]),...tokens.roots.filter(root=>root&&bounded(text,root,ROOT_TAIL))])];
}
/** Absolute paths at or under `root` named in `text`, trailing punctuation trimmed. */
export function storagePaths(text:string,root:string):string[]{
 const out=new Set<string>();
 for(let at=text.indexOf(root);at>=0;at=text.indexOf(root,at+1)){
  const tail=/^[^\s"'<>()`[\]{}|]*/.exec(text.slice(at+root.length))![0];
  if(tail&&!tail.startsWith('/'))continue;
  if(at>0&&!/[\s"'<>()`[\]{}|=:,]/.test(text[at-1]!))continue;
  out.add(root+tail.replace(/[.,:;!?*]+$/,''));
 }
 return [...out];
}
export const underRoot=(path:string,root:string)=>{const p=resolve(path),r=resolve(root);return p===r||p.startsWith(r.endsWith(sep)?r:r+sep);};

// ---- Hit constructors ----
export const unchecked=(source:CustodySource,cause:string,scope?:string):CustodyHit=>({ref:`unchecked:${source}${scope?`@${scope}`:''}`,kind:'unchecked',detail:`${source} could not be checked${scope?` for ${scope}`:''}: ${cause}`});
export interface UnitMatch {name:string;transient:boolean;tokens:string[];via?:string}
export const unitHit=(u:UnitMatch):CustodyHit=>({ref:`unit:${u.name}`,kind:'unit',detail:`${u.transient?'transient':'persistent'} user unit ${u.name}${u.via?` runs ${u.via}`:''} names ${u.tokens.join(', ')}`,token:u.tokens[0],...(u.transient?{transient:true as const}:{})});
export interface RefMatch {file:string;root:string;threadId:string}
/** One hit per (repository, storage root); `repo` is `brain` for the project brain. */
export function storageRefHits(repo:string,matches:readonly RefMatch[]):CustodyHit[]{
 const groups=new Map<string,RefMatch[]>();
 for(const m of matches){const list=groups.get(m.threadId)??[];if(!list.some(x=>x.file===m.file))list.push(m);groups.set(m.threadId,list);}
 return [...groups].map(([threadId,list])=>({ref:`storage-ref:${repo}:${threadId}`,kind:'storage-ref',threadId,token:list[0]!.root,
  files:list.slice(0,LISTED_FILES).map(m=>m.file),detail:`${repo==='brain'?'the project brain':repo} references existing files in ${threadId}'s storage from ${list.length} file(s)`}));
}

// ---- Automations (bb-core plugins/automations/src/rpc-types.ts @ ffafedba, automations_overview) ----
// Tolerant: extra fields pass; only id, enablement, mode, target and prompt/script text or path are required.
const text=z.string();
const executionShape=z.object({mode:text,prompt:text.optional(),targetThreadId:text.optional(),script:text.optional(),scriptFile:text.optional(),storedScriptPath:text.optional(),
 env:z.record(z.string(),z.string()).optional(),workingDirectory:z.object({type:text,path:text.optional()}).passthrough().optional()}).passthrough();
const automationShape=z.union([
 z.object({id:text,problem:z.literal('invalid-stored-data')}).passthrough(),
 z.object({id:text,enabled:z.boolean(),execution:executionShape}).passthrough(),
]);
const overviewShape=z.object({automations:z.array(z.object({automation:automationShape}).passthrough())}).passthrough();
export interface AutomationEntry {id:string;enabled:boolean;unreadable?:true;targetThreadId?:string;texts:string[];storedScriptPath?:string}
/** Null when the answer does not match the expected shape: the caller reports `unchecked:automations`. */
export function parseAutomations(raw:unknown):AutomationEntry[]|null{
 const parsed=overviewShape.safeParse(raw);if(!parsed.success)return null;
 return parsed.data.automations.map(({automation:a})=>{
  if(!('execution' in a))return {id:a.id,enabled:false,unreadable:true,texts:[]};
  const e=a.execution as z.infer<typeof executionShape>;
  return {id:a.id,enabled:a.enabled as boolean,...(e.targetThreadId?{targetThreadId:e.targetThreadId}:{}),...(e.storedScriptPath?{storedScriptPath:e.storedScriptPath}:{}),
   texts:[e.prompt,e.script,e.scriptFile,e.workingDirectory?.path,...Object.values(e.env??{})].filter((t):t is string=>!!t)};
 });
}
/** `script`: tokens matched in the stored script file (one hop), null when it could not be read. */
export function automationHits(entries:readonly AutomationEntry[],tokens:Tokens,script:(entry:AutomationEntry)=>string[]|null|undefined):{hits:CustodyHit[];info:CustodyHit[];unreadable:string[]}{
 const hits:CustodyHit[]=[],info:CustodyHit[]=[],unreadable:string[]=[];
 for(const a of entries){
  if(a.unreadable){unreadable.push(a.id);continue;}
  const target=a.targetThreadId&&tokens.ids.includes(a.targetThreadId)?a.targetThreadId:undefined;
  const stored=a.storedScriptPath?script(a):undefined;
  const named=[...new Set([...a.texts.flatMap(t=>matchTokens(t,tokens)),...(stored??[])])];
  const parts=[target&&`targets ${target}`,named.length&&`names ${named.join(', ')}`,stored===null&&a.enabled&&'its stored script could not be read'].filter(Boolean);
  if(!parts.length)continue;
  const hit:CustodyHit={ref:`automation:${a.id}`,kind:'automation',detail:`${a.enabled?'enabled':'disabled'} automation ${a.id} ${parts.join('; ')}`,...(target?{threadId:target}:{}),...(named[0]?{token:named[0]}:{})};
  (a.enabled?hits:info).push(hit);
 }
 return {hits,info,unreadable};
}

// ---- Collection with a budget (D5) ----
export type WorktreeFact={kind:'none'}|{kind:'remote';hostId:string}|{kind:'clean';repo:string}|{kind:'unlanded';repo:string;branch?:string;reason:string;preserved:boolean}|{kind:'unreadable';reason:string};
/** Host reads behind the adapter's `custodyFacts`. Each read throws when its source cannot be read. */
export interface CustodyIO {
 storageRoot(threadId:string,signal:AbortSignal):Promise<string|null>;
 openQuestions(threadId:string,signal:AbortSignal):Promise<string[]>;
 worktree(threadId:string,signal:AbortSignal):Promise<WorktreeFact>;
 automations(signal:AbortSignal):Promise<unknown>;
 /** Tokens named by a stored automation script (one hop); null when it cannot be read. */
 scriptTokens(path:string,tokens:Tokens,signal:AbortSignal):Promise<string[]|null>;
 /** Local user units; directories that do not exist are checked with no hits. */
 units(tokens:Tokens,signal:AbortSignal):Promise<UnitMatch[]>;
 /** Existing storage files referenced from `refs/heads/main` of `repo`. */
 repoRefs(repo:string,roots:ReadonlyMap<string,string>,signal:AbortSignal):Promise<RefMatch[]>;
 brainRefs(dir:string,roots:ReadonlyMap<string,string>,signal:AbortSignal):Promise<RefMatch[]>;
 /** The symlink-resolved path, null when it does not exist. */
 realPath(path:string):Promise<string|null>;
}
class Late extends Error {}
/** Runs `read` until `signal` aborts; a late answer is ignored. */
function within<T>(signal:AbortSignal,read:()=>Promise<T>):Promise<T>{
 if(signal.aborted)return Promise.reject(new Late());
 return new Promise<T>((ok,fail)=>{
  const stop=()=>fail(new Late());signal.addEventListener('abort',stop,{once:true});
  read().then(ok,fail).finally(()=>signal.removeEventListener('abort',stop));
 });
}
const cause=(error:unknown)=>error instanceof Late?'timeout':error instanceof Error&&/^[\w .:-]{1,80}$/.test(error.message)?error.message:'read failed';
async function limited<T,R>(items:readonly T[],limit:number,read:(item:T)=>Promise<R>):Promise<R[]>{
 const out:R[]=new Array(items.length);let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(next<items.length){const i=next++;out[i]=await read(items[i]!);}}));
 return out;
}
type Settled<T>={ok:true;value:T}|{ok:false;cause:string};
const settle=<T>(signal:AbortSignal,read:()=>Promise<T>):Promise<Settled<T>>=>within(signal,read).then(value=>({ok:true as const,value}),error=>({ok:false as const,cause:cause(error)}));

export async function collectCustody(io:CustodyIO,s:CustodySubject,budgetMs=CUSTODY_BUDGET_MS):Promise<CustodyReport>{
 const budget=AbortSignal.timeout(budgetMs),signal=s.signal?AbortSignal.any([budget,s.signal]):budget;
 const hits:CustodyHit[]=[],info:CustodyHit[]=[],failed=new Set<CustodySource>(),storageRoots:Record<string,string>={};
 const fail=(source:CustodySource,c:string,scope?:string)=>{failed.add(source);if(!hits.some(h=>h.ref===unchecked(source,c,scope).ref))hits.push(unchecked(source,c,scope));};
 const repos=new Set<string>(),hosts=new Set<string>();
 await limited(s.members,MEMBER_READS_IN_FLIGHT,async id=>{
  const [root,questions,tree]=await Promise.all([settle(signal,()=>io.storageRoot(id,signal)),settle(signal,()=>io.openQuestions(id,signal)),settle(signal,()=>io.worktree(id,signal))]);
  if(root.ok){if(root.value)storageRoots[id]=root.value;}else fail('storage',root.cause);
  if(questions.ok)for(const card of questions.value)hits.push({ref:`question:${card}`,kind:'question',threadId:id,detail:`open question card ${card} in ${id}`});
  else fail('questions',questions.cause);
  if(!tree.ok)return fail('worktree',tree.cause,id);
  const t=tree.value;
  if(t.kind==='remote'){hosts.add(t.hostId);return fail('worktree','environment runs on another host',t.hostId);}
  if(t.kind==='unreadable')return fail('worktree',t.reason,id);
  if(t.kind==='none')return;
  repos.add(t.repo);
  if(t.kind==='unlanded')(t.preserved?info:hits).push({ref:`worktree:${id}`,kind:'worktree',threadId:id,detail:`${id}${t.branch?` (${t.branch})`:''}: ${t.reason}${t.preserved?'; preserved by a preserve/ tag':''}`});
 });
 for(const host of hosts){fail('systemd','units on another host are not read',host);fail('storage-ref','repositories on another host are not read',host);}
 const tokens:Tokens={ids:s.members,roots:Object.values(storageRoots)};
 const roots=new Map(Object.entries(storageRoots));
 const [automations,units,brain,...repoRefs]=await Promise.all([
  settle(signal,async()=>{
   const entries=parseAutomations(await io.automations(signal));if(!entries)throw new Error('answer does not match the expected shape');
   const scripts=new Map<string,string[]|null>();
   await limited(entries.filter(e=>e.storedScriptPath),MEMBER_READS_IN_FLIGHT,async e=>{scripts.set(e.id,await io.scriptTokens(e.storedScriptPath!,tokens,signal).catch(()=>null));});
   return automationHits(entries,tokens,e=>scripts.get(e.id));
  }),
  settle(signal,()=>io.units(tokens,signal)),
  settle(signal,()=>io.brainRefs(s.brainDir,roots,signal)),
  ...[...repos].map(repo=>settle(signal,()=>io.repoRefs(repo,roots,signal))),
 ]);
 if(automations.ok){
  hits.push(...automations.value.hits);info.push(...automations.value.info);
  // An automation whose stored data cannot be parsed may still target the subtree: fail closed with its ids.
  const unreadable=automations.value.unreadable;if(unreadable.length)fail('automations',`invalid stored data in ${unreadable.slice(0,5).join(' ')}${unreadable.length>5?` and ${unreadable.length-5} more`:''}`);
 }else fail('automations',automations.cause);
 if(units.ok){const seen=new Map<string,UnitMatch>();for(const u of units.value){const prior=seen.get(u.name);seen.set(u.name,prior?{...prior,transient:prior.transient||u.transient,tokens:[...new Set([...prior.tokens,...u.tokens])]}:u);}hits.push(...[...seen.values()].map(unitHit));}
 else fail('systemd',units.cause);
 if(brain.ok)hits.push(...storageRefHits('brain',brain.value));else fail('storage-ref',brain.cause,'brain');
 [...repos].forEach((repo,i)=>{const r=repoRefs[i]!;if(r.ok)hits.push(...storageRefHits(repo,r.value));else fail('storage-ref',r.cause,repo);});
 const existing:Record<string,string>={};
 for(const [p,r] of await Promise.all(s.paths.map(async p=>[p,await settle(signal,()=>io.realPath(p))] as const)))if(r.ok&&r.value)existing[p]=r.value;
 // Member reads finish in any order; the report must not depend on it.
 const byRef=(a:{ref:string},b:{ref:string})=>a.ref<b.ref?-1:a.ref>b.ref?1:0;
 return {subtree:[...s.members],checked:CUSTODY_SOURCES.filter(x=>!failed.has(x)),hits:hits.sort(byRef),info:info.sort(byRef),storageRoots,existing};
}
/** The closing thread and its descendants in the project graph, root first. */
export function subtreeOf(graph:readonly {id:string;parentThreadId?:string|null}[],root:string):string[]{
 const children=new Map<string,string[]>();
 for(const row of graph)if(row.parentThreadId)children.set(row.parentThreadId,[...(children.get(row.parentThreadId)??[]),row.id]);
 const out=[root],seen=new Set(out);
 for(let i=0;i<out.length;i++)for(const c of children.get(out[i]!)??[])if(!seen.has(c)){seen.add(c);out.push(c);}
 return out;
}
/** The `check:true` answer: what a close of this subtree would have to retarget or name custody for. */
export const checkView=(r:CustodyReport)=>({subtree:r.subtree,checked:r.checked,hits:r.hits,...(r.info.length?{info:r.info.map(h=>h.detail)}:{})});
/** Report for a bb without the port: every source fails closed. */
export const portUnavailable=(members:string[]):CustodyReport=>({subtree:members,checked:[],hits:CUSTODY_SOURCES.map(s=>unchecked(s,'this bb does not expose the source')),info:[],storageRoots:{},existing:{}});

// ---- Overrides (D3) and receipt (D4) ----
const reason=z.string().trim().min(1).max(300);
const threadRef=z.string().min(1).max(128);
export const custodyOverrideSchema=z.object({ref:z.string().min(1).max(600),owner:threadRef.optional(),falsePositive:z.literal(true).optional(),reason}).strict()
 .refine(o=>(o.owner===undefined)!==(o.falsePositive===undefined),{message:'name exactly one of owner or falsePositive'});
const seenSchema=z.union([z.object({screenshot:z.string().min(1).max(1000)}).strict(),z.object({ownerMessage:z.string().regex(/^[^\s#]{1,128}#msg=\d{1,9}$/,'ownerMessage is <threadId>#msg=<n>')}).strict(),z.object({notVisible:reason}).strict()]);
export const receiptSchema=z.union([
 z.object({items:z.array(z.object({item:reason,seen:seenSchema,owner:threadRef}).strict()).min(1).max(20)}).strict(),
 z.object({none:reason}).strict(),
]);
export type CustodyOverride=z.infer<typeof custodyOverrideSchema>;
export type Receipt=z.infer<typeof receiptSchema>;
export interface ThreadFact {exists:boolean;resolved?:boolean;archived?:boolean}
/** Thread ids whose existence (and for owners, openness) the close must read. */
export const namedThreads=(custody:readonly CustodyOverride[]=[],receipt?:Receipt)=>[...new Set([...custody.flatMap(o=>o.owner?[o.owner]:[]),
 ...(receipt&&'items' in receipt?receipt.items.flatMap(i=>[i.owner,...('ownerMessage' in i.seen?[i.seen.ownerMessage.split('#')[0]!]:[])]):[])])];
export const screenshotPaths=(receipt?:Receipt)=>receipt&&'items' in receipt?receipt.items.flatMap(i=>'screenshot' in i.seen?[i.seen.screenshot]:[]):[];

export interface CloseCustody {lines:string[];overrides:string[];delivery:'complete'|'partial'|'nothing-shipped';checked:CustodySource[];info:string[];applied:(CustodyOverride&{kind:HitKind;transient?:true})[]}
export type CustodyDecision={ok:true;close:CloseCustody}|{ok:false;message:string;hits:CustodyHit[]};
const ownerProblem=(id:string,subtree:ReadonlySet<string>,facts:ReadonlyMap<string,ThreadFact>)=>{
 const f=facts.get(id);
 if(!f?.exists)return `${id} does not exist`;
 if(subtree.has(id))return `${id} is inside the closing subtree`;
 if(f.resolved||f.archived)return `${id} is ${f.archived?'archived':'resolved'}`;
 return undefined;
};
const render=(id:string)=>`@thread:${id}`;
/** Decides a close from the current report: every blocking hit overridden, every override current and valid, a valid receipt. */
export function decideClose(report:CustodyReport,custody:readonly CustodyOverride[]=[],receipt:Receipt|undefined,facts:ReadonlyMap<string,ThreadFact>):CustodyDecision{
 const subtree=new Set(report.subtree),byRef=new Map(report.hits.map(h=>[h.ref,h]));
 const refuse=(message:string):CustodyDecision=>({ok:false,message,hits:report.hits});
 const seen=new Set<string>();
 for(const o of custody){
  if(seen.has(o.ref))return refuse(`custody names ${o.ref} twice`);seen.add(o.ref);
  if(!byRef.has(o.ref))return refuse(`custody names ${o.ref}, which the current check did not report; current hits are listed in hits`);
  const problem=o.owner&&ownerProblem(o.owner,subtree,facts);if(problem)return refuse(`custody owner for ${o.ref}: ${problem}; name an open thread outside the closing subtree`);
 }
 const open=report.hits.filter(h=>!seen.has(h.ref));
 if(open.length)return refuse(`Close refused: ${open.length} live reference(s) still point at this subtree (${open.map(h=>h.ref).join(', ')}). Retarget, remove or answer each, or name its custody in custody: [{ref, owner|falsePositive:true, reason}].`);
 if(!receipt)return refuse('A coordinator close needs receipt');
 const lines:string[]=[];let partial=false;
 if('none' in receipt)lines.push(`Nothing shipped — ${receipt.none}`);
 else for(const i of receipt.items){
  const problem=ownerProblem(i.owner,subtree,facts);if(problem)return refuse(`receipt owner for "${i.item}": ${problem}; name an open thread outside the closing subtree`);
  let where:string;
  if('screenshot' in i.seen){
   const p=i.seen.screenshot;
   const real=report.existing[p];
   if(!isAbsolute(p)||real===undefined)return refuse(`receipt screenshot ${p} must be an existing absolute path`);
   const inside=Object.entries(report.storageRoots).find(([,root])=>underRoot(p,root)||underRoot(real,root));
   if(inside)return refuse(`receipt screenshot ${p} is in ${inside[0]}'s storage and would be lost with the thread; copy it outside the closing subtree`);
   where=p;
  }else if('ownerMessage' in i.seen){
   const [thread]=i.seen.ownerMessage.split('#');if(!facts.get(thread!)?.exists)return refuse(`receipt ownerMessage thread ${thread} does not exist`);
   where=render(i.seen.ownerMessage);
  }else{partial=true;where=`not visible (${i.seen.notVisible}) — delivery partial`;}
  lines.push(`${i.item} — seen: ${where} — owner: ${render(i.owner)}`);
 }
 const applied=custody.map(o=>{const h=byRef.get(o.ref)!;return {...o,kind:h.kind,...(h.transient?{transient:true as const}:{})};});
 return {ok:true,close:{lines,delivery:'none' in receipt?'nothing-shipped':partial?'partial':'complete',checked:report.checked,info:report.info.map(h=>h.detail),applied,
  overrides:applied.map(o=>`${o.ref} — ${o.owner?`owner: ${render(o.owner)}`:'false positive'} — ${o.reason}${o.transient?' — transient: lost on reboot':''}`)}};
}

// ---- Record (D6) ----
export const custodyRecordId=(rootThreadId:string,closedAt:number)=>`${rootThreadId}/${closedAt}`;
export interface CustodyRecord {version:1;id:string;by:string;rootThreadId:string;closedAt:number;subtree:string[];checked:CustodySource[];hits:{ref:string;kind:HitKind}[];info:string[];overrides:CloseCustody['applied'];receipt:Receipt;verifiedCloseId?:string}
export function custodyRecord(by:string,rootThreadId:string,closedAt:number,report:CustodyReport,close:CloseCustody,receipt:Receipt,verifiedCloseId?:string):CustodyRecord{
 return {version:1,id:custodyRecordId(rootThreadId,closedAt),by,rootThreadId,closedAt,subtree:report.subtree,checked:report.checked,hits:report.hits.map(h=>({ref:h.ref,kind:h.kind})),info:close.info,overrides:close.applied,receipt,...(verifiedCloseId?{verifiedCloseId}:{})};
}
/** What the coordinator pastes into its report to the owner. */
export const closeView=(close:CloseCustody,recordId:string)=>({receipt:close.lines,delivery:close.delivery,overrides:close.overrides,checked:close.checked,...(close.info.length?{info:close.info}:{}),recordId});
