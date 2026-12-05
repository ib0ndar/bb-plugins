import type {ServerAdapter} from '../types';

/** Partition the complete project graph, including archived intermediate rows.
 * A coordinator's immediate children start independent board families. */
export function gateFamilies(projectId:string,coordinator:string|null,graph:Awaited<ReturnType<ServerAdapter['threadGraph']>>){
  const rows=graph.filter(row=>row.projectId===projectId);
  const ids=new Set(rows.map(row=>row.id));
  const children=new Map<string,string[]>();
  for(const row of rows){
    if(!row.parentThreadId)continue;
    const siblings=children.get(row.parentThreadId)??[];
    siblings.push(row.id);
    children.set(row.parentThreadId,siblings);
  }
  const families=new Map<string,string[]>(),managed=new Set<string>();
  for(const row of rows){
    if(row.id===coordinator)continue;
    const direct=!!coordinator && row.parentThreadId===coordinator;
    if(!direct && row.parentThreadId && ids.has(row.parentThreadId))continue;
    const members=new Set([row.id]);
    for(const id of members){
      if(direct)managed.add(id);
      for(const child of children.get(id)??[])if(child!==coordinator)members.add(child);
    }
    families.set(row.id,[...members]);
  }
  return {families,managed};
}
