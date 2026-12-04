/** Cleanup must run even when the host logger is unavailable. Diagnostics never
 * replace the cleanup's return value or rejection. All disposal phases share this format. */
export async function disposalPhase<T>(log:(line:string)=>void,name:string,run:()=>Promise<T>):Promise<T>{
 const started=performance.now();
 const emit=(phase:'start'|'end',status:'running'|'ok'|'error')=>{
  try{log('wprojects-dispose '+JSON.stringify({name,phase,at:Date.now(),ms:performance.now()-started,status}));}
  catch{/* Logging must not affect cleanup. */}
 };
 emit('start','running');
 try{const value=await run();emit('end','ok');return value;}
 catch(error){emit('end','error');throw error;}
}
