// The unified working rule (src/working.ts): own turn OR open descendant's turn OR fresh background on self/descendant.
// The sidebar rolls descendants into the root row; the board lists them as details; both read the same predicate.
import {describe,expect,it} from 'vitest';
import {BACKGROUND_QUIET_WINDOW_MS} from '../background-activity';
import {projectTurns,threadTurn} from '../thread-turn';
import {ownWorking,workingIds} from '../working';
import {sidebarSubtree} from './Sidebar';
import {makeThread} from './test-utils';

const NOW=10_000_000_000;
const fresh={backgroundCommands:1,updatedAt:NOW-60_000};
const stale={backgroundCommands:1,updatedAt:NOW-BACKGROUND_QUIET_WINDOW_MS-60_000,backgroundActivityAt:NOW-BACKGROUND_QUIET_WINDOW_MS-1};
const sidebarMark=(threads:ReturnType<typeof makeThread>[],id:string,resolved:Record<string,unknown>={})=>{
  return threadTurn(threads.find(t=>t.id===id)!,undefined,undefined,NOW,sidebarSubtree(threads,resolved,NOW)(id)).mark;
};

describe('sidebar row: the root reads its subtree',()=>{
  it('(1) parent idle, child turn running -> parent working',()=>{
    const threads=[makeThread({id:'p',parentId:null,updatedAt:NOW-86_400_000}),makeThread({id:'c',parentId:'p',status:'active'})];
    expect(sidebarMark(threads,'p')).toBe('working');
  });
  it('a stopping turn still works: the row and its parent read Working',()=>{
    const threads=[makeThread({id:'p',parentId:null}),makeThread({id:'c',parentId:'p',status:'stopping'})];
    expect(sidebarMark(threads,'c')).toBe('working');
    expect(sidebarMark(threads,'p')).toBe('working');
  });
  it('a running grandchild rolls up through an idle child',()=>{
    const threads=[makeThread({id:'p',parentId:null}),makeThread({id:'c',parentId:'p'}),makeThread({id:'g',parentId:'c',status:'starting'})];
    expect([...workingIds(threads,undefined,NOW)].sort()).toEqual(['c','g','p']);
    expect(sidebarMark(threads,'p')).toBe('working');
  });
  it('(2) child idle with fresh background -> child and parent working',()=>{
    const threads=[makeThread({id:'p',parentId:null,updatedAt:NOW-86_400_000}),makeThread({id:'c',parentId:'p',...fresh})];
    expect(sidebarMark(threads,'p')).toBe('working');
    expect(sidebarMark(threads,'c')).toBe('working');
    expect(threadTurn(threads[1]!,undefined,undefined,NOW).mark).toBe('working');
  });
  it('root with its own fresh background -> working',()=>{
    expect(sidebarMark([makeThread({id:'p',parentId:null,...fresh})],'p')).toBe('working');
  });
  it('no false working: background quiet for more than 30 minutes',()=>{
    const threads=[makeThread({id:'p',parentId:null,...stale}),makeThread({id:'c',parentId:'p',...stale})];
    expect(ownWorking(threads[1]!,NOW)).toBe(false);
    expect(sidebarMark(threads,'p')).toBeNull();
    expect(sidebarMark(threads,'c')).toBeNull();
  });
  it('no false working: a closed (archived or resolved) descendant contributes nothing',()=>{
    const archived=[makeThread({id:'p',parentId:null}),makeThread({id:'c',parentId:'p',...fresh,archivedAt:NOW-1})];
    expect(sidebarMark(archived,'p')).toBeNull();
    const resolved=[makeThread({id:'p',parentId:null}),makeThread({id:'c',parentId:'p',...fresh}),makeThread({id:'g',parentId:'c',status:'active'})];
    // c is resolved and idle: its branch is closed, so neither its background nor g's turn reaches p.
    expect(sidebarMark(resolved,'p',{c:1})).toBeNull();
  });
  it('needsYou and failed still win over working',()=>{
    const asking=[makeThread({id:'p',parentId:null,hasPendingInteraction:true}),makeThread({id:'c',parentId:'p',status:'active'})];
    expect(sidebarMark(asking,'p')).toBe('needsYou');
    const failed=[makeThread({id:'p',parentId:null,status:'error'}),makeThread({id:'c',parentId:'p',status:'active'})];
    expect(sidebarMark(failed,'p')).toBe('failed');
  });
});

describe('sidebar row: needs you rolls up from subthreads (owner card 2026-11-26)',()=>{
  it('an idle root whose grandchild asks reads Needs you',()=>{
    const threads=[makeThread({id:'p',parentId:null}),makeThread({id:'c',parentId:'p'}),makeThread({id:'g',parentId:'c',hasPendingInteraction:true})];
    expect(sidebarMark(threads,'p')).toBe('needsYou');
    expect(sidebarMark(threads,'c')).toBe('needsYou');
  });
  it('a child waiting for input beats a working root and a failed root',()=>{
    const working=[makeThread({id:'p',parentId:null,status:'active'}),makeThread({id:'c',parentId:'p',indicator:'waiting-for-input'})];
    expect(sidebarMark(working,'p')).toBe('needsYou');
    const failed=[makeThread({id:'p',parentId:null,status:'error'}),makeThread({id:'c',parentId:'p',hasPendingInteraction:true})];
    expect(sidebarMark(failed,'p')).toBe('needsYou');
  });
  it('a closed (archived) asking descendant contributes nothing',()=>{
    const threads=[makeThread({id:'p',parentId:null}),makeThread({id:'c',parentId:'p',hasPendingInteraction:true,archivedAt:NOW-1})];
    expect(sidebarMark(threads,'p')).toBeNull();
  });
  it('descendant failure and unread stay their own',()=>{
    const threads=[makeThread({id:'p',parentId:null}),makeThread({id:'c',parentId:'p',status:'error'}),makeThread({id:'d',parentId:'p',isUnread:true})];
    expect(sidebarMark(threads,'p')).toBeNull();
  });
});

describe('board: members follow the same rule',()=>{
  it('an idle child with fresh background puts its family under Continuing with a working detail',()=>{
    const threads=[makeThread({id:'root',parentId:'coord',updatedAt:NOW-86_400_000}),makeThread({id:'child',parentId:'root',...fresh})];
    const [family]=projectTurns(threads,'coord',undefined,{},{},NOW);
    expect(family?.group).toBe('Continuing without you');
    expect(family?.details.map(d=>[d.thread.id,d.fact.mark])).toEqual([['child','working']]);
  });
  it('stale background leaves the family on hold',()=>{
    const threads=[makeThread({id:'root',parentId:'coord',...stale}),makeThread({id:'child',parentId:'root',...stale})];
    const [family]=projectTurns(threads,'coord',undefined,{},{},NOW);
    expect(family?.group).toBe('On hold');
    expect(family?.details.some(d=>d.fact.mark==='working')).toBe(false);
  });
});
