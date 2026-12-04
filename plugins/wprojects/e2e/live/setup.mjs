import assert from 'node:assert/strict';
import {writeFileSync,readFileSync,existsSync,readdirSync,symlinkSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setupFixture,ownedDirectory,hash} from './harness.mjs';
const env=setupFixture(process.env,process.env.WPROJECTS_LAB_BB_MODULES);
const source=resolve(import.meta.dirname,'intake/fixtures/pending-proof');
const target=ownedDirectory(env.WPROJECTS_LAB_DATA,join(env.WPROJECTS_LAB_DATA,'live-fixture'));
for(const name of readdirSync(source)){
 if(!/\.(ts|tsx|json|cjs)$/.test(name))continue;
 const dest=join(target,name),bytes=readFileSync(join(source,name));
 if(existsSync(dest))assert.equal(hash(readFileSync(dest)),hash(bytes),'Retained fixture differs');
 else writeFileSync(dest,bytes,{flag:'wx'});
}
const modules=resolve(import.meta.dirname,'../../node_modules'),link=join(target,'node_modules');
if(existsSync(link))assert.equal(realpathSync(link),realpathSync(modules));else symlinkSync(modules,link,'dir');
writeFileSync(process.argv[2],JSON.stringify({...env,WPROJECTS_LIVE_FIXTURE:target},null,2));
