// @vitest-environment jsdom
// Owner decisions of 2026-12-05 for the redesigned board (openspec change board-redesign).
import {afterEach,describe,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {Overview} from './Overview';
import {withCountdowns} from './board-turns';
import {nextRead,toCountdowns,type Countdown,type CountdownAction} from './continuations';
import {MERGED_ENV,makeAdapter,makeState,makeThread,makeWorld,withAdapter} from './test-utils';
import {uiStore} from './store';
import {strings} from './strings';
import {failureReason,type JudgedEnding} from '../thread-turn';
import {AUTOMATIC_REPORT_PREFIX,ownerSummary} from '../server/work-outcome-view';

vi.mock('./navigation-guard',()=>({useGuardedNavigation:()=>({route:vi.fn()})}));
afterEach(()=>{cleanup();uiStore.reset();vi.useRealTimers();});

const at=22;
const idle=(id:string,props:Partial<ReturnType<typeof makeThread>>={})=>makeThread({id,title:id,parentId:null,status:'idle',latestAttentionAt:at,environmentId:MERGED_ENV,...props});

describe('countdown rows (Continue now and Stop)',()=>{
  function board(countdowns:Record<string,Countdown>,options:{act?:(id:string,action:CountdownAction)=>Promise<void>;judged?:Record<string,JudgedEnding>}={}){
    const thread=idle('waiting');
    const {adapter}=makeAdapter(makeWorld({threads:[thread]}));
    if(options.judged)adapter.useJudgedEndings=()=>({status:'ready',data:options.judged!});
    const read=vi.fn((_ids:readonly string[],_revision:string)=>({data:countdowns,...(options.act?{act:options.act}:{})}));
    adapter.useContinuations=read;
    render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
    return {thread,read};
  }
  it('offers both buttons on a Nudger countdown and sends each action for that thread',async()=>{
    vi.useFakeTimers({now:1_000_000});
    const send=vi.fn(async()=>{});
    const {read}=board({waiting:{state:'countdown',dueAt:1_000_000+30_000,checkIn:false}},{act:send});
    expect(read.mock.calls[0]![0]).toEqual(['waiting']);
    const row=within(screen.getByRole('region',{name:'Continuing without you'})).getByTestId('thread-card');
    expect(within(row).getByTestId('row-reason').textContent).toBe('Continues on its own in 30s');
    await act(async()=>{fireEvent.click(within(row).getByRole('button',{name:'Continue now'}));});
    await act(async()=>{fireEvent.click(within(row).getByRole('button',{name:'Stop'}));});
    expect(send.mock.calls).toEqual([['waiting','now'],['waiting','stop']]);
    expect(within(row).queryByTestId('row-action')).toBeNull();
  });
  it('says so in plain words when the action fails',async()=>{
    const failing=vi.fn(async()=>{throw new Error('nudger: 500 internal');});
    board({waiting:{state:'countdown',dueAt:Date.now()+30_000,checkIn:false}},{act:failing});
    await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Stop'}));});
    expect(screen.getByTestId('countdown-error').textContent).toBe('Couldn’t reach automatic continuation. Try again.');
  });
  it('shows no buttons when Nudger cannot be read, after the countdown is sent, or when S1 owns the ending',()=>{
    board({waiting:{state:'countdown',dueAt:Date.now()+30_000,checkIn:false}});
    expect(screen.queryByTestId('countdown-now')).toBeNull();cleanup();
    // Without Now/Stop the state is the glyph alone: no reason line outside Your turn (owner, 2026-12-05).
    board({waiting:{state:'sent',checkIn:false}},{act:async()=>{}});
    expect(screen.queryByTestId('row-reason')).toBeNull();
    expect(screen.queryByTestId('countdown-stop')).toBeNull();cleanup();
    board({waiting:{state:'stopped',checkIn:false}},{act:async()=>{}});
    const hold=screen.queryByRole('button',{name:/^On hold/});if(hold?.getAttribute('aria-expanded')==='false')fireEvent.click(hold);
    expect(screen.getByTestId('thread-card')).toBeTruthy();
    expect(screen.queryByTestId('row-reason')).toBeNull();
    expect(screen.queryByTestId('countdown-now')).toBeNull();cleanup();uiStore.reset();
    board({waiting:{state:'countdown',dueAt:Date.now()+30_000,checkIn:false}},{act:async()=>{},judged:{waiting:{kind:'scheduled',messageAt:20,attentionAt:at,dueAt:Date.now()+50_000}}});
    expect(screen.queryByTestId('row-reason')).toBeNull();
    expect(screen.queryByTestId('countdown-now')).toBeNull();
  });
  it('merges a Nudger countdown only into an idle thread without a current S1 ending',()=>{
    const threads=[idle('a'),idle('b'),idle('c',{status:'active'}),idle('d'),idle('e',{latestAttentionAt:undefined})];
    const s1:Record<string,JudgedEnding>={b:{kind:'finished',messageAt:20,attentionAt:at},d:{kind:'finished',messageAt:20,attentionAt:at-1}};
    const merged=withCountdowns(threads,s1,{a:{state:'countdown',dueAt:5,checkIn:false},b:{state:'countdown',dueAt:5,checkIn:false},c:{state:'sent',checkIn:false},d:{state:'sent',checkIn:false},e:{state:'sent',checkIn:false}});
    expect(merged).toEqual({...s1,a:{kind:'scheduled',messageAt:at,attentionAt:at,dueAt:5},d:{kind:'sent',messageAt:at,attentionAt:at}});
    expect(withCountdowns(threads,s1,{a:{state:'assessing',checkIn:false}})).toBe(s1);
    expect(withCountdowns(threads,s1,{a:{state:'stopped',checkIn:false}})).toEqual({...s1,a:{kind:'stopped',messageAt:at,attentionAt:at}});
  });
  it('corrects the engine clock and re-reads only while something is transient',()=>{
    expect(toCountdowns({a:{state:'countdown',sendAt:150,totalMs:60,checkIn:true,updatedAt:100},b:{state:'idle',sendAt:null,totalMs:null,checkIn:false,updatedAt:1},c:{state:'assessing',sendAt:null,totalMs:null,checkIn:false,updatedAt:1},
      d:{state:'skipped',sendAt:null,totalMs:null,checkIn:false,updatedAt:1,stoppedByOperator:true},e:{state:'skipped',sendAt:null,totalMs:null,checkIn:false,updatedAt:1}},1_000))
      .toEqual({a:{state:'countdown',dueAt:1_050,checkIn:true},c:{state:'assessing',checkIn:false},d:{state:'stopped',checkIn:false}});
    expect(nextRead({d:{state:'stopped',checkIn:false}},0)).toBeNull();
    expect(nextRead({},0)).toBeNull();
    expect(nextRead({a:{state:'countdown',dueAt:10_000,checkIn:false}},4_000)).toBe(7_500);
    expect(nextRead({a:{state:'countdown',dueAt:10_000,checkIn:false},b:{state:'assessing',checkIn:false}},4_000)).toBe(2_000);
  });
});

describe('Close merged',()=>{
  it('names the bulk action Close merged',()=>{
    const thread=idle('done');
    const {adapter}=makeAdapter(makeWorld({threads:[thread]}));
    adapter.useJudgedEndings=()=>({status:'ready',data:{done:{kind:'finished',messageAt:20,attentionAt:at,completedPlan:{runId:'done',messageId:'after-plan',messageRevision:4,planRevision:3,steps:['Ship']}}}});
    adapter.useThreadPlans=ids=>({status:'ready',requestedThreadIds:ids,loadedThreadIds:ids,errors:{},refresh:async()=>{},plans:Object.fromEntries(ids.map(threadId=>[threadId,{threadId,revision:1,ownAttention:'none' as const,attentionInteractionIds:[],unboundInteractionIds:[],historyTruncated:false,previousPlans:[],current:null}]))});
    render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
    expect(screen.getByTestId('resolve-landed').textContent).toBe('Close merged');
    expect(screen.queryByText(/Resolve landed/)).toBeNull();
  });
});

describe('notices',()=>{
  it('keeps blocking notices on top and informational ones in the footnote under the list',()=>{
    const {adapter}=makeAdapter(makeWorld({threads:[idle('t')],state:makeState({paused:true,profilesExcluded:2,configurationNotices:['x']})}));
    render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
    fireEvent.click(screen.getByRole('button',{name:/^On hold/}));
    const row=screen.getByTestId('row');
    expect(screen.getByTestId('banner-paused').compareDocumentPosition(row)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for(const id of ['banner-profiles','banner-notices'])expect(screen.getByTestId(id).compareDocumentPosition(row)&Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(screen.getByTestId('banner-profiles').closest('footer')).not.toBeNull();
  });
  it('never puts a command, id, file path or raw error into board copy',()=>{
    const owner=Object.entries(strings).filter(([key])=>/^(board|banner|git)\./.test(key)||key==='task.refreshError');
    expect(owner.length).toBeGreaterThan(20);
    const leak=/\bbb |--|\{projectId\}|\{path\}|\.json|\bthr_|\bproj_|[\w-]+\/[\w-]+|: *$/;
    expect(owner.filter(([,value])=>leak.test(value))).toEqual([]);
  });
});

describe('failure and result copy',()=>{
  it.each([
    ['Provider returned 429 Too Many Requests',false,undefined,'Stopped · the provider’s rate limit was reached'],
    ['401 Unauthorized: token expired',true,undefined,'Stopped twice · access was lost'],
    ['model gpt-x not found',false,undefined,'Stopped · the model is unavailable'],
    ['ECONNRESET at socket.js:12 {"error":"x"}',false,undefined,'Stopped with an error'],
    [undefined,true,undefined,'Stopped twice with an error'],
    [undefined,false,'Contrast check failed','Stopped · Contrast check failed'],
  ] as const)('maps %j to plain words',(raw,twice,reported,expected)=>{
    expect(failureReason(raw,twice,reported)).toBe(expected);
  });
  it('strips the automatic-report caveat from a result summary',()=>{
    expect(ownerSummary(AUTOMATIC_REPORT_PREFIX+'Shipped the page ')).toBe('Shipped the page');
    expect(ownerSummary(AUTOMATIC_REPORT_PREFIX)).toBeUndefined();
    expect(ownerSummary('Done')).toBe('Done');
  });
});
