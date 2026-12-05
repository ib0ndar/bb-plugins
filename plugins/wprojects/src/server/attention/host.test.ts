import { describe, expect, it } from "vitest";
import { createSdkHost, exclusion, readEnding, type ContinuationPort, type EventRow, type ThreadPort, type ThreadRow } from "./host.js";
import stockOwnerReply from "./fixtures/stock-owner-reply.json";
import { admissionRefusal } from "./admission.js";
import type { Kv } from "./store.js";
import { descriptorPart, loadDeliveryKey } from "../delivery-descriptor.js";

const row = (seq: number, type: string, data: Record<string, unknown>, scope: { kind: string; turnId?: string } = { kind: "turn", turnId: "turn_1" }, createdAt = seq): EventRow =>
  ({ seq, type, data, scope, createdAt });

const thread = (overrides: Partial<ThreadRow> = {}): ThreadRow => ({
  id: "thr_a", status: "idle", parentThreadId: null, archivedAt: null, deletedAt: null, visibility: "visible", originPluginId: null, latestAttentionAt: 100, ...overrides,
});

function fakeSdk(options: { thread?: ThreadRow; rows?: EventRow[]; children?: ThreadRow[]; fail?: string; refuse?: string } = {}) {
  const sent: { threadId: string; text: string; deliveryId: string }[] = [];
  const calls: { order: string; afterSeq: string | null; limit: string | null }[] = [];
  const threads: ThreadPort = {
    async get() { return options.thread ?? thread(); },
    async listEvents(args) {
      // Real paging: the caller's order, the caller's window, the caller's page size.
      if (Number(args.limit) > 100 || args.types?.includes("message/created")) throw new Error("Invalid stock history query");
      const all = [...(options.rows ?? [])].sort((a, b) => (args.order === "desc" ? b.seq - a.seq : a.seq - b.seq));
      const after = args.afterSeq === undefined ? null : Number(args.afterSeq);
      const selected = after === null ? all : all.filter(row => row.seq > after);
      calls.push({ order: args.order, afterSeq: args.afterSeq ?? null, limit: args.limit ?? null });
      const limit = Number(args.limit ?? 200);
      return selected.slice(0, limit);
    },
    async listChildren() { return options.children ?? []; },
  };
  // The continuation port: it runs the admission the engine handed it, as the real sender does.
  const send: ContinuationPort = async (args) => {
    const admission = await args.admit();
    if (!admission.admit) return { sent: false as const, gate: admission.gate, reason: admission.reason };
    sent.push({ threadId: args.threadId, text: args.text, deliveryId: args.deliveryId });
    return { sent: true as const };
  };
  return { threads, send, sent, calls };
}

const memoryKv = (): Kv => {
  const rows = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return rows.get(key) as T | undefined; },
    async set(key: string, value: unknown) { rows.set(key, value); },
    async delete(key: string) { rows.delete(key); },
    async list(prefix = "") { return [...rows.keys()].filter((key) => key.startsWith(prefix)); },
  };
};

