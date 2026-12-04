import {modelsFixture} from './models-fixture.ts';
// Lab-only acceptance runner. Invokes the same authorization path as the native tools.
// It never resets durable counters or fabricates idle events. Scripted questions own a second disposable lab project.
import { EnabledProjectGuard, requiredProject, requireLabEndpoints, requireLabService, requireFixtureProject, labCommandEnv, labReady } from "./safety.ts";
import { commandOutput, isAssertionEvent } from "./command.ts";
import { refusalProfilesFixture } from "./profile-cap-fixture.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rmdir, rm, readFile, writeFile, stat, unlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ProfilesFile } from "../src/profiles-types.ts";
import type { ProjectConfig, ToolResult } from "../src/types.ts";
import { deliveryDescriptor } from './lab-descriptor.ts';
import { seedRetirementHistory, checkRetirementHistory } from "./retirement-history.ts";
import { p4Custody } from "./p4-archive-upgrade.ts";
import { scriptedQuestions } from "./scripted-questions.ts";
import { ownerFirstDeliveryProbe } from './owner-first-delivery.ts';
import { deliveryLiveProbe } from './delivery-live.ts';
import { coordinatorRhythmProbe } from './coordinator-rhythm.ts';
import { completedP4TimerPass, heldP4Manifest, retainedP4Thread, sameP4Custody } from "./p4-archive-observations.ts";
import { waitForMove } from "./versioned-state-wait.ts";
import { closeArgs, custodyCheck, FIXTURE_RECEIPT } from "./close-args.ts";

if(process.argv.includes('--upgrade')) {
  process.argv.splice(process.argv.indexOf('--upgrade'),1);
  await import('./upgrade.ts');
  process.exit(process.exitCode ?? 0);
}
requireLabEndpoints(process.env);
const coreOnly = process.argv.includes("--core-only");
const PROJECT = requiredProject(process.env.WPROJECTS_E2E_PROJECT);
const LAB = process.env.WPROJECTS_LAB_DATA!;
const LAB_SERVICE = process.env.WPROJECTS_LAB_UNIT!;
const CLI = process.env.WPROJECTS_LAB_CLI!;
const ROOT = resolve(import.meta.dirname, "..");
const LAB_SCRIPT = resolve(ROOT, "../../scripts/lab.sh");
// Query the lifecycle registry before issuing any lab CLI command.
const lifecycleEnv: NodeJS.ProcessEnv = { ...process.env, BB_THREAD_ID: process.env.WPROJECTS_LAB_THREAD };
delete lifecycleEnv.WPROJECTS_LAB_BB;
delete lifecycleEnv.BB_CLI;
const selected = spawnSync(LAB_SCRIPT, ["env"], { encoding: "utf8", timeout: 180000, env: lifecycleEnv });
assert.equal(selected.status, 0, `isolated lab identity must be verified by lab.sh: ${selected.error?.message ?? ""} ${selected.stderr}`);
const identity = Object.fromEntries(selected.stdout.trim().split("\n").map(line => {
  const i = line.indexOf("="); return [line.slice(0, i), line.slice(i + 1)];
}));
for (const key of ["BB_SERVER_URL", "BB_HOST_DAEMON_PORT", "WPROJECTS_LAB_THREAD", "WPROJECTS_LAB_ROOT", "WPROJECTS_LAB_DATA", "WPROJECTS_LAB_UNIT"]) {
  assert.equal(identity[key], process.env[key], `isolated lab identity mismatch: ${key}`);
}
const started: string[] = [];
// A host self-send drops its sender and arrives as the owner's own message, and a child's tell to its ancestor is refused by the platform guard.
// An agent-initiated turn on the Project chat therefore needs a sender outside its tree: a parked, unparented thread of the same project.
let outsiderId = "";
function outsider(): string {
  if (outsiderId) return outsiderId;
  outsiderId = json(["thread", "spawn", "--project", PROJECT, "--provider", "codex", "--model", "gpt-6.1-luna", "--prompt", "Parked sender", "--title", "E2E outside sender", "--send-at", "7d", "--json"]).id;
  for (const message of json(["thread", "queue", "list", outsiderId, "--json"])) command(["thread", "queue", "delete", outsiderId, message.id]);
  return outsiderId;
}
const startedAt = Date.now();
let passed = 0;
const failedProbes: string[] = [];
let barrierDir = "";
let configFile = "";
let original: ProjectConfig | undefined;
let coordinator = "";
let createdCoordinator = false;
let coordinatorDriven = false;
let scripted: Promise<Awaited<ReturnType<typeof scriptedQuestions>>> | undefined;
const questionFixture = () => scripted ??= scriptedQuestions({data:LAB,root:ROOT,command,json,idle:waitIdle,turn});
let profileLayerFile = "";
let originalProfileLayer: string | null = null;
let originalProfileLayerBackup: string | null = null;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const cheap = { providerId: "codex", model: "gpt-5.6-luna", effort: "low", permissionMode: "full" as const };

