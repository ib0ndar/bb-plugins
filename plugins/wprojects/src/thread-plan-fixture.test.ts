// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {assertNativeHealthy,assertLongNativeForm,assertNativeFormPair,coordinatorPlanPane,nativePaneActionName} from '../e2e/thread-plan-fixture';
afterEach(()=>{document.body.replaceChildren();});
it('fails immediately on a native provider error with bounded detail and no fallback',()=>{
 const diagnostics=vi.fn(()=>[{type:'provider/error',data:'429 '+ 'x'.repeat(6000)}]);
 let message='';try{assertNativeHealthy({id:'thr_fixture',status:'error'},diagnostics);}catch(error){message=String(error);}
 expect(message).toContain('Native provider failed on thr_fixture');expect(message).toContain('429');expect(message.length).toBeLessThan(1300);expect(diagnostics).toHaveBeenCalledTimes(1);
});
it.each(['active','idle','starting'])('does not read provider error history for healthy %s observations',status=>{
 const diagnostics=vi.fn(()=>{throw Error('must not read history');});
 expect(()=>assertNativeHealthy({status},diagnostics)).not.toThrow();expect(diagnostics).not.toHaveBeenCalled();
});

it('accepts actual native prompt/options shape, rejecting short or single-question fixtures',()=>{
 const question={prompt:'Long native field '.repeat(30),options:[{description:'Scope '.repeat(60)},{description:'Checks '.repeat(60)}]};
 expect(()=>assertLongNativeForm({questions:[question,{prompt:'Confirm safety?'}]})).not.toThrow();
 expect(()=>assertLongNativeForm({questions:[question]})).toThrow('multi-question');
 expect(()=>assertLongNativeForm({questions:[{...question,prompt:'short'},question]})).toThrow('Long native prompt');
 expect(()=>assertLongNativeForm({questions:[{...question,options:[{}]},question]})).toThrow('Long native options');
});

it.each(['maximize','restore'] as const)('matches only the native %s action, plain or with shortcut',action=>{
 const label=action==='maximize'?'Maximize pane':'Restore split',pattern=nativePaneActionName(action);
 expect(pattern.test(label)).toBe(true);expect(pattern.test(label+' (⌘⇧F)')).toBe(true);
 expect(pattern.test(label+' elsewhere')).toBe(false);expect(pattern.test('Other '+label)).toBe(false);
});
it.each(['',' (⌘⇧F)'])('selects coordinator controls rather than the first helper pane, suffix=%s',suffix=>{
 document.body.innerHTML=`<section data-split-pane-id="helper"><button aria-label="Maximize pane${suffix}"></button><div data-thread-chat><div data-plan-interaction="helper-q"></div></div></section><section data-split-pane-id="coordinator"><button aria-label="Maximize pane${suffix}"></button><button aria-label="Restore split${suffix}"></button><div data-thread-chat><div data-plan-interaction="coord-q"></div></div></section>`;
 const owner=coordinatorPlanPane('coord-q');expect(owner.paneId).toBe('coordinator');expect(owner.reason).toBeUndefined();
 const pane=document.querySelector(owner.selector!)!;
 for(const action of ['maximize','restore'] as const){
  const buttons=Array.from(pane.querySelectorAll('button')).filter(b=>nativePaneActionName(action).test(b.getAttribute('aria-label')!));
  expect(buttons).toHaveLength(1);expect(buttons[0]!.closest('[data-split-pane-id]')?.getAttribute('data-split-pane-id')).toBe('coordinator');
 }
});
it('reports absent or ambiguous coordinator panes without choosing a helper/global first',()=>{
 document.body.innerHTML='<section data-split-pane-id="helper"><div data-thread-chat><div data-plan-interaction="helper-q"></div></div></section>';
 expect(coordinatorPlanPane('coord-q').reason).toContain('no eligible');
 document.body.innerHTML+='<section data-split-pane-id="one"><div data-thread-chat><div data-plan-interaction="coord-q"></div></div></section><section data-split-pane-id="two"><div data-thread-chat><div data-plan-interaction="coord-q"></div></div></section>';
 expect(coordinatorPlanPane('coord-q')).toEqual({reason:'Ambiguous coordinator native panes'});
 document.querySelector('[data-split-pane-id="two"]')!.setAttribute('aria-hidden','true');expect(coordinatorPlanPane('coord-q').paneId).toBe('one');
});

function formInteraction(id:string,long=true,count=2){
 const first={prompt:long?'Long native question '.repeat(35):'Short coordinator question',options:[{description:long?'Detailed scope '.repeat(50):'Small scope'},{description:long?'Detailed rollout '.repeat(50):'Full scope'}]};
 return {id,payload:{questions:Array.from({length:count},(_,index)=>index===0?first:{prompt:'Confirm the safety checks?'})}};
}
it('accepts short coordinator plus long child and records the actual child native ID',()=>{
 expect(assertNativeFormPair(formInteraction('native-coord',false),formInteraction('native-child'))).toEqual({longInteractionId:'native-child'});
});
it('refuses a short child even when coordinator is long',()=>{
 expect(()=>assertNativeFormPair(formInteraction('native-coord'),formInteraction('native-child',false))).toThrow('Long native prompt');
});
it.each(['coordinator','child'] as const)('refuses wrong question count on %s',which=>{
 const coordinator=formInteraction('native-coord',true,which==='coordinator'?1:2),child=formInteraction('native-child',true,which==='child'?1:2);
 expect(()=>assertNativeFormPair(coordinator,child)).toThrow('multi-question');
});
