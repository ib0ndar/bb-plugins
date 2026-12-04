import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { requireLabEndpoints, requireFixtureProject, requiredProject, labCommandEnv } from './safety.ts';

/** Compare lifecycle identity before every acceptance process, before any mutation. */
export function upgradeLab() {
  const env = process.env;
  requireLabEndpoints(env);
  const lifecycle = {...env}; delete lifecycle.BB_CLI; delete lifecycle.WPROJECTS_LAB_BB;
  lifecycle.BB_THREAD_ID=env.WPROJECTS_LAB_THREAD;
  let selected:string;
  try {
    selected=execFileSync(resolve(import.meta.dirname,'../../../scripts/lab.sh'), ['env'], {env:lifecycle,encoding:'utf8',timeout:180000});
  } catch(error) {
    const failure=error as Error&{stderr?:string|Buffer};
    throw Error(`Lab identity verification failed: ${failure.message} ${failure.stderr ?? ''}`,{cause:error});
  }
  const identity=Object.fromEntries(selected.trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
  for(const key of ['BB_SERVER_URL','BB_HOST_DAEMON_PORT','WPROJECTS_LAB_THREAD','WPROJECTS_LAB_ROOT','WPROJECTS_LAB_DATA','WPROJECTS_LAB_UNIT']) {
    if(identity[key]!==env[key]) throw Error(`Lab identity mismatch: ${key}`);
  }
  const data=realpathSync(env.WPROJECTS_LAB_DATA!);
  if(data!==env.WPROJECTS_LAB_DATA) throw Error('Lab data cannot be a symlink');
  const cli=(args:string[],project?:string,caller?:string):string=>execFileSync(env.WPROJECTS_LAB_CLI!,args,{encoding:'utf8',timeout:180000,env:labCommandEnv(env,project??'',caller),maxBuffer:4*1024*1024});
  if(!cli(['status']).split('\n').includes(`Data dir: ${data}`)) throw Error('Wrong lab data');
  const json=(args:string[],project?:string,caller?:string):any=>JSON.parse(cli(args,project,caller));
  const project=(id:string)=>{requiredProject(id);requireFixtureProject(json(['project','show',id,'--json']),id,data);return id;};
  return {data,cli,json,project};
}