function command(args: string[], caller?: string, project = PROJECT, allowFailure = false): string {
  const result = spawnSync(CLI, args, { cwd: ROOT, encoding: "utf8", timeout: 180000, maxBuffer: 4 * 1024 * 1024,
    env: labCommandEnv(process.env, project, caller) });
  return commandOutput(args, result, allowFailure);
}
const enabledProject = new EnabledProjectGuard(
  () => { command(["wprojects", "disable", PROJECT]); },
  () => { command(["wprojects", "enable", PROJECT]); },
);
function json(args: string[], caller?: string, project = PROJECT, allowFailure = false): any {
  return JSON.parse(command(args, caller, project, allowFailure));
}
const snapshot = () => json(["wprojects", "state", PROJECT]);
const counters = () => snapshot().counters;
function invoke(name: string, args: object, caller = coordinator, project = PROJECT): ToolResult<any> {
  return json(["wprojects", "invoke", `wprojects_${name}`, JSON.stringify(args)], caller, project, true);
}
/** The owner path: the plugin RPC the app calls. Tool reopen follows the coordinator's Close and reopen rules. */
function ownerResolve(threadId: string, resolved: boolean): void {
  const input = join(LAB, `owner-resolve-${process.pid}.json`);
  writeFileSync(input, JSON.stringify({ threadId, resolved }));
  try { command(["plugin", "rpc", "call", "wprojects", "setResolved", "--input-file", input, "--json"]); } finally { rmSync(input, { force: true }); }
}
async function step(name: string, run: () => Promise<void> | void) {
  await run(); passed++; console.log(`PASS ${name}`);
}
async function writeConfig(config: ProjectConfig) { await writeFile(configFile, JSON.stringify(config, null, 2) + "\n"); }
// Page forward once and retain only events used by assertions. Whole-history --all grows
// across lab runs and can overflow spawnSync's output buffer even for a cheap new turn.
const eventCache = new Map<string, { seq: number; events: any[] }>();
function logEvents(id: string): any[] {
  const cache = eventCache.get(id) ?? { seq: 0, events: [] };
  eventCache.set(id, cache);
  for (;;) {
    const page = json(["thread", "log", id, "--after-seq", String(cache.seq), "--limit", "100", "--json"]);
    assert(Array.isArray(page));
    for (const event of page) {
      assert(event.seq > cache.seq, "event pages must advance"); cache.seq = event.seq;
      if (isAssertionEvent(event)) cache.events.push(event);
    }
    if (page.length < 100) return cache.events;
  }
}
function turn(id: string): number {
  return Math.max(0, ...logEvents(id).filter((e: any) => e.type === "turn/completed").map((e: any) => e.seq));
}
async function waitIdle(id: string, denyReadPermission = false, afterTurn?: number) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const t = json(["thread", "show", id, "--json"]).thread;
    if (t.status === "idle" && (afterTurn === undefined || turn(id) > afterTurn)) return;
    if (denyReadPermission) {
      const interactions = json(["thread", "interactions", "list", id, "--json"]);
      for (const interaction of interactions) {
        if (interaction.status === "pending" && interaction.payload?.kind === "approval" && interaction.payload?.subject?.toolName === "Read") {
          console.log("OBSERVED Claude accept-edits: external Read permission prompt; denied by runner");
          command(["thread", "interactions", "deny", interaction.id, id, "--json"]);
        }
      }
    }
    if (t.status === "error") throw new Error(`Thread ${id} entered error`);
    await sleep(1500);
  }
  throw new Error(`Thread ${id} did not finish in three minutes`);
}
async function refusal(name: string, op: string, args: object, expected: string, caller = coordinator, project = PROJECT) {
  await step(name, () => { const before = counters(); const result = invoke(op, args, caller, project);
    assert.deepEqual(result.ok ? "success" : result.refusal, expected); assert.deepEqual(counters(), before); });
}
async function install() {
  const lock = join(LAB, "install.lock");
  let held = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    try { await mkdir(lock); held = true; break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = Date.now() - (await stat(lock)).mtimeMs;
      if (age > 30 * 60 * 1000) throw new Error("Install lock older than 30 minutes; inspect manually");
      await sleep(2000);
    }
  }
  if (!held) throw new Error("Install lock held by another thread");
  try { command(["plugin", "install", ROOT, "--yes"]); command(["wprojects", "enable", PROJECT]); }
  finally { await rmdir(lock); }
}

const profileCommand = (...args: string[]) => json(["wprojects", "profiles", PROJECT, ...args, "--json"]);

// All fixture changes use Models' owner RPC, behind the lifecycle and endpoint guards.
const models=modelsFixture();
async function writeProfilesFixture(file: ProfilesFile) {
  // Add targets before linking fallbacks, so every intermediate editor operation is valid.
  for(const card of file.profiles) models.edit({kind:'saveCard',card:{...card,fallback:[]}});
  for(const card of file.profiles) models.edit({kind:'saveCard',card});
  models.edit({kind:'savePack',pack:{id:'e2e-fixture',name:'E2E fixture',description:'Synthetic profiles',cards:file.profiles.map(p=>p.id),default:file.default}});
  models.edit({kind:'reset',projectId:PROJECT});
  models.edit({kind:'selectPack',projectId:PROJECT,pack:'e2e-fixture'});
  const loaded=profileCommand('list');
  assert.equal(loaded.implicit,false);assert.equal(loaded.default,file.default);
  assert.deepEqual(loaded.profiles.map((row:any)=>row.id),file.profiles.map(row=>row.id));
}

