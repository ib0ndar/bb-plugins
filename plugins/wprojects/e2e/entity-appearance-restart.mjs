import {upgradeLab} from './upgrade-lab.ts';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const lab=upgradeLab();const [phase,file]=process.argv.slice(2);const id=lab.project(process.env.WPROJECTS_STATES_PROJECT);
const response=await fetch(`${process.env.BB_SERVER_URL}/api/v1/plugins/wprojects/rpc/appearanceRead`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({entities:[{kind:'project',id}]})});
const record=(await response.json()).result.records[`project:${id}`];assert(record);const fingerprint=createHash('sha256').update(JSON.stringify(record)).digest('hex');
if(phase==='before')writeFileSync(file,JSON.stringify({id,fingerprint}));else assert.equal(fingerprint,JSON.parse(readFileSync(file)).fingerprint);
console.log(`PASS appearance ${phase} restart`);
