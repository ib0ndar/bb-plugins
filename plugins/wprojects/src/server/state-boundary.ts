import {AsyncLocalStorage} from 'node:async_hooks';

type Kind='rate-cap'|'retry-grace'|'wake'|'background-quiet';
type Boundary={kind:Kind;subject:string;at:number;evaluatedAt:number};
const scope=new AsyncLocalStorage<{active:boolean;next?:Boundary}>();
/** Contributed by the existing fact reads, independently of listing/observation scopes. */
export function collectStateBoundary(kind:Kind,subject:string,at:number,evaluatedAt:number){
 const collector=scope.getStore();
 if(!collector?.active||!Number.isFinite(at)||!Number.isFinite(evaluatedAt)||at<=evaluatedAt)return;
 const next=collector.next;
 if(!next||at<next.at||at===next.at&&(kind<next.kind||kind===next.kind&&subject<next.subject))collector.next={kind,subject,at,evaluatedAt};
}
/** Maintenance started by a read must not contribute unrelated display boundaries. */
export const withoutStateBoundaries=<T,>(job:()=>T):T=>scope.exit(job);
export async function stateBoundaries<T extends object>(read:()=>Promise<T>):Promise<T&{nextChangeInMs?:number;nextChangeKey?:string}>{
 const collector:{active:boolean;next?:Boundary}={active:true};
 return scope.run(collector,async()=>{
  try{
   const value=await read(),next=collector.next;
   return next?{...value,nextChangeInMs:next.at-next.evaluatedAt,nextChangeKey:JSON.stringify([next.kind,next.subject,next.at])}:value;
  }finally{collector.active=false;}
 });
}
