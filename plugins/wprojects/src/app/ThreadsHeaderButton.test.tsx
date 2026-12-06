vi.mock('./ThreadAppearance',()=>({useThreadAppearance:()=>undefined}));
// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,render,screen,fireEvent} from '@testing-library/react';
const state=vi.hoisted(()=>({header:{visible:true,accentVisible:true,coordinatorId:'coord' as string|undefined,open:vi.fn()},board:false,turns:[] as {group:string}[]|undefined}));
vi.mock('../bb-adapter-app',()=>({useThreadsHeader:()=>state.header,useBoardTabVisible:()=>state.board,useShellData:()=>({data:undefined}),ShellIcon:()=>null,useProjectPresentation:()=>undefined}));
vi.mock('./project-turns',()=>({useProjectTurnsFor:()=>({turns:state.turns})}));
import {ThreadsHeaderButton} from './ThreadsHeaderButton';

const yourTurn=(n:number)=>Array.from({length:n},()=>({group:'Your turn'}));
const header=()=> <ThreadsHeaderButton threadId="thr_test" projectId="proj_test" isCompactViewport={false}/>;
afterEach(()=>{cleanup();state.header.visible=true;state.header.coordinatorId='coord';state.board=false;state.turns=[];vi.clearAllMocks();});

it('shows one "your turn N" mark from the board turns and opens the Task Board',()=>{
  state.turns=[...yourTurn(2),{group:'On hold'},{group:'Continuing without you'}];
  render(header());
  const button=screen.getByRole('button',{name:'Your turn: 2. Open Task Board'});
  expect(button.textContent).toBe('2');
  expect(button.querySelector('[data-mark="needsYou"]')).toBeTruthy();
  fireEvent.click(button);expect(state.header.open).toHaveBeenCalledOnce();
});

it('shows nothing when nothing needs the owner',()=>{
  state.turns=[{group:'On hold'},{group:'Finished'}];
  render(header());
  expect(screen.queryByRole('button')).toBeNull();
});

it('hides the mark while the Task Board tab is showing',()=>{
  state.turns=yourTurn(1);state.board=true;
  const view=render(header());
  expect(screen.queryByRole('button')).toBeNull();
  state.board=false;view.rerender(header());
  expect(screen.getByRole('button',{name:'Your turn: 1. Open Task Board'})).toBeTruthy();
});

it('keeps the last count while the turns are being read',()=>{
  state.turns=yourTurn(3);
  const view=render(header());
  state.turns=undefined;view.rerender(header());
  expect(screen.getByRole('button',{name:'Your turn: 3. Open Task Board'}).textContent).toBe('3');
});

it('hides unmanaged threads',()=>{
  state.header.visible=false;state.header.coordinatorId=undefined;state.turns=yourTurn(1);
  render(<ThreadsHeaderButton threadId="thr_plain" projectId={null} isCompactViewport={false}/>);
  expect(screen.queryByRole('button')).toBeNull();
});