async function profilesCore() {
  await step("Models templates and project pack replace the legacy editor", () => {
    models.edit({kind:'applyTemplate',template:'claude',mode:'replace'});
    models.edit({kind:'selectPack',projectId:PROJECT,pack:'claude'});
    const architect=profileCommand('list').profiles.find((p:any)=>p.id==='architect');
    assert(architect);assert.equal(architect.explicitOnly,true);assert.equal(architect.autoFallback,false);
  });
  const profiles = JSON.parse(await readFile(resolve(ROOT, "../../spec/m3/explicit-only.json"), "utf8"));
  await writeProfilesFixture(profiles);
  // Since the Models cutover (84a28b5b) WProjects refuses `profiles test` and points to Models; the explicitOnly walk
  // itself is unit-tested (profiles.test.ts, model-catalog-golden.test.ts).
  await step("the retired profiles dry run points to Models; default rejects explicitOnly; no threads or counter changes", () => {
    const before = counters();
    const dry = spawnSync(CLI, ["wprojects", "profiles", PROJECT, "test", "quick", "--json"], { cwd: ROOT, encoding: "utf8", env: labCommandEnv(process.env, PROJECT) });
    assert.equal(dry.status, 2); assert.match(dry.stderr, /Profiles are managed in Models/);
    assert.throws(()=>models.edit({kind:'setDefault',projectId:PROJECT,id:'explicit'}),/explicit-only/);
    assert.deepEqual(counters(), before);
  });
  profiles.profiles.find((p: any) => p.id === "quick").maxConcurrent = 1;
  await writeProfilesFixture(profiles);
  await step("live coordinator reads native wprojects_profiles and chooses a routine row (demo)", async () => {
    coordinatorDriven = true;
    // Preserve the fixture coordinator provider/model across its resumed session.
    let beforeTurn = turn(coordinator);
    command(["thread", "tell", coordinator, "Test setup: reply READY only; no tools, spawning or messaging.", "--mode", "auto", "--model", original!.coordinator.model, "--reasoning-level", original!.coordinator.effort, "--permission-mode", "full"]);
    await waitIdle(coordinator, false, beforeTurn);
    // Existing Codex sessions snapshot native tools. Clear the old session after plugin upgrade.
    beforeTurn = turn(coordinator);
    const handoff = 'handoff/e2e-profiles.md', brainPath = snapshot().brainPath;
    await mkdir(join(brainPath, 'handoff'), { recursive: true, mode: 0o700 });
    await writeFile(join(brainPath, handoff), '# Synthetic profiles acceptance handoff\nContinue the native profiles demo requested by the acceptance harness.\n', { mode: 0o600 });
    const demo = invoke("restart", { handoff, text: "M3.1 demo. Call native wprojects_profiles. Choose a row for a small routine summary using recommendedUse. Reply CHOSEN_PROFILE=<id>, but do not spawn or send anything. On subsequent child reports acknowledge only, except when a later test report explicitly asks you to put a native question to the owner: that question is authorized by this test setup. Do not spawn or send messages in either case." });
    assert(demo.ok, JSON.stringify(demo));
    await waitIdle(coordinator, false, beforeTurn);
    const output = command(["thread", "output", coordinator]);
    const events = logEvents(coordinator);
    const used = events.some((e: any) => e.seq > beforeTurn && e.type === "item/completed" && e.data.item?.type === "toolCall" && e.data.item?.tool?.includes("wprojects_profiles"));
    console.log("DEMO native profiles called=" + used + "; " + output.slice(-180));
    assert(used, "native tool discovery must be a real completed toolCall, not text mentioning the name");
  });
  await step("two-provider profile cap fallback; effort clamps; metadata and parent notifications", async () => {
    const first = invoke("spawn", { profile: "quick", effort: "medium", role: "writer", title: "M3.1 capped Codex", prompt: "Write an essay of about 3000 words on imaginary trees. No tools except mandatory brain reads. No spawning or messaging." });
    assert(first.ok, JSON.stringify(first)); started.push(first.threadId);
    assert.equal(first.profile, "quick"); assert.equal(first.effort, "low"); assert.equal(first.clamped.requested, "medium");
    const second = invoke("spawn", { profile: "quick", role: "echo", title: "M3.1 fallback Claude", prompt: "Reply M3_FALLBACK_OK. Do not spawn, message, edit, or access the network." });
    assert(second.ok, JSON.stringify(second)); started.push(second.threadId);
    assert.equal(second.profile, "quick-alt"); assert.equal(second.fallbackFrom, "quick"); assert.equal(second.providerId, "claude-code");
    await waitIdle(first.threadId); await waitIdle(second.threadId); await waitIdle(coordinator);
    const report = invoke("report", { threadId: second.threadId }); assert(report.ok);
    assert.equal(report.metadata.fallbackFrom, "quick"); assert.equal(report.metadata.model, "claude-haiku-5-5");
    for (const id of [first.threadId, second.threadId]) assert.equal(json(["thread", "show", id, "--json"]).thread.parentNotifications, "off");
  });
  await writeProfilesFixture(refusalProfilesFixture(profiles));
  await refusal("autoFallback-off source at cap returns reservation", "spawn", { profile: "zero-cap", role: "echo", prompt: "No" }, "unavailable");
  await step("unavailable diagnostics carry the chain plus fresh catalog and consent proposal", () => {
    const before = counters();
    const result = invoke("spawn", { profile: "zero-cap", role: "echo", prompt: "No" });
    assert(!result.ok); assert.equal(result.refusal, "unavailable");
    assert.deepEqual(result.chain, [{ id: "explicit", usable: true, explicitOnly: true }, { id: "quick-alt", usable: true, explicitOnly: false }]);
    // The `profiles test` dry run it was compared with is retired (Models cutover 84a28b5b).
    const { catalog, proposal } = result;
    assert(catalog.revision); assert(catalog.profiles.some((p: any) => p.id === "quick-alt"));
    assert.equal(proposal.requiresConsent, true); assert.equal(proposal.args.profile, "quick-alt");
    assert.deepEqual(counters(), before);
  });
  await refusal("profile cannot be combined with raw model", "spawn", { profile: "quick", model: cheap.model, role: "echo", prompt: "No" }, "invalid-args");
  await step("invalid file edit excluded immediately; validate exits1; RPC banner count follows", async () => {
    const invalid = structuredClone(profiles); invalid.profiles[0]!.model = "not-a-real-model";
    await writeProfilesFixture(invalid);
    const result = spawnSync(CLI, ["wprojects", "profiles", PROJECT, "validate", "--json"], { cwd: ROOT, encoding: "utf8", env: labCommandEnv(process.env, PROJECT) });
    assert.equal(result.status, 1); assert.equal(JSON.parse(result.stdout).excluded.length, 1);
    const offered = invoke("profiles", {}); assert(offered.ok); assert(!offered.profiles.some((r: any) => r.id === "quick"));
    assert.equal(snapshot().state.profilesExcluded, 1);
    await writeProfilesFixture(profiles);
  });
}

async function simultaneousReports() {
  const before = counters();
  barrierDir = await mkdtemp(join(LAB, "m46-e2e-barrier-"));
  const release = join(barrierDir, "release");
  const pair: { id: string; marker: string; ready: string }[] = [];
  for (const label of ["A", "B"]) {
    const ready = join(barrierDir, "ready-" + label);
    const script = `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(ready)},"ready");const end=Date.now()+120000;const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);process.exit(0)}else if(Date.now()>end){clearInterval(timer);process.exit(1)}},100)`;
    const marker = "M46_CONCURRENT_" + label;
    const result = invoke("spawn", { profile: "explicit", role: "echo", title: "M4.6 simultaneous " + label,
      prompt: `Lab synchronization test. After mandatory brain reads, run exactly this shell command once: node -e '${script}'. Wait for it to exit successfully, then reply exactly ${marker}. No other edits, network, spawning or messaging. This command writes only the provided temporary ready file and waits for a local release file.` });
    assert(result.ok, JSON.stringify(result)); started.push(result.threadId);
    assert.equal(result.providerId, cheap.providerId); assert.equal(result.model, cheap.model); assert.equal(result.effort, cheap.effort);
    pair.push({ id: result.threadId, marker, ready });
  }
  const deadline = Date.now() + 150000;
  for (;;) {
    const ready = await Promise.all(pair.map(async p => { try { await stat(p.ready); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; } }));
    if (ready.every(Boolean)) break;
    assert(Date.now() < deadline, "both concurrent children must reach the barrier");
    for (const p of pair) assert.notEqual(json(["thread", "show", p.id, "--json"]).thread.status, "error");
    await sleep(500);
  }
  for (const p of pair) assert.equal(json(["thread", "show", p.id, "--json"]).thread.status, "active", "both children must overlap at release");
  await writeFile(release, "go");
  await Promise.all(pair.map(p => waitIdle(p.id)));
  for (const p of pair) {
    const report = invoke("report", { threadId: p.id }); assert(report.ok); assert(report.text.includes(p.marker));
  }
  assert.equal(counters().spawnsUsed, before.spawnsUsed + 2);
  console.log(`OBSERVED concurrent children=${pair.map(p => p.id).join(",")}; completion sequences=${pair.map(p => turn(p.id)).join(",")}`);
}

