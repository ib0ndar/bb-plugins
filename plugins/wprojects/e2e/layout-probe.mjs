import assert from 'node:assert/strict';

// Public plugin roots, including the standalone task/report registration.
export const layoutRoots={shell:'.wp-shell',task:'.wp-task-panel,.wp-child-tab',inline:'.wp-inline-card',action:'.wp-threads-action',sidebar:'.wp-sidebar',report:'[aria-label="Report"]'};
export const pluginLayoutSelector=Object.values(layoutRoots).join(',');

/** Install before navigation: the first visible frame belongs to the measurement. */
export async function installLayoutProbe(page, surfaces) {
 await page.addInitScript(({surfaces,pluginSelector}) => {
  const samples=new Map(),shifts=[],checkpoints=[];let frameNumber=0;
  const collect=entries=>{
   for(const entry of entries)shifts.push({value:entry.value,hadRecentInput:entry.hadRecentInput,sources:(entry.sources??[]).map(source=>{
    const scope=!source.node?'unknown':source.node.closest?.(pluginSelector)?'plugin':'core';
    return {scope,plugin:scope==='plugin',node:source.node?.nodeName,previous:source.previousRect.toJSON(),current:source.currentRect.toJSON()};
   })});
  };
  const observer=new PerformanceObserver(list=>collect(list.getEntries()));
  if(PerformanceObserver.supportedEntryTypes.includes('layout-shift'))observer.observe({type:'layout-shift',buffered:true});
  const rect=element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};};
  // Keep watching the same native row across raw directive and mounted card.
  const matches=(surface,element)=>!surface.textIncludes&&!surface.contentSelector ||
   surface.textIncludes&&element.textContent.includes(surface.textIncludes) ||
   surface.contentSelector&&element.querySelector(surface.contentSelector);
  let active=true;
  const frame=()=>{
   if(!active)return;frameNumber++;
   for(const surface of surfaces)for(const [index,element] of [...document.querySelectorAll(surface.selector)].entries()){
    if(!matches(surface,element))continue;
    const box=rect(element);if(!box.width||!box.height||getComputedStyle(element).visibility==='hidden')continue;
    const key=surface.name+':'+((surface.keyAttribute?element.getAttribute(surface.keyAttribute):surface.ownerSelector?element.closest(surface.ownerSelector)?.getAttribute('data-thread-id'):element.getAttribute('data-thread-id'))??index);
    const sample=samples.get(key)??{name:surface.name,scope:surface.scope??'plugin',selector:surface.selector,index,identity:key,first:box,last:box,min:{...box},max:{...box},frames:0};
    sample.last=box;sample.frames++;sample.lastFrame=frameNumber;
    const anchor=surface.anchorSelector?element.closest(surface.anchorSelector):null;
    if(anchor){const origin=rect(anchor),local={...box,x:box.x-origin.x,y:box.y-origin.y,height:surface.fillAnchorHeight?origin.height-box.height:box.height};sample.anchorSelector=surface.anchorSelector;sample.fillAnchorHeight=!!surface.fillAnchorHeight;sample.local??={first:local,last:local,min:{...local},max:{...local}};sample.local.last=local;for(const field of ['x','y','width','height']){sample.local.min[field]=Math.min(sample.local.min[field],local[field]);sample.local.max[field]=Math.max(sample.local.max[field],local[field]);}}
    for(const field of ['x','y','width','height']){sample.min[field]=Math.min(sample.min[field],box[field]);sample.max[field]=Math.max(sample.max[field],box[field]);}
    samples.set(key,sample);
   }
   requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  window.__wpLayout={mark(label){checkpoints.push({label,surfaces:surfaces.flatMap(surface=>[...document.querySelectorAll(surface.selector)].filter(element=>{const box=rect(element);return matches(surface,element)&&box.width&&box.height&&getComputedStyle(element).visibility!=='hidden';}).map(element=>({name:surface.name,box:rect(element)})))});},reset(){const prior={surfaces:[...samples.values()],shifts:[...shifts]};samples.clear();shifts.length=0;checkpoints.length=0;observer.takeRecords();return prior;},finish(){active=false;collect(observer.takeRecords());observer.disconnect();for(const sample of samples.values())sample.presentAtEnd=sample.lastFrame===frameNumber;return {checkpoints,supported:PerformanceObserver.supportedEntryTypes.includes('layout-shift'),surfaces:[...samples.values()],shifts};}};
 },{surfaces,pluginSelector:pluginLayoutSelector});
}

/** Scores can overlap when one entry has both plugin and core sources. */
export function layoutScores(receipt){
 const sum=predicate=>receipt.shifts.filter(predicate).reduce((total,shift)=>total+shift.value,0);
 const scope=source=>source.scope??(source.plugin?'plugin':'core'); // Historical receipts predate explicit scope.
 return {score:sum(shift=>shift.sources.some(source=>scope(source)==='plugin')),
  coreScore:sum(shift=>shift.sources.some(source=>scope(source)==='core')),
  unknownScore:sum(shift=>!shift.sources.length||shift.sources.some(source=>scope(source)==='unknown')),
  totalScore:sum(()=>true)};
}
export function assertLayoutStable(receipt,{boxTolerance=.5,scoreTolerance=.001,required=[],requiredEarly=[],label}={}) {
 const scores=layoutScores(receipt);
 if(label)console.log(JSON.stringify({kind:'layout-measurement',scenario:label,...scores}));
 assert(receipt.supported,'LayoutShift PerformanceObserver unavailable');
 for(const name of requiredEarly)assert(receipt.checkpoints?.find(point=>point.label==='loading')?.surfaces.some(surface=>surface.name===name),'Missing loading layout slot: '+name);
 for(const name of required)assert(receipt.surfaces.some(surface=>surface.name===name&&surface.frames>=2),'Missing first/loaded frame coverage: '+name);
 const failures=receipt.surfaces.filter(surface=>surface.scope==='plugin'&&(surface.presentAtEnd===false||Object.keys(surface.first).some(field=>(surface.local??surface).max[field]-(surface.local??surface).min[field]>boxTolerance)));
 assert.equal(failures.length,0,'Loading changed plugin boxes: '+JSON.stringify(failures));
 assert(scores.score<=scoreTolerance,`Plugin layout-shift score ${scores.score} exceeds ${scoreTolerance}`);
 assert(scores.unknownScore<=scoreTolerance,`Unknown layout-shift score ${scores.unknownScore} exceeds ${scoreTolerance}`);
 return scores;
}
