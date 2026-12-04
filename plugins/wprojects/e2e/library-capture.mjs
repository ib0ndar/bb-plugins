// Library tab (project-library) in the actual isolated bb UI. Fixture files are written into the real thread storage of real parked threads, and the
// assertions go through the live libraryList/libraryFile RPCs, so this is server proof (including the storageLocation call from the plugin server) plus visual evidence.
// Usage (fixture lab, WPROJECTS_E2E_PROJECT set): node --experimental-strip-types e2e/library-capture.mjs <new-output-directory> [<rpc.json of an earlier run to reuse its threads and files>]
import {chromium} from 'playwright';
import {upgradeLab} from './upgrade-lab.ts';
import {mkdirSync,writeFileSync,readFileSync,symlinkSync,utimesSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
const lab=upgradeLab();const out=process.argv[2];if(!out)throw Error('Output required');mkdirSync(out);
const base=process.env.BB_SERVER_URL;const project=process.env.WPROJECTS_E2E_PROJECT;if(!project)throw Error('WPROJECTS_E2E_PROJECT required');
lab.project(project);
const repo=join(lab.data,'repo-e');
const coordinator=lab.json(['wprojects','state',project,'--json']).config.coordinatorThreadId;if(!coordinator)throw Error('No coordinator');
// A thread has storage only once its environment is attached, so each fixture thread runs one trivial turn on the cheap model.
const spawn=(title,parent)=>lab.json(['thread','spawn','--project',project,'--environment',repo,...(parent?['--parent-thread',parent]:[]),'--provider','claude-code','--model','claude-haiku-5-5','--title',title,'--prompt','Reply with the single word OK and nothing else. Do not use tools.','--json']).id;
const rpc=async(name,body)=>(await fetch(`${base}/api/v1/plugins/wprojects/rpc/${name}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).json();
const location=async id=>{
  let last;for(const deadline=Date.now()+180000;Date.now()<deadline;await new Promise(r=>setTimeout(r,2000))){
    const res=await fetch(`${base}/api/v1/threads/${id}/thread-storage/location`);last=res.status;if(!res.ok)continue;
    const root=(await res.json()).storageRootPath;if(!root||!root.startsWith(join(lab.data,'thread-storage')+'/'))throw Error('Storage outside the lab: '+root);mkdirSync(root,{recursive:true});return root;}
  throw Error(`No storage for ${id} (last status ${last})`);};
const now=Date.now();const put=(root,path,content,ageMinutes)=>{const full=join(root,path);mkdirSync(dirname(full),{recursive:true});writeFileSync(full,content);const t=new Date(now-ageMinutes*60000);utimesSync(full,t,t);};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8Dwn4EIwDiqkL4KAEjVB/1Kc0yMAAAAAElFTkSuQmCC','base64');

// --- fixture threads
const reuse=process.argv[3]?JSON.parse(readFileSync(process.argv[3],'utf8')):null;
let directionA,reviewer,directionB,directionC;
if(reuse)({directionA,reviewer,directionB,directionC}=reuse);
else{
  directionA=spawn('Ship the Library tab for project files',coordinator);
  reviewer=spawn('Reviewer: Library safety',directionA);
  directionB=spawn('Verify the long name wraps without horizontal overflow in the narrow phone layout of the Library tab',coordinator);
  directionC=spawn('Bulk output (350 files)',coordinator);
  const roots={coordinator:await location(coordinator),directionA:await location(directionA),reviewer:await location(reviewer),directionB:await location(directionB),directionC:await location(directionC)};

  put(roots.directionA,'plan.md','# Plan\n\n- [x] Server listing\n- [x] Library tab\n- [ ] Evidence\n\nA **short** note with `code`.\n',5);
  put(roots.directionA,'notes/decisions.md','# Decisions\n\n1. Variant A: tab after Files.\n2. No copies, read-only.\n',20);
  put(roots.directionA,'notes/deep/level3.md','three levels deep: listed\n',30);
  put(roots.directionA,'notes/deep/too/deep.md','four levels deep: not listed\n',31);
  put(roots.directionA,'data.json',JSON.stringify({rows:[1,2,3],ok:true},null,2),40);
  put(roots.directionA,'table.csv','name,size\nplan.md,120\n',41);
  put(roots.directionA,'.env','SECRET=never-listed\n',1);
  put(roots.directionA,'deploy.pem','-----BEGIN PRIVATE KEY-----\n',1);
  put(roots.directionA,'server.key','key\n',1);
  put(roots.directionA,'id_rsa','key\n',1);
  put(roots.directionA,'.hidden/notes.md','dot dir\n',1);
  symlinkSync('/etc/hostname',join(roots.directionA,'link-to-hostname.md'));
  symlinkSync('/etc',join(roots.directionA,'link-dir'));
  put(roots.reviewer,'review.md','# Review\n\nNo blocking findings.\n\n```\nnpm test\n```\n',2);
  put(roots.reviewer,'screenshot.png',png,3);
  put(roots.reviewer,'diagram.svg','<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><script>window.__svgRan=true;document.title="svg-script-ran"</script><rect width="240" height="120" fill="#223"/><circle cx="120" cy="60" r="40" fill="#e07a2f"/></svg>',4);
  put(roots.reviewer,'build.zip',Buffer.from([0x50,0x4b,3,4,0,0,0,0]),6);
  put(roots.reviewer,'big.log','x'.repeat(3_100_000),7);
  put(roots.reviewer,'binary.txt',Buffer.from([0xff,0xfe,0xfd,0x00,0x80]),8);
  put(roots.directionB,'a-very-long-file-name-that-keeps-going-and-going-until-it-cannot-fit-in-any-row-even-on-a-wide-screen-report-final-v12.md','# Long\n',60);
  put(roots.directionB,'summary.md','Short summary.\n',61);
  for(let i=0;i<350;i++)put(roots.directionC,`out/part-${String(i).padStart(3,'0')}.txt`,`line ${i}\n`,200+i);
  put(roots.coordinator,'chat-notes.md','Notes from the project chat.\n',90);
  const brain=join(lab.data,'projects',project);if(!existsSync(brain))throw Error('Brain not found: '+brain);
  put(brain,'briefs/stage-8-brief.md','# Brief\n\nBuild the Library.\n',100);
  put(brain,'handoff/handoff.md','# Handoff\n\nState and next step.\n',110);
  put(brain,'briefs/.env','SECRET=x\n',1);

}
// --- live RPC assertions
const checks=[];const check=(name,ok,detail)=>{checks.push({name,ok:!!ok,detail});if(!ok)console.error('FAIL',name,JSON.stringify(detail)?.slice(0,400));};
const listed=await rpc('libraryList',{projectId:project});
check('libraryList ok and thread files available (live storageLocation)',listed.ok&&listed.result.threadFiles==='available',listed);
const groups=listed.result?.groups??[];const all=groups.flatMap(g=>g.files);const names=all.map(f=>f.path);
const groupOf=id=>groups.find(g=>g.threadId===id);
check('groups: A (with helper), B, C, chat, brain',groupOf(directionA)&&groupOf(directionB)&&groupOf(directionC)&&groupOf(coordinator)&&groups.at(-1)?.kind==='brain',groups.map(g=>[g.id,g.kind,g.files.length]));
check('helper files sit under their direction',groupOf(directionA)?.files.some(f=>f.path==='review.md'&&f.threadId===reviewer&&f.role==='helper'),groupOf(directionA)?.files.map(f=>[f.path,f.role]));
check('coordinator group kind is chat',groupOf(coordinator)?.kind==='chat',groupOf(coordinator)?.kind);
for(const bad of ['.env','deploy.pem','server.key','id_rsa','.hidden/notes.md','link-to-hostname.md','link-dir','notes/deep/too/deep.md'])check('not listed: '+bad,!names.some(n=>n===bad||n.startsWith(bad+'/')),names);
check('level-3 file listed',names.includes('notes/deep/level3.md'),names);
check('brain files: briefs and handoff, no .env',groups.at(-1).files.map(f=>`${f.folder}/${f.path}`).sort().join()==='briefs/stage-8-brief.md,handoff/handoff.md',groups.at(-1).files.map(f=>[f.folder,f.path]));
check('350 files: 200 listed, 150 more',groupOf(directionC)?.files.length===200&&groupOf(directionC)?.hidden===150&&groupOf(directionC)?.moreExact===true,[groupOf(directionC)?.files.length,groupOf(directionC)?.hidden]);
check('files newest first in a group',groupOf(directionA)?.files.every((f,i,a)=>!i||a[i-1].modifiedAt>=f.modifiedAt),null);
const read=(threadId,path)=>rpc('libraryFile',{projectId:project,threadId,path});
let r=await read(directionA,'plan.md');check('markdown previews as text',r.ok&&r.result.kind==='text'&&r.result.text.startsWith('# Plan'),r);
r=await read(reviewer,'screenshot.png');check('png previews as image',r.ok&&r.result.kind==='image'&&r.result.dataUrl.startsWith('data:image/png;base64,'),r.ok?r.result.kind:r);
r=await read(reviewer,'diagram.svg');check('svg returns an image data URL (rendered in <img>, not inlined)',r.ok&&r.result.kind==='image'&&r.result.mime==='image/svg+xml',r.ok?r.result.kind:r);
r=await read(reviewer,'big.log');check('3 MB log is too large',r.ok&&r.result.kind==='none'&&r.result.reason==='too-large',r.ok?r.result:r);
r=await read(reviewer,'build.zip');check('zip is unsupported',r.ok&&r.result.kind==='none'&&r.result.reason==='unsupported',r.ok?r.result:r);
r=await read(reviewer,'binary.txt');check('invalid UTF-8 text is unsupported',r.ok&&r.result.kind==='none'&&r.result.reason==='unsupported',r.ok?r.result:r);
r=await rpc('libraryFile',{projectId:project,folder:'briefs',path:'stage-8-brief.md'});check('brain file previews',r.ok&&r.result.kind==='text',r);
for(const [label,body] of [['dotfile',{threadId:directionA,path:'.env'}],['pem',{threadId:directionA,path:'deploy.pem'}],['symlink file',{threadId:directionA,path:'link-to-hostname.md'}],['through symlinked dir',{threadId:directionA,path:'link-dir/hostname'}],['dot-dot escape',{threadId:directionA,path:'../../../../etc/hostname'}],['absolute path',{threadId:directionA,path:'/etc/hostname'}],['depth 4',{threadId:directionA,path:'notes/deep/too/deep.md'}],['brain dotfile',{folder:'briefs',path:'.env'}],['thread outside project',{threadId:'thr_doesnotexist',path:'plan.md'}],['over the cap',{threadId:directionC,path:'out/part-349.txt'}]]){
  const refused=await rpc('libraryFile',{projectId:project,...body});check('refused: '+label,refused.ok===false,refused);}
writeFileSync(join(out,'rpc.json'),JSON.stringify({coordinator,directionA,reviewer,directionB,directionC,checks},null,2));
console.log(`${checks.filter(c=>c.ok).length}/${checks.length} RPC checks passed`);

// --- screenshots
const results=[];
const state=async(page)=>{await page.waitForTimeout(250);await page.evaluate(()=>document.fonts.ready);await page.mouse.move(0,0);};
const openLibrary=async(page,width)=>{
  const url=`${base}/plugins/wprojects/projects/p/${project}/context/library`;const heading=page.getByRole('heading',{name:'Library',level:2});
  await page.goto(url);
  // A fresh lab starts with bb's setup screen; skipping it is stored per browser profile, so each new context does it again.
  const skip=page.getByRole('button',{name:'Skip setup'});await skip.or(heading).first().waitFor();
  if(await skip.isVisible()){await skip.click();await page.goto(url);}
  await heading.waitFor();
};
const stems={
  list:async page=>{await page.getByRole('button',{name:/Ship the Library tab/}).first().waitFor();},
  'preview-text':async page=>{await page.getByRole('button',{name:/^plan\.md/}).click();await page.getByRole('article',{name:'plan.md'}).waitFor();},
  'preview-image':async page=>{await page.getByRole('button',{name:/^screenshot\.png/}).click();const img=page.getByRole('article',{name:'screenshot.png'}).locator('img');await img.waitFor();await page.waitForFunction(()=>[...document.images].every(i=>i.complete&&i.naturalWidth>0));},
  'preview-svg':async page=>{await page.getByRole('button',{name:/^diagram\.svg/}).click();const img=page.getByRole('article',{name:'diagram.svg'}).locator('img');await img.waitFor();await page.waitForFunction(()=>[...document.images].every(i=>i.complete&&i.naturalWidth>0));if(await page.evaluate(()=>window.__svgRan||document.title==='svg-script-ran'))throw Error('SVG script ran');},
  'too-large':async page=>{await page.getByRole('button',{name:/^big\.log/}).click();await page.getByText(/too large to preview \(3\.\d MB\)/).waitFor();},
  unsupported:async page=>{await page.getByRole('button',{name:/^build\.zip/}).click();await page.getByText('No preview for this file type.').waitFor();},
  'long-names':async page=>{await page.getByRole('button',{name:/Verify the long name/}).click();await page.getByRole('button',{name:/a-very-long-file-name/}).waitFor();},
  'many-files':async page=>{await page.getByRole('button',{name:/Bulk output/}).click();await page.getByText('150 more files are not shown.').waitFor();},
  'brain-and-chat':async page=>{await page.locator('.wp-library-toggle',{hasText:'Project brain'}).click();await page.locator('.wp-library-toggle',{hasText:'Project chat'}).click();await page.getByRole('button',{name:/^stage-8-brief\.md/}).waitFor();},
  'read-error':async page=>{await page.route('**/rpc/libraryFile',route=>route.fulfill({status:500,json:{ok:false,error:{message:'Synthetic read failure'}}}));await page.getByRole('button',{name:/^plan\.md/}).click();await page.getByRole('alert').getByText(/Could not read plan\.md\./).waitFor();},
  'list-error':async page=>{await page.getByRole('alert').getByText('Could not load the Library.').waitFor();},
  empty:async page=>{await page.getByText('No files yet. Files your tasks write to their storage appear here.').waitFor();},
  unavailable:async page=>{await page.getByText('Task files are unavailable on this bb version.').waitFor();},
};
const browser=await chromium.launch({headless:true});
try{
  for(const [width,height] of [[1680,1000],[390,844]])for(const theme of ['dark','light'])for(const [stem,drive] of Object.entries(stems).filter(([stem])=>!process.env.LIBRARY_STEMS||process.env.LIBRARY_STEMS.split(',').includes(stem))){
    const context=await browser.newContext({viewport:{width,height},colorScheme:theme,reducedMotion:'reduce'});const page=await context.newPage();page.setDefaultTimeout(15000);
    try{
      if(stem==='list-error')await page.route('**/rpc/libraryList',route=>route.fulfill({status:500,json:{ok:false,error:{message:'Synthetic list failure'}}}));
      if(stem==='empty')await page.route('**/rpc/libraryList',route=>route.fulfill({json:{ok:true,result:{threadFiles:'available',groups:[]}}}));
      if(stem==='unavailable')await page.route('**/rpc/libraryList',async route=>{const real=await (await route.fetch()).json();route.fulfill({json:{ok:true,result:{threadFiles:'unavailable',groups:real.result.groups.filter(g=>g.kind==='brain')}}});});
      await openLibrary(page,width);await drive(page);await state(page);
      const panel=page.getByRole('tabpanel').last();const overflow=await panel.evaluate(el=>({client:el.clientWidth,scroll:el.scrollWidth}));
      if(overflow.scroll>overflow.client+1)throw Error('Horizontal overflow '+JSON.stringify(overflow));
      const name=`${stem}-${theme}-${width}x${height}.png`;await page.screenshot({path:join(out,name),animations:'disabled'});results.push({stem,theme,width,height,name,overflow});
    }catch(error){results.push({stem,theme,width,height,error:String(error)});await page.screenshot({path:join(out,`failure-${stem}-${theme}-${width}.png`)}).catch(()=>{});}
    finally{await context.close();writeFileSync(join(out,'results.json'),JSON.stringify(results,null,2));}
  }
}finally{await browser.close();}
console.log(`${results.filter(r=>!r.error).length} captures; ${results.filter(r=>r.error).length} failures`);
if(results.some(r=>r.error)||checks.some(c=>!c.ok))process.exitCode=1;
