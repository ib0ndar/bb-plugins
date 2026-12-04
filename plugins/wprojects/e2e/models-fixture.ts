// Synthetic-lab owner operations only. Identity and the CLI endpoint are verified before every entry.
import assert from 'node:assert/strict';
import {writeFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {upgradeLab} from './upgrade-lab.ts';

export function modelsFixture() {
 const lab=upgradeLab();
 const rpc=(method:string,input:unknown={})=>{
  const file=join(lab.data,`models-input-${process.pid}.json`);
  writeFileSync(file,JSON.stringify(input));
  try {return lab.json(['plugin','rpc','call','models',method,'--input-file',file,'--json']);}
  finally {rmSync(file,{force:true});}
 };
 const edit=(op:unknown)=>{
  const result=rpc('edit',{revision:rpc('revision').revision,op});
  assert.equal(result.ok,true,JSON.stringify(result));return result;
 };
 const confirmed=(args:string[],method:string,input:unknown)=>{
  // No calling thread exists in this synthetic fixture. Prove the real CLI refuses safely,
  // then use the same client RPC as the page. Never answer an agent/owner interaction.
  try {lab.cli(args);assert.fail('Global CLI operation unexpectedly skipped native confirmation');}
  catch(error:any) {
   assert.equal(error.status,2,String(error));
   assert.match(String(error.stderr)+String(error.stdout),/native confirmation/);
  }
  const result=rpc(method,input);assert.equal(result.ok,true,JSON.stringify(result));return result;
 };
 const importCatalog=()=>{
  const plan=lab.json(['models','import','--dry-run','--json']);
  assert.match(plan.fingerprint,/^[a-f0-9]{64}$/);assert(Array.isArray(plan.scopes));assert(!plan.blocked,JSON.stringify(plan.blocked));
  assert(!plan.reimport?.conflicts?.length,'Synthetic re-import must have no unresolved conflicts');
  return confirmed(['models','import','--confirm',plan.fingerprint,'--json'],'importConfirm',{fingerprint:plan.fingerprint});
 };
 const release=()=>confirmed(['models','authority','--release','--json'],'releaseAuthority',{});
 const adopted=async()=>{
  const plugins=lab.json(['plugin','list','--json']).plugins;
  for(const id of ['models','wprojects'])assert(plugins.some((p:any)=>p.id===id&&p.status==='running'),`${id} not running`);
  const deadline=Date.now()+30_000;
  for(;;) {
   const catalog=rpc('catalog');
   // Authority survives restart; adoptedInLoad only records a fresh adopt RPC in this load.
   // Only the authenticated WProjects adopt path can establish authoritative mode.
   // This also runs before the ordinary fixture creates its first project.
   if(catalog.mode==='authoritative')break;
   assert(Date.now()<deadline,'WProjects did not adopt Models within 30 seconds');
   await new Promise(r=>setTimeout(r,500));
  }
  console.log('PASS setup: models and wprojects running; WProjects adopted models.v1');
 };
 return {...lab,rpc,edit,importCatalog,release,adopted};
}
if(process.argv[1]===import.meta.filename) {
 const f=modelsFixture();
 if(process.argv[2]==='import')f.importCatalog();
 else if(process.argv[2]==='template')f.edit({kind:'applyTemplate',template:'default'});
 else if(process.argv[2]==='adopted')await f.adopted();
 else throw Error('Expected import, template or adopted');
}