function service(property: string): string {
  const result = spawnSync("systemctl", ["--user", "show", LAB_SERVICE, "--property=" + property, "--value"], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, "lab service must be inspectable"); return result.stdout.trim();
}
async function restartLab(child: string) {
  requireLabEndpoints(process.env);
  assert(command(["status"]).includes(`Data dir: ${LAB}`));
  requireLabService(LAB_SERVICE, service("ExecStart"), LAB, process.env);
  const oldPid = service("MainPID"); assert(Number(oldPid) > 0);
  await waitIdle(coordinator);
  assert(invoke("pause", {}).ok);
  const before = snapshot();
  assert.equal(before.config.paused, true);
  const restart = spawnSync(LAB_SCRIPT, ["restart"], { encoding: "utf8", timeout: 60000, env: lifecycleEnv });
  assert.equal(restart.status, 0, "real lab server restart must succeed");
  const deadline = Date.now() + 60000;
  let ready = false;
  while (Date.now() < deadline) {
    const probe = spawnSync(CLI, ["status"], { cwd: ROOT, encoding: "utf8", timeout: 5000, env: labCommandEnv(process.env, PROJECT) });
    if (probe.status === 0) {
      const plugin = spawnSync(CLI, ["wprojects", "state", PROJECT], { cwd: ROOT, encoding: "utf8", timeout: 5000, env: labCommandEnv(process.env, PROJECT) });
      if (plugin.status === 0 && labReady(probe.stdout, plugin.stdout, LAB, PROJECT)) { ready = true; break; }
    }
    await sleep(500);
  }
  assert(ready, "lab server must become ready again");
  const newPid = service("MainPID"); assert(Number(newPid) > 0); assert.notEqual(newPid, oldPid);
  requireLabService(LAB_SERVICE, service("ExecStart"), LAB, process.env);
  const after = snapshot(); assert.deepEqual(after.counters, before.counters);
  assert.deepEqual(after.config, before.config);
  const report = invoke("report", { threadId: child }); assert(report.ok); assert.equal(report.metadata.resolved, true);
  await refusal("paused spawn persists across server restart", "spawn", { role: "echo", prompt: "No" }, "paused");
  assert(invoke("resume", {}).ok);
  await refusal("spawn window limit persists across server restart", "spawn", { role: "echo", prompt: "No" }, "cap-reached");
  assert.deepEqual(counters(), before.counters);
  console.log(`OBSERVED real ${LAB_SERVICE} restart MainPID ${oldPid} -> ${newPid}; persisted pause/caps/resolution/counters`);
}


