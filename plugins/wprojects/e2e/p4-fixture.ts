// Controller-owned fixture helpers. No lab startup or side effects on import.
import {requireLabEndpoints,requiredProject} from './safety.ts';
import assert from 'node:assert/strict';
import type {upgradeLab} from './upgrade-lab.ts';
export const P4_FIXTURE_ID='p4-safe-archive-v1';
export interface P4FixtureIdentity {fixture:string;projectId:string;environmentId:string;pluginSha:string;coreSha:string;harnessSha:string;runtimeSha256:string}
/** Read real native bindings before resolution/audit/queued fixture bytes freeze. */
export function provisionP4Environments(lab:Pick<ReturnType<typeof upgradeLab>,'cli'|'json'>,projectId:string,threadIds:readonly string[],model:string){
 return threadIds.map(threadId=>{
  lab.cli(['thread','tell',threadId,'Synthetic P4 upgrade fixture warmup. Reply P4_FIXTURE_READY only. No tools, edits, spawning or messaging.','--model',model],projectId);
  lab.cli(['thread','wait',threadId,'--status','idle','--timeout','120s'],projectId);
  const row=lab.json(['thread','show',threadId,'--json'],projectId).thread;
  assert.equal(row.status,'idle','P4 fixture warmup must finish before custody freezes');
  const environmentId:unknown=row.environmentId;
  assert(typeof environmentId==='string'&&/^env_[a-zA-Z0-9]+$/.test(environmentId),'Explicit P4 fixture environments required');
  return {threadId,environmentId};
 });
}
/** The controller must supply live readback, not build metadata used as approval. */
export function requireP4Fixture(env:Parameters<typeof requireLabEndpoints>[0],expected:P4FixtureIdentity,observed:P4FixtureIdentity):void{
 requireLabEndpoints(env);
 requiredProject(expected.projectId);
 if(expected.fixture!==P4_FIXTURE_ID||!expected.environmentId||!/^env_[a-zA-Z0-9]+$/.test(expected.environmentId))throw Error('Explicit synthetic P4 fixture/environment required');
 for(const key of ['pluginSha','coreSha','harnessSha'] as const)if(!/^[a-f0-9]{40}$/.test(expected[key]))throw Error(`Exact ${key} required`);
 if(!/^[a-f0-9]{64}$/.test(expected.runtimeSha256))throw Error('Exact runtime digest required');
 for(const key of Object.keys(expected) as (keyof P4FixtureIdentity)[])if(expected[key]!==observed[key])throw Error(`P4 fixture readback mismatch: ${key}`);
}

// Exact planned effect assertions for native race injection. This is a controller
// fixture contract, not evidence these effects or a native operation already exist.
export const P4_NATIVE_RACES=[
 {at:'before-archive',change:'new-hidden-source-dependent',expected:'no-archive-stop-or-ownership-effect'},
 {at:'before-archive',change:'owner-input-reopen-or-queue',expected:'cancelled-no-archive'},
 {at:'before-preserve',change:'conflicting-tag-or-moving-head-main',expected:'retained-ref-never-overwritten'},
 {at:'before-removal',change:'dirty-untracked-ignored-or-submodule',expected:'retained-bytes-no-force-fallback'},
 {at:'before-removal',change:'environment-generation-path-or-user',expected:'retained-bytes-no-force-fallback'},
 {at:'after-archive',change:'lost-response-or-restart',expected:'unknown-until-native-readback-no-repeat-effect'},
 {at:'after-archive',change:'retirement-failure',expected:'archived-with-retained-workspace'},
 {at:'pending-retirement',change:'downgrade-reopen',expected:'cancelled-with-history-queue-kv-and-debt-intact'},
] as const;
