import { describe, expect, it } from "vitest";
import { buildDirectionModel, nodeResultLine, type ModelNode } from "./direction-model";

const NOW = 20 * 86_400_000, CUT = 5 * 86_400_000;
const node = (id: string, parentId: string | null, over: Partial<ModelNode> = {}): ModelNode => ({ id, parentId, title: id, createdAt: CUT + 1, activityAt: NOW - 1000, managed: true, status: "idle",
  pending: false, queued: "none", backgroundWork: false, archived: false, resolved: false, ...over });
const build = (nodes: ModelNode[], cutover: number | null = CUT) => buildDirectionModel("coord", nodes, { now: NOW, ...(cutover === null ? {} : { cutover }) });

describe("depth rule", () => {
  it("a managed depth-1 child is a direction; deeper threads are its helpers", () => {
    const m = build([node("d", "coord"), node("rev", "d", { role: "reviewer" }), node("cli", "rev")]);
    expect(m.roles).toMatchObject({ d: { role: "direction", rootId: "d" }, rev: { role: "helper", rootId: "d" }, cli: { role: "helper", rootId: "d" } });
    expect([...m.ready, ...m.working, ...m.needsYou].map(r => r.id)).toEqual(["d"]);
  });
  it("an unmanaged depth-1 child is Earlier, not a direction", () => {
    const m = build([node("u", "coord", { managed: false })]);
    expect(m.roles.u!.role).toBe("earlier");
    expect(m.ready.map(r => r.id)).toEqual(["u"]);
    expect(m.ready[0]?.earlier).toBeDefined();
  });
  it("a child created before the cutover is Earlier even when managed", () => {
    const m = build([node("old", "coord", { createdAt: CUT - 1 })]);
    expect(m.ready.map(r => r.id)).toEqual(["old"]);
  });
  it("a direction created under owner-only-resolve before this activation stays a direction", () => {
    expect(build([node("mid", "coord", { createdAt: CUT })]).ready.map(r => r.id)).toEqual(["mid"]);
  });
  it("a missing cutover mark does not demote managed children", () => {
    expect(build([node("d", "coord", { createdAt: 1 })], null).ready.map(r => r.id)).toEqual(["d"]);
  });
  it("a resolved Earlier thread goes to Resolved, not Earlier", () => {
    const m = build([node("old", "coord", { managed: false, resolved: true })]);
    expect(m.resolved.map(r => r.id)).toEqual(["old"]);
    expect([...m.needsYou,...m.ready,...m.working,...m.waiting,...m.failed,...m.resolved].filter(r=>r.id === "u" || r.id === "old")).toHaveLength(1);
  });
});

describe("grouping and counts", () => {
  it("helpers never become rows; their question surfaces on the direction", () => {
    const m = build([node("d", "coord"), node("rev", "d", { role: "reviewer", pending: true, question: "Keep it?" })]);
    expect(m.needsYou).toHaveLength(1);
    expect(m.needsYou[0]).toMatchObject({ id: "d", openId: "rev", chips: [{ kind: "asks", role: "reviewer", line: "Keep it?" }] });
    expect(m.attention).toBe(1);
  });
  it("a question on an Earlier thread also shows in Needs you and is counted", () => {
    const m = build([node("u", "coord", { managed: false }), node("h", "u", { role: "probe", pending: true, question: "Which?" })]);
    expect(m.needsYou[0]).toMatchObject({ id: "u", openId: "h", earlier: { role: "thread" }, chips: [{kind: "asks", role: "probe", line: "Which?"}] });
    expect([...m.needsYou,...m.ready,...m.working,...m.waiting,...m.failed,...m.resolved].filter(r=>r.id === "u" || r.id === "old")).toHaveLength(1);
    expect(m.attention).toBe(1);
  });
  it("sorts groups by recent activity and splits Quiet out of Ready", () => {
    const m = build([node("a", "coord", { activityAt: NOW - 5000 }), node("b", "coord", { activityAt: NOW - 1000 }), node("q", "coord", { activityAt: NOW - 4 * 86_400_000 })]);
    expect(m.ready.map(r => r.id)).toEqual(["b", "a"]);
    expect(m.quiet.map(r => r.id)).toEqual(["q"]);
  });
  it("a running helper puts a Ready-looking direction into Working with the helper count", () => {
    const m = build([node("d", "coord"), node("h", "d", { status: "active" })]);
    expect(m.working[0]).toMatchObject({ id: "d", running: 1 });
  });
  it("carries the last result line on Ready rows", () => {
    expect(build([node("d", "coord", { lastResult: 'merged a1b2c3',turnOutcome:{latestWorkTurn:'t',running:false,state:'none',hasAnyOutcome:false} })]).ready[0]!.resultLine).toBe("merged a1b2c3");
  });
  it("progress (next self or helper) still shows its summary as the result line", () => {
    const outcome = { outcomeId: "o", threadId: "d", summary: "tests running", kind: "result" as const, createdAt: 2, next: "helper" as const };
    expect(nodeResultLine(node("d", "coord", { lastResult: "older prose", turnOutcome: { latestWorkTurn: "t", running: false, state: "outcome", outcome, hasAnyOutcome: true } }))).toBe("tests running");
  });
  it("is cycle safe", () => {
    expect(() => build([node("a", "coord"), node("b", "a"), node("c", "b", { parentId: "a" })])).not.toThrow();
  });
});