async function main() {
  const status = command(["status"]);
  assert(status.includes(`Data dir: ${LAB}`), "This script runs only against its verified isolated lab");
  const fixture = json(["project", "show", PROJECT, "--json"]);
  requireFixtureProject(fixture, PROJECT, LAB);
  for (const source of fixture.sources) assert(realpathSync(source.path).startsWith(realpathSync(LAB) + "/"), "fixture source escapes lab data");
  await step("install own worktree with install lock; enable testbed only", install);
  if(process.argv.includes('--delivery-live')) {
    await step('delivery live: control, resolved in window, host retry, coordinator replaced',()=>deliveryLiveProbe({data:LAB,json,logEvents,questionFixture}));
    return;
  }
  if(process.argv.includes('--coordinator-rhythm')) {
    await step('coordinator rhythm: quiet hidden, quiet-turn refusal, visible after quiet, ceiling held, slot once across reload, no-block unchanged',()=>coordinatorRhythmProbe({data:LAB,json,logEvents,questionFixture}));
    return;
  }
  if(process.argv.includes('--owner-first-delivery')) {
    await step('owner-first delivery: real native queue/events and custody',()=>ownerFirstDeliveryProbe({data:LAB,json,logEvents,questionFixture}));
    return;
  }
  const initial = snapshot(); configFile = join(initial.brainPath, "project.json"); original = initial.config;
  // Use cheap defaults only during the run. Persisted counters are never reset.
  assert(Number.isFinite(initial.state.rateWindows?.spawn.used) && (initial.config.caps.spawnsPerWindow ?? 60) - initial.state.rateWindows.spawn.used >= 15, "Need five test spawns plus ten controller window headroom");
  profileLayerFile = join(initial.brainPath, "profile-layer.json");
  const optional = async (file: string) => { try { return await readFile(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } };
  originalProfileLayer = await optional(profileLayerFile); originalProfileLayerBackup = await optional(profileLayerFile + ".bak");
  const config: ProjectConfig = { ...original!, coordinator: { ...original!.coordinator, language: "English" }, threads: { ...cheap }, paused: false };
  await writeConfig(config);
  await step("coordinator singleton and metadata", async () => {
    assert.equal(profileCommand("list").implicit, false, "lab fixture must choose its preset before starting the coordinator");
    command(["wprojects", "coordinator", PROJECT]);
    const s = snapshot(); coordinator = s.config.coordinatorThreadId;
    assert(coordinator); createdCoordinator = original!.coordinatorThreadId === null;
    const before = await readFile(configFile, "utf8");
    command(["wprojects", "coordinator", PROJECT]);
    assert.equal(await readFile(configFile, "utf8"), before);
    await waitIdle(coordinator);
  });
  const beforeDisabled = counters();
  enabledProject.disable();
  const validArgs: Record<string, object> = { profiles: {}, spawn: { role: "echo", prompt: "Echo" }, send: { threadId: coordinator, text: "No" }, report: { threadId: coordinator }, resolve: { threadId: coordinator }, pause: {}, resume: {}, restart: {} };
  for (const [op, args] of Object.entries(validArgs)) {
    await step(`not enabled: ${op}`, () => { const result = invoke(op, args); assert(!result.ok); assert.equal(result.refusal, "not-enabled"); });
  }
  enabledProject.restore();
  assert.deepEqual(counters(), beforeDisabled);
  await refusal("non-descendant target; unchanged counters", "send", { threadId: coordinator, text: "No" }, "not-descendant");
  await step("pause", () => { assert(invoke("pause", {}).ok); });
  await refusal("paused spawn; unchanged counters", "spawn", { role: "echo", prompt: "No" }, "paused");
  await step("resume", () => { assert(invoke("resume", {}).ok); });

  await step("native transcript links from root and child",async()=>{const {transcriptLinks}=await import("./transcript-links.ts");await transcriptLinks(PROJECT,coordinator);});
  // The scripted question probes read fork-only question cards (`bb thread questions`, bb_ask_question publication);
  // stock bb has blocking interactions only (L6), so they do not run here. The duplicate guard keeps its unit tests.
  await profilesCore();
  await step("ordinary coordinator close works without an owner turn", async () => {
    coordinatorDriven = true;
    const helper = started[0];
    assert(helper, "fixture helper missing");
    const close = (why: string) => {
      const result = invoke("resolve", { threadId: helper, resolved: true, ...closeArgs(invoke, helper) });
      assert(result.ok, `${why}: ${JSON.stringify(result)}`);
      const metadata = invoke("report", { threadId: helper }).metadata;
      assert.equal(metadata.resolved, true);
      assert.equal(metadata.resolvedBy, "tool");
    };
    const before = turn(coordinator);
    command(["thread", "tell", coordinator, "Child report from a background turn. Count from 1 to 400, one number per line. Use no tools.", "--mode", "auto"], outsider());
    close("background turn");
    await waitIdle(coordinator, false, before);
    // Ordinary close supplies no proof: autonomous reopen still needs a recent verified close.
    assert(!invoke("resolve", { threadId: helper, resolved: false }).ok);
    ownerResolve(helper, false);
    close("after background turn");
    ownerResolve(helper, false);
    assert(!invoke("report", { threadId: helper }).metadata.resolved, "fixture helper reopened");
    command(["thread", "stop", coordinator], undefined, PROJECT, true);
  });
  // coordinator-rotation: the limits are constants except in a lab root, where `<data>/rotation-lab.json` lowers them (src/server/rotation.ts `resolveLimits`).
  // The armed file lives for this step only; the hourly cap then keeps the lab at one rotation.
  await step("rotation: a coordinator turn end at the lowered lab threshold writes a handoff and refreshes the Project chat on the same thread", async () => {
    coordinatorDriven = true;
    const continuityQueue = invoke('queue', { action: 'create', name: 'Synthetic rotation continuity queue', goal: 'Retain this empty queue across the session refresh' });
    assert(continuityQueue.ok && continuityQueue.queueId, 'continuity fixture queue must be created without starting work');
    await stat(join(LAB, "..", "runtime.env")); // the lab root marker the plugin requires before it reads the file
    const armed = join(LAB, "rotation-lab.json");
    await writeFile(armed, JSON.stringify({ thresholdTokens: 1, ownerQuietMs: 0 }));
    try {
      const before = turn(coordinator);
      command(["thread", "tell", coordinator, "Child report from a background turn. Reply with the single word ok. Use no tools.", "--mode", "auto"], outsider());
      let rotation: any;
      for (const stop = Date.now() + 240000; !(rotation?.rotations7d >= 1) && Date.now() < stop; await sleep(2000)) rotation = snapshot().state.rotation;
      assert(rotation?.rotations7d >= 1, `no rotation after a coordinator turn end: ${JSON.stringify(rotation)}`);
      assert.equal(rotation.status, "ready");
      assert(/^handoff\/\d{8}T\d{6}Z(-\d+)?\.md$/.test(rotation.lastHandoff), `unexpected handoff path ${rotation.lastHandoff}`);
      const current = snapshot();
      assert.equal(current.config.coordinatorThreadId, coordinator, "rotation must keep the Project chat thread");
      const handoff = await readFile(join(current.brainPath, rotation.lastHandoff), "utf8");
      assert(handoff.startsWith("# Coordinator handoff"), "handoff file must be the generated one");
      assert(handoff.length <= 16000);
      const manifestPath = /^Manifest: (.+)$/m.exec(handoff)?.[1];
      assert(manifestPath && resolve(manifestPath).startsWith(resolve(current.brainPath, 'handoff') + '/'), 'handoff must name a private continuity manifest');
      const manifestBytes = await readFile(manifestPath);
      const manifestHash = createHash('sha256').update(manifestBytes).digest('hex');
      assert(handoff.includes(`SHA-256: ${manifestHash}; bytes: ${manifestBytes.length}`), 'handoff must bind the exact complete manifest');
      const manifest = JSON.parse(manifestBytes.toString('utf8'));
      assert.equal(manifest.schema, 'wprojects.rotation-continuity/1');
      assert.equal(manifest.coordinatorId, coordinator);
      assert.equal(manifest.projectId, PROJECT);
      const retainedQueue = manifest.queues.find((q: any) => q.id === continuityQueue.queueId);
      assert.equal(retainedQueue?.name, 'Synthetic rotation continuity queue');
      assert.deepEqual(retainedQueue.items, []);
      assert(manifest.directions.length > 0, 'open direction references must be retained');
      assert(Array.isArray(manifest.pendingOutcomes) && Array.isArray(manifest.consultations) && Array.isArray(manifest.questions));
      for (const stop = Date.now() + 120000; !JSON.stringify(logEvents(coordinator)).includes("wprojects.restart/1") && Date.now() < stop; await sleep(2000));
      // Stock: the seed is an ordinary self-send, wholly agent-only, with the plugin's descriptor part (delivery-descriptor.ts).
      assert(logEvents(coordinator).some((e:any)=>e.type==="client/turn/requested" && deliveryDescriptor(e.data)?.reason==="context-restart" && e.data.input.every((p:any)=>p.visibility==="agent-only")), "rotation seed must be an agent-only plugin delivery with the restart descriptor");
      assert(JSON.stringify(logEvents(coordinator)).includes(rotation.lastHandoff), "the first message must link the handoff");
      assert(turn(coordinator) > before);
      await waitIdle(coordinator, false, before);
      assert(invoke('queue', { action: 'list', queueId: continuityQueue.queueId }).queues.some((q: any) => q.id === continuityQueue.queueId), 'fresh session must retain the same queue');
      assert.equal(snapshot().state.rotation.rotations7d, rotation.rotations7d, "the refreshed session's own turn end must not rotate again within the hour");
    } finally { await rm(armed, { force: true }); command(["thread", "stop", coordinator], undefined, PROJECT, true); }
  });
  if (coreOnly) {
    await step("versioned state: {} gets every section, a repeat is unchanged, resolve/reopen and archive/unarchive move the settled outcome", async () => {
      // The app's RPC with `known` (versioned-project-state 3.1); the CLI snapshot above keeps the legacy answer.
      const input = join(LAB, `state-known-${process.pid}.json`);
      const read = (known: object) => {
        writeFileSync(input, JSON.stringify({ projectId: PROJECT, fresh: true, caller: "event", known }));
        try { const out = json(["plugin", "rpc", "call", "wprojects", "projectState", "--input-file", input, "--json"]); return out && typeof out === "object" && "enabled" in out ? out : out.result ?? out.output; }
        finally { rmSync(input, { force: true }); }
      };
      const sections = ["summary", "attention", "outcomes", "settledOutcomes", "queues", "board", "rotation"];
      const all = read({});
      assert.equal(all.delta, true, JSON.stringify(all).slice(0, 400)); assert.deepEqual(all.changed, sections);
      assert.equal(typeof all.version, "string");
      let held = all.sectionVersions, unchanged: any;
      // Idle children: content settles; a live timer may still move a section, so allow a few rounds.
      for (let i = 0; i < 6 && !unchanged; i++) { const next = read(held); if (next.unchanged) unchanged = next; else { held = next.sectionVersions; await sleep(2000); } }
      assert(unchanged, "no unchanged answer over six repeated reads");
      assert.equal(unchanged.outcomes, undefined); assert.equal(unchanged.settledOutcomes, undefined);
      const legacy = snapshot().state;
      assert.equal(legacy.delta, undefined); assert.equal(legacy.settledOutcomes, undefined);
      const first = read({}), base = { live: first.outcomes ?? {}, settled: first.settledOutcomes ?? {} };
      // The latest started live child: the P4 step below reuses the first two.
      const child = [...started].reverse().find(id => id in base.live);
      assert(child, `no started child in the live section: ${JSON.stringify(Object.keys(base.live))}`);
      const where = (answer: any, base: any) => ({ live: child in (answer.changed?.includes("outcomes") ? answer.outcomes ?? {} : base.live), settled: child in (answer.changed?.includes("settledOutcomes") ? answer.settledOutcomes ?? {} : base.settled) });
      assert.deepEqual(where(first, base), { live: true, settled: false }, "the live child's outcome must start in the live section");
      let open = true, archived = false;
      try {
        ownerResolve(child, true); open = false;
        const resolved = read(first.sectionVersions);
        assert.equal(resolved.delta, true); assert(resolved.changed.includes("outcomes") && resolved.changed.includes("settledOutcomes"), JSON.stringify(resolved.changed));
        assert.deepEqual(where(resolved, base), { live: false, settled: true }, "resolve must move the outcome to the settled section");
        assert.equal(resolved.settledOutcomes[child].taskStatus, "done");
        ownerResolve(child, false); open = true;
        const reopened = read(resolved.sectionVersions);
        assert(reopened.changed?.includes("outcomes") && reopened.changed.includes("settledOutcomes"), JSON.stringify(reopened.changed));
        assert.deepEqual(where(reopened, base), { live: true, settled: false }, "reopen must return the outcome to the live section");
        command(["thread", "archive", child]); archived = true;
        // A host archive reaches the next fresh read after its event; wait (bounded) for the delta that moves the child.
        const moved = await waitForMove(read, reopened.sectionVersions, child, false, sleep);
        assert(moved.changed?.includes("outcomes") && moved.changed.includes("settledOutcomes"), JSON.stringify(moved.changed));
        assert.deepEqual(where(moved, base), { live: false, settled: true }, "archive must move the outcome to the settled section on one delta");
        command(["thread", "unarchive", child]); archived = false;
        const restored = await waitForMove(read, moved.sectionVersions, child, true, sleep);
        assert(restored.changed?.includes("outcomes") && restored.changed.includes("settledOutcomes"), JSON.stringify(restored.changed));
        assert.deepEqual(where(restored, base), { live: true, settled: false }, "unarchive must return the outcome to the live section");
      } finally { if (archived) command(["thread", "unarchive", child], undefined, PROJECT, true); if (!open) ownerResolve(child, false); }
      if (process.env.BB_THREAD_STORAGE) await writeFile(join(process.env.BB_THREAD_STORAGE, "versioned-state-e2e.json"), JSON.stringify({ version: all.version, rounds: held === all.sectionVersions ? 1 : "several", unchanged, child }, null, 2));
    });
    await step("P4 retains aged owner-resolved and plugin-closed tasks after the completed timer pass", async () => {
      // Reuse the two idle managed children; no provider turns or new environments.
      const [closed, control] = started;
      assert(closed && control);
      for (const id of [closed, control]) {
        assert.equal(json(["thread", "show", id, "--json"]).thread.status, "idle");
        const meta = invoke("report", { threadId: id }).metadata;
        assert.equal(meta.projectChild, true); assert.equal(meta.coordinatorThreadId, coordinator);
        assert.equal(json(["thread", "show", id, "--json"]).thread.parentThreadId, coordinator);
      }
      ownerResolve(closed, true); ownerResolve(control, true);
      const db = new DatabaseSync(join(LAB, "bb.db")); db.exec("PRAGMA busy_timeout=5000");
      const old = Date.now() - 10 * 86400000;
      const fixtureLab = { data: LAB,
        cli: (args:string[], project?:string, caller?:string) => command(args, caller, project ?? PROJECT),
        json: (args:string[], project?:string, caller?:string) => json(args, caller, project ?? PROJECT),
        project: (id:string) => { assert.equal(id, PROJECT); return id; },
      };
      const originalClosed = invoke("report", { threadId: closed }).metadata;
      // Reuse additive historical audit and real seven-day native queue fixtures.
      // The synthetic closedAt keeps the audit binding exact while aging its clocks.
      const history = await seedRetirementHistory(fixtureLab, PROJECT, coordinator, closed, control, old);
      const metadata = (id:string) => JSON.parse((db.prepare("SELECT metadata_json FROM thread_plugin_metadata WHERE plugin_id='wprojects' AND thread_id=?").get(id) as {metadata_json:string}).metadata_json);
      let schedule:any;
      const expected:Record<string,Record<string,unknown>> = {};
      try {
        for (const id of [closed, control]) {
          const meta = { ...(id === closed ? originalClosed : {}), ...metadata(id), resolvedAt: old };
          if (id === closed) { meta.closeReason = "quiet"; meta.closedAt = old; }
          else { delete meta.closeReason; delete meta.closedAt; }
          db.prepare("UPDATE thread_plugin_metadata SET metadata_json=? WHERE plugin_id='wprojects' AND thread_id=?").run(JSON.stringify(meta), id);
          expected[id] = meta;
        }
        history.metadataJson = JSON.stringify(expected[closed]);
        const key = "close-sweep:" + PROJECT;
        const stored = db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key) as {value:string}|undefined;
        const previous = stored ? JSON.parse(stored.value) : {startedAt:old,lastDeliveredAt:Date.now()};
        assert(!previous.cycle, "Fixture must begin with no pending daily cycle");
        schedule = {...previous,lastAt:Date.now()-2*86400000};
        db.prepare("INSERT OR REPLACE INTO plugin_kv(plugin_id,key,value,updated_at) VALUES ('wprojects',?,?,?)").run(key,JSON.stringify(schedule),Date.now());
        const beforeTimer = p4Custody(LAB), timerStartedAt = Date.now();
        command(["plugin", "reload", "wprojects"]);
        let pass:any;
        for (const deadline=Date.now()+120000; Date.now()<deadline; await sleep(1500)) {
          pass = JSON.parse((db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get(key) as {value:string}).value);
          if (completedP4TimerPass(pass,schedule,timerStartedAt)) break;
        }
        assert(completedP4TimerPass(pass,schedule,timerStartedAt), `No completed timer/daily pass: ${JSON.stringify(pass)}`);
        const afterTimer = p4Custody(LAB);
        assert.deepEqual(afterTimer.metadata,beforeTimer.metadata,"Timer changed retained custody metadata");
        assert.deepEqual(afterTimer.queues,beforeTimer.queues,"Timer consumed or rewrote queued custody");
        assert.deepEqual(afterTimer.kv.filter((row:any)=>row.key.startsWith('resolution-audit:')),beforeTimer.kv.filter((row:any)=>row.key.startsWith('resolution-audit:')),"Timer changed audit bytes or timestamps");
        checkRetirementHistory(fixtureLab,history);
        for (const id of [closed,control]) retainedP4Thread(json(["thread","show",id,"--json"]).thread,metadata(id),expected[id]!);
        // Force native replay only for these disposable fixture rows. The explicit
        // discovery read is serialized behind the complete archive/daily pass.
        for (const id of [closed,control]) db.prepare("DELETE FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").run("route-outcome-observed:host/"+id);
        assert(logEvents(closed).some((e:any)=>e.type==='turn/started'),"Fixture must have real native work events to replay");
        const custody = p4Custody(LAB);
        const manifest = heldP4Manifest(invoke("sweep",{section:"archiveCandidates"}));
        for (const id of [closed,control]) assert(manifest.rows.some((row:any)=>row.id===id),`P4 discovery omitted ${id}`);
        sameP4Custody(custody,p4Custody(LAB));
        checkRetirementHistory(fixtureLab,history);
        if (process.env.BB_THREAD_STORAGE) await writeFile(join(process.env.BB_THREAD_STORAGE,"p4-retention-core.json"),JSON.stringify({closed,control,agedAt:old,schedule,timerStartedAt,pass,metadata:expected,history,manifest,custody},null,2));
      } finally { db.close(); }
    });
    console.log(`${failedProbes.length ? "FAIL" : "PASS"} ${passed} profiles-core checks; core-only run uses two children; explicit spawn/remember covered by full run`);
    return;
  }
  let child = "";
  const marker = "M3_MEMORY_" + Date.now();
  await step("coordinator native tool and file memory write", async () => {
    const prompt = `M2 cheap smoke test. Do not spawn children. Call the native wprojects_report tool with threadId="${coordinator}" once and observe its not-descendant refusal. Do not use CLI. Remember: the demo marker is ${marker}. Append this fact to memory/MEMORY.md in the project brain; preserve its existing content. Use file tools. Reply NATIVE_TOOL_OK. On child reports only acknowledge receipt without tools or spawning.`;
    const beforeTurn = turn(coordinator);
    coordinatorDriven = true;
    assert(invoke("restart", { handoff:snapshot().state.rotation.lastHandoff, text: prompt }).ok);
    await waitIdle(coordinator, false, beforeTurn);
    assert(command(["thread", "output", coordinator]).includes("NATIVE_TOOL_OK"), "current service turn must contain the completion marker");
    const events = logEvents(coordinator);
    assert(events.some((e: any) => e.seq > beforeTurn && e.type === "item/completed" && e.data.item?.type === "toolCall" && e.data.item?.tool?.includes("wprojects_report")), "Native report must be a completed toolCall in this turn");
    assert((await readFile(join(initial.brainPath, "memory", "MEMORY.md"), "utf8")).includes(marker));
  });
  await step("explicit-only spawn after consent; fresh child reads remembered marker", async () => {
    const result = invoke("spawn", { profile: "explicit", role: "echo", title: "M3.1 explicit consent", prompt: "Follow the project brain pointer. What is the remembered demo marker? No edits, network, spawning or messaging. Reply M31_CHILD_OK and the remembered marker; if refused follow the brain pointer." });
    assert(result.ok, JSON.stringify(result)); assert.equal(result.profile, "explicit"); assert.equal(result.fallbackFrom, undefined); assert.equal(result.effort, "low"); child = result.threadId; started.push(child);
    await waitIdle(child);
    const detail = json(["thread", "show", child, "--json"]).thread;
    assert.equal(detail.parentNotifications, "off"); assert.equal(detail.parentThreadId, coordinator);
    const report = invoke("report", { threadId: child }); assert(report.ok); assert(report.text.includes("M31_CHILD_OK")); assert(report.text.includes(marker)); assert(report.text.length <= 4000);
    assert.equal(report.metadata.profileId, "explicit"); assert.equal(report.metadata.fallbackFrom, undefined);
  });
  await refusal("executor requires a named profile; unchanged counters", "spawn", { role: "echo", prompt: "No" }, "invalid-args", child);
  await step("forward carries native sender", async () => {
    const beforeTurn = turn(child); assert(invoke("send", { threadId: child, text: "Reply M2_FORWARD_OK and quote the first line of this message. No tools." }).ok);
    await waitIdle(child, false, beforeTurn);
    const report = invoke("report", { threadId: child }); assert(report.ok); assert(logEvents(child).some((e:any)=>e.type==="client/turn/requested" && e.data.senderThreadId===coordinator));
  });
  await step("resolved persists across reload", () => {
    const closed = invoke("resolve", { threadId: child, ...closeArgs(invoke, child) }); assert(closed.ok, JSON.stringify(closed));
    assert.equal(invoke("report", { threadId: child }).metadata.resolved, true);
    ownerResolve(child, false); ownerResolve(child, true);
    command(["plugin", "reload", "wprojects"]);
    const result = invoke("report", { threadId: child }); assert(result.ok); assert.equal(result.metadata.resolved, true);
  });
  await refusal("resolved send refuses before reservation, marker and send", "send", { threadId: child, text: "No" }, "resolved");
  await step("explicit reopen and resolve change no send budget or report count", () => {
    const before=counters();assert(!invoke("resolve",{threadId:child,resolved:false}).ok); ownerResolve(child,false);
    assert.equal(invoke("report",{threadId:child}).metadata.resolved,false);
    const closed=invoke("resolve",{threadId:child,resolved:true,...closeArgs(invoke,child)});assert(closed.ok,JSON.stringify(closed));
    assert.equal(invoke("report",{threadId:child}).metadata.resolved,true);assert.deepEqual(counters(),before);
  });
  // close-custody-check: the lab server reads `<lab data>/custody-systemd` (scripts/lab.sh), never the owner's units.
  await step("a fixture unit naming the child blocks its close until the coordinator names it; the result keeps the override", () => {
    const dir=join(LAB,"custody-systemd","user"),file=join(dir,"e2e-custody.service"),ref="unit:e2e-custody.service";
    mkdirSync(dir,{recursive:true});writeFileSync(file,`[Service]\nExecStart=/bin/true ${child}\n`);
    try{
      ownerResolve(child,false);
      const check=invoke("resolve",{threadId:child,check:true});
      assert(check.ok&&check.hits.some((h:any)=>h.ref===ref),JSON.stringify(check));
      const others=closeArgs(invoke,child).custody.filter(c=>c.ref!==ref);
      const refused=invoke("resolve",{threadId:child,custody:others,receipt:FIXTURE_RECEIPT});
      assert(!refused.ok&&String(refused.message).includes(ref),JSON.stringify(refused));
      assert.equal(invoke("report",{threadId:child}).metadata.resolved,false,"a refused close changed metadata");
      const closed=invoke("resolve",{threadId:child,custody:[...others,{ref,falsePositive:true,reason:"e2e fixture unit"}],receipt:FIXTURE_RECEIPT});
      assert(closed.ok&&closed.custody?.recordId&&closed.custody.overrides.some((o:string)=>o.startsWith(`${ref} — false positive`)),JSON.stringify(closed));
      assert.equal(invoke("report",{threadId:child}).metadata.resolved,true);
    }finally{rmSync(file,{force:true});}
  });
  // close-custody-check 5.3: a real lab automation (automations plugin, enabled, far-future schedule) targeting the child.
  await step("a lab automation targeting the child blocks its close until an owner is named; the receipt is recorded; the automation is deleted", () => {
    ownerResolve(child,false);
    const created=json(["automation","create","--project",PROJECT,"--name","E2E custody fixture","--in","30d","--prompt","E2E custody fixture; deleted before it runs.","--provider","claude-code","--model","claude-haiku-5-5","--target-thread",child,"--json"]);
    const ref=`automation:${created.id}`;
    try{
      const hits=custodyCheck(invoke,child);
      assert(hits.some(h=>h.ref===ref&&h.kind==="automation"),`automation hit missing: ${JSON.stringify(hits)}`);
      const others=closeArgs(invoke,child).custody.filter(c=>c.ref!==ref);
      const refused=invoke("resolve",{threadId:child,custody:others,receipt:FIXTURE_RECEIPT});
      assert(!refused.ok&&String(refused.message).includes(ref),JSON.stringify(refused));
      assert.equal(invoke("report",{threadId:child}).metadata.resolved,false,"a refused close changed metadata");
      const receipt={items:[{item:"E2E custody fixture",seen:{notVisible:"lab fixture, nothing shipped to see"},owner:coordinator}]};
      const closed=invoke("resolve",{threadId:child,custody:[...others,{ref,owner:coordinator,reason:"the coordinator keeps the fixture automation"}],receipt});
      assert(closed.ok&&closed.custody?.recordId&&closed.custody.delivery==="partial",JSON.stringify(closed));
      assert(closed.custody.overrides.includes(`${ref} — owner: @thread:${coordinator} — the coordinator keeps the fixture automation`),JSON.stringify(closed.custody));
      assert.equal(invoke("report",{threadId:child}).metadata.resolved,true);
    }finally{command(["automation","delete",created.id,"--project",PROJECT,"--yes"]);}
    assert(!custodyCheck(invoke,child).some(h=>h.ref===ref),"deleted automation still reported");
  });
  await step("two overlapping children remain readable", simultaneousReports);
  await step("Models project reset returns cards to Synced", () => {
    models.edit({kind:'reset',projectId:PROJECT});
    const view=models.rpc('effective',{projectId:PROJECT});
    assert(view.cards.every((c:any)=>c.source==='synced'));
  });
  await writeConfig({ ...snapshot().config, caps: { ...snapshot().config.caps, spawnsPerWindow: 0 } });
  await refusal("spawn window limit exhausted; unchanged counters", "spawn", { role: "echo", prompt: "No" }, "cap-reached");
  command(["plugin", "reload", "wprojects"]);
  await refusal("spawn window limit persists after reload; unchanged counters", "spawn", { role: "echo", prompt: "No" }, "cap-reached");
  await step("real lab bb restart retains counters, pause, caps, resolution and report reconciliation", () => restartLab(child));
  console.log(`${failedProbes.length ? "FAIL" : "PASS"} ${passed} checks; UI-only demo remains manual (spec/m2/p2-notes.md)`);
}