describe("thread ending", () => {
  const start = row(1, "turn/started", {});
  const message = row(2, "item/completed", { item: { type: "agentMessage", id: "msg_1", text: "Готово." } });
  const completed = row(3, "turn/completed", { status: "completed" });

  it("reads the newest root turn, its final message and the sequence as the revision", () => {
    expect(readEnding([completed, message, start])).toEqual({ runId: "turn_1", messageId: "msg_1", messageRevision: 2, finalText: "Готово.", knownStop: false, ownerReplied: false });
  });

  it("ignores a message of a nested tool call", () => {
    const nested = row(2, "item/completed", { item: { type: "agentMessage", id: "msg_9", text: "внутри", parentToolCallId: "call_1" } });
    expect(readEnding([completed, nested, start])).toBeNull();
  });

  it("does not treat an unfinished turn as an ending", () => {
    expect(readEnding([message, start])).toBeNull();
  });

  it("does not treat a failed completion as an ending", () => {
    expect(readEnding([row(3, "turn/completed", { status: "failed" }), message, start])).toBeNull();
  });

  it("watches a manual Stop after the turn began", () => {
    const stop = row(4, "system/thread/interrupted", { reason: "manual-stop" }, { kind: "thread" });
    expect(readEnding([stop, completed, message, start])?.knownStop).toBe(true);
  });

  it("compares a Stop by sequence, not by millisecond timestamp", () => {
    // The Stop shares the root's timestamp: Nudger's `createdAt >` read missed exactly this.
    const stop = row(4, "system/thread/interrupted", { reason: "manual-stop" }, { kind: "thread" }, 1);
    expect(readEnding([stop, completed, message, start])?.knownStop).toBe(true);
    // A Stop from before the turn began says nothing about this ending.
    const earlier = row(0, "system/thread/interrupted", { reason: "manual-stop" }, { kind: "thread" }, 1);
    expect(readEnding([completed, message, start, earlier])?.knownStop).toBe(false);
  });

  it("does not pair the message with an earlier completion of the same turn", () => {
    // A resumed attempt reuses the turn id: the old completion sits before this message.
    const resumedMessage = row(4, "item/completed", { item: { type: "agentMessage", id: "msg_2", text: "После resume." } });
    expect(readEnding([resumedMessage, completed, message, start])).toBeNull();
  });

  it("distinguishes a later owner request from a manual Stop", () => {
    const reply = row(4, "client/turn/requested", { initiator: "user", requestId: "r1" }, { kind: "thread" });
    expect(readEnding([reply, completed, message, start])).toMatchObject({ knownStop: false, ownerReplied: true });
  });

  it("supersedes the previous ending after an owner reply from the stock composer", () => {
    // Selected history rows from stock 0.51.1-nightly.47409777521.1, using Codex.
    const request = stockOwnerReply.find(row => row.type === "client/turn/requested")!;
    expect(request.data.initiator).toBe("user");
    const prior = readEnding(stockOwnerReply.filter(row => row.seq < request.seq));
    expect(prior?.finalText).toBe("Acknowledged.");
    const next = readEnding(stockOwnerReply);
    expect(next?.finalText).toBe("Confirmed.");
    expect(next?.runId).not.toBe(prior?.runId);
  });

  it("keeps the older ending when a second turn started", () => {
    const secondStart = row(5, "turn/started", {});
    const secondMessage = row(6, "item/completed", { item: { type: "agentMessage", id: "msg_2", text: "Новое." } });
    const secondDone = row(7, "turn/completed", { status: "completed" });
    expect(readEnding([secondDone, secondMessage, secondStart, completed, message, start])?.runId).toBe("turn_1");
  });
});

describe("exclusions", () => {
  it("leaves children, hidden, archived and own-plugin threads alone", () => {
    expect(exclusion(thread({ parentThreadId: "thr_root" }), "wprojects")).toBe("child");
    expect(exclusion(thread({ visibility: "hidden" }), "wprojects")).toBe("hidden");
    expect(exclusion(thread({ archivedAt: 5 }), "wprojects")).toBe("archived");
    expect(exclusion(thread({ deletedAt: 5 }), "wprojects")).toBe("deleted");
    expect(exclusion(thread({ originPluginId: "wprojects" }), "wprojects")).toBe("own");
    expect(exclusion(thread(), "wprojects")).toBeNull();
  });
});

