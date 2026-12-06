// @vitest-environment jsdom
// Thread cards and restored tabs on a fake adapter.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ThreadCard, shortId } from "./ThreadCard";
import { Overview } from "./Overview";
import { ThreadTab } from "./tabs";
import { uiStore } from "./store";
import { makeAdapter, makeState, makeThread, makeWorld, withAdapter } from "./test-utils";
import type { FakeWorld } from "./test-utils";

const route = vi.hoisted(() => vi.fn());
vi.mock('./navigation-guard', () => ({ useGuardedNavigation: () => ({ route }) }));
beforeEach(() => { uiStore.reset(); route.mockClear(); });
afterEach(cleanup);

describe("ThreadCard", () => {
  function card(overrides: Partial<FakeWorld> = {}, id = "t1") {
    const world = makeWorld(overrides);
    const { adapter, calls } = makeAdapter(world);
    const ui = () => <ThreadCard attributes={{ id }} coordinatorId="coord" />;
    const view = render(withAdapter(adapter, ui()));
    return { world, calls, rerender: () => view.rerender(withAdapter(adapter, ui())) };
  }

  it("shows the glyph, title and the live status word", () => {
    const { world, rerender } = card({ threads: [makeThread({ id: "t1", title: "Build journal tab", status: "active" })] });
    expect(screen.getByTestId("card-title").textContent).toBe("Build journal tab");
    expect(screen.getByTestId("card").getAttribute("data-state")).toBe("working");
    expect(screen.getByTestId("card-state").textContent).toBe("In progress");
    world.threads = [makeThread({ id: "t1", title: "Build journal tab", status: "idle", hasPendingInteraction: true })];
    rerender();
    expect(screen.getByTestId("card").getAttribute("data-state")).toBe("needsYou");
    expect(screen.getByTestId("card-state").textContent).toBe("Waiting for you");
  });

  it("shows a helper by its own running/ended/failed word, never an owner state", () => {
    const { world, rerender } = card({ threads: [makeThread({ id: "d", title: "Direction", updatedAt: Date.now() }), makeThread({ id: "h", title: "Reviewer", parentId: "d", status: "active" })] }, "h");
    expect(screen.getByTestId("card-state").textContent).toBe("running");
    world.threads = [world.threads[0]!, makeThread({ id: "h", title: "Reviewer", parentId: "d", status: "error" })];
    rerender();
    expect(screen.getByTestId("card-state").textContent).toBe("failed");
    expect(screen.getByTestId("card").getAttribute("data-state")).toBe("failed");
  });

  it("shows no invented word on an Earlier thread", () => {
    card({ threads: [makeThread({ id: "t1", createdAt: 1_000 })], state: makeState({ directionCutover: 5_000_000 }) });
    expect(screen.getByTestId("card").getAttribute("data-state")).toBe("unknown");
    expect(screen.queryByTestId("card-state")).toBeNull();
  });

  it("shows Resolved when the thread is marked", () => {
    card({ threads: [makeThread({ id: "t1" })], marks: { t1: true } });
    expect(screen.getByTestId("card").getAttribute("data-state")).toBe("resolved");
    expect(screen.getByTestId("card-state").textContent).toBe("Resolved");
  });

  it("opens the compact resolved card without secondary controls", () => {
    const { calls } = card({ threads: [makeThread({ id: "t1", title: "Journal" })], marks: { t1: true } });
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
    expect(screen.queryByTestId("card-split")).toBeNull();
    fireEvent.click(screen.getByTestId("card-open"));
    expect(calls.open).toHaveBeenCalledWith("t1", expect.objectContaining({target: "auto"}));
  });

  it("opens through the chain with the thread title when the card is clicked", () => {
    const { calls } = card({ threads: [makeThread({ id: "t1", title: "Journal" })] });
    fireEvent.click(screen.getByRole("button", { name: "Open task Journal" }));
    expect(calls.open).toHaveBeenCalledWith("t1", expect.objectContaining({ title: "Journal", target: "auto", onError: expect.any(Function) }));
    expect(screen.queryByTestId("card-error")).toBeNull();
  });

  it("shows the open error under the card when every step failed, and drops it after a later success", () => {
    const { world, rerender } = card({ threads: [makeThread({ id: "t1" })], openOutcome: { opened: false, via: "none" } });
    fireEvent.click(screen.getByTestId("card-open"));
    expect(screen.getByTestId("card-error").textContent).toBe("Couldn't open the task. Try again.");
    world.openOutcome = { opened: true, via: "split" };
    rerender();
    fireEvent.click(screen.getByTestId("card-open"));
    expect(screen.queryByTestId("card-error")).toBeNull();
  });

  it("offers scoped recovery when the thread is not found", () => {
    card({ threads: [] }, "thr_abcdefghijklmnopqrstuvwxyz");
    expect(screen.getByTestId("card-missing").textContent).toContain("Could not find");
    expect(screen.getByRole("button", { name: "Find task" })).toBeTruthy();
  });

  it("shows a skeleton while the thread list loads, not 'not found'", () => {
    card({ threadsStatus: "loading" });
    expect(screen.getByTestId("card-loading")).toBeTruthy();
    expect(screen.queryByTestId("card-missing")).toBeNull();
  });

  it("keeps a long title on one line without a visual tooltip", () => {
    const title = "x".repeat(300);
    card({ threads: [makeThread({ id: "t1", title })] });
    expect(screen.getByTestId("card-title").className).toContain("truncate");
    const label=screen.getByTestId("card-title");Object.defineProperties(label,{scrollWidth:{value:300},clientWidth:{value:100}});
    fireEvent.mouseEnter(screen.getByTestId("card-open"));
    expect(screen.getByTestId("card-open").hasAttribute("data-tooltip")).toBe(false);
  });

  it("shortens ids", () => {
    expect(shortId("thr_short")).toBe("thr_short");
    expect(shortId("thr_y4rxhzgncf_extra")).toBe("thr_y4rxhzgn…");
  });
});



