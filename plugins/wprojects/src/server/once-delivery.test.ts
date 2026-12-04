import { expect, it, vi } from 'vitest';
import { INVALID_SENDER } from '../types';
import { OnceDeliveryService, onceKey, UNPROVEN, WITHDRAWN, type OnceProbe, type OnceState } from './once-delivery';
import type { OnceDeliveryInput } from './once-delivery';
function fixture() {
    const kv = new Map<string, unknown>();
    let time = 0;
    const a = {
        kvGet: vi.fn(async <T>(k: string) => structuredClone(kv.get(k)) as T | undefined),
        kvSet: vi.fn(async (k: string, v: unknown) => { kv.set(k, structuredClone(v)); }),
        sequence: vi.fn(async () => 4),
        probe: vi.fn(async (_s: OnceState): Promise<OnceProbe> => ({ state: 'uncertain' })),
        send: vi.fn(async (_s: OnceState, beforeSend: () => Promise<void>): Promise<{ queuedId?: string }> => { await beforeSend(); return { queuedId: 'q' }; }),
    };
    const s = new OnceDeliveryService(a as never, () => time);
    const input: OnceDeliveryInput = { key: 'k', projectId: 'p', targetThreadId: 't', payload: 'hello', channel: 'service' };
    return { kv, a, s, input, state: () => kv.get(onceKey('p', 'k')) as OnceState, at: (t: number) => { time = t; } };
}
it('is idempotent per key, drops the payload when accepted and refuses other content', async () => {
    const f = fixture();
    expect(await f.s.deliver(f.input)).toBe('accepted');
    expect(await f.s.deliver(f.input)).toBe('accepted');
    expect(f.a.send).toHaveBeenCalledTimes(1);
    expect(f.state()).toMatchObject({ state: 'accepted', queuedId: 'q', probeStartSeq: 4, reason: 'service-delivery' });
    expect(f.state().payload).toBeUndefined();
    await expect(f.s.deliver({ ...f.input, payload: 'other' })).rejects.toThrow(/different content/);
    await expect(f.s.deliver({ ...f.input, targetThreadId: 'u' })).rejects.toThrow(/different content/);
});
it('serializes concurrent calls for one key into a single send', async () => {
    const f = fixture();
    expect(await Promise.all([f.s.deliver(f.input), f.s.deliver(f.input)])).toEqual(['accepted', 'accepted']);
    expect(f.a.send).toHaveBeenCalledTimes(1);
});
it('persists the intent before the send and the uncertain state before the attempt', async () => {
    const f = fixture();
    f.a.send.mockImplementationOnce(async () => { expect(f.state()).toMatchObject({ state: 'uncertain', payload: 'hello' }); return {}; });
    await f.s.deliver(f.input);
    expect(f.a.kvSet.mock.calls[0]![1]).toMatchObject({ state: 'prepared' });
});
it('an unreadable target position defers without sending', async () => {
    const f = fixture();
    f.a.sequence.mockRejectedValueOnce(Error('down')).mockResolvedValueOnce(-1);
    expect(await f.s.deliver(f.input)).toBe('deferred');
    expect(await f.s.deliver(f.input)).toBe('deferred');
    expect(f.a.send).not.toHaveBeenCalled();
    expect(f.state()).toMatchObject({ state: 'prepared' });
});
it('an ambiguous error is never resent until a probe proves absence; probe pages advance', async () => {
    const f = fixture();
    f.a.send.mockRejectedValueOnce(Error('lost'));
    expect(await f.s.deliver(f.input)).toBe('deferred');
    expect(f.state()).toMatchObject({ state: 'uncertain', tries: 0, nextAt: 300_000, probeAfterSeq: 4 });
    expect(await f.s.deliver(f.input)).toBe('deferred');
    expect(f.a.probe).not.toHaveBeenCalled();
    f.at(300_000);
    f.a.probe.mockResolvedValueOnce({ state: 'uncertain', afterSeq: 9, requestIds: ['r1'] });
    expect(await f.s.deliver(f.input)).toBe('deferred');
    expect(f.state()).toMatchObject({ state: 'uncertain', probeAfterSeq: 9, probeRequestIds: ['r1'], nextAt: 600_000 });
    f.at(600_000);
    f.a.probe.mockRejectedValueOnce(Error('page failed'));
    expect(await f.s.deliver(f.input)).toBe('deferred');
    expect(f.state()).toMatchObject({ probeAfterSeq: 9 });
    f.at(1_200_000); // Waits grow: 5, 10, 20 min.
    f.a.probe.mockResolvedValueOnce({ state: 'uncertain', afterSeq: 2 });
    await f.s.deliver(f.input);
    expect(f.state()).toMatchObject({ probeAfterSeq: 9 });
    expect(f.a.send).toHaveBeenCalledTimes(1);
    f.at(2_400_000);
    f.a.probe.mockResolvedValueOnce({ state: 'absent' });
    expect(await f.s.deliver(f.input)).toBe('accepted');
    expect(f.a.send).toHaveBeenCalledTimes(2);
    expect(f.a.sequence).toHaveBeenCalledTimes(1);
});
it('a probe that finds the attempt accepts it without a resend', async () => {
    const f = fixture();
    f.a.send.mockRejectedValueOnce(Error('lost'));
    await f.s.deliver(f.input);
    f.at(300_000);
    f.a.probe.mockResolvedValueOnce({ state: 'accepted', queuedId: 'found' });
    expect(await f.s.deliver(f.input)).toBe('accepted');
    expect(f.state()).toMatchObject({ state: 'accepted', queuedId: 'found' });
    expect(f.a.send).toHaveBeenCalledTimes(1);
});
it('ready() withdraws before the attempt and inside the send order', async () => {
    const f = fixture();
    expect(await f.s.deliver({ ...f.input, ready: async () => false })).toBe('failed');
    expect(f.state()).toMatchObject({ state: 'failed', diagnostic: WITHDRAWN });
    expect(f.a.send).not.toHaveBeenCalled();
    const g = fixture();
    let checks = 0;
    expect(await g.s.deliver({ ...g.input, ready: async () => ++checks < 2 })).toBe('failed');
    expect(g.state()).toMatchObject({ state: 'failed', diagnostic: WITHDRAWN });
    expect(checks).toBe(2);
});
it('tries senders in order on INVALID_SENDER and backs off without a probe when none is live', async () => {
    const f = fixture();
    const invalid = () => Object.assign(Error('invalid'), { code: INVALID_SENDER });
    f.a.send.mockRejectedValueOnce(invalid());
    expect(await f.s.deliver({ ...f.input, senderThreadIds: ['a', 'b'], reason: 'helper-result' })).toBe('accepted');
    expect(f.a.send.mock.calls.map(([s]) => s.sender)).toEqual(['a', 'b']);
    expect(f.state()).toMatchObject({ sender: 'b', reason: 'helper-result' });
    const g = fixture();
    g.a.send.mockRejectedValue(invalid());
    expect(await g.s.deliver({ ...g.input, senderThreadIds: ['a', 'b'] })).toBe('deferred');
    expect(g.state()).toMatchObject({ state: 'prepared', tries: 1, diagnostic: 'No live sender' });
    for (let i = 1; i < 8; i++) { g.at(10_000_000 * i); await g.s.deliver({ ...g.input, senderThreadIds: ['a', 'b'] }); }
    expect(g.state()).toMatchObject({ state: 'failed', tries: 8 });
    expect(g.a.probe).not.toHaveBeenCalled();
});
it('an ambiguous error never reaches failed by count, even after the last proven non-send', async () => {
    const f = fixture();
    const notSent = () => Object.assign(Error('host down'), { notSent: true });
    for (let n = 1; n < 8; n++) { f.a.send.mockRejectedValueOnce(notSent()); expect(await f.s.deliver(f.input)).toBe('deferred'); f.at(f.state().nextAt); }
    expect(f.state()).toMatchObject({ state: 'prepared', tries: 7 });
    f.a.send.mockRejectedValueOnce(Error('lost'));
    expect(await f.s.deliver(f.input)).toBe('deferred');
    expect(f.state()).toMatchObject({ state: 'uncertain', tries: 7 });
});
it('a key that stays unproven through every probe becomes undeliverable with growing waits, never resent', async () => {
    const f = fixture();
    f.a.send.mockRejectedValueOnce(Error('lost'));
    expect(await f.s.deliver(f.input)).toBe('deferred');
    const waits: number[] = [];
    for (let n = 1; n < 8; n++) {
        const due = f.state().nextAt; f.at(due);
        expect(await f.s.deliver(f.input)).toBe('deferred');
        waits.push(f.state().nextAt - due);
    }
    expect(waits).toEqual([300_000, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000, 3_600_000]);
    f.at(f.state().nextAt);
    expect(await f.s.deliver(f.input)).toBe('failed');
    expect(f.state()).toMatchObject({ state: 'failed', probes: 8, diagnostic: UNPROVEN });
    expect(await f.s.deliver(f.input)).toBe('failed');
    expect(f.a.probe).toHaveBeenCalledTimes(8);
    expect(f.a.send).toHaveBeenCalledTimes(1);
});
it('a probe that proves absence counts the lost attempt, so repeated losses end failed at the cap', async () => {
    const f = fixture();
    f.a.send.mockRejectedValue(Error('lost'));
    f.a.probe.mockResolvedValue({ state: 'absent' });
    expect(await f.s.deliver(f.input)).toBe('deferred');
    for (let n = 1; n < 8; n++) { f.at(f.state().nextAt); expect(await f.s.deliver(f.input)).toBe('deferred'); expect(f.state()).toMatchObject({ state: 'uncertain', tries: n }); }
    f.at(f.state().nextAt);
    expect(await f.s.deliver(f.input)).toBe('failed');
    expect(f.state()).toMatchObject({ state: 'failed', tries: 8 });
    expect(f.a.send).toHaveBeenCalledTimes(8);
    expect(f.a.probe).toHaveBeenCalledTimes(8);
});
