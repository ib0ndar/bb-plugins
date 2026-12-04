// Isolated lab only: tap the exact production adapter at its host boundary.
// Store event names/counts only; never prompt, event body or interaction content.
import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {createServerAdapter} from '../../src/bb-adapter-server';
import {PROVIDER,MODEL} from '../scripted-provider/bridge';
export default function plugin(bb:BbPluginApi){
 let project='',suppress=false;
 const host:string[]=[],outputs:string[]=[],dirty:unknown[]=[],registered=new Set<string>();
 const names=new Set(['thread.created','thread.active','thread.idle','thread.failed','thread.archived','thread.unarchived','thread.deleted','experimental_thread.parentChanged','message.queued','message.dispatched','message.cancelled','interaction.pending']);
 const events=new Proxy(bb.events,{get(target,key){
  if(key!=='on')return Reflect.get(target,key);
  return (name:any,handler:any)=>{
   const first=names.has(name)&&!registered.has(name);registered.add(name);
   return bb.events.on(name,(payload:any)=>{if(first)host.push(name);return handler(payload);});
  };
 }});
 const sdk=new Proxy(bb.sdk,{get(target,key){
  if(key!=='subscribe')return Reflect.get(target,key);
  return (args:any)=>bb.sdk.subscribe({...args,callback:(event:any)=>{
   if(args.event==='thread:changed')for(const kind of event.changes??[]){
    if(!['interactions-changed','title-changed','environment-changed','queue-changed'].includes(kind))continue;
    host.push('thread:changed/'+kind);
    if(suppress&&kind==='title-changed')return;
   }
   args.callback(event);
  }});
 }});
 const realtime=new Proxy(bb.realtime,{get(target,key){return key==='publish'?(channel:any,payload:any)=>{
  if(channel==='state')outputs.push(payload?.projectId??'');return bb.realtime.publish(channel,payload);
 }:Reflect.get(target,key);}});
 const log=new Proxy(bb.log,{get(target,key){return key==='info'?(line:string)=>{
  if(line.startsWith('wprojects-state-dirty '))dirty.push(JSON.parse(line.slice('wprojects-state-dirty '.length)));
  bb.log.info(line);
 }:Reflect.get(target,key);}});
 createServerAdapter(new Proxy(bb,{get(target,key){return ({events,sdk,realtime,log} as any)[key]??Reflect.get(target,key);}}),id=>id===project,()=>project?[project]:[]);
 bb.cli.register({name:'state-signals',summary:'Isolated SDK delivery probe',async run(argv){
  if(argv[0]==='scope')project=argv[1]??'';
  if(argv[0]==='suppress')suppress=argv[1]==='yes';
  return {exitCode:0,stdout:JSON.stringify({host,outputs,dirty})};
 }});
 bb.providers.register({id:PROVIDER,displayName:'State signals scripted lab',icon:'TestTube',composerActions:[],
  maintenance:{health:true,usage:false,installation:false},
  capabilities:{supportsServiceTier:false,supportsNativeUserQuestion:false,fork:'none',supportsManualCompaction:false,supportsThreadArchive:false,supportsThreadRename:false,permissionModes:['full'],reasoningLevels:['low']},models:{fallback:[MODEL]}});
}
