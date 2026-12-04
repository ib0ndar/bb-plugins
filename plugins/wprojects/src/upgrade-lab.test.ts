import { afterEach, describe, expect, it, vi } from 'vitest';
import { upgradeLab } from '../e2e/upgrade-lab';
import { execFileSync } from 'node:child_process';
vi.mock('node:child_process',()=>({execFileSync:vi.fn()}));
vi.mock('node:fs',()=>({realpathSync:(p:string)=>p}));
const env={BB_SERVER_URL:'http://127.0.0.1:38940',BB_HOST_DAEMON_PORT:'38941',WPROJECTS_LAB_THREAD:'thr_fixture',WPROJECTS_LAB_ROOT:'/tmp/labs/thr_fixture',WPROJECTS_LAB_DATA:'/tmp/labs/thr_fixture/data',WPROJECTS_LAB_UNIT:'bb-lab-thr_fixture.service',WPROJECTS_LAB_CLI:'/tmp/labs/thr_fixture/data/bin/bbl'};
function setup(){for(const [k,v] of Object.entries(env))vi.stubEnv(k,v);vi.mocked(execFileSync).mockImplementation(((file:string,args:string[])=>args[0]==='env'?Object.entries(env).filter(([k])=>k!=='WPROJECTS_LAB_CLI').map(([k,v])=>`${k}=${v}`).join('\n'):args[0]==='status'?`Data dir: ${env.WPROJECTS_LAB_DATA}`:JSON.stringify({id:'proj_fixture',sources:[{type:'local_path',path:'/outside'}]})) as any);}
afterEach(()=>{vi.unstubAllEnvs();vi.resetAllMocks();});
describe('upgrade lab custody',()=>{
 it.each(['38900','38910'])('refuses protected endpoint %s before CLI',port=>{setup();vi.stubEnv('BB_SERVER_URL',`http://127.0.0.1:${port}`);expect(()=>upgradeLab()).toThrow('isolated');expect(execFileSync).not.toHaveBeenCalled();});
 it('refuses wrong lifecycle identity',()=>{setup();vi.stubEnv('WPROJECTS_LAB_THREAD','thr_other');expect(()=>upgradeLab()).toThrow();});
 it('refuses wrong CLI data directory',()=>{setup();vi.mocked(execFileSync).mockReturnValueOnce(Object.entries(env).filter(([k])=>k!=='WPROJECTS_LAB_CLI').map(([k,v])=>`${k}=${v}`).join('\n')).mockReturnValueOnce('Data dir: /foreign');expect(()=>upgradeLab()).toThrow('Wrong lab data');});
 it('retains lifecycle timeout diagnostics before any CLI call',()=>{
  setup();vi.mocked(execFileSync).mockImplementationOnce(()=>{throw Object.assign(new Error('command failed'),{stderr:'lab: systemctl read timed out: property=ProtectSystem'});});
  expect(()=>upgradeLab()).toThrow('systemctl read timed out: property=ProtectSystem');expect(execFileSync).toHaveBeenCalledTimes(1);
 });
 it('refuses a foreign fixture project',()=>{setup();const lab=upgradeLab();expect(()=>lab.project('proj_fixture')).toThrow('does not belong');});
 it('refuses a missing prerequisite identity',()=>{setup();vi.stubEnv('WPROJECTS_LAB_CLI',undefined);expect(()=>upgradeLab()).toThrow();});
});