describe("ThreadTab", () => {
  it("shows a neutral state for legacy parameters", () => {
    const world = makeWorld({ threads: [makeThread({ id: "t9", title: "Nine" })] });
    const { adapter } = makeAdapter(world);
    render(withAdapter(adapter, <ThreadTab threadId="coord" params={{ threadId: "t9" }} />));
    expect(screen.getByText("Open this task from Tasks")).toBeTruthy();
  });

  it("shows the Overview list when the launcher is used without a thread", () => {
    const world = makeWorld({ threads: [makeThread({ id: "t9", title: "Nine" })] });
    const { adapter } = makeAdapter(world);
    render(withAdapter(adapter, <ThreadTab threadId="coord" params={null} />));
    expect(screen.getByTestId("overview")).toBeTruthy();
  });
});

it('does not invent an Idle card glyph or group when resolution is unavailable',()=>{
  const {adapter}=makeAdapter(makeWorld({threads:[makeThread({id:'t1'})],marksStatus:'error',marks:{t1:true}}));
  render(withAdapter(adapter,<ThreadCard attributes={{id:'t1'}} coordinatorId="coord"/>));
  expect(screen.getByTestId('card').hasAttribute('data-state')).toBe(false);expect(screen.getByRole('status').textContent).toBe('Resolution status unavailable');
  expect(screen.getByTestId('card').querySelector('.wp-status-glyph')).toBeNull();
});

it('offers compact Profiles link and coordinator actions in the Threads header',async()=>{

  const world=makeWorld({state:{...makeWorld().state,implicitProfile:true} as any});const {adapter,calls}=makeAdapter(world);
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  fireEvent.click(screen.getByRole('button',{name:'Set up profiles'}));expect(route).toHaveBeenCalledWith('p/proj/context/profiles');
  expect(screen.queryByText(/No profiles.json/)).toBeNull();
  expect(screen.queryByRole('button',{name:'Restart'})).toBeNull();expect(calls.restart).not.toHaveBeenCalled();
});

it('does not offer Replace Project chat in Overview',async()=>{
  const {adapter}=makeAdapter(makeWorld());
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  expect(screen.queryByRole('button',{name:/Replace Project chat/})).toBeNull();
});

it('defers archive demand when resolving a task card',()=>{
  const world=makeWorld({threads:[makeThread({id:'thr_arch',title:'Archived',archivedAt:123})]});
  const {adapter}=makeAdapter(world);const original=adapter.useProjectThreads;
  const request=vi.fn(original);adapter.useProjectThreads=request;
  render(withAdapter(adapter,<ThreadCard attributes={{id:'thr_arch'}} coordinatorId="thr_coord"/>));
  expect(request).toHaveBeenCalledWith('thr_coord',true,true,false);
  expect(screen.getByRole('button',{name:'Open task Archived'})).toBeTruthy();
});

