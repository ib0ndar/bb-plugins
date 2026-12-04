// @vitest-environment jsdom
import {renderHook,act,cleanup} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
const sdk=vi.hoisted(()=>({closed:false,calls:vi.fn()}));
vi.mock('@get-bb/plugin-sdk/app',async original=>({...await original<typeof import('@get-bb/plugin-sdk/app')>(),
 useBbContext:()=>({threadId:'task',projectId:'project'}),useRpc:()=>({call:sdk.calls}),
 experimental_useTabVisible:()=>true,useRealtime:()=>{},useRealtimeConnectionState:()=> 'connected',
}));
import {appAdapter,resetMarksStore} from './bb-adapter-app';
import {BACKSTOP_POLL_MS} from './app/poll';
afterEach(()=>{cleanup();resetMarksStore();vi.useRealTimers();});
it('mounted Board marks recover closure without a realtime event',async()=>{
 vi.useFakeTimers();sdk.closed=false;
 sdk.calls.mockReset().mockImplementation(async(method:string)=>method==='taskGates'?{gates:{task:{threadId:'task',projectId:'project',coordinatorId:'c',resolved:sdk.closed}},errors:[]}:{});
 const view=renderHook(()=>appAdapter.useResolved(['task'],false,false));
 await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
 expect(view.result.current.marks.task).toBe(false);
 sdk.closed=true;sdk.calls.mockClear();
 // The state signal is the fast path (P8); a missed one recovers on the shared backstop, not on a 4 s poll.
 await act(async()=>{await vi.advanceTimersByTimeAsync(31000);});
 expect(sdk.calls.mock.calls.some(([method])=>method==='taskGates')).toBe(false);
 await act(async()=>{await vi.advanceTimersByTimeAsync(BACKSTOP_POLL_MS-31000);});
 expect(sdk.calls.mock.calls.some(([method])=>method==='taskGates')).toBe(true);
 expect(view.result.current.marks.task).toBe(true);
});