try { await main(); }
catch (error) { console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
finally {
  try {
    if(scripted) { try { (await scripted).cleanup(); } catch(error) { console.error("Scripted fixture cleanup: "+String(error)); process.exitCode=1; } }
    for (const id of started) { try { command(["thread", "stop", id]); } catch {} }
    if ((createdCoordinator || coordinatorDriven) && coordinator) { try { command(["thread", "stop", coordinator]); } catch {} }
    if (barrierDir) await rm(barrierDir, { recursive: true, force: true });
    if (profileLayerFile) {
      const optional=async(file:string)=>{try{return await readFile(file,'utf8');}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}};
      assert.equal(await optional(profileLayerFile),originalProfileLayer,'Models must not modify legacy profile files');
      assert.equal(await optional(profileLayerFile+'.bak'),originalProfileLayerBackup);
    }
    if (original && configFile) {
      const current = JSON.parse(await readFile(configFile, "utf8")) as ProjectConfig;
      await writeConfig({ ...original, coordinatorThreadId: current.coordinatorThreadId });
    }
  } finally { enabledProject.restore(); }
  console.log(`RESULT passed=${passed} failedIndependentProbes=${failedProbes.length} names=${JSON.stringify(failedProbes)}`);
  console.log(`USAGE test children=${started.length}/5; coordinator created=${createdCoordinator}; Codex gpt-5.6-luna + Claude claude-haiku-5-5 low; ${Math.round((Date.now() - startedAt) / 1000)}s; all started threads stopped; WProjects remains installed from ${ROOT}`);
}