describe("sdk host", () => {
  const rows = [
    row(1, "turn/started", {}),
    row(2, "item/completed", { item: { type: "agentMessage", id: "msg_1", text: "Дальше беру S2." } }),
    row(3, "turn/completed", { status: "completed" }),
  ];

  it("admits only the former ending's completed prefix, even while the owner request is still idle", async () => {
    const history: EventRow[] = [];
    const { threads, send } = fakeSdk({ rows: history });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    const prior = readEnding(stockOwnerReply.filter(row => row.seq <= 36))!;
    const nudge = { ...prior, threadId: "thr_a", state: "pending" } as const;
    const expected = [false, false, false, true, "owner-replied", false, false, false, "superseded"];
    expect(expected).toHaveLength(stockOwnerReply.length + 1);
    for (const [index, verdict] of expected.entries()) {
      if (index > 0) history.push(stockOwnerReply[index - 1]!);
      const cursor = await host.observe("thr_a");
      const admission = admissionRefusal({
        nudge, cursor, attempt: { threadId: "thr_a", status: "idle", attempt: "start-turn" },
        enabled: true, paused: false,
      });
      if (typeof verdict === "string") expect(admission, `prefix ending at ${history.at(-1)?.seq}`).toMatchObject({ admit: false, gate: verdict });
      else expect(admission.admit, `prefix ending at ${history.at(-1)?.seq}`).toBe(verdict);
    }
  });

  it.each([
    { initiator: "agent" }, { initiator: "system" },
    { initiator: "user", originPluginId: "wprojects" }, { initiator: "user", senderThreadId: "thr_other" },
  ])("does not treat a service request as an owner reply (%o)", async data => {
    const rows2 = [...rows, row(4, "client/turn/requested", { ...data, requestId: "p1" }, { kind: "thread" })];
    const { threads, send } = fakeSdk({ rows: rows2 });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    const cursor = (await host.observe("thr_a"))!;
    expect(admissionRefusal({
      nudge: { ...cursor, state: "pending" }, cursor, attempt: { threadId: "thr_a", status: "idle", attempt: "start-turn" },
      enabled: true, paused: false,
    })).toEqual({ admit: true });
  });

  it("turns a stopped thread into an observation", async () => {
    const { threads, send } = fakeSdk({ rows });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observe("thr_a")).toMatchObject({ threadId: "thr_a", excluded: null, status: "idle", runId: "turn_1", messageId: "msg_1", messageRevision: 2 });
  });

  it("holds a thread whose child status it cannot settle", async () => {
    const { threads, send } = fakeSdk({ rows, children: [thread({ id: "thr_child", status: "waiting" })] });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect((await host.observe("thr_a"))?.waitingOn).toBe("subthread");
  });

  it("holds a thread when the child list cannot be read", async () => {
    const failing: ThreadPort = {
      async get() { return thread(); },
      async listEvents() { return [...rows].sort((a, b) => b.seq - a.seq); },
      async listChildren(): Promise<ThreadRow[]> { throw new Error("thread list unavailable"); },
    };
    const host = createSdkHost({ threads: failing, send: async () => ({ sent: true as const }), kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect((await host.observe("thr_a"))?.waitingOn).toBe("subthread");
  });

  it("holds a thread whose subthread is still running", async () => {
    const { threads, send } = fakeSdk({ rows, children: [thread({ id: "thr_child", status: "active" })] });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect((await host.observe("thr_a"))?.waitingOn).toBe("subthread");
  });

  it("reads auto-continue from the thread record before the plugin setting", async () => {
    const kv = memoryKv();
    const { threads, send } = fakeSdk({ rows });
    const host = createSdkHost({ threads, send, kv, settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.enabled("thr_a")).toBe(true);
    await kv.set("attention.thread.thr_a", { version: 1, threadId: "thr_a", streak: 0, sent: 0, autoContinue: false, pausedAt: null, lastEnding: null, lastState: null, lastSentAt: null, lastVerdict: null, updatedAt: 1 });
    expect(await host.enabled("thr_a")).toBe(false);
  });

  it("runs the admission inside the send, and reports why a continuation did not leave", async () => {
    const { threads, send, sent } = fakeSdk();
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.send({ threadId: "thr_a", text: "please continue", deliveryId: "attention:thr_a:x", admit: async () => ({ admit: true }), revoked: () => null }))
      .toEqual({ sent: true });
    expect(sent).toEqual([{ threadId: "thr_a", text: "please continue", deliveryId: "attention:thr_a:x" }]);
    expect(await host.send({ threadId: "thr_a", text: "please continue", deliveryId: "attention:thr_a:y", admit: async () => ({ admit: false, gate: "paused", reason: "auto-continue is paused" }), revoked: () => null }))
      .toEqual({ sent: false, gate: "paused", reason: "auto-continue is paused" });
    expect(sent).toHaveLength(1);
  });
});

describe("history reading", () => {
  const attempt = (base: number, turnId: string, text: string) => [
    row(base, "turn/started", {}, { kind: "turn", turnId }),
    row(base + 1, "item/completed", { item: { type: "agentMessage", id: `msg_${turnId}`, text } }, { kind: "turn", turnId }),
    row(base + 2, "turn/completed", { status: "completed" }, { kind: "turn", turnId }),
  ];

  it("finds an ending that lies beyond the old 64-event window", async () => {
    const chatter = Array.from({ length: 300 }, (_, index) => row(index + 1, "item/completed", { item: { type: "reasoning", text: "…" } }));
    const rows2 = [...chatter, ...attempt(400, "turn_9", "Дальше беру S2.")];
    const { threads, send } = fakeSdk({ rows: rows2 });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    const observation = await host.observe("thr_a");
    expect(observation).toMatchObject({ status: "idle", runId: "turn_9", messageId: "msg_turn_9" });
    expect(observation?.finalText).toBe("Дальше беру S2.");
  });

  it("reads the history once, then only what arrived since", async () => {
    const rows2 = attempt(1, "turn_1", "Готово.");
    const { threads, send, calls } = fakeSdk({ rows: rows2 });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    await host.observe("thr_a");
    await host.observe("thr_a");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.afterSeq).toBeNull();
    expect(calls[1]!.afterSeq).toBe("3");
  });

  it("abstains instead of guessing when the history cannot be read", async () => {
    const failing: ThreadPort = {
      async get() { return thread(); },
      async listEvents(): Promise<EventRow[]> { throw new Error("history unavailable"); },
      async listChildren() { return []; },
    };
    const host = createSdkHost({ threads: failing, send: async () => ({ sent: true as const }), kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observe("thr_a")).toBeNull();
  });

  it("does not consider a repeated full page the end of history or miss a Stop on the next page", async () => {
    const first = [...attempt(1, "turn_1", "Готово."), ...Array.from({ length: 97 }, (_, i) => row(i + 4, "item/completed", { item: { type: "reasoning" } }))];
    const stop = row(101, "system/thread/interrupted", { reason: "manual-stop" }, { kind: "thread" });
    let repeats = true;
    const threads: ThreadPort = {
      async get() { return thread(); },
      async listEvents({ afterSeq }) { return !afterSeq || repeats ? first : [stop]; },
      async listChildren() { return []; },
    };
    const host = createSdkHost({ threads, send: async () => ({ sent: true }), kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observe("thr_a")).toBeNull();
    expect(await host.observeDisplay("thr_a")).toEqual({ status: "unavailable" });
    repeats = false;
    expect(await host.observe("thr_a")).toMatchObject({ knownStop: true });
  });

  it("gives a dispatch read its own history check when a display read is already in flight", async () => {
    const history = attempt(1, "turn_1", "Готово.");
    let release!: () => void;
    let entered!: () => void;
    const enteredRead = new Promise<void>(resolve => { entered = resolve; });
    const loadPage = new Promise<void>(resolve => { release = resolve; });
    const windows: (string | undefined)[] = [];
    const threads: ThreadPort = {
      async get() { return thread(); },
      async listEvents({ afterSeq }) {
        windows.push(afterSeq);
        const page = history.filter(row => row.seq > Number(afterSeq ?? 0));
        if (windows.length === 1) {
          entered();
          await loadPage;
        }
        return page;
      },
      async listChildren() { return []; },
    };
    const host = createSdkHost({ threads, send: async () => ({ sent: true }), kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    const display = host.observeDisplay("thr_a");
    await enteredRead;
    history.push(row(4, "client/turn/requested", { initiator: "user", requestId: "new" }, { kind: "thread" }));
    const dispatch = host.observe("thr_a");
    release();
    expect(await display).toMatchObject({ status: "ready", ownerReplied: false });
    expect(await dispatch).toMatchObject({ knownStop: false, ownerReplied: true });
    expect(windows).toEqual([undefined, "3"]);
  });

  it("exposes a proved manual interruption even without a completed ending", async () => {
    const [start, message] = attempt(1, "turn_1", "Готово.");
    const stop = row(3, "system/thread/interrupted", { reason: "manual-stop" }, { kind: "thread" });
    const { threads, send } = fakeSdk({ rows: [start!, message!, stop] });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observe("thr_a")).toBeNull();
    expect(await host.observeDisplay("thr_a")).toMatchObject({
      status: "ready", threadStatus: "idle", runId: "turn_1", ending: null,
      manualStop: true, ownerReplied: false, message: { id: "msg_turn_1", revision: 2 }, attentionAt: 100, messageAt: 2,
    });
  });

  it("distinguishes unavailable stock clocks from a proved empty but readable history", async () => {
    const { threads, send } = fakeSdk({ thread: thread({ latestAttentionAt: null }) });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observeDisplay("thr_a")).toEqual({ status: "unavailable" });
    threads.get = async () => thread();
    expect(await host.observeDisplay("thr_a")).toMatchObject({ status: "ready", runId: null, ending: null, attentionAt: 100 });
  });

  it("excludes a hidden thread before consulting its clocks or history", async () => {
    let historyReads = 0;
    const threads: ThreadPort = {
      async get() { return thread({ visibility: "hidden", latestAttentionAt: null }); },
      async listEvents() { historyReads++; throw new Error("hidden history"); },
      async listChildren() { return []; },
    };
    const host = createSdkHost({ threads, send: async () => ({ sent: true }), kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observeDisplay("thr_a")).toEqual({ status: "excluded", reason: "hidden" });
    expect(historyReads).toBe(0);
  });

  it("holds auto-send on submission but withdraws a displayed request only after matching acceptance", async () => {
    const history = attempt(1, "turn_1", "Please grant access.");
    const { threads, send } = fakeSdk({ rows: history });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    const request = (seq:number,id:string) => row(seq,"client/turn/requested",{initiator:"user",requestId:id},{kind:"thread"});
    history.push(request(4,"r1"));
    expect(await host.observeDisplay("thr_a")).toMatchObject({ ownerReplied:true, ownerReplyAccepted:false });
    history.push(row(5,"client/turn/rejected",{requestId:"r1"},{kind:"thread"}));
    expect(await host.observeDisplay("thr_a")).toMatchObject({ ownerReplied:true, ownerReplyAccepted:false });
    history.push(row(6,"turn/input/accepted",{clientRequestId:"not-r1"}));
    expect(await host.observeDisplay("thr_a")).toMatchObject({ ownerReplied:true, ownerReplyAccepted:false });
    history.push(request(7,"r2"),row(8,"turn/input/accepted",{clientRequestId:"r2"}));
    expect(await host.observeDisplay("thr_a")).toMatchObject({ ownerReplied:true, ownerReplyAccepted:true });
  });

  it("ties a continuation only to its first proved accepted input, never an unbound request or a later owner's run", async () => {
    const kv = memoryKv();
    await loadDeliveryKey(kv);
    const deliveryId = "attention:thr_a:turn_1:msg_turn_1:2";
    const history = [...attempt(1, "turn_1", "Дальше беру S2."),
      row(4, "client/turn/requested", {
        requestId: "r1", initiator: "user", originPluginId: "wprojects",
        input: [descriptorPart({ reason: "attention-continuation", deliveryId })],
      }, { kind: "thread" }),
      row(5, "turn/started", {}, { kind: "turn", turnId: "turn_2" }),
    ];
    const { threads, send } = fakeSdk({ rows: history, thread: thread({ status: "active" }) });
    const host = createSdkHost({ threads, send, kv, settings: { async get() { return {}; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observeDisplay("thr_a")).toMatchObject({ runId: "turn_2", runContinuationId: null });
    history.push(row(6, "turn/input/accepted", { clientRequestId: "r1" }, { kind: "turn", turnId: "turn_2" }));
    expect(await host.observeDisplay("thr_a")).toMatchObject({ runId: "turn_2", runContinuationId: deliveryId });
    history.push(
      row(7, "client/turn/requested", { initiator: "user", requestId: "r2" }, { kind: "thread" }),
      row(8, "turn/started", {}, { kind: "turn", turnId: "turn_3" }),
      row(9, "turn/input/accepted", { clientRequestId: "r2" }, { kind: "turn", turnId: "turn_3" }),
    );
    expect(await host.observeDisplay("thr_a")).toMatchObject({ runId: "turn_3", runContinuationId: null });
  });

  it("abstains when the thread is longer than one observation may read", async () => {
    // Every page comes back full, so the reader never reaches the end of the history.
    let rowsRead = 0;
    const endless: ThreadPort = {
      async get() { return thread(); },
      async listEvents(args) {
        const base = Number(args.afterSeq ?? 0);
        const size = Number(args.limit);
        expect(size).toBe(100);
        rowsRead += size;
        return Array.from({ length: size }, (_, index) => row(base + index + 1, "item/completed", { item: { type: "reasoning", text: "…" } }));
      },
      async listChildren() { return []; },
    };
    const host = createSdkHost({ threads: endless, send: async () => ({ sent: true as const }), kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observe("thr_a")).toBeNull();
    expect(rowsRead).toBe(10_000);
  });

  it("proves nothing after the context was cleared", async () => {
    const rows2 = [...attempt(1, "turn_1", "Готово."), row(10, "thread/context/cleared", {}, { kind: "thread" })];
    const { threads, send } = fakeSdk({ rows: rows2 });
    const host = createSdkHost({ threads, send, kv: memoryKv(), settings: { async get() { return { enabled: true }; } }, ownPluginId: "wprojects", log() {} });
    expect(await host.observe("thr_a")).toBeNull();
  });
});