describe("stale background mark (stale-background-signal)", () => {
  const route = (since: number, notified = true) => ({ loop: false, retrying: false, retried: false, failedTwice: false, deliveryFailed: false, staleBackground: { since, tasks: 1, notified } });
  it("a helper's mark shows on its direction's row with the earliest start, still Working", () => {
    const m = build([node("d", "coord", { status: "active" }), node("h1", "d", { route: route(NOW - 10 * 60_000) }), node("h2", "d", { route: route(NOW - 30 * 60_000, false) })]);
    expect(m.working[0]!.chips).toEqual([{ kind: "staleBackground", minutes: 30, notified: false }]);
  });
  it("a resolved or archived thread's mark is ignored, and a plain direction has no chip", () => {
    const m = build([node("d", "coord", { status: "active" }), node("h1", "d", { route: route(NOW - 30 * 60_000), resolved: true }), node("h2", "d", { route: route(NOW - 30 * 60_000), archived: true })]);
    expect(m.working[0]!.chips).toEqual([]);
  });
});

it('ignores pending and execution facts of resolved helpers',()=>{const m=build([node('d','coord'),node('h','d',{resolved:true,pending:true,status:'active'})]);expect(m.ready.map(r=>r.id)).toEqual(['d']);expect(m.attention).toBe(0);});
describe('agent counts without parent roll-up',()=>{
  it('counts a helper question once while the parent row still needs the owner',()=>{
    const m=build([node('d','coord'),node('q','d',{pending:true})]);
    expect(m.needsYou).toHaveLength(1);
    expect(m.agents).toMatchObject({needsYou:1,ready:1,working:0});
  });
  it('keeps waiting, failures and resolved separate from working',()=>{
    const m=build([node('d','coord'),node('w','d',{queued:'waiting'}),node('f','d',{status:'error'}),node('r','d',{resolved:true})]);
    expect(m.agents).toMatchObject({waiting:1,failed:1,resolved:1,ready:1,working:0});
  });
  it('counts two questions on one direction twice, not as a single rolled-up row',()=>{
    const m=build([node('d','coord'),node('q1','d',{pending:true}),node('q2','d',{pending:true})]);
    expect(m.needsYou).toHaveLength(1);expect(m.agents.needsYou).toBe(2);
  });
});

it('retains the coordinator loop blocker without owner attention',()=>{const m=build([node('d','coord',{route:{loop:true,retrying:false,retried:false,failedTwice:false,deliveryFailed:false}})]);expect(m.agents.needsYou).toBe(0);expect(m.ready[0]?.chips).toContainEqual({kind:"looping"});});
it('counts a live helper by its own facts even when its direction is closed',()=>{const m=build([node('d','coord',{resolved:true}),node('h','d',{status:'active'})]);expect(m.resolved).toHaveLength(1);expect(m.agents).toMatchObject({resolved:1,working:1});});

it('counts one reviewable direction and treats its four finished helpers as ended',()=>{
 const m=build([node('d','coord'),...Array.from({length:4},(_,i)=>node(`h${i}`,'d'))]);
 expect(m.ready).toHaveLength(1);
 expect(m.ready[0]?.helpers.map(h=>h.state)).toEqual(['ended','ended','ended','ended']);
 expect(m.agents.ready).toBe(1);
});

it('does not count finished descendants of Earlier roots as reviewable agents',()=>{
 const m=build([node('earlier','coord',{managed:false}),node('h','earlier'),node('deep','h')]);
 expect(m.ready[0]?.helpers.map(h=>h.state)).toEqual(['ended','ended']);
 expect(m.agents.ready).toBe(1);
});

// Execution counts must follow native status, never retained work hints.
describe('current execution counts', () => {
  it('counts fresh background work as working, by the shared rule (src/working.ts)', () => {
    const m = build([node('run','coord',{status:'active'}), ...['a','b','c'].map(id=>node(id,'coord',{backgroundWork:true})), node('idle','coord')]);
    expect(m.agents.working).toBe(4);
    expect(m.working.map(r=>r.id).sort()).toEqual(['a','b','c','run']);
    expect(m.ready.map(r=>r.id)).toEqual(['idle']);
  });
  it('counts helpers once without counting the idle parent roll-up', () => {
    const m=build([node('d','coord'),node('h','d',{status:'active'}),node('queued','d',{status:'pending',queued:'waiting'})]);
    expect(m.agents.working).toBe(1);
    expect(m.working[0]?.running).toBe(1);
  });
  it.each(['starting','active','stopping','idle','error','pending'] as const)('rebuilds after transition to %s', status => {
    // `backgroundWork` is already the fresh-idle fact; on a non-idle thread the producer never sets it.
    const m=build([node('d','coord',{status,backgroundWork:status==='idle'})]);
    expect(m.agents.working).toBe(['starting','active','stopping','idle'].includes(status)?1:0);
  });
  it('a native question overrides retained work and execution',()=>{
    expect(build([node('d','coord',{status:'active',pending:true,backgroundWork:true})]).agents.working).toBe(0);
  });
});

it('scopes rebuilt execution to the selected coordinator without retaining previous counts',()=>{
 const nodes=[node('old','coord',{status:'active'}),node('new','replacement',{status:'idle'})];
 expect(build(nodes).agents.working).toBe(1);
 expect(buildDirectionModel('replacement',nodes,{now:NOW}).agents.working).toBe(0);
 expect(buildDirectionModel('other-project',[],{now:NOW}).agents.working).toBe(0);
});
