import type { Protocol } from './protocol';
import { authorityFence, type Fence, type ChainHop } from './authority-fence';
import { threadRow } from './thread-row';
import { transitionKey } from './coordinator';

export interface QuestionScopeContext {
  caller: {threadId:string;projectId:string};
  target: {threadId:string;projectId:string};
}
export interface QuestionScopeDecision {
  relationship:'self'|'ancestor'|'refuse';
  role:string|null;
  hostChain?:readonly ChainHop[];
  isCurrent():boolean;
}
export type QuestionScopePolicy=(context:QuestionScopeContext,accept:(decision:QuestionScopeDecision)=>void)=>Promise<void>;

export function questionScopePolicy(protocol:Pick<Protocol,'adapter'|'brain'|'write'>,verify:(target:string,fence:Fence)=>Promise<void>,live:()=>boolean):QuestionScopePolicy {
  const {adapter,brain}=protocol;
  return async ({caller,target},accept)=>{
    if(!live())throw Error('Question scope is unloading');
    const self=caller.threadId===target.threadId;
    const fallback=()=>{
      if(!self)throw Error('Only self question resolution is available outside a managed project');
      accept({relationship:'self',role:null,isCurrent:live});
    };
    if(caller.projectId!==target.projectId)throw Error('Question target belongs to another project');
    const project=caller.projectId;
    if(!brain.isEnabled(project))return fallback();
    const snapshot=authorityFence(adapter).snapshot(project);
    await brain.refresh(project);
    const coordinator=brain.cachedConfig(project)?.coordinatorThreadId;
    if(!coordinator)return fallback();
    const path:ChainHop[]=[],seen=new Set<string>();
    const roles=new Map<string,string|null>();
    let id:string|null=target.threadId;
    while(id){
      if(seen.has(id))throw Error('Question ancestry contains a cycle');
      seen.add(id);
      const row=await threadRow(adapter,id);
      if(!row||row.projectId!==project||row.archivedAt!=null)throw Error('Question ancestry is unavailable');
      path.push({id:row.id,projectId:row.projectId,parentThreadId:row.parentThreadId,archived:false});
      if(id===coordinator){roles.set(id,'coordinator');break;}
      const metadata=await adapter.getMetadata(id);
      if(!metadata.projectChild||metadata.coordinatorThreadId!==coordinator)return fallback();
      roles.set(id,metadata.role??null);
      id=row.parentThreadId;
    }
    if(!seen.has(coordinator))return fallback();
    if(!seen.has(caller.threadId))throw Error('Only own or current managed descendant questions may be resolved');
    const fence=snapshot(path.map(hop=>hop.id));
    await verify(target.threadId,fence);
    await protocol.write([`project:${project}`,...path.map(hop=>`thread:${hop.id}`)],async()=>{
      const current=()=>live()&&fence()&&brain.isEnabled(project)&&brain.cachedConfig(project)?.coordinatorThreadId===coordinator;
      if(!current()||await adapter.kvGet(transitionKey(project)))throw Error('Question authority changed before acceptance');
      accept({relationship:self?'self':'ancestor',role:roles.get(caller.threadId)??null,hostChain:path,isCurrent:current});
    },'question-resolution');
  };
}
