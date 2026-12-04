import { describe, expect, it } from "vitest";
import type { ProjectConfig, ThreadInfo } from "../types";
import { coordinatorState, reachedCaps, projectLimits } from "./project-state";
const config: ProjectConfig = { version: 1, projectId: "test", coordinator: { providerId: "codex", model: "cheap", effort: "low" }, threads: { providerId: "codex", model: "cheap", effort: "low" }, coordinatorThreadId: null, paused: false, caps: { maxSpawns: 20, maxChildren: 3 } };
let nextChild=0;
const child = (status: ThreadInfo["status"], providerId = "codex"): ThreadInfo => ({ id: `child-${++nextChild}`, projectId: "test", parentThreadId: "coord", title: "Child", providerId, model: null, permissionMode: null, status, environmentId: null, turn: null });
describe("project state read model", () => {
  it("gives an exact create command before a coordinator exists", () => {
    expect(coordinatorState(config, null)).toEqual({ coordinatorStatus: "none", message: "No Project chat yet. Run: bb wprojects coordinator test --new", next: "bb wprojects coordinator test --new" });
  });
  it("names a missing coordinator, with no recovery action", () => {
    expect(coordinatorState({ ...config, coordinatorThreadId: "missing" }, null)).toEqual({ coordinatorStatus: "missing", message: "Project chat missing not found. Use explicit --replace --provider <id> --model <id> --yes.", next: null });
  });
  it("gives a short hint for an existing coordinator", () => {
    expect(coordinatorState({ ...config, coordinatorThreadId: "coord" }, child("idle"))).toMatchObject({ coordinatorStatus: "ready", next: "Open Project chat in bb and describe work." });
  });
  it("counts starting, active, pending and stopping, excludes idle/error, and separates providers", () => {
    const children = [child("starting"), child("active"), child("pending"), child("stopping", "claude-code"), child("idle"), child("error")];
    expect(reachedCaps({ ...config, limits: { perProvider: { codex: 3, "claude-code": 2 } } }, { spawnsUsed: 0 }, children)).toEqual([
      { counter: "running children", used: 4, cap: 3, path: "caps.maxChildren" },
      { counter: "running codex", used: 3, cap: 3, path: "limits.perProvider.codex" },
    ]);
  });
  it("zero caps are reached at zero; absent optional caps never appear", () => {
    expect(reachedCaps({ ...config, caps: { maxSpawns: 0, }, limits: { perProvider: { codex: 0 } } }, { spawnsUsed: 0 }, []).map(c => c.counter)).toEqual(["running codex"]);
    expect(reachedCaps(config, { spawnsUsed: 19 }, [child("idle")])).toEqual([]);
  });
});

it("reports the time enough existing reservations expire after a limit is lowered", async () => {
  const { rateWindows } = await import("./project-state");
  const state = rateWindows({ ...config, caps: { ...config.caps, spawnsPerWindow: 1, windowMs: 1000 } }, { spawnsUsed: 3, spawnTimes: [600, 700, 800] }, 1000);
  expect(state.spawn).toEqual({ used: 3, cap: 1, nextAt: 1800 });
});

it("returns every configured limit below and at cap, omitting unset optional caps",()=>{
  const counters={spawnsUsed:2};
  expect(projectLimits({...config,caps:{maxSpawns:2,},limits:{perProvider:{codex:3,"claude-code":0}}},counters,[child("active"),child("idle")])).toEqual({spawns:{used:2},children:{used:1},perProvider:[{provider:"codex",used:1,cap:3},{provider:"claude-code",used:0,cap:0}]});
  expect(projectLimits(config,counters,[]).perProvider).toEqual([]);
});

it("defaults the spawn window to 60 and honors an explicit limit", async () => {
  const { rateWindows } = await import("./project-state");
  expect(rateWindows(config, { spawnsUsed: 200 }, 1000).spawn.cap).toBe(60);
  expect(rateWindows({ ...config, caps: { ...config.caps, spawnsPerWindow: 7 } }, { spawnsUsed: 200 }, 1000).spawn.cap).toBe(7);
});

it('collects only the displayed rate-cap recovery, omitting below-limit and zero-cap windows',async()=>{
 const {stateBoundaries}=await import('./state-boundary');const {rateWindows}=await import('./project-state');
 const build=(cap:number,now:number)=>stateBoundaries(async()=>({rateWindows:rateWindows({...config,caps:{...config.caps,spawnsPerWindow:cap,windowMs:5000}},{spawnsUsed:1,spawnTimes:[1000]},now)}));
 expect(await build(2,2000)).not.toHaveProperty('nextChangeInMs');
 expect(await build(0,2000)).not.toHaveProperty('nextChangeInMs');
 expect(await build(1,2000)).toMatchObject({nextChangeInMs:4000,nextChangeKey:'["rate-cap","test",6000]'});
 expect(await build(1,6000)).not.toHaveProperty('nextChangeInMs');
});
