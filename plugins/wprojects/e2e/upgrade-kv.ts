import assert from 'node:assert/strict';
import {upgradeLab} from './upgrade-lab.ts';
import {collectCursorObservation} from './upgrade-service-cursor.ts';
import {collectProviderRestart} from './upgrade-provider-restart.ts';
import {DatabaseSync} from 'node:sqlite';
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {closeSweepRows,compareThreadMetadata,comparePluginKv,type PluginKvRow,type ThreadMetaRow} from './upgrade-observations.ts';
export function dumpPluginKv(data:string):PluginKvRow[]{
 const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});
 db.exec('PRAGMA busy_timeout=5000');
 try{return db.prepare("SELECT key,value,updated_at FROM plugin_kv WHERE plugin_id='wprojects' ORDER BY key").all() as unknown as PluginKvRow[];}finally{db.close();}
}
export function dumpThreadMetadata(data:string):ThreadMetaRow[]{
 const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});
 db.exec('PRAGMA busy_timeout=5000');
 try{return db.prepare("SELECT thread_id,metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' ORDER BY thread_id").all() as unknown as ThreadMetaRow[];}finally{db.close();}
}
/** Returns the cursor rows a measured rule admitted (see comparePluginKv); also appended to `cursor-admitted.txt`. */
export function upgradeKv(data:string,out:string,phase:string):string[]{
 const lab=upgradeLab();assert.equal(lab.data,data,'Cursor evidence requires the verified isolated database');
 const db=new DatabaseSync(`${data}/bb.db`,{readOnly:true});
 db.exec('PRAGMA busy_timeout=5000; BEGIN');
 let rows:PluginKvRow[],meta:ThreadMetaRow[],cursors,providerRestart;
 try{
  rows=db.prepare("SELECT key,value,updated_at FROM plugin_kv WHERE plugin_id='wprojects' ORDER BY key").all() as unknown as PluginKvRow[];
  meta=db.prepare("SELECT thread_id,metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' ORDER BY thread_id").all() as unknown as ThreadMetaRow[];
  if(phase!=='before'){
   assert(['after-install','after'].includes(phase),'Unknown cursor observation phase');
   const start=Date.parse(readFileSync(`${out}/${phase}-start.txt`,'utf8').trim());
   const previous=JSON.parse(readFileSync(`${out}/kv-before-observed-at.json`,'utf8'));
   assert(Number.isSafeInteger(start)&&Number.isSafeInteger(previous)&&start>=previous&&start<=Date.now(),'Missing/stale cursor phase window');
   cursors=collectCursorObservation(db,rows,start,lab.project);
   providerRestart=collectProviderRestart(db,out,phase,Date.now());
  }
 }finally{db.close();}
 if(phase==='before')writeFileSync(`${out}/kv-before-observed-at.json`,JSON.stringify(Date.now()));
 else writeFileSync(`${out}/cursor-${phase}.json`,JSON.stringify(cursors,null,2));
 if(providerRestart)writeFileSync(`${out}/provider-restart-${phase}.json`,JSON.stringify(providerRestart,null,2));
 writeFileSync(`${out}/kv-${phase}.json`,JSON.stringify(rows,null,2));writeFileSync(`${out}/meta-${phase}.json`,JSON.stringify(meta,null,2));
 if(phase==='before'){comparePluginKv(rows,rows);compareThreadMetadata(meta,meta);return [];}
 const admitted=comparePluginKv(JSON.parse(readFileSync(`${out}/kv-before.json`,'utf8')),rows,undefined,cursors,providerRestart).map(line=>`${phase}: ${line}`);
 appendFileSync(`${out}/cursor-admitted.txt`,admitted.map(line=>line+'\n').join(''));
 closeSweepRows(rows);compareThreadMetadata(JSON.parse(readFileSync(`${out}/meta-before.json`,'utf8')),meta);
 return admitted;
}
