// Isolated fixture: a real plugin mention resolver awaited by production send.
import {defineRpcContract,type BbPluginApi} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import {realpathSync,writeFileSync,existsSync,watch} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {PROVIDER,MODEL} from './bridge';
const contract=defineRpcContract({arm:{input:z.object({directory:z.string(),token:z.string().regex(/^[a-z0-9-]+$/),failAfterRelease:z.boolean().optional()}),output:z.object({armed:z.boolean()})}});
export default function plugin(bb:BbPluginApi){
 bb.providers.register({id:PROVIDER,displayName:'Pending proof synthetic lab',icon:'TestTube',composerActions:[],maintenance:{health:true,usage:false,installation:false},capabilities:{supportsServiceTier:false,supportsNativeUserQuestion:false,fork:'none',supportsManualCompaction:false,supportsThreadArchive:false,supportsThreadRename:false,permissionModes:['full'],reasoningLevels:['low']},models:{fallback:[MODEL]}});
 let arm:{directory:string;token:string;failAfterRelease?:boolean}|undefined;
 bb.rpc.register(contract,{arm(input){
   const directory=realpathSync(input.directory);
   const data=realpathSync(process.env.BB_DATA_DIR??'');
   if(basename(data)!=='data'||!/^thr_[a-zA-Z0-9]+$/.test(basename(dirname(data)))||directory!==join(data,'pending-proof-control'))throw Error('Own isolated fixture only');
   if(arm)throw Error('Resolver already armed');arm={directory,token:input.token,failAfterRelease:input.failAfterRelease};return {armed:true};
 }});
 bb.ui.registerMentionProvider({id:'barrier',label:'Pending proof',search:()=>[{id:'prepare',title:'Pending proof barrier'}],async resolve(id){
   if(id!=='prepare'||!arm)throw Error('Unarmed preparation resolver');
   const current=arm;arm=undefined;
   const entered=join(current.directory,current.token+'.entered'),release=join(current.directory,current.token+'.release');
   writeFileSync(entered,JSON.stringify({pid:process.pid,at:Date.now(),phase:'production-mention-resolver'}));
   await new Promise<void>((done,fail)=>{
     const finish=()=>{if(!existsSync(release))return;clearTimeout(timer);watcher.close();done();};
     const watcher=watch(current.directory,finish);
     const timer=setTimeout(()=>{watcher.close();fail(Error('Preparation barrier timed out'));},30000);
     finish();
   });
   writeFileSync(join(current.directory,current.token+'.settled'),JSON.stringify({at:Date.now()}));
   if(current.failAfterRelease)throw Error('Synthetic sealed mention failure; custody must remain unresolved');
   return {context:'Synthetic preparation barrier released; no owner-visible content.'};
 }});
}
