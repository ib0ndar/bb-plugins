import { expect,it } from 'vitest';
import { nativeOwnerPrompts } from './native-owner-question';
it('reads complete native and Codex asynchronous forms without treating arbitrary plugin prompts as owner questions',()=>{
 const long='First line\n'+'full text '.repeat(30);
 expect(nativeOwnerPrompts({payload:{kind:'user_question',questions:[{prompt:'First'},{prompt:long}]}})).toEqual(['First',long]);
 const request={origin:{kind:'plugin',pluginId:'provider-codex',rendererId:'async-question'},payload:{kind:'plugin',title:'Preview only',data:{questions:[{title:'First'},{title:long}]}}};
 expect(nativeOwnerPrompts(request)).toEqual(['First',long]);
 expect(nativeOwnerPrompts({...request,origin:{...request.origin,pluginId:'other'}})).toEqual([]);
 expect(nativeOwnerPrompts({...request,payload:{kind:'approval'}})).toEqual([]);
 expect(nativeOwnerPrompts(undefined)).toEqual([]);
});
