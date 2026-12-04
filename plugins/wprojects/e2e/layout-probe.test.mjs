import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assertLayoutStable,installLayoutProbe} from './layout-probe.mjs';
import {JSDOM} from 'jsdom';
const surface={name:'card',scope:'plugin',frames:2,first:{x:0,y:0,width:300,height:76},min:{x:0,y:0,width:300,height:76},max:{x:0,y:0,width:300,height:76}};
test('fails geometry movement even without a browser CLS entry',()=>{
 assert.throws(()=>assertLayoutStable({supported:true,shifts:[],surfaces:[{...surface,max:{...surface.max,height:96}}]}),/changed plugin boxes/);
});
test('fails CLS including recent-input shifts, while core is separately reported',()=>{
 const receipt={supported:true,surfaces:[surface],shifts:[{value:.1,hadRecentInput:true,sources:[{plugin:true}]}]};
 assert.throws(()=>assertLayoutStable(receipt),/score/);
 receipt.shifts[0].sources[0].plugin=false;
 assert.equal(assertLayoutStable(receipt).coreScore,.1);
});
test('requires visible before and after coverage',()=>{
 assert.throws(()=>assertLayoutStable({supported:true,surfaces:[],shifts:[]},{required:['card']}),/coverage/);
 assertLayoutStable({supported:true,surfaces:[surface],shifts:[]},{required:['card']});
});
test('a final-only element cannot stand in for a loading layout slot',()=>{
 const receipt={supported:true,surfaces:[surface],shifts:[],checkpoints:[{label:'loading',surfaces:[]}]};
 assert.throws(()=>assertLayoutStable(receipt,{requiredEarly:['card']}),/Missing loading layout slot/);
 receipt.checkpoints[0].surfaces=[{name:'card',box:surface.first}];
 assertLayoutStable(receipt,{requiredEarly:['card']});
});
test('keeps core transcript movement separate while checking local card geometry',()=>{
 const local={first:surface.first,min:surface.min,max:surface.max};
 const receipt={supported:true,shifts:[],surfaces:[{...surface,max:{...surface.max,y:65},local}]};
 assertLayoutStable(receipt);
 receipt.surfaces[0].local={...local,max:{...local.max,height:96}};
 assert.throws(()=>assertLayoutStable(receipt),/changed plugin boxes/);
});
test('a page filling a resized native host still fails its own height drift',()=>{
 const local={first:{...surface.first,height:0},min:{...surface.min,height:0},max:{...surface.max,height:0}};
 const receipt={supported:true,shifts:[],surfaces:[{...surface,fillAnchorHeight:true,min:{...surface.min,height:952},max:{...surface.max,height:1000},local}]};
 assertLayoutStable(receipt);
 receipt.surfaces[0].local.max.height=20;
 assert.throws(()=>assertLayoutStable(receipt),/changed plugin boxes/);
});

// Exercise the actual serialized browser init, DOM closest classification and
// frame sampler. Only the PerformanceObserver delivery and animation clock are fake.
async function documentProbe(html,surfaces=[]){
 const dom=new JSDOM(html,{runScripts:'outside-only'}),win=dom.window,frames=[];let callback;
 win.PerformanceObserver=class {
  static supportedEntryTypes=['layout-shift'];
  constructor(fn){callback=fn;} observe(){} disconnect(){} takeRecords(){return [];}
 };
 win.requestAnimationFrame=fn=>frames.push(fn);
 await installLayoutProbe({addInitScript:async(fn,args)=>win.eval('('+fn.toString()+')('+JSON.stringify(args)+')')},surfaces);
 const box=(height=76)=>({x:0,y:0,width:300,height,toJSON(){return {x:0,y:0,width:300,height};}});
 return {win,frame:()=>frames.shift()(),shift(node,value=.01){callback({getEntries:()=>[{value,hadRecentInput:false,sources:[{node,previousRect:box(20),currentRect:box()}]}]});},close:()=>win.close()};
}
test('the browser collector classifies standalone task/report roots and retains unknown removed nodes',async()=>{
 const probe=await documentProbe('<div class="wp-child-tab"><div id="child" class="wp-child-body"></div></div><section aria-label="Report"><div id="report"></div></section><div id="core"></div>');
 try{
  for(const id of ['child','report','core'])probe.shift(probe.win.document.getElementById(id));probe.shift(null);
  const receipt=probe.win.__wpLayout.finish();
  assert.deepEqual(Array.from(receipt.shifts,shift=>shift.sources[0].scope),['plugin','plugin','core','unknown']);
  assert.throws(()=>assertLayoutStable({...receipt,shifts:[receipt.shifts[3]]}),/Unknown layout-shift score/);
 }finally{probe.close();}
});
test('the browser sampler sees the native directive row before inline cards mount',async()=>{
 const probe=await documentProbe('<div data-timeline-row-id="message">::thread{id=task}</div>',[
  {name:'inline-host',selector:'[data-timeline-row-id]',scope:'core',keyAttribute:'data-timeline-row-id',textIncludes:'::thread{id=',contentSelector:'.wp-inline-card'},
  {name:'inline',selector:'.wp-inline-card'},
 ]);
 try{
  const row=probe.win.document.querySelector('[data-timeline-row-id]');let height=103;
  row.getBoundingClientRect=()=>({x:336,y:435.9,width:319.5,height});probe.frame();probe.win.__wpLayout.mark('early-document');
  row.innerHTML='<div class="wp-inline-card">Task</div>';height=260;
  row.firstChild.getBoundingClientRect=()=>({x:336,y:435.9,width:319.5,height:76});
  probe.frame();const receipt=probe.win.__wpLayout.finish(),host=receipt.surfaces.find(surface=>surface.name==='inline-host');
  assert.equal(host.first.height,103);assert.equal(host.last.height,260);assert.equal(host.identity,'inline-host:message');assert.equal(host.frames,2);
  assert.equal(receipt.checkpoints[0].surfaces.some(surface=>surface.name==='inline'),false);
  assert.equal(receipt.checkpoints[0].surfaces.some(surface=>surface.name==='inline-host'),true);
 }finally{probe.close();}
});
test('entries with no sources remain unknown, rather than silently core',()=>{
 assert.throws(()=>assertLayoutStable({supported:true,surfaces:[],shifts:[{value:.01,sources:[]}]}),/Unknown layout-shift score/);
});
