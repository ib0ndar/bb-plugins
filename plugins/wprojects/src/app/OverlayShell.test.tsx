// @vitest-environment jsdom
import {afterEach,it,expect,vi} from 'vitest';
import {cleanup,render,fireEvent,screen} from '@testing-library/react';
const nav=vi.hoisted(()=>vi.fn());
vi.mock('../bb-adapter-app',()=>({useShellNavigation:()=>({route:nav}),useShellData:()=>({data:{id:'proj_a'},refresh:vi.fn()})}));
vi.mock('./NewDirection',()=>({NewDirectionForm:({onClose}:any)=><button onClick={onClose}>Done</button>}));
vi.mock('./ShellForms',()=>({StartChatForm:({onClose}:any)=><button onClick={onClose}>Done</button>}));
import {CreationPage} from './OverlayShell';
afterEach(()=>{cleanup();vi.clearAllMocks();});
it.each(['direction/thr_a/proj_a','start/proj_a','replace/proj_a'])('C3 %s returns to its project chat',subPath=>{
 render(<CreationPage subPath={subPath}/>);fireEvent.click(screen.getByText('Done'));expect(nav).toHaveBeenCalledWith('p/proj_a/chat');
});
it('C1 dismissal uses only the host close callback',()=>{const close=vi.fn();render(<CreationPage subPath="direction/thr_a/proj_a" close={close}/>);fireEvent.click(screen.getByText('Done'));expect(close).toHaveBeenCalledOnce();expect(nav).not.toHaveBeenCalled();});
