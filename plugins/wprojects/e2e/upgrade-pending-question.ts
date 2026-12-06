import assert from 'node:assert/strict';
import {cp,mkdir,readFile,symlink,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROVIDER,scriptPrompt} from './scripted-provider/bridge.ts';
import {labJson} from './question-consumer-density.ts';
import {requireFixtureProject,requireLabEndpoints} from './safety.ts';

/** A real host-owned pint; never synthesize a pending row or replace it by qst. */
export async function upgradePendingQuestion(p:{data:string;project:string;coordinator:string;cli:(args:string[])=>unknown;json:(args:string[])=>any}) {
  requireLabEndpoints(process.env);
  requireFixtureProject(p.json(['project','show',p.project,'--json']),p.project,p.data);
  const root=dirname(dirname(fileURLToPath(import.meta.url)));
  const fixture=join(p.data,'upgrade-pending-provider');
  await mkdir(fixture);
  await cp(join(root,'e2e/scripted-provider'),join(fixture,'e2e/scripted-provider'),{recursive:true});
  await symlink(join(root,'node_modules'),join(fixture,'node_modules'),'dir');
  const pkg=JSON.parse(await readFile(join(root,'e2e/scripted-provider/package.json'),'utf8'));
  pkg.bb.server='./e2e/scripted-provider/upgrade-server.ts';pkg.bb.host='./e2e/scripted-provider/host.ts';
  await writeFile(join(fixture,'package.json'),JSON.stringify(pkg,null,2));
  p.cli(['plugin','install',fixture,'--yes']);
  const environmentId=p.json(['thread','show',p.coordinator,'--json']).thread.environmentId;
  assert(environmentId,'Fixture coordinator must already own a native environment');
  const thread=await labJson('/threads',{projectId:p.project,origin:'plugin',originPluginId:'wprojects',providerId:PROVIDER,
    model:'scripted',reasoningLevel:'low',permissionMode:'full',environment:{type:'reuse',environmentId},
    // Stock bb refuses an empty first input (HTTP 400), so the script is the child's first, plugin-origin request.
    input:[{type:'text',text:scriptPrompt({kind:'provider-question',prompt:'Choose synthetic fixture colour?'}),mentions:[]}],
    title:'Upgrade waiting input',parentThreadId:p.coordinator,parentNotifications:'off',
    pluginMetadata:{projectChild:true,coordinatorThreadId:p.coordinator,role:'echo'}});
  assert.equal(thread.projectId,p.project);assert.match(thread.id,/^thr_/);
  return thread.id as string;
}
