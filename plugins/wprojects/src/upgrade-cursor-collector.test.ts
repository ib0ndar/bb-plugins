import {afterEach,expect,it,vi} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const lab=vi.hoisted(()=>({data:'',project:vi.fn()}));
vi.mock('../e2e/upgrade-lab.ts',()=>({upgradeLab:()=>lab}));
import {upgradeKv} from '../e2e/upgrade-kv';
const f=JSON.parse(readFileSync(new URL('./fixtures/upgrade-cursor-empty-page.json',import.meta.url),'utf8'));
const dirs:string[]=[];
afterEach(()=>{vi.useRealTimers();for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});lab.project.mockReset();});
function setup(){
 const data=mkdtempSync(join(tmpdir(),'cursor-collector-'));dirs.push(data);lab.data=data;
 const db=new DatabaseSync(data+'/bb.db');
 db.exec('CREATE TABLE plugin_kv(plugin_id TEXT,key TEXT,value TEXT,updated_at INTEGER);CREATE TABLE threads(id TEXT,project_id TEXT);CREATE TABLE thread_plugin_metadata(thread_id TEXT,plugin_id TEXT,metadata_json TEXT);CREATE TABLE events(thread_id TEXT,sequence INTEGER,type TEXT,data TEXT,created_at INTEGER);');
 const id=f.before[0].key.split('/').at(-1);
 db.prepare('INSERT INTO threads VALUES(?,?)').run(id,'proj_fixture');
 db.prepare('INSERT INTO thread_plugin_metadata VALUES(?,?,?)').run(id,'wprojects','{"projectChild":true}');
 db.prepare('INSERT INTO plugin_kv VALUES(?,?,?,?)').run('wprojects',f.before[0].key,f.before[0].value,f.before[0].updated_at);db.close();
 vi.useFakeTimers();vi.setSystemTime(f.before[0].updated_at+1);
 upgradeKv(data,data,'before');
 writeFileSync(data+'/after-install-start.txt',new Date(f.window.start).toISOString());
 const change=new DatabaseSync(data+'/bb.db');change.prepare('UPDATE plugin_kv SET updated_at=?').run(f.after[0].updated_at);change.close();
 vi.setSystemTime(f.window.end);return data;
}
it('wires verified phase files, real read-only SQLite collector and comparator; persists content-free witness',()=>{
 const data=setup();upgradeKv(data,data,'after-install');expect(lab.project).toHaveBeenCalledWith('proj_fixture');
 const proof=JSON.parse(readFileSync(data+'/cursor-after-install.json','utf8'));
 expect(proof.cursors[0].selectedCount).toBe(0);expect(proof.window).toEqual(f.window);
 expect(JSON.parse(readFileSync(data+'/kv-after-install.json','utf8'))).toEqual(f.after);
});
it('refuses a data path that differs from the verified isolated helper',()=>{
 const data=setup();lab.data='wrong';expect(()=>upgradeKv(data,data,'after-install')).toThrow('verified isolated');
});
it.each(['missing','stale','future'])('refuses %s phase start',kind=>{
 const data=setup(),path=data+'/after-install-start.txt';
 if(kind==='missing')rmSync(path);else writeFileSync(path,new Date(kind==='stale'?f.before[0].updated_at:f.window.end+1).toISOString());
 expect(()=>upgradeKv(data,data,'after-install')).toThrow();
});
it('refuses a native project verification failure instead of granting empty-page credit',()=>{
 const data=setup();lab.project.mockImplementation(()=>{throw Error('foreign fixture');});expect(()=>upgradeKv(data,data,'after-install')).toThrow('foreign fixture');
});
