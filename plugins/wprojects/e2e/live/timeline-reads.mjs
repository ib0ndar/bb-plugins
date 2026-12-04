// Actual page requests only; APIRequestContext probes cannot satisfy UI proof.
export function observeTimelineReads(page,thread,{now=()=>performance.now()}={}){
 const starts=new WeakMap(),reads=[],errors=[];
 const request=req=>{
  if(req.method()==='GET'&&new URL(req.url()).pathname===`/api/v1/threads/${thread}/timeline`)starts.set(req,now());
 };
 const response=async res=>{
  const req=res.request(),startedAt=starts.get(req);if(startedAt===undefined||!res.ok())return;
  try{
   const packet=await res.json();let kind;
   if(typeof packet.tag==='string'&&packet.tag&&Number.isInteger(packet.maxSeq)&&packet.maxSeq>=0){
    if(Array.isArray(packet.rows)&&packet.delta===undefined)kind='full';
    else if(packet.delta&&typeof packet.delta.afterTag==='string'&&packet.delta.afterTag&&Array.isArray(packet.delta.upsertRows)&&packet.delta.fields&&typeof packet.delta.fields==='object'&&!Array.isArray(packet.delta.fields))kind='delta';
   }
   if(!kind)throw Error('Invalid UI timeline packet');
   reads.push({kind,startedAt,receivedAt:now(),url:req.url(),method:req.method(),status:res.status(),packet});
  }catch(error){errors.push(String(error));}
 };
 page.on('request',request);page.on('response',response);
 return {reads,errors,mark:now,after:completedAt=>reads.find(r=>r.startedAt>completedAt),stop(){page.off('request',request);page.off('response',response);}};
}
