import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {LiveLab,hash} from './harness.mjs';
const [bindingFile,out]=process.argv.slice(2);assert(bindingFile&&out,'Usage: run.mjs package-binding.json <fresh output>');
const binding=JSON.parse(readFileSync(bindingFile));assert.equal(hash(readFileSync(binding.runtime)),binding.runtimeSha256);assert.equal(hash(readFileSync(binding.manifest)),binding.manifestSha256);
const lab=new LiveLab({out,modules:join(binding.prefix,'node_modules'),allowedProviders:['pending-proof-scripted']});
Object.assign(lab.env,binding.envForFutureLabOnly);
await lab.run(async lab=>{
 await lab.command('fixture',['node','--experimental-strip-types',resolve(import.meta.dirname,'setup.mjs'),join(lab.out,'fixture-env.json')],180000);
 Object.assign(lab.env,JSON.parse(readFileSync(join(lab.out,'fixture-env.json'))));
 await lab.command('compile-fixture',['node','--experimental-strip-types',resolve(import.meta.dirname,'intake/pending-send-fixture-check.mjs'),join(lab.out,'preflight')],120000);
 await lab.installFixture();lab.env.WPROJECTS_LIVE_INSTALL_RECEIPT=join(lab.out,'install-completion.json');
 await lab.command('scenario',['node','--experimental-strip-types',resolve(import.meta.dirname,'scenario-entry.mjs'),join(lab.out,'scenario')],900000);
});
