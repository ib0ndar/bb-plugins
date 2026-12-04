// @vitest-environment jsdom
import {beforeEach, expect, it, vi} from 'vitest';
import {cleanup, render, screen, fireEvent, waitFor} from '@testing-library/react';
import {ChildTab} from './ChildTab';

const state=vi.hoisted(()=>({outcome:undefined as undefined|{taskManaged:boolean;ownerDirect:boolean;route?:{hold:boolean;returned?:boolean}},membership:'ready',threadsStatus:'ready',title:'Child title',enabled:true,coordinator:'thr_coord', project:vi.fn(), back:vi.fn(), refresh:vi.fn(), rpc:vi.fn(),marks:{status:'ready',verified:{thr_child:true} as Record<string,boolean>,marks:{thr_child:false} as Record<string,boolean>},setResolved:vi.fn()}));
vi.mock('./adapter',()=>({useAdapter:()=>({useOpenThread:()=>vi.fn(),useProjectThreads:()=>({status:state.threadsStatus,threads:state.title ? [{id:'thr_child',title:state.title}] : []}),useResolved:()=>({...state.marks,setResolved:state.setResolved,refresh:vi.fn()}),useCardTarget:()=>({status:state.membership,refresh:state.refresh}),useProjectState:()=>({status:'ready',state:{enabled:state.enabled,coordinatorThreadId:state.coordinator,coordinatorStatus:'ready',projectId:'proj_one',outcomes:state.outcome?{thr_child:state.outcome}:undefined},refresh:state.refresh})})}));
vi.mock('../bb-adapter-app',()=>({ChildChat:({threadId,readOnly}:{threadId:string;readOnly?:boolean})=><div>Chat {threadId}{readOnly?' readonly':''}</div>,useChildAccess:()=>({status:state.enabled && state.coordinator==='thr_coord'?state.membership:'foreign',refresh:state.refresh}),useBackToThreads:()=>state.back,useNativeChatOpen:()=>({project:state.project}),useChatProjectId:()=>'proj_one',useProjectPresentation:()=>undefined,useShellData:()=>({data:undefined}),useShellRpc:()=>state.rpc}));
beforeEach(()=>{cleanup();state.outcome=undefined;state.membership='ready';state.threadsStatus='ready';state.title='Child title';state.enabled=true;state.coordinator='thr_coord';state.rpc.mockReset();state.setResolved.mockReset();state.marks={status:'ready',verified:{thr_child:true},marks:{thr_child:false}};});
it('renders verified child chat and a parent link',()=>{render(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);expect(screen.getByText('Chat thr_child')).toBeTruthy();expect(screen.getByTitle('Child title').className).toContain('truncate');expect(screen.getByRole('button',{name:'Back to tasks'})).toBeTruthy();});
it.each(['foreign','missing','malformed'])('withholds chat for %s',status=>{state.membership=status;render(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);expect(screen.queryByText('Chat thr_child')).toBeNull();});
it('handles invalid legacy params without crashing',()=>{render(<ChildTab coordinatorId="thr_coord" params={null}/>);expect(screen.getByText('Open this task from Tasks')).toBeTruthy();});
it('withholds chat when the project is disabled or the coordinator changed',()=>{state.enabled=false;const view=render(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);expect(screen.queryByText('Chat thr_child')).toBeNull();state.enabled=true;state.coordinator='thr_other';view.rerender(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);expect(screen.queryByText('Chat thr_child')).toBeNull();});

