import {readFileSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
export class MissingHealthEvidence extends Error {}
type Entry={file:string;line:number;time:number;level:number;message:string;context:string};
const relevant=(text:string)=>/\bplugin(?:s|[-_: @])|\bwprojects\b/i.test(text);
const levelOf=(value:unknown)=>typeof value==='number'?value:({trace:10,debug:20,info:30,warn:40,error:50,fatal:60,critical:60} as Record<string,number>)[String(value).toLowerCase()]??NaN;
/** Read the selected lab's actual rotating logs and crash files; never treats an empty source as health. */
export function readUpgradeHealth(data:string,start:number,end=Date.now()) {
 if(!Number.isFinite(start)||!Number.isFinite(end)||start>end)throw new MissingHealthEvidence('Invalid phase log window');
 const directory=join(data,'logs');let files:string[];
 try{files=readdirSync(directory).filter(n=>n.endsWith('.log')||/^process-.*-uncaughtException-.*\.json$/.test(n));}
 catch{throw new MissingHealthEvidence('Selected lab logs directory is unavailable');}
 const entries:Entry[]=[];let unreadable=false;
 for(const file of files.sort()) {
  const path=join(directory,file);const crash=file.endsWith('.json');
  let text:string,modified:number;
  try{text=readFileSync(path,'utf8');modified=statSync(path).mtimeMs;}catch{unreadable=true;continue;}
  const lines=crash?[text]:text.split('\n');
  for(const [index,line] of lines.entries()) {
   if(!line.trim())continue;
   let record:any;try{record=JSON.parse(line);}catch{
    if(modified>=start&&modified<=end&&relevant(line))unreadable=true;
    continue;
   }
   const rawTime=record.time??record.timestamp??record.at;
   const time=typeof rawTime==='number'?rawTime:Date.parse(rawTime??'');
   const at=Number.isFinite(time)?time:crash?modified:NaN;
   if(!Number.isFinite(at)){if(relevant(line))unreadable=true;continue;}
   if(at<start||at>end||!relevant(line))continue;
   const level=crash?60:levelOf(record.level);
   if(!Number.isFinite(level)){unreadable=true;continue;}
   const message=String(record.msg??record.message??record.error?.message??'Uncaught exception');
   // Retain evidence fields only, not arbitrary log payloads/credentials or network headers.
   entries.push({file,line:index+1,time:at,level,message,context:/\bwprojects\b/i.test(line)?'wprojects':'plugin'});
  }
 }
 // Stock bb 0.51 logs `[plugin:wprojects] loaded version X`; older runtimes logged `plugin wprojects@X loaded`.
 const loaded=entries.filter(e=>/\bplugin wprojects@\S+ loaded\b|\[plugin:wprojects\] loaded version \S+/.test(e.message));
 const errors=entries.filter(e=>e.level>=50);
 const status=errors.length?'fail':unreadable||!loaded.length?'missing':'pass';
 const detail=errors.length?`${errors.length} plugin-context error/fatal record(s) in phase window`:unreadable?'Plugin log evidence is unreadable or has no usable timestamp':!loaded.length?'No plugin wprojects@… loaded positive control in phase window':`${loaded.length} WProjects load observation(s); no plugin-context error/fatal records`;
 return {status:status as 'pass'|'fail'|'missing',detail,start,end,files,loaded,errors,entries};
}
