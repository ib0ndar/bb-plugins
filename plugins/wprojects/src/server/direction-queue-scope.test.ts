import {it,expect} from 'vitest';
import {choices,UnavailableProfileError} from './profiles-choice';
import type {ProfilesView} from '../profiles-types';
import type {ProjectConfig} from '../types';
const row={id:'b',name:'Builder',recommendedUse:'Build',providerId:'codex',model:'m',permissionMode:'full' as const,effort:{min:'low',default:'low',max:'low'},enabled:true,explicitOnly:false,autoFallback:false,fallback:[]};
const provider={id:'codex',available:true,state:"ready",permissionModes:['full'],models:[{model:'m',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]};
const config={threads:{providerId:'codex',model:'m',effort:'low'},caps:{},limits:{perProvider:{codex:1}}} as unknown as ProjectConfig;
const view={version:'v',implicit:false,default:'b',profiles:[row],excluded:[],providers:[provider]} as unknown as ProfilesView;
it('classifies a profile cap structurally',()=>{
 try {choices(config,{role:'builder',prompt:'x',profile:'b'},view,[{providerId:'codex',metadata:{profileId:'b'}}]);throw Error('must refuse');}catch(e){expect(e).toBeInstanceOf(UnavailableProfileError);expect(e).toHaveProperty('reasonKind','capacity');}
});
it('classifies provider/model state by its exclusion code, not the exclusion text',()=>{
 const refuse=(v:ProfilesView)=>{try{choices(config,{role:'builder',prompt:'x',profile:'b'},v,[]);}catch(e){return e;}throw Error('must refuse');};
 // design D2: a provider-level failure heals without a profile change, so the queue waits (project scope).
 for(const code of ['models-failed:timeout','models-failed:failed','models-failed:auth_required','models-failed:provider_unavailable','models-failed:missing_executable'] as const)
  expect(refuse({...view,providers:[{...provider,state:'models-failed',models:[]}],excluded:[{id:'b',reason:'arbitrary diagnostic',code}]} as ProfilesView)).toHaveProperty('reasonKind','transient');
 expect(refuse({...view,providers:[{...provider,available:false,state:'unavailable'}],excluded:[{id:'b',reason:'arbitrary diagnostic',code:'provider-unavailable'}]} as ProfilesView)).toHaveProperty('reasonKind','transient');
 expect(refuse({...view,providers:[],excluded:[{id:'b',reason:'arbitrary diagnostic',code:'provider-missing'}]} as ProfilesView)).toHaveProperty('reasonKind','transient');
 // A model-level verdict is a configuration fact: the item is refused.
 for(const code of ['model-not-listed','effort-unsupported','permission-unsupported','tier-unsupported'] as const)
  expect(refuse({...view,excluded:[{id:'b',reason:'arbitrary diagnostic',code}]} as ProfilesView)).toHaveProperty('reasonKind','unavailable');
 expect(refuse({...view,catalogReadFailed:true,excluded:[{id:'b',reason:'arbitrary diagnostic',code:'models-failed:failed'}]} as ProfilesView)).toHaveProperty('reasonKind','transient');
});

it('classifies a custom provider cap and unreadable catalog structurally',()=>{
 expect(()=>choices(config,{role:'builder',prompt:'x',providerId:'codex',model:'m',effort:'low'},view,[{providerId:'codex',metadata:{}}])).toThrow(expect.objectContaining({reasonKind:'capacity'}));
 expect(()=>choices(config,{role:'builder',prompt:'x',profile:'b'},{...view,catalogError:'read error'},[])).toThrow(expect.objectContaining({reasonKind:'transient'}));
});
it('mixed fallback exclusions remain project scope',()=>{
 const mixed={...view,profiles:[{...row,enabled:true,autoFallback:true,maxConcurrent:0,fallback:['disabled']},{...row,id:'disabled',enabled:false}],excluded:[]} as ProfilesView;
 expect(()=>choices(config,{role:'builder',prompt:'x',profile:'b'},mixed,[])).toThrow(expect.objectContaining({reasonKind:'capacity'}));
});

it('a disabled source with a capped automatic fallback is project-scoped',()=>{
 const mixed={...view,profiles:[{...row,enabled:false,autoFallback:true,fallback:['fallback']},{...row,id:'fallback',maxConcurrent:1}],excluded:[]} as ProfilesView;
 expect(()=>choices(config,{role:'builder',prompt:'x',profile:'b'},mixed,[{providerId:'codex',metadata:{profileId:'fallback'}}])).toThrow(expect.objectContaining({reasonKind:'capacity'}));
});
