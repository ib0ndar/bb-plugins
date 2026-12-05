import { describe, expect, it } from "vitest";
import { endingFact } from "../../ending-fact.js";
import { createJudge } from "./judge.js";
import type { JudgeClassifier } from "./contract.js";
import type { Admission, ContinuationRequest } from "./admission.js";
import { createAttention, type AttentionHost, type AttentionObservation } from "./watcher.js";
import { createAttentionService } from "./service.js";
import { readRecord, type Kv } from "./store.js";

function memoryKv(): Kv {
  const rows = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return rows.get(key) as T | undefined; },
    async set(key: string, value: unknown) { rows.set(key, value); },
    async delete(key: string) { rows.delete(key); },
    async list(prefix = "") { return [...rows.keys()].filter((key) => key.startsWith(prefix)); },
  };
}

const JUDGES = {
  continue: { classification: "continue", confidence: 0.95, questions: {} },
  waiting: { classification: "continue", confidence: 0.93, questions: { waits_on: { type: "choice", choice: "running", confidence: 0.9, probabilities: { running: 0.9, finished: 0, unknown: 0.1 } } } },
  finished: { classification: "finished", confidence: 0.96, questions: {} },
  blocked: { classification: "blocked", confidence: 0.92, questions: {} },
} as const;

function fake(options: { observation?: AttentionObservation; verdict?: keyof typeof JUDGES | Error; enabled?: boolean; paused?: boolean } = {}) {
  const kv = memoryKv();
  const sent: { threadId: string; text: string }[] = [];
  const timers: { ms: number; run: () => void }[] = [];
  const logs: string[] = [];
  // `current` is what the thread looks like now; `fresh` is a one-shot answer for the send-time read.
  let current = options.observation ?? idle({});
  let fresh: AttentionObservation | null = null;
  let freshSet = false;
  const host: AttentionHost = {
    kv,
    async enabled() { return options.enabled ?? true; },
    async paused() { return options.paused ?? false; },
    async observe() { return freshSet ? fresh : current; },
    exclusion(observation) { return observation.excluded; },
    async send(args) {
      const admission = await args.admit();
      if (!admission.admit) return { sent: false as const, gate: admission.gate, reason: admission.reason };
      sent.push({ threadId: args.threadId, text: args.text });
      return { sent: true as const };
    },
    after(ms, run) { timers.push({ ms, run }); return () => void timers.splice(timers.findIndex((timer) => timer.run === run) >>> 0, 1); },
    now: () => 1_000_000,
    log(message) { logs.push(message); },
  };
  const judge: JudgeClassifier | null = typeof options.verdict === "string"
    ? { id: "fake", async classify() { return { model: "fake", latencyMs: 1, usage: { inputTokens: null, outputTokens: null, cost: null }, ...JUDGES[options.verdict as keyof typeof JUDGES] } as never; } }
    : options.verdict instanceof Error
      ? { id: "fake", async classify() { throw options.verdict; } }
      : { id: "fake", async classify() { return { model: "fake", latencyMs: 1, usage: { inputTokens: null, outputTokens: null, cost: null }, ...JUDGES.continue } as never; } };
  const engine = createAttention({ host, judge: () => judge });
  return {
    engine, host, kv, sent, timers, logs,
    run: (observation: AttentionObservation) => { current = observation; fresh = null; freshSet = false; return engine.observe(observation); },
    fire: () => { const timer = timers.shift(); if (!timer) throw new Error("no timer scheduled"); timer.run(); },
    setFresh: (next: AttentionObservation | null) => { fresh = next; freshSet = true; },
  };
}

function idle(overrides: Partial<AttentionObservation>): AttentionObservation {
  return { threadId: "thr_a", excluded: null, status: "idle", runId: "run_1", messageId: "msg_1", messageRevision: 3, finalText: "Готово, дальше беру S2.", knownStop: false, ownerReplied: false, waitingOn: null, ...overrides };
}

