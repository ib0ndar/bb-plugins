import { authorityFence } from "./authority-fence";
import { modelsProtocol } from "./catalog-contract-fixture";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BrainStore } from "./brain";
import { Protocol } from "./protocol";
import { TOOL_NAMES, type ServerAdapter, type ThreadInfo } from "../types";
import type { WorkOutcomePort } from "./work-outcome-port";
import { withToolDeadline, beginToolCommit } from './tool-deadline';
const dirs: string[] = [];
const stores: BrainStore[] = [];
afterEach(async () => {
    vi.useRealTimers();
    stores.forEach(s => s.dispose());
    stores.length = 0;
    for (const d of dirs.splice(0))
        await rm(d, { recursive: true, force: true });
});
const thread = (id: string, parentThreadId: string | null = null): ThreadInfo => ({ id, parentThreadId, projectId: "proj_test", title: id, providerId: "codex", model: "cheap", permissionMode: "full", status: "idle", environmentId: "env", turn: 10 });
async function fixture(logError?: (error: unknown) => void) {
    const dir = await mkdtemp(join(tmpdir(), "wprojects-test-"));
    dirs.push(dir);
    const kv = new Map<string, unknown>();
    const threads = new Map([["coordinator", thread("coordinator")], ["child", thread("child", "coordinator")], ["grandchild", thread("grandchild", "child")], ["foreign", thread("foreign")]]);
    const adapter = {
        writeBrainFile: vi.fn(async (_root: string, file: string, text: string, expected: string | null) => {
            const current = await readFile(file, "utf8");
            if (createHash("sha256").update(current).digest("hex") !== expected)
                return false;
            await writeFile(file, text);
            return true;
        }),
        kvList: vi.fn(async (prefix: string) => [...kv.keys()].filter(k => k.startsWith(prefix))),
        kvGet: vi.fn(async (k: string) => structuredClone(kv.get(k))),
        kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
        kvDelete: vi.fn(async (k: string) => { kv.delete(k); }),
        outcomeHost: vi.fn(async () => ({ seq: 0 })),
        getThread: vi.fn(async (id: string) => threads.get(id) ?? null),
        isDescendant: vi.fn(async (id: string, ancestor: string) => {
            const seen = new Set<string>();
            while (!seen.has(id)) {
                seen.add(id);
                const parent = threads.get(id)?.parentThreadId;
                if (!parent)
                    return false;
                if (parent === ancestor)
                    return true;
                id = parent;
            }
            return false;
        }),
        metadataBatch: vi.fn(async (ids: readonly string[]) => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await adapter.getMetadata(id)])))),
        listChildren: vi.fn(async () => []),
        threadGraph: vi.fn(async () => [...threads.values()]),
        providerCatalog: vi.fn(async () => [{ id: "codex", available: true, state: "ready", permissionModes: ["full", "accept-edits"], models: [{ model: "override", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] }]),
        spawnChild: vi.fn(async () => thread("spawned", "coordinator")),
        sendUserMessage: vi.fn(async () => { }), idleSignals: vi.fn(async () => ({ pending: false, busy: false })),
        sendToThread: vi.fn(async () => { }), forwardToChild: vi.fn(async () => ({ delivery: "sent" as const })), restartCoordinator: vi.fn(async () => { }),
        // A helper names its owning direction in its metadata, as spawn writes it.
        getMetadata: vi.fn(async (id?: string) => id === "grandchild" ? { projectChild: true, coordinatorThreadId: "coordinator", parentRole: "direction", directionThreadId: "child" } : { projectChild: true, coordinatorThreadId: "coordinator" }),
        pendingRequests: vi.fn(async () => []), recentInputs: vi.fn(async () => []),
        patchMetadata: vi.fn(async () => { }), markResolved: vi.fn(async () => { }), prepareReopen: vi.fn(async () => { }), publishStateChanged: vi.fn(),
    } as unknown as ServerAdapter;
    const reload = async () => {
        const brain = new BrainStore(dir, adapter);
        stores.push(brain);
        await brain.init();
        return { brain, protocol: modelsProtocol(adapter, brain, async () => "report".repeat(1000), undefined, logError) };
    };
    const initial = await reload();
    await initial.brain.enable("proj_test", { providerId: "codex", model: "cheap", effort: "low" });
    const config = await initial.brain.read("proj_test");
    config.coordinatorThreadId = "coordinator";
    config.caps = { maxSpawns: 1, };
    config.baseBranch = "m2/base";
    await initial.brain.save(config);
    return { ...initial, adapter, kv, threads, reload, config };
}
const ctx = { projectId: "proj_test", threadId: "coordinator" };
const spawn = { role: "builder", prompt: "Echo" };
async function setupExplicit(f: Awaited<ReturnType<typeof fixture>>) {
    await writeFile(f.protocol.profiles.file(ctx.projectId), JSON.stringify({ version: 1, default: "general", presets: [], minted: {}, profiles: [{ id: "general", name: "General", recommendedUse: "Routine", providerId: "codex", model: "override", permissionMode: "full", effort: { min: "low", default: "low", max: "low" }, enabled: true, fallback: [], autoFallback: false, explicitOnly: false }] }));
}
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => resolve = r); return { promise, resolve }; }
it('native creation runs without project or global-profile ownership', async () => {
    const f = await fixture();
    await setupExplicit(f);
    let owners: unknown;
    f.adapter.spawnChild = vi.fn(async () => { owners = f.protocol.scheduler.owners(['project:proj_test', 'global-profiles']); return thread('created', 'coordinator'); });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    expect(owners).toEqual([]);
    expect(f.adapter.getThread).toHaveBeenCalledTimes(2); // preparation twice; the claim compares the fence, no host read
});
it('capacity listing escapes project ownership and batches running and task-root metadata; missing batch IDs mean {}', async () => {
    const f = await fixture();
    await setupExplicit(f);
    let owners: unknown;
    f.adapter.listChildFacts = vi.fn(async () => { owners = f.protocol.scheduler.owners(['project:proj_test']); return [{ ...thread('running', 'coordinator'), status: 'active' as const }, thread('idle', 'coordinator')]; });
    f.adapter.metadataBatch = vi.fn(async () => ({}));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    expect(owners).toEqual([]);
    expect(f.adapter.metadataBatch).toHaveBeenCalledWith(['running']);
});
it('ten simultaneous native calls conserve three slots while effects overlap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 3;
    await f.brain.save(f.config);
    const gate = deferred<void>();
    const entered = deferred<void>();
    const listedGate = deferred<void>();
    let listed = 0;
    f.adapter.listChildren = vi.fn(async () => {
        if (++listed === 10)
            listedGate.resolve();
        await listedGate.promise;
        return [];
    });
    let active = 0, max = 0, n = 0;
    f.adapter.spawnChild = vi.fn(async () => {
        const id = String(++n);
        active++;
        max = Math.max(max, active);
        if (n === 3)
            entered.resolve();
        await gate.promise;
        active--;
        return thread(id, 'coordinator');
    });
    const calls = Array.from({ length: 10 }, () => f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx));
    await entered.promise;
    gate.resolve();
    const results = await Promise.all(calls);
    expect(max).toBe(3);
    expect(results.filter(r => r.ok)).toHaveLength(3);
    expect(results.filter(r => !r.ok && r.refusal === 'cap-reached')).toHaveLength(7);
    expect((await f.protocol.counters(ctx.projectId)).spawnsUsed).toBe(3);
});
it('refund preserves a concurrent send counter update', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.adapter.spawnChild = vi.fn(async () => { const c = await f.protocol.counters(ctx.projectId); c.sendTimes = [123]; f.kv.set('counters:' + ctx.projectId, c); throw Object.assign(Error('no create'), { spawnPreflightRefusal: true }); });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false });
    expect(await f.protocol.counters(ctx.projectId)).toMatchObject({ spawnsUsed: 0, sendTimes: [123] });
});
it('a settled creation remains visible to an older inventory lease', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    const old = deferred<void>(), entered = deferred<void>();
    let n = 0;
    f.adapter.listChildren = vi.fn(async () => {
        if (++n === 1) {
            entered.resolve();
            await old.promise;
        }
        return [];
    });
    const older = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    old.resolve();
    expect(await older).toMatchObject({ ok: false, refusal: 'cap-reached' });
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
});
it('unknown matches a future running inventory once and releases after idle', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    let attempt = '';
    f.adapter.spawnChild = vi.fn(async (a) => { attempt = a.spawnAttemptId!; throw Object.assign(Error('unknown'), { spawnOutcomeUnknown: true }); });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ message: expect.stringContaining('unknown') });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ message: expect.stringContaining('unresolvedSpawnReservations=1') });
    f.adapter.listChildren = vi.fn(async () => [{ ...thread('visible', 'coordinator'), status: 'active' as const }]);
    f.adapter.metadataBatch = vi.fn(async () => ({ visible: { spawnAttemptId: attempt, providerId: 'codex', profileId: 'general' } }));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ message: expect.stringContaining('unresolvedSpawnReservations=0') });
    f.adapter.listChildren = vi.fn(async () => []);
    f.adapter.spawnChild = vi.fn(async () => thread('next', 'coordinator'));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
});
it('a running child visible during effect does not double count pending', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 2;
    f.config.limits = { perProvider: { codex: 2 } };
    await f.brain.save(f.config);
    const gate = deferred<void>(), entered = deferred<void>();
    let n = 0, attempt = '';
    f.adapter.spawnChild = vi.fn(async (a) => {
        if (++n === 1) {
            attempt = a.spawnAttemptId!;
            entered.resolve();
            await gate.promise;
        }
        return thread('made' + n, 'coordinator');
    });
    const first = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    f.adapter.listChildren = vi.fn(async () => [{ ...thread('visible', 'coordinator'), status: 'active' as const }]);
    f.adapter.metadataBatch = vi.fn(async () => ({ visible: { profileId: 'general', providerId: 'codex', spawnAttemptId: attempt } }));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    gate.resolve();
    await first;
});
it('KV refund failure never leaks proven-uncreated child capacity', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    const set = f.adapter.kvSet;
    f.adapter.kvSet = vi.fn(async (k, v) => {
        if (k === 'counters:proj_test' && (v as any).spawnsUsed === 0)
            throw Error('refund unavailable');
        return set(k, v);
    });
    f.adapter.spawnChild = vi.fn(async () => { throw Object.assign(Error('no child'), { spawnPreflightRefusal: true }); });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false });
    f.adapter.spawnChild = vi.fn(async () => thread('next', 'coordinator'));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
});
it('claim-end fence rolls back locally; no group finalizer is needed', async () => {
    const f = await fixture();
    await setupExplicit(f);
    const set = f.adapter.kvSet;
    f.adapter.kvSet = vi.fn(async (k, v) => {
        await set(k, v);
        if (k === 'counters:proj_test' && (v as any).spawnsUsed === 1)
            authorityFence(f.adapter).observed('coordinator');
    });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false });
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
    expect((await f.protocol.counters(ctx.projectId)).spawnsUsed).toBe(0);
});
it('dispose waits for an admitted effect and its finalize', async () => {
    const f = await fixture();
    await setupExplicit(f);
    const gate = deferred<void>(), entered = deferred<void>();
    f.adapter.spawnChild = vi.fn(async () => { entered.resolve(); await gate.promise; return thread('created', 'coordinator'); });
    const call = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    let disposed = false;
    const closing = f.protocol.dispose().then(() => { disposed = true; });
    await Promise.resolve();
    expect(disposed).toBe(false);
    gate.resolve();
    expect(await call).toMatchObject({ ok: true });
    await closing;
    expect(disposed).toBe(true);
    expect((await f.protocol.counters(ctx.projectId)).spawnsUsed).toBe(1);
});
it.each(['project', 'profile', 'provider'] as const)('real queue fill counts native pending %s capacity', async (kind) => {
    const f = await fixture();
    await setupExplicit(f);
    if (kind === 'project')
        f.config.caps.maxChildren = 1;
    if (kind === 'provider')
        f.config.limits = { perProvider: { codex: 1 } };
    await f.brain.save(f.config);
    if (kind === 'profile') {
        const file = f.protocol.profiles.file(ctx.projectId), view = JSON.parse(await readFile(file, 'utf8'));
        view.profiles[0].maxConcurrent = 1;
        await writeFile(file, JSON.stringify(view));
    }
    f.adapter.workOutcomes = { readOutcome: async () => undefined, hasAnyOutcome: async () => false, latestWorkOutcome: async () => ({ running: false, state: 'none' }), latestTerminal: async () => undefined } as unknown as WorkOutcomePort;
    f.adapter.metadataBatch = vi.fn(async () => ({}));
    const protocol = modelsProtocol(f.adapter, f.brain, async () => null);
    const q = await protocol.queues.create(ctx.projectId, 'Overlap');
    await protocol.queues.add(ctx.projectId, q.id, [{ title: 'Q', role: 'builder', profile: 'general', prompt: 'P' }]);
    const gate = deferred<void>(), entered = deferred<void>();
    f.adapter.spawnChild = vi.fn(async () => { entered.resolve(); await gate.promise; return thread('native', 'coordinator'); });
    const native = protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    const pass = await protocol.queues.fill(ctx.projectId, job => protocol.profileWrite(ctx.projectId, job, 'wprojects_queue'));
    expect(pass.started).toHaveLength(0);
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    gate.resolve();
    expect(await native).toMatchObject({ ok: true });
    await protocol.dispose();
});
// any-provider-spawn D2 (review M1): a provider-level failure heals without a profile change, so a queued item waits.
it('a Codex login expiry keeps a queued profile item waiting with its reason; after re-login the next fill starts it', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.adapter.workOutcomes = { readOutcome: async () => undefined, hasAnyOutcome: async () => false, latestWorkOutcome: async () => ({ running: false, state: 'none' }), latestTerminal: async () => undefined } as unknown as WorkOutcomePort;
    f.adapter.metadataBatch = vi.fn(async () => ({}));
    const ready = await f.adapter.providerCatalog!("proj_test");
    f.adapter.providerCatalog = vi.fn(async () => [{ ...ready[0], state: "models-failed", loadError: { code: "auth_required", message: "Codex login expired" }, models: [] }]) as never;
    const protocol = modelsProtocol(f.adapter, f.brain, async () => null);
    const q = await protocol.queues.create(ctx.projectId, 'Login');
    await protocol.queues.add(ctx.projectId, q.id, [{ title: 'Q', role: 'builder', profile: 'general', prompt: 'P' }]);
    const fill = () => protocol.queues.fill(ctx.projectId, job => protocol.profileWrite(ctx.projectId, job, 'wprojects_queue'));
    const expired = await fill();
    expect(expired.started).toHaveLength(0);
    expect(expired.stopped).toMatchObject({ scope: 'project' });
    const waiting = (await protocol.queues.queues(ctx.projectId))[0]!.items[0]!;
    expect(waiting.refusal).toMatchObject({ scope: 'project' });
    expect(waiting.refusal?.message).toContain('auth_required');
    expect(await protocol.queues.hasPendingWork(ctx.projectId)).toBe(true);
    f.adapter.providerCatalog = vi.fn(async () => ready) as never;
    const relogged = await fill();
    expect(relogged.started).toHaveLength(1);
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    await protocol.dispose();
});
it.each([false, true])('claim KV failure releases capacity and refunds only if written (%s)', async (written) => {
    const f = await fixture();
    await setupExplicit(f);
    f.kv.set('counters:proj_test', { spawnsUsed: 4, spawnTimes: [Date.now() - 50], sendTimes: [Date.now()] });
    const set = f.adapter.kvSet;
    let failed = false;
    f.adapter.kvSet = vi.fn(async (k, v) => {
        if (k === 'counters:proj_test' && (v as any).spawnsUsed === 5 && !failed) {
            failed = true;
            if (written)
                await set(k, v);
            throw Error('reservation failed');
        }
        await set(k, v);
    });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false });
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
    expect(await f.protocol.counters(ctx.projectId)).toMatchObject({ spawnsUsed: 4, sendTimes: [expect.any(Number)] });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
});
it('an aborted hanging inventory releases its lease before the host read settles', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    const gate = deferred<void>(), entered = deferred<void>();
    let listings = 0, continuation!: Promise<unknown>;
    f.adapter.listChildren = vi.fn(async () => {
        if (++listings === 1) {
            entered.resolve();
            await gate.promise;
        }
        return [];
    });
    const controller = new AbortController();
    const first = withToolDeadline(TOOL_NAMES.spawn, { ...ctx, signal: controller.signal }, c => continuation = f.protocol.invoke(TOOL_NAMES.spawn, spawn, c));
    const rejected = expect(first).rejects.toThrow('cancelled');
    await entered.promise;
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    controller.abort(Error('cancelled'));
    await rejected;
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    gate.resolve();
    await continuation;
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(2);
});
it('queue-created settled identity protects an older native inventory', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    f.adapter.metadataBatch = vi.fn(async () => ({}));
    f.adapter.workOutcomes = { readOutcome: async () => undefined, hasAnyOutcome: async () => false, latestWorkOutcome: async () => ({ running: false, state: 'none' }), latestTerminal: async () => undefined } as unknown as WorkOutcomePort;
    const protocol = modelsProtocol(f.adapter, f.brain, async () => null), q = await protocol.queues.create(ctx.projectId, 'Overlap');
    await protocol.queues.add(ctx.projectId, q.id, [{ title: 'Q', role: 'builder', profile: 'general', prompt: 'P' }]);
    const gate = deferred<void>(), entered = deferred<void>();
    let n = 0;
    f.adapter.listChildren = vi.fn(async () => {
        if (++n === 1) {
            entered.resolve();
            await gate.promise;
        }
        return [];
    });
    const native = protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    expect((await protocol.queues.fill(ctx.projectId, job => protocol.profileWrite(ctx.projectId, job, 'wprojects_queue'))).started).toHaveLength(1);
    gate.resolve();
    expect(await native).toMatchObject({ ok: false, refusal: 'cap-reached' });
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
    await protocol.dispose();
});
it('same-provider fallback candidates reserve one provider slot, and preserve equal-time refunds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await fixture();
    await setupExplicit(f);
    f.config.limits = { perProvider: { codex: 2 } };
    await f.brain.save(f.config);
    const file = f.protocol.profiles.file(ctx.projectId), view = JSON.parse(await readFile(file, 'utf8'));
    view.profiles[0].autoFallback = true;
    view.profiles[0].fallback = ['alternate'];
    view.profiles.push({ ...view.profiles[0], id: 'alternate', autoFallback: false, fallback: [] });
    await writeFile(file, JSON.stringify(view));
    const gate = deferred<void>(), entered = deferred<void>();
    let n = 0;
    f.adapter.spawnChild = vi.fn(async () => {
        if (++n === 1) {
            entered.resolve();
            await gate.promise;
            throw Object.assign(Error('proven unsent'), { spawnPreflightRefusal: true });
        }
        return thread('second', 'coordinator');
    });
    const first = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, { ...spawn, profile: 'alternate' }, ctx)).toMatchObject({ ok: true });
    gate.resolve();
    expect(await first).toMatchObject({ ok: false });
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(2);
    expect(await f.protocol.counters(ctx.projectId)).toMatchObject({ spawnsUsed: 1, spawnTimes: [Date.now()] });
});
it.each(['prepare', 'capacity'] as const)('native %s delay owns no keys and expires without late creation', async (stage) => {
    const f = await fixture();
    await setupExplicit(f);
    const gate = deferred<void>(), entered = deferred<void>();
    let continuation!: Promise<unknown>;
    const slow = async () => { expect(f.protocol.scheduler.owners(['project:proj_test', 'global-profiles'])).toEqual([]); entered.resolve(); await gate.promise; };
    if (stage === 'prepare')
        f.adapter.prepareHostWrite = vi.fn(async () => { await slow(); return { validate: async () => { }, run: <T>(job: () => Promise<T>) => job() }; });
    else
        f.adapter.listChildren = vi.fn(async () => { await slow(); return []; });
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const call = withToolDeadline(TOOL_NAMES.spawn, ctx, c => continuation = f.protocol.invoke(TOOL_NAMES.spawn, spawn, c));
    const rejected = expect(call).rejects.toThrow('No thread was created by this call');
    await entered.promise;
    await f.protocol.mutate(ctx.projectId, async () => { });
    await vi.advanceTimersByTimeAsync(8000);
    await rejected;
    gate.resolve();
    await continuation;
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
});
it('native group keeps the actual receipt beyond deadline once SDK commit begins', async () => {
    const f = await fixture();
    await setupExplicit(f);
    const gate = deferred<void>(), entered = deferred<void>();
    f.adapter.spawnChild = vi.fn(async () => { beginToolCommit(TOOL_NAMES.spawn); entered.resolve(); await gate.promise; return thread('created', 'coordinator'); });
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const call = withToolDeadline(TOOL_NAMES.spawn, ctx, c => f.protocol.invoke(TOOL_NAMES.spawn, spawn, c));
    let settled = false;
    void call.finally(() => { settled = true; });
    await entered.promise;
    await f.protocol.mutate(ctx.projectId, async () => { });
    await vi.advanceTimersByTimeAsync(30000);
    expect(settled).toBe(false);
    gate.resolve();
    expect(await call).toMatchObject({ ok: true });
    expect((await f.protocol.counters(ctx.projectId)).spawnsUsed).toBe(1);
});
it('clock normalization can lose our timestamp without deleting another reservation', async () => {
    const errors = vi.fn(), f = await fixture(errors);
    await setupExplicit(f);
    const gate = deferred<void>(), entered = deferred<void>();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1700000000000);
    f.adapter.spawnChild = vi.fn(async () => { entered.resolve(); await gate.promise; throw Object.assign(Error('no child'), { spawnPreflightRefusal: true }); });
    const call = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    vi.setSystemTime(Date.now() - 1000);
    // A different keyed writer normalized the future timestamp to now and reserved
    // its own token. Our old exact token is absent, so refund must not guess.
    f.kv.set('counters:proj_test', { spawnsUsed: 2, spawnTimes: [Date.now(), Date.now()], sendTimes: [Date.now()] });
    gate.resolve();
    await call;
    expect(await f.protocol.counters(ctx.projectId)).toMatchObject({ spawnsUsed: 1, spawnTimes: [Date.now(), Date.now()], sendTimes: [Date.now()] });
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('timestamp absent') }));
});
it('a live old lease retains known records without inflating newer inventories', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    const gate = deferred<void>(), entered = deferred<void>();
    let n = 0;
    f.adapter.listChildren = vi.fn(async () => {
        if (++n === 1) {
            entered.resolve();
            await gate.promise;
        }
        return [];
    });
    const old = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    gate.resolve();
    expect(await old).toMatchObject({ refusal: 'cap-reached' });
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(2);
});
it('post-prefix idle activation retains the documented soft-cap snapshot limitation', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    const existing = thread('was-idle', 'coordinator');
    f.adapter.listChildFacts = vi.fn(async () => [existing]);
    f.adapter.prepareHostWrite = vi.fn(async () => ({ validate: async () => { existing.status = 'active'; }, run: <T>(job: () => Promise<T>) => job() }));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    expect(existing.status).toBe('active');
    expect(f.adapter.listChildFacts).toHaveBeenCalledTimes(1);
    expect(f.adapter.getThread).not.toHaveBeenCalledWith('was-idle');
});
it('caller abort after commit does not prevent the group recording the real creation', async () => {
    const f = await fixture();
    await setupExplicit(f);
    const gate = deferred<void>(), entered = deferred<void>(), controller = new AbortController();
    let continuation!: Promise<unknown>;
    f.adapter.spawnChild = vi.fn(async () => { beginToolCommit(TOOL_NAMES.spawn); entered.resolve(); await gate.promise; return thread('created', 'coordinator'); });
    const call = withToolDeadline(TOOL_NAMES.spawn, { ...ctx, signal: controller.signal }, c => continuation = f.protocol.invoke(TOOL_NAMES.spawn, spawn, c));
    const rejected = expect(call).rejects.toThrow('caller cancelled');
    await entered.promise;
    controller.abort(Error('caller cancelled'));
    await rejected;
    gate.resolve();
    expect(await continuation).toMatchObject({ ok: true });
    expect((await f.protocol.counters(ctx.projectId)).spawnsUsed).toBe(1);
    expect(f.adapter.spawnChild).toHaveBeenCalledTimes(1);
});
it('an unmatched unknown holds capacity until this plugin instance is discarded', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    f.adapter.spawnChild = vi.fn(async () => { throw Object.assign(Error('unknown'), { spawnOutcomeUnknown: true }); });
    await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: 'cap-reached', message: expect.stringContaining('unresolvedSpawnReservations=1') });
    await f.protocol.dispose();
    const next = await f.reload();
    f.adapter.spawnChild = vi.fn(async () => thread('created', 'coordinator'));
    expect(await next.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
    await next.protocol.dispose();
});
it('an unknown receipt retains the identity already correlated during its effect', async () => {
    const f = await fixture();
    await setupExplicit(f);
    f.config.caps.maxChildren = 1;
    await f.brain.save(f.config);
    const gate = deferred<void>(), entered = deferred<void>();
    let attempt = '';
    f.adapter.spawnChild = vi.fn(async (a) => { attempt = a.spawnAttemptId!; entered.resolve(); await gate.promise; throw Object.assign(Error('unknown'), { spawnOutcomeUnknown: true }); });
    const call = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    f.adapter.listChildren = vi.fn(async () => [{ ...thread('visible', 'coordinator'), status: 'active' as const }]);
    f.adapter.metadataBatch = vi.fn(async () => ({ visible: { spawnAttemptId: attempt, providerId: 'codex', profileId: 'general' } }));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ refusal: 'cap-reached' });
    gate.resolve();
    await call;
    f.adapter.listChildren = vi.fn(async () => []);
    f.adapter.spawnChild = vi.fn(async () => thread('created', 'coordinator'));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: true });
});
it.each(['listing', 'malformed-metadata'] as const)('failed initial inventory (%s) never reserves or creates', async (failure) => {
    const f = await fixture();
    await setupExplicit(f);
    f.adapter.listChildFacts = vi.fn(async () => {
        expect(f.protocol.scheduler.owners(['project:proj_test'])).toEqual([]);
        if (failure === 'listing')
            throw Error('listing unavailable');
        return [{ ...thread('running', 'coordinator'), status: 'active' as const }];
    });
    f.adapter.metadataBatch = vi.fn(async () => ({ running: null }));
    expect(await f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx)).toMatchObject({ ok: false });
    expect(f.adapter.spawnChild).not.toHaveBeenCalled();
    expect((await f.protocol.counters(ctx.projectId)).spawnsUsed).toBe(0);
});
it('actual native send commits its rate token while an unkeyed spawn later refunds', async () => {
    const f = await fixture();
    await setupExplicit(f);
    const gate = deferred<void>(), entered = deferred<void>();
    const set = f.adapter.kvSet;
    f.adapter.kvSet = vi.fn(async (k, v) => { if (k === 'counters:proj_test')
        expect(f.protocol.scheduler.owners(['project:proj_test'])).toHaveLength(1); await set(k, v); });
    f.adapter.spawnChild = vi.fn(async () => { entered.resolve(); await gate.promise; throw Object.assign(Error('no child'), { spawnPreflightRefusal: true }); });
    const native = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx);
    await entered.promise;
    expect(await f.protocol.invoke(TOOL_NAMES.send, { threadId: 'child', text: 'Keep token' }, ctx)).toMatchObject({ ok: true });
    gate.resolve();
    await native;
    expect(await f.protocol.counters(ctx.projectId)).toMatchObject({ spawnsUsed: 0, sendTimes: [expect.any(Number)] });
    expect(f.adapter.forwardToChild).toHaveBeenCalledTimes(1);
});
it('a 4.1-second capacity prefix is admitted without an age refusal or claim reread', async () => {
    const f = await fixture();
    await setupExplicit(f);
    const gate = deferred<void>(), entered = deferred<void>();
    f.adapter.listChildren = vi.fn(async () => { entered.resolve(); await gate.promise; return []; });
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const call = withToolDeadline(TOOL_NAMES.spawn, ctx, c => f.protocol.invoke(TOOL_NAMES.spawn, spawn, c));
    await entered.promise;
    await vi.advanceTimersByTimeAsync(4100);
    await f.protocol.mutate(ctx.projectId, async () => { });
    gate.resolve();
    expect(await call).toMatchObject({ ok: true });
    expect(f.adapter.listChildren).toHaveBeenCalledTimes(1);
});
it('a finalizer queued behind another writer still drains during unload', async () => {
    const f = await fixture();
    await setupExplicit(f);
    const effect = deferred<void>(), entered = deferred<void>(), writer = deferred<void>(), owned = deferred<void>();
    f.adapter.spawnChild = vi.fn(async () => { entered.resolve(); await effect.promise; return thread('created', 'coordinator'); });
    let settled = false;
    const call = f.protocol.invoke(TOOL_NAMES.spawn, spawn, ctx).then(r => { settled = true; return r; });
    await entered.promise;
    const writing = f.protocol.mutate(ctx.projectId, async () => { owned.resolve(); await writer.promise; });
    await owned.promise;
    effect.resolve();
    await new Promise<void>(r => setImmediate(r));
    expect(settled).toBe(false);
    const closing = f.protocol.dispose();
    writer.resolve();
    await writing;
    expect(await call).toMatchObject({ ok: true });
    await closing;
    expect((await f.protocol.counters(ctx.projectId)).spawnsUsed).toBe(1);
});

