import {upgradeLab} from './upgrade-lab.ts';
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const lab=upgradeLab();const [fixtureFile,out]=process.argv.slice(2);const {thread,project}=JSON.parse(readFileSync(fixtureFile));lab.project(project);
async function read(id){const result=await fetch(`${process.env.BB_SERVER_URL}/api/v1/plugins/wprojects/rpc/appearanceRead`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({entities:[{kind:'thread',id}]})});return (await result.json()).result.records[`thread:${id}`];}
const before=await read(thread);
const section=lab.json(['thread','section','create',`Appearance move fixture ${Date.now()}`,'--json']).id;assert(section);lab.cli(['thread','update',thread,'--section',section]);assert.deepEqual(await read(thread),before);lab.cli(['thread','update',thread,'--clear-section']);lab.cli(['thread','section','delete',section,'--yes']);
lab.cli(['thread','archive',thread]);assert.deepEqual(await read(thread),before);lab.cli(['thread','unarchive',thread]);assert.deepEqual(await read(thread),before);
writeFileSync(out,JSON.stringify({thread,checked:['native section move retains appearance','archive/unarchive retains appearance'],missing:['native fork']},null,2));
const forkProject=lab.project(process.env.WPROJECTS_E2E_PROJECT);const source=lab.json(['wprojects','state',forkProject,'--json']).config.coordinatorThreadId;const value=await read(source);
const response=await fetch(`${process.env.BB_SERVER_URL}/api/v1/plugins/wprojects/rpc/appearanceSave`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({entity:{kind:'thread',id:source},baseVersion:value.revision,value:{visual:{kind:'emoji',emoji:'🌈'}}})});assert((await response.json()).ok);
const fork=lab.json(['thread','fork',source,'--environment',`${lab.data}/repo-e`,'--title','Idle appearance fork','--json']).id;assert(fork&&fork!==thread);assert.equal((await read(fork)).visual.kind,'default');
writeFileSync(out,JSON.stringify({thread,fork,checked:['native section move retains appearance','archive/unarchive retains appearance','native fork defaults'],inferred:['cross-project move retains appearance because record key is stable native thread id; no project-move API in the inspected SDK/CLI']},null,2));console.log('PASS archive/unarchive and native fork');
