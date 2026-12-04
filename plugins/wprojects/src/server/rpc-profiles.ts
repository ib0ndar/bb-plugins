import { RpcRefusal } from './rpc-refusal';
import type { RpcHandlers, ServerCtx } from './server-context';
export function profileRpc({brain,protocol}:ServerCtx):Pick<RpcHandlers,'profileRead'|'profileSummary'>{
 const read=async(projectId:string,fresh=false)=>{
  if(!brain.isEnabled(projectId))throw new RpcRefusal('forbidden','WProjects is off for this project');
  return protocol.models.read(await brain.read(projectId,false),fresh?'all':undefined);
 };
 return {
 profileRead:({projectId,fresh})=>protocol.observe(()=>read(projectId,fresh)),
 profileSummary:({projectId})=>protocol.observe(async()=>{const view=await read(projectId);return {implicit:view.implicit,default:view.default,errors:view.schemaErrors??[],rows:view.profiles.map(p=>({id:p.id,name:p.name,model:p.model,effort:p.effort?.default??'Provider default',use:p.recommendedUse,enabled:p.enabled,autoFallback:p.autoFallback,explicitOnly:p.explicitOnly,reason:view.excluded.find(e=>e.id===p.id)?.reason}))};})
 };
}
