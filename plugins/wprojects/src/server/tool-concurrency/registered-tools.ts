import {registerTools} from '../tools';
import {withToolDeadline,type ToolTiming} from '../tool-deadline';
import type {Protocol} from '../protocol';
import type {ToolContext,ToolName} from '../../types';

/** Shared faithful wrapper for the ordinary tools used by concurrency scenarios.
 * SDK promotion dialogs/posts require their own runtime fixture, not this driver. */
export function registeredToolDriver(protocol:Protocol) {
 const executes=new Map<ToolName,(args:unknown,ctx:ToolContext)=>Promise<unknown>>();
 registerTools({registerTool:def=>{executes.set(def.name,def.execute);}} as Parameters<typeof registerTools>[0],{} as Parameters<typeof registerTools>[1],protocol);
 return {invoke:async(name:ToolName,args:unknown,ctx:ToolContext,observe?:(timing:ToolTiming)=>void):Promise<unknown>=>{
  const raw=await withToolDeadline(name,ctx,scoped=>executes.get(name)!(args,scoped),undefined,observe);
  return typeof raw==='string'?JSON.parse(raw):raw;
 }};
}