it('shares one full task slot with helpers but refuses a new task',async()=>{
 const f=await fixture();await setupExplicit(f);
 f.config.caps.maxChildren=1;await f.brain.save(f.config);
 const root={...thread('child','coordinator'),status:'idle' as const};
 const helper={...thread('grandchild','child'),status:'active' as const};
 f.adapter.listChildren=vi.fn(async()=>[root,helper]);
 expect(await f.protocol.invoke(TOOL_NAMES.spawn,{...spawn,profile:'general'},ctx)).toMatchObject({ok:false,refusal:'cap-reached'});
 expect(await f.protocol.invoke(TOOL_NAMES.spawn,{...spawn,profile:'general'},{...ctx,threadId:'child'})).toMatchObject({ok:true});
});

it('excludes a closed ancestor branch and refuses unknown ancestor metadata',async()=>{
 const f=await fixture();await setupExplicit(f);f.config.caps.maxChildren=1;await f.brain.save(f.config);
 const root={...thread('child','coordinator'),status:'idle' as const};
 const middle={...thread('middle','child'),status:'idle' as const};
 const leaf={...thread('leaf','middle'),status:'active' as const};
 f.adapter.listChildren=vi.fn(async()=>[root,middle,leaf]);
 f.adapter.metadataBatch=vi.fn(async()=>({child:{},middle:{resolved:true},leaf:{}}));
 expect(await f.protocol.invoke(TOOL_NAMES.spawn,{...spawn,profile:'general'},ctx)).toMatchObject({ok:true});
 f.adapter.metadataBatch=vi.fn(async()=>({child:{},middle:null,leaf:{}}));
 expect(await f.protocol.invoke(TOOL_NAMES.spawn,{...spawn,profile:'general'},ctx)).toMatchObject({ok:false});
});

it('deduplicates unknown helper reservations by task across overlapping leases',async()=>{
 const f=await fixture();await setupExplicit(f);f.config.caps.maxChildren=1;await f.brain.save(f.config);
 f.adapter.listChildren=vi.fn(async()=>[{...thread('child','coordinator'),status:'idle' as const}]);
 f.adapter.spawnChild=vi.fn(async()=>{throw Object.assign(Error('unknown'),{spawnOutcomeUnknown:true});});
 const helper={...spawn,profile:'general'},direction={...ctx,threadId:'child'};
 expect(await f.protocol.invoke(TOOL_NAMES.spawn,helper,direction)).toMatchObject({ok:false});
 expect(await f.protocol.invoke(TOOL_NAMES.spawn,helper,ctx)).toMatchObject({refusal:'cap-reached'});
 f.adapter.spawnChild=vi.fn(async()=>thread('another-helper','child'));
 const results=await Promise.all([f.protocol.invoke(TOOL_NAMES.spawn,helper,direction),f.protocol.invoke(TOOL_NAMES.spawn,helper,direction)]);
 expect(results.every(r=>r.ok)).toBe(true);
});
