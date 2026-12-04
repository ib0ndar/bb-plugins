// @vitest-environment jsdom
import {afterEach,it,expect} from 'vitest';
import {act,cleanup,renderHook} from '@testing-library/react';
import {useSessionDraft,textDraft} from './session-draft';
afterEach(()=>{cleanup();sessionStorage.clear();});
it('an old form continuation cannot overwrite the reopened session draft',()=>{
 const first=renderHook(()=>useSessionDraft('same',textDraft,''));const old=first.result.current[1];first.unmount();
 const second=renderHook(()=>useSessionDraft('same',textDraft,''));act(()=>second.result.current[1]('New draft'));
 act(()=>old('Old response'));second.unmount();
 const recovered=renderHook(()=>useSessionDraft('same',textDraft,''));expect(recovered.result.current[0]).toBe('New draft');
});