describe("attention engine", () => {
  it("schedules Nudger's 20 s nudge for an ending worth continuing", async () => {
    const h = fake({ verdict: "continue" });
    const decision = await h.run(idle({}));
    expect(decision).toMatchObject({ action: "nudge", delayMs: 20_000 });
    expect(h.timers).toHaveLength(1);
    expect(h.sent).toHaveLength(0);
  });

  it("sends exactly Nudger's text once the countdown passes, and counts the streak", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toEqual([{ threadId: "thr_a", text: "please continue" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await readRecord(h.kv, "thr_a")).streak).toBe(1);
    expect((await readRecord(h.kv, "thr_a")).lastState).toBe("sent");
  });

  it("withholds when the final message changed inside the countdown", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    h.setFresh(idle({ messageId: "msg_2", messageRevision: 1 }));
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toHaveLength(0);
    expect(h.logs.join(" ")).toContain("withheld at message-changed");
    expect((await readRecord(h.kv, "thr_a")).lastState).toBe("withheld");
  });

  it("withholds when a newer turn superseded the ending", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    h.setFresh(idle({ runId: "run_2" }));
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toHaveLength(0);
    expect(h.logs.join(" ")).toContain("superseded");
  });

  it("never nudges while paused", async () => {
    const h = fake({ verdict: "continue", paused: true });
    await h.run(idle({}));
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toHaveLength(0);
    expect(h.logs.join(" ")).toContain("paused");
  });

  it("never turns a failed judge call into a nudge", async () => {
    const h = fake({ verdict: new Error("The judge aborted with 402") });
    const decision = await h.run(idle({}));
    expect(decision).toMatchObject({ action: "withheld", gate: "judge-failed" });
    expect(h.timers).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it("reports an obstacle instead of continuing it", async () => {
    const h = fake({ verdict: "blocked" });
    const decision = await h.run(idle({}));
    expect(decision).toMatchObject({ action: "report", gate: "obstacle" });
    expect(h.timers).toHaveLength(0);
  });

  it("leaves a finished ending alone", async () => {
    const h = fake({ verdict: "finished" });
    expect(await h.run(idle({}))).toMatchObject({ action: "finished" });
    expect(h.timers).toHaveLength(0);
  });

  it.each([
    ["operator_chosen", "continue", "onHold"],
    ["report", "finished", "finished"],
    ["request", "finished", null],
  ] as const)("retains the %s ending for both views without changing routing", async (ending, boundary, fact) => {
    const choice = (value: string, alternatives: string[]) => ({
      type: "choice", choice: value, confidence: 1,
      probabilities: Object.fromEntries(alternatives.map(key => [key, Number(key === value)])),
    });
    const judge = createJudge({
      apiKey: "test", fetch: async () => Response.json({ model: "test", answers: {
        ending: choice(ending, ["operator_chosen", "request", "report"]),
        boundary: choice(boundary, ["finished", "continue", "uncertainty"]),
        obstacle: choice("none", ["none", "permission", "blocker", "uncertainty"]),
      } }),
    });
    const h = fake();
    const engine = createAttention({ host: h.host, judge: () => judge });
    const current = idle({});
    expect(await engine.observe(current)).toMatchObject({ action: "finished" });
    const record = await readRecord(h.kv, current.threadId);
    expect(record.lastVerdict).toMatchObject({ classification: "finished", ending, boundary });
    expect(endingFact(record, current)).toBe(fact);
    expect(endingFact(record, { ...current, messageRevision: 4 })).toBeNull();
  });

  it("waits 30 minutes and doubles with the streak when the thread is waiting on its own work", async () => {
    const h = fake({ verdict: "waiting" });
    await h.run(idle({}));
    expect(h.timers[0]!.ms).toBe(30 * 60_000);
  });

  it("judges one ending once", async () => {
    const h = fake({ verdict: "continue" });
    expect(await h.run(idle({}))).not.toBeNull();
    expect(await h.run(idle({}))).toBeNull();
    expect(h.timers).toHaveLength(1);
  });

  it.each([
    { runId: "run_2", messageId: "msg_2", messageRevision: 4 },
    { runId: "run_1", messageId: "msg_1", messageRevision: 4 },
  ])("keeps a replacement ending pending when the old timer is cancelled (%o)", async ending => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    const oldTimer = h.timers[0]!;

    expect(await h.run(idle(ending))).toMatchObject({ action: "nudge" });
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]).not.toBe(oldTimer);
    expect(await readRecord(h.kv, "thr_a")).toMatchObject({ lastEnding: ending, lastState: "pending", lastGate: "nudge-scheduled" });

    // A callback already queued before its timer was cleared must not consume the replacement.
    oldTimer.run();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.engine.pending()).toEqual(["thr_a"]);
    expect(h.sent).toEqual([]);
    expect(await readRecord(h.kv, "thr_a")).toMatchObject({ lastEnding: ending, lastState: "pending" });

    h.fire();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.sent).toEqual([{ threadId: "thr_a", text: "please continue" }]);
    expect(await readRecord(h.kv, "thr_a")).toMatchObject({ lastEnding: ending, lastState: "sent" });
  });

  it("removes an old timer when the replacement ending needs no continuation", async () => {
    const options: { verdict: "continue" | "finished" } = { verdict: "continue" };
    const h = fake(options);
    await h.run(idle({}));
    const oldTimer = h.timers[0]!;
    options.verdict = "finished";
    await h.run(idle({ runId: "run_2" }));
    expect(h.timers).toEqual([]);
    expect(h.engine.pending()).toEqual([]);
    oldTimer.run();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await readRecord(h.kv, "thr_a")).toMatchObject({ lastEnding: { runId: "run_2" }, lastGate: "finished" });
    expect(h.sent).toEqual([]);
  });

  it.each([
    ["accepted", "finished"],
    ["withheld", "finished"],
    ["unknown", "continue"],
  ] as const)("does not let a displaced in-flight %s receipt change the new %s decision", async (outcome, verdict) => {
    const options: { verdict: "continue" | "finished" } = { verdict: "continue" };
    const h = fake(options), send = h.host.send;
    let entered!: () => void, release!: () => void, sends = 0;
    const admitted = new Promise<void>(resolve => { entered = resolve; });
    const holding = new Promise<void>(resolve => { release = resolve; });
    h.host.send = async args => {
      if (++sends > 1) return send(args);
      const admission = await args.admit();
      entered();
      expect(admission).toEqual({ admit: true });
      await holding;
      if (outcome === "unknown") throw new Error("unconfirmed receipt");
      if (outcome === "withheld") return { sent: false, gate: "owner-replied", reason: "an owner reply was observed" };
      return { sent: true };
    };
    await h.run(idle({}));
    h.fire();
    await admitted;
    options.verdict = verdict;
    const next = idle({ runId: "run_2" });
    await h.run(next);
    const newDecision = await readRecord(h.kv, "thr_a");
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await readRecord(h.kv, "thr_a")).toEqual(newDecision);
    expect(await h.run(next)).toBeNull();
    expect(sends).toBe(1);
    if (verdict === "continue") {
      h.fire();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(sends).toBe(2);
      expect(await readRecord(h.kv, "thr_a")).toMatchObject({ lastEnding: { runId: "run_2" }, lastState: "sent" });
    }
  });

  it("resets the streak when something else reaches the thread", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.run(idle({ status: "active", runId: "run_2" }));
    expect((await readRecord(h.kv, "thr_a")).streak).toBe(0);
  });

  it("stops after three nudges in a row", async () => {
    const h = fake({ verdict: "continue" });
    for (let index = 0; index < 3; index += 1) {
      await h.run(idle({ runId: `run_${index}`, messageId: `msg_${index}` }));
      h.fire();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const decision = await h.run(idle({ runId: "run_9", messageId: "msg_9" }));
    expect(decision).toMatchObject({ action: "exhausted", gate: "nudge-streak", delayMs: null });
    expect(h.sent).toHaveLength(3);
  });

  it("ignores threads that are not its business", async () => {
    const h = fake({ verdict: "continue" });
    expect(await h.run(idle({ excluded: "child" }))).toBeNull();
    expect(h.timers).toHaveLength(0);
  });

  it("drops a waiting continuation when auto-continue is switched off", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    await h.engine.setEnabled("thr_a", false);
    expect(h.engine.pending()).toHaveLength(0);
  });

  it("does not judge an ending twice when two idle events arrive together", async () => {
    const h = fake({ verdict: "continue" });
    const [first, second] = await Promise.all([h.run(idle({})), h.run(idle({}))]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(h.timers).toHaveLength(1);
  });

  it("does not let a slow verdict for an old ending overwrite a newer one", async () => {
    // The judge answers A only after B has already been classified and scheduled.
    let release: (value: unknown) => void = () => undefined;
    const gate = new Promise((resolve) => { release = resolve; });
    const h = fake({ verdict: "continue" });
    const slow = createAttention({
      host: h.host,
      judge: () => ({ id: "fake", async classify(text: string) {
        if (text === "старое") await gate;
        return { model: "fake", latencyMs: 1, usage: { inputTokens: null, outputTokens: null, cost: null }, classification: "continue", confidence: 0.95, questions: {} } as never;
      } }),
    });
    const first = slow.observe(idle({ finalText: "старое", runId: "run_1" }));
    // A newer ending is observed and decided while the first call is still inside the judge.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = h.run(idle({ finalText: "новое", runId: "run_2", messageId: "msg_2" }));
    await second;
    release(null);
    await first;
    expect((await readRecord(h.kv, "thr_a")).lastEnding?.runId).toBe("run_2");
    expect(h.timers).toHaveLength(1);
  });

  it("does not call the judge at all when auto-continue is off", async () => {
    let calls = 0;
    const h = fake({ verdict: "continue", enabled: false });
    const engine = createAttention({
      host: h.host,
      judge: () => ({ id: "fake", async classify() { calls += 1; throw new Error("must not be called"); } }),
    });
    const decision = await engine.observe(idle({}));
    expect(calls).toBe(0);
    expect(decision).toMatchObject({ action: "off", gate: "auto-continue-off" });
    expect((await readRecord(h.kv, "thr_a")).lastGate).toBe("auto-continue-off");
  });

  it("withholds when the thread stopped being ours inside the countdown", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    h.setFresh(idle({ excluded: "child" }));
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toHaveLength(0);
    expect(h.logs.join(" ")).toContain("excluded");
  });

  it("withholds when the thread can no longer prove its ending", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    h.setFresh(null);
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toHaveLength(0);
    expect(h.logs.join(" ")).toContain("no-ending");
  });

  it("persists a cancelled continuation, so a restart does not inherit a phantom pending", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    expect((await readRecord(h.kv, "thr_a")).lastState).toBe("pending");
    await h.engine.setEnabled("thr_a", false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const record = await readRecord(h.kv, "thr_a");
    expect(record.lastState).toBe("cancelled");
    expect(record.lastGate).toBe("auto-continue-off");
  });

  it("closes a failed send as cancelled instead of leaving it pending", async () => {
    const h = fake({ verdict: "continue" });
    const failing = createAttention({
      host: { ...h.host, async send() { throw new Error("delivery failed"); } },
      judge: () => ({ id: "fake", async classify() {
        return { model: "fake", latencyMs: 1, usage: { inputTokens: null, outputTokens: null, cost: null }, classification: "continue", confidence: 0.95, questions: {} } as never;
      } }),
    });
    await failing.observe(idle({}));
    h.fire();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const record = await readRecord(h.kv, "thr_a");
    expect(record.lastState).toBe("cancelled");
    expect(record.lastGate).toBe("send-failed");
    expect(record.sent).toBe(0);
    expect(h.logs.join(" ")).toContain("send failed");
    expect(await failing.observe(idle({}))).toBeNull();
    expect(failing.pending()).toEqual([]);
  });

  it("closes a pending row from a previous process as unverified and never resends it", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    expect(h.engine.pending()).toHaveLength(1);
    // A fresh engine over the same storage: the old timer never existed in this process.
    let judged = 0;
    const restarted = createAttention({ host: h.host, judge: () => ({
      id: "fake", async classify() {
        judged += 1;
        return { model: "fake", latencyMs: 1, usage: { inputTokens: null, outputTokens: null, cost: null }, ...JUDGES.continue } as never;
      },
    }) });
    expect(await restarted.reconcile()).toBe(1);
    const record = await readRecord(h.kv, "thr_a");
    expect(record.lastState).toBe("cancelled");
    expect(record.lastGate).toBe("restart-unverified");
    expect(await restarted.observe(idle({}))).toBeNull();
    expect(judged).toBe(0);
    expect(restarted.pending()).toEqual([]);
    expect(await restarted.observe(idle({ runId: "run_2", messageId: "msg_2" }))).toMatchObject({ action: "nudge" });
    expect(judged).toBe(1);
    expect(restarted.pending()).toEqual(["thr_a"]);
    expect(h.sent).toHaveLength(0);
  });

  it("sends nothing after dispose", async () => {
    const h = fake({ verdict: "continue" });
    await h.run(idle({}));
    await h.engine.dispose();
    expect(h.timers).toHaveLength(0);
    expect(await h.run(idle({ runId: "run_2" }))).toBeNull();
    expect(await readRecord(h.kv, "thr_a")).toMatchObject({ lastState: "cancelled", lastGate: "service-closed" });
  });

  it("revokes a service run's in-flight continuation on abort and starts without rearming the old ending", async () => {
    const h = fake();
    let observation = idle({});
    h.host.observe = async () => observation;
    let prepare!: () => void;
    const entered = new Promise<void>(resolve => { prepare = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let admitted!: (result: Admission) => void;
    const outcome = new Promise<Admission>(resolve => { admitted = resolve; });
    h.host.send = async args => {
      prepare();
      await blocked;
      expect(args.revoked()).toMatchObject({admit:false,gate:"service-closed"});
      const decision = await args.admit();
      admitted(decision);
      return decision.admit ? {sent:true} : {sent:false,gate:decision.gate,reason:decision.reason};
    };
    const classify = async () => ({
      ...JUDGES.continue, model:"test", latencyMs:1, usage:{inputTokens:null,outputTokens:null,cost:null},
    });
    const service = createAttentionService({host:h.host,judge:()=>({id:"test",classify})}, error => { throw error; });
    const first = new AbortController();
    const running = service.start(first.signal);
    await Promise.resolve();
    await service.observeIdle(observation.threadId);
    expect(h.timers).toHaveLength(1);
    h.fire();
    await entered;
    first.abort();
    await running;
    expect(await service.observeIdle(observation.threadId)).toBeNull();

    const second = new AbortController();
    const restarted = service.start(second.signal);
    await Promise.resolve();
    expect(await service.observeIdle(observation.threadId)).toBeNull();
    expect(h.timers).toHaveLength(0);
    expect((await readRecord(h.kv,observation.threadId)).lastGate).toBe("restart-unverified");
    release();
    expect(await outcome).toMatchObject({admit:false,gate:"service-closed"});

    observation = idle({runId:"new",messageId:"new"});
    await service.observeIdle(observation.threadId);
    expect(h.timers).toHaveLength(1);
    await service.dispose();
    await restarted;
    expect(h.timers).toHaveLength(0);
  });

  it("cancels a service's waiting timer without rejudging that ending after restart", async () => {
    const h = fake();
    let judgments = 0;
    const classify = async () => {
      judgments++;
      return { ...JUDGES.continue, model:"test", latencyMs:1, usage:{inputTokens:null,outputTokens:null,cost:null} };
    };
    const service = createAttentionService({host:h.host,judge:()=>({id:"test",classify})}, error => { throw error; });
    const first = new AbortController();
    const running = service.start(first.signal);
    await Promise.resolve();
    expect(await service.observeIdle("thr_a")).toMatchObject({action:"nudge"});
    expect(h.timers).toHaveLength(1);
    first.abort();
    await running;
    expect(h.timers).toHaveLength(0);
    expect((await readRecord(h.kv,"thr_a")).lastGate).toBe("service-closed");

    const restarted = service.start(new AbortController().signal);
    await Promise.resolve();
    expect(await service.observeIdle("thr_a")).toBeNull();
    expect(judgments).toBe(1);
    expect(h.timers).toHaveLength(0);
    await service.dispose();
    await restarted;
  });

  it("revokes a positive admission at the host boundary when global settings change", async () => {
    const h = fake();
    let enabled = true;
    h.host.enabled = async () => enabled;
    let entered!: (admission: Admission) => void;
    const admitted = new Promise<Admission>(resolve => { entered = resolve; });
    let release!: () => void;
    const beforeDispatch = new Promise<void>(resolve => { release = resolve; });
    let left!: (revoked: Admission | null) => void;
    const dispatch = new Promise<Admission | null>(resolve => { left = resolve; });
    h.host.send = async args => {
      entered(await args.admit());
      await beforeDispatch;
      const refused = args.revoked();
      left(refused);
      if (refused) return {sent:false,gate:refused.gate,reason:refused.reason};
      return {sent:false,gate:"test-port",reason:"The test owns no external sender"};
    };
    const classify = async () => ({ ...JUDGES.continue, model:"test", latencyMs:1, usage:{inputTokens:null,outputTokens:null,cost:null} });
    const service = createAttentionService({host:h.host,judge:()=>({id:"test",classify})}, error => { throw error; });
    const running = service.start(new AbortController().signal);
    await Promise.resolve();
    await service.observeIdle("thr_a");
    h.fire();
    expect(await admitted).toEqual({admit:true});
    enabled = false;
    service.settingsChanged();
    release();
    expect(await dispatch).toMatchObject({admit:false,gate:"controls-changed"});
    await service.dispose();
    await running;
  });

  it("does not trust controls if settings changed while the paused read was waiting", async () => {
    const h = fake();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let checked!: () => void;
    const enabledRead = new Promise<void>(resolve => { checked = resolve; });
    h.host.paused = async () => { await held; return false; };
    await h.run(idle({}));
    h.host.enabled = async () => { checked(); return true; };
    h.fire();
    await enabledRead;
    h.engine.settingsChanged();
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.sent).toHaveLength(0);
    expect((await readRecord(h.kv,"thr_a")).lastGate).toBe("controls-changed");
  });

  it("revokes the affected thread immediately when an override write starts, not other threads", async () => {
    const h = fake();
    let held!: (args: ContinuationRequest) => void;
    const dispatch = new Promise<ContinuationRequest>(resolve => { held = resolve; });
    h.host.send = async args => {
      held(args);
      return {sent:false,gate:"test-port",reason:"The test owns no external sender"};
    };
    await h.run(idle({}));
    h.fire();
    const permit = await dispatch;
    expect(await permit.admit()).toEqual({admit:true});
    await h.engine.setEnabled("different",false);
    expect(permit.revoked()).toBeNull();
    let release!: () => void;
    const writing = new Promise<void>(resolve => { release = resolve; });
    const saved = h.kv.set;
    h.kv.set = async (...args) => { await writing; await saved(...args); };
    const update = h.engine.setEnabled("thr_a",false);
    expect(permit.revoked()).toMatchObject({admit:false,gate:"controls-changed"});
    expect(await permit.admit()).toMatchObject({admit:false,gate:"controls-changed"});
    release();
    await update;
  });
});