it('opens a Threads row in the center and modified activation in a browser tab',async()=>{
  const browser=vi.spyOn(window,'open').mockReturnValue(null);
  const {adapter,calls}=makeAdapter(makeWorld({threads:[makeThread({id:'child',title:'Child',href:'/host-child',updatedAt:Date.now()})]}));
  render(withAdapter(adapter,<Overview coordinatorId="coord"/>));
  // An idle child sits in On hold, which starts collapsed.
  fireEvent.click(screen.getByRole('button',{name:/^On hold/}));
  const row=screen.getByRole('button',{name:/Child/});
  fireEvent.click(row);expect(calls.open).toHaveBeenLastCalledWith('child',expect.objectContaining({target:'auto',title:'Child'}));
  fireEvent.keyDown(row,{key:'Enter',ctrlKey:true});expect(browser).toHaveBeenCalledWith('/host-child','_blank','noopener,noreferrer');expect(calls.open).toHaveBeenCalledOnce();browser.mockRestore();
});

it('opens a resolved card in the center without extra actions',()=>{
  const {adapter,calls}=makeAdapter(makeWorld({threads:[makeThread({id:'thr_child',title:'Example'})],marks:{thr_child:true}}));
  render(withAdapter(adapter,<ThreadCard attributes={{id:'thr_child'}} coordinatorId="thr_coord"/>));
  expect(screen.queryByRole('button',{name:/open in view/i})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Open task Example'}));
  expect(calls.open).toHaveBeenCalledWith('thr_child',expect.objectContaining({target:'auto'}));
});

it('does not render usage on overview rows or cards even when old usage hooks return data',()=>{
  const world=makeWorld({threads:[makeThread({id:'t1',title:'Retirement fixture'})]});
  const {adapter}=makeAdapter(world);
  Object.assign(adapter,{useThreadUsage:()=>({status:'ready',data:{usedTokens:60,modelContextWindow:100}}),useBurnUsage:()=>({status:'ready',data:{label:'$4.20'}})});
  const view=render(withAdapter(adapter,<><Overview coordinatorId="coord"/><ThreadCard attributes={{id:'t1'}} coordinatorId="coord"/></>));
  expect(view.container.textContent).not.toMatch(/60%|\$4\.20/);
});

it.each(['runtime','waiting-for-input','none','unread-success'])('preserves card unread presentation for %s while rows retain the unread fact', indicator=>{
 const world=makeWorld({threads:[makeThread({id:'card-unread',isUnread:true,indicator:indicator as import('../types').ThreadIndicator})]});
 const {adapter}=makeAdapter(world);
 render(withAdapter(adapter,<ThreadCard attributes={{id:'card-unread'}} coordinatorId="coord"/>));
 expect(screen.getByTestId('card').querySelector('[data-status-icon=unread]')!==null).toBe(indicator==='unread-success');
});

it('does not demand the global archive for a missing inline task until history is requested',()=>{
 const world=makeWorld({threads:[]});const {adapter}=makeAdapter(world);const demand=vi.fn();
 adapter.useProjectThreads=(_id,_include,_details,load)=>{demand(load);return {status:'ready',threads:[],archive:{status:'loading',deferred:!load,retry:vi.fn()}};};
 render(withAdapter(adapter,<ThreadCard attributes={{id:'old-task'}} coordinatorId="coord"/>));
 expect(demand).toHaveBeenLastCalledWith(false);expect(screen.queryByTestId('card-loading')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Load history'}));expect(demand).toHaveBeenLastCalledWith(true);expect(screen.getByTestId('card-loading')).toBeTruthy();
});

it.each(['loading','error'] as const)('does not offer archive for an unresolved active-list %s',status=>{
 const {adapter}=makeAdapter(makeWorld({threads:[]}));
 adapter.useProjectThreads=()=>({status,threads:[],archive:{status:'loading',deferred:true,retry:vi.fn()}});
 render(withAdapter(adapter,<ThreadCard attributes={{id:'active-task'}} coordinatorId="coord"/>));
 expect(screen.queryByRole('button',{name:'Load history'})).toBeNull();
 if(status==='loading')expect(screen.getByTestId('card-loading')).toBeTruthy();else expect(screen.getByRole('alert')).toBeTruthy();
});
