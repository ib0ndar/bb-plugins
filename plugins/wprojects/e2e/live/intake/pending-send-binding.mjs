// Local proof input, not a runtime compatibility descriptor or trust signature.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
export const finalFreeze=JSON.parse(readFileSync(new URL('./pending-send-final-freeze.json',import.meta.url),'utf8'));
export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function assertSourceBinding({sha,tree,files},freeze=finalFreeze){
 assert.equal(sha,freeze.finalSourceSha,'Wrong FINAL source SHA');assert.equal(tree,freeze.finalTree,'Wrong FINAL source tree');
 assert(Object.keys(freeze.sourceHashes).length,'Missing FINAL source hashes');
 for(const [file,expected]of Object.entries(freeze.sourceHashes)){assert.match(expected,/^[a-f0-9]{64}$/);assert.equal(files[file],expected,'Wrong FINAL source bytes: '+file);}
 return {sha,tree,files};
}
export function verifySource(checkout,expectedSource){
 assert(checkout,'Explicit own FINAL core checkout required');assert.equal(expectedSource,finalFreeze.finalSourceSha,'Caller supplied stale source');
 const git=args=>execFileSync('git',['-C',checkout,...args],{encoding:'utf8',timeout:10000}).trim();
 const files=Object.fromEntries(Object.keys(finalFreeze.sourceHashes).map(file=>[file,hash(readFileSync(join(checkout,file)))]));
 return assertSourceBinding({sha:git(['rev-parse','HEAD']),tree:git(['rev-parse','HEAD^{tree}']),files});
}
export function assertPackageBinding(manifest,runtimeBytes,labRuntimeHash,freeze=finalFreeze){
 assert.equal(manifest?.fork_sha,freeze.finalSourceSha,'Package manifest is not FINAL source');
 assert.match(manifest.bb_app_js_sha256??'',/^[a-f0-9]{64}$/,'Package runtime hash missing');
 assert.match(labRuntimeHash??'',/^[a-f0-9]{64}$/,'Actual lab runtime hash missing');
 const actual=hash(runtimeBytes);assert.equal(actual,manifest.bb_app_js_sha256,'Wrong packaged runtime bytes');assert.equal(actual,labRuntimeHash,'Lab runtime differs from package');
 return {source:manifest.fork_sha,runtimeHash:actual};
}
export function assertFrontendBytes(packaged,served){assert(packaged.length&&served.length,'Frontend bytes missing');assert.equal(hash(served),hash(packaged),'Served frontend differs from package');return hash(served);}
