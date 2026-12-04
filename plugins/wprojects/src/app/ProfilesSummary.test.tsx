// @vitest-environment jsdom
import {beforeEach,it,expect,vi} from 'vitest';
import {render,screen,cleanup} from '@testing-library/react';
const f=vi.hoisted(()=>({data:undefined as any,error:undefined as any,refresh:vi.fn()}));
vi.mock('../bb-adapter-app',()=>({useShellData:()=>f,ModelsLink:({children,className}:any)=><a className={className} href="/settings/plugins/models">{children}</a>}));
import {ProfilesSummary} from './ProfilesSummary';
beforeEach(()=>{cleanup();f.error=undefined;f.data={pack:'routing',default:'astra',readyCount:2,excludedCount:1};});
it('shows Models counts without requiring an effort range',()=>{render(<ProfilesSummary projectId="p"/>);expect(screen.getByText('Pack: routing · Default: astra · 2 ready, 1 excluded')).toBeTruthy();expect(screen.getByRole('link',{name:'Open in Models'}).getAttribute('href')).toBe('/settings/plugins/models');expect(screen.queryByRole('textbox')).toBeNull();});
it('names the recovery after a refused adoption',()=>{f.data.adoption=true;f.data.adoptionCode='import-stale';render(<ProfilesSummary projectId="p"/>);expect(screen.getByRole('alert').textContent).toBe('Spawns are paused: the Models import is out of date. Re-import in Models.');});
it('shows read failure without stale counts',()=>{f.error='gone';render(<ProfilesSummary projectId="p"/>);expect(screen.queryByText(/Pack:/)).toBeNull();expect(screen.getByRole('button',{name:'Retry'})).toBeTruthy();});

it.each([
  ['import-missing','Spawns are paused: no Models import yet. Import in Models.'],
  ['import-released','Spawns are paused: Models authority was released. Confirm a new import in Models.'],
  [undefined,'Spawns are paused: Models has not adopted the catalog. Open Models to check the import.'],
])('describes mirror state %s accurately',(code,text)=>{f.data.adoption=true;f.data.adoptionCode=code;render(<ProfilesSummary projectId="p"/>);expect(screen.getByRole('alert').textContent).toBe(text);});
it('shows catalog reason and both recovery actions',()=>{f.data.catalogError='profiles.json: default: missing card';render(<ProfilesSummary projectId="p"/>);expect(screen.getByRole('alert').textContent).toContain(f.data.catalogError);expect(screen.getByRole('link',{name:'Open in Models'})).toBeTruthy();expect(screen.getByRole('button',{name:'Retry'})).toBeTruthy();expect(screen.queryByText(/Pack:/)).toBeNull();});
it('omits an empty pack',()=>{f.data.pack='';render(<ProfilesSummary projectId="p"/>);expect(screen.getByText('Default: astra · 2 ready, 1 excluded')).toBeTruthy();});

it('renders the catalog-error and released-authority evidence states',async()=>{
  const {mkdir,writeFile,readFile}=await import('node:fs/promises');
  const {join}=await import('node:path');
  const dir=process.env.WPROJECTS_UI_EVIDENCE;
  const css=dir?await readFile(join(process.cwd(),'src/app/context.css'),'utf8'):'';
  for(const state of ['catalog-error','authority-released']){
    cleanup();
    f.data=state==='catalog-error'?{catalogError:'profiles.json: default: missing card'}:{pack:'routing',default:'astra',readyCount:2,excludedCount:1,adoption:true,adoptionCode:'import-released'};
    const rendered=render(<ProfilesSummary projectId="p"/>);
    expect(screen.getByRole('alert').textContent).toContain(state==='catalog-error'?'profiles.json: default: missing card':'Models authority was released');
    if(dir){await mkdir(dir,{recursive:true});await writeFile(join(dir,state+'.html'),`<!doctype html><meta charset="utf-8"><title>Profiles component: ${state}</title><style>:root{color-scheme:dark;--state-hover:#27272a;--radius:8px;--text-xs:13px;--text-base:16px}body{background:#18181b;color:#fafafa;font:14px system-ui;padding:32px}main{max-width:850px}a,button{color:inherit;background:#27272a;border:1px solid #52525b;border-radius:6px;padding:7px 12px;text-decoration:none;display:inline-block;margin:4px}p[role=alert]{line-height:2.6}${css}</style><main><p>Component render · Project settings / Profiles</p>${rendered.container.innerHTML}</main>`);}
  }
});
