import {afterEach,describe,expect,it} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {readUpgradeHealth} from '../e2e/upgrade-health';
const roots:string[]=[];const start=1000,end=2000;
function fixture(records:object[]=[]){const root=mkdtempSync(join(tmpdir(),'upgrade-health-'));roots.push(root);mkdirSync(join(root,'logs'));writeFileSync(join(root,'logs/server.1.log'),records.map(r=>JSON.stringify(r)).join('\n'));return root;}
const load={time:1100,level:30,msg:'plugin wprojects@0.1.0 loaded'};
afterEach(()=>{for(const r of roots.splice(0))rmSync(r,{recursive:true,force:true});});
describe('real lab health evidence',()=>{
 it('requires a positive WProjects load in the phase window',()=>{expect(readUpgradeHealth(fixture(),start,end).status).toBe('missing');expect(readUpgradeHealth(fixture([{...load,time:999}]),start,end).status).toBe('missing');expect(readUpgradeHealth(fixture([{...load,msg:'plugin other@1 loaded'}]),start,end).status).toBe('missing');});
 it('accepts the stock 0.51 load line and still rejects another plugin',()=>{expect(readUpgradeHealth(fixture([{...load,msg:'[plugin:wprojects] loaded version 0.1.0'}]),start,end).status).toBe('pass');expect(readUpgradeHealth(fixture([{...load,msg:'[plugin:workflows] loaded version 0.1.0'}]),start,end).status).toBe('missing');});
 it('retains a real positive observation',()=>{const r=readUpgradeHealth(fixture([load]),start,end);expect(r.status).toBe('pass');expect(r.loaded[0]).toMatchObject({file:'server.1.log',line:1});});
 it('catches error and fatal plugin records across rotated daemon logs',()=>{const root=fixture([load]);writeFileSync(join(root,'logs/host-daemon.2.log'),JSON.stringify({time:1500,level:50,msg:'RPC failed',pluginId:'wprojects'}));expect(readUpgradeHealth(root,start,end).status).toBe('fail');});
 it('catches plugin-context uncaught exception files without a timestamp using their mtime',()=>{const root=fixture([load]),file=join(root,'logs/process-42-uncaughtException-test.json');writeFileSync(file,JSON.stringify({error:{stack:'at plugins/wprojects/handler'}}));utimesSync(file,1.5,1.5);expect(readUpgradeHealth(root,start,end).errors).toHaveLength(1);});
 it('excludes old and unrelated errors but not malformed relevant evidence',()=>{const root=fixture([load,{time:999,level:60,msg:'plugin failed'},{time:1500,level:50,msg:'unrelated error'}]);expect(readUpgradeHealth(root,start,end).status).toBe('pass');writeFileSync(join(root,'logs/server.2.log'),'plugin invalid JSON');utimesSync(join(root,'logs/server.2.log'),1.5,1.5);expect(readUpgradeHealth(root,start,end).status).toBe('missing');});
 it('does not accept a missing logs directory',()=>{const root=fixture();rmSync(join(root,'logs'),{recursive:true});expect(()=>readUpgradeHealth(root,start,end)).toThrow('unavailable');});
 it('does not accept a relevant record with an unknown severity',()=>{expect(readUpgradeHealth(fixture([load,{time:1200,msg:'plugin record with no severity'}]),start,end).status).toBe('missing');});

});
