export interface AgentActivity { turnStartedAt?: number; activity?: string }
export interface ActivityEvent { type: string; createdAt: number; data: unknown }
/** Descending event page: use only labels; never serialize tool arguments into the panel. */
export function activityFromEvents(events: readonly ActivityEvent[]): AgentActivity {
  const start=events.find(e=>e.type==='turn/started');
  const latest=events.find(e=>(e.type==='item/started'||e.type==='turn/plan/updated') && (!start || e.createdAt >= start.createdAt));
  const data=latest?.data as {item?:{type?:string};} | undefined;
  const labels:Record<string,string>={commandExecution:'Running command',fileChange:'Editing files',mcpToolCall:'Using tool',dynamicToolCall:'Using tool',webSearch:'Searching',reasoning:'Thinking',agentMessage:'Writing answer'};
  const label=latest?.type==='turn/plan/updated'?'Updating plan':data?.item?.type?labels[data.item.type]??'Working':undefined;
  return {...(start?{turnStartedAt:start.createdAt}:{}),...(label?{activity:label}: {})};
}
/** Shared cache and in-flight coalescing bound even concurrent panels to one event read / id / 15s. */
export function createActivityReader(read:(id:string)=>Promise<AgentActivity>,now=Date.now){
  const cache=new Map<string,{at:number;value:AgentActivity}>();
  const pending=new Map<string,Promise<AgentActivity>>();
  return async(ids:readonly string[])=>{
    const entries=await Promise.all([...new Set(ids)].slice(0,40).map(async id=>{
      try{
        let value=cache.get(id);
        if(!value||now()-value.at>=15000){
          let probe=pending.get(id);
          if(!probe){probe=read(id).then(result=>{cache.set(id,{at:now(),value:result});return result;}).finally(()=>pending.delete(id));pending.set(id,probe);}
          return [id,await probe] as const;
        }
        return [id,value.value] as const;
      }catch{return null;}
    }));
    return Object.fromEntries(entries.filter((e): e is readonly [string,AgentActivity]=>e!==null));
  };
}