it('loads the exact report and shows unavailable for missing history without a fallback',async()=>{
  state.rpc.mockResolvedValue(null);
  render(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child',turn:42}}/>);
  expect(await screen.findByText('Report unavailable')).toBeTruthy();
  await waitFor(()=>expect(state.rpc).toHaveBeenCalledExactlyOnceWith('reportAt',{coordinatorId:'thr_coord',threadId:'thr_child',turn:42}));
});
it('does not request a foreign report',()=>{
  state.membership='foreign';
  render(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child',turn:42}}/>);
  expect(screen.getByRole('alert').textContent).toContain('Could not open');
  expect(state.rpc).not.toHaveBeenCalled();
});

it.each(['ready','loading','foreign'])('returns to Threads in one click while %s',status=>{
  state.membership=status;state.back.mockClear();
  render(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);
  fireEvent.click(screen.getByRole('button',{name:'Back to tasks'}));
  expect(state.back).toHaveBeenCalledOnce();
});

const child=()=>render(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);
it('shows no resolved banner for an unresolved or unknown child',()=>{child();expect(screen.queryByText('This task is resolved.')).toBeNull();cleanup();state.marks={status:'loading',verified:{},marks:{}};child();expect(screen.queryByText('This task is resolved.')).toBeNull();cleanup();state.marks={status:'ready',verified:{thr_child:false},marks:{thr_child:true}};child();expect(screen.queryByText('This task is resolved.')).toBeNull();});
it('shows the resolved banner and reopens',async()=>{state.marks={status:'ready',verified:{thr_child:true},marks:{thr_child:true}};state.setResolved.mockResolvedValue(false);child();expect(screen.getByText('This task is resolved.')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Reopen'}));await waitFor(()=>expect(state.setResolved).toHaveBeenCalledExactlyOnceWith('thr_child',false));});
it('keeps the banner and shows an error when reopen fails',async()=>{state.marks={status:'ready',verified:{thr_child:true},marks:{thr_child:true}};state.setResolved.mockRejectedValue(new Error('no'));child();fireEvent.click(screen.getByRole('button',{name:'Reopen'}));expect(await screen.findByText('Could not reopen the task. Try again.')).toBeTruthy();expect(screen.getByText('This task is resolved.')).toBeTruthy();});
it('disables Reopen while pending',()=>{state.marks={status:'ready',verified:{thr_child:true},marks:{thr_child:true}};state.setResolved.mockReturnValue(new Promise(()=>{}));child();fireEvent.click(screen.getByRole('button',{name:'Reopen'}));expect((screen.getByRole('button',{name:'Reopen'}) as HTMLButtonElement).disabled).toBe(true);});
it('makes the chat read-only and puts the banner after it when resolved',()=>{state.marks={status:'ready',verified:{thr_child:true},marks:{thr_child:true}};const {container}=child();expect(screen.getByText('Chat thr_child readonly')).toBeTruthy();const chat=screen.getByText('Chat thr_child readonly'),banner=screen.getByText('This task is resolved.');expect(chat.compareDocumentPosition(banner)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();expect(container).toBeTruthy();});
it('keeps the composer when not resolved',()=>{child();expect(screen.getByText('Chat thr_child')).toBeTruthy();expect(screen.queryByText(/readonly/)).toBeNull();});

it('falls back while loading or when the title is unavailable',()=>{state.threadsStatus='loading';const view=child();expect(screen.getByTitle('Task')).toBeTruthy();state.threadsStatus='ready';state.title='';view.rerender(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);expect(screen.getByTitle('Task')).toBeTruthy();});

it.each([{taskManaged:true,ownerDirect:true,route:{hold:true}},{taskManaged:true,ownerDirect:false,route:{hold:false,returned:true}},{taskManaged:true,ownerDirect:false,route:{hold:false}}])('fresh and legacy task tabs have no Hand back action or stale control state: %j',(outcome)=>{
  state.outcome=outcome;child();expect(screen.queryByRole('button',{name:'Hand back'})).toBeNull();expect(screen.queryByText('Handed back to the coordinator')).toBeNull();expect(screen.getByText('Chat thr_child')).toBeTruthy();expect(state.rpc.mock.calls.some(c=>c[0]==='handBack')).toBe(false);
});

it('preserves the task frame while access and the resolved mark settle',()=>{
 state.membership='loading';state.marks={status:'loading',verified:{},marks:{}};
 const view=child(),frame=screen.getByTestId('child-tab'),body=frame.querySelector('.wp-child-body'),footer=frame.querySelector('.wp-child-footer');
 expect(screen.getByText('Checking task…')).toBeTruthy();expect(screen.queryByText('Chat thr_child')).toBeNull();
 state.membership='ready';state.marks={status:'ready',verified:{thr_child:true},marks:{thr_child:true}};
 view.rerender(<ChildTab coordinatorId="thr_coord" params={{threadId:'thr_child'}}/>);
 expect(screen.getByTestId('child-tab')).toBe(frame);expect(frame.querySelector('.wp-child-body')).toBe(body);expect(frame.querySelector('.wp-child-footer')).toBe(footer);
 expect(screen.getByText('Chat thr_child readonly')).toBeTruthy();
});
