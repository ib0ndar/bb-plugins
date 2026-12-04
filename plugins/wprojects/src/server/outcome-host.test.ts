import { expect, it } from 'vitest';
import { reduceOutcomeEvents, ReplayAhead } from './outcome-host';
import { descriptorPart } from './delivery-descriptor';
// A WProjects delivery as stock records it: the plugin's origin plus the agent-only descriptor part.
const delivery = (reason: string, deliveryId?: string) => ({ originPluginId: 'wprojects', input: [descriptorPart({ reason, ...(deliveryId ? { deliveryId } : {}) } as never)] });
const request = (seq: number, id: string, extra: object = {}) => ({ seq, createdAt: seq, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: id, initiator: 'user', senderThreadId: null, ...extra } });
const turn = (seq: number, type: string, id: string, data: Record<string, unknown> = {}) => ({ seq, createdAt: seq, type, scope: { kind: 'turn', turnId: id }, data });
it('joins accepted request to exact native turn and retains the work turn through hidden wakes and restart', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'r1'), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'r1' }), turn(4, 'turn/completed', 't1')]);
    expect(s.latestWork).toMatchObject({ id: 't1', kind: 'owner', running: false, endedAt: 4 });
    s = reduceOutcomeEvents(structuredClone(s), [request(5, 'r2', delivery('self-reminder', 'reminder/t1')), turn(6, 'turn/started', 't2'), turn(7, 'turn/input/accepted', 't2', { clientRequestId: 'r2' })]);
    expect(s.active).toMatchObject({ id: 't2', kind: 'reminder', logicalTurn: 't1', running: true });
    expect(s.latestWork?.id).toBe('t1');
});
it('never classifies retries, plugin/system work or unbound turns as owner work', () => {
    for (const extra of [{ initiator: 'system' }, { retryOfRequestId: 'old' }, delivery('helper-result')]) {
        const s = reduceOutcomeEvents(undefined, [request(1, 'r', extra), turn(2, 'turn/started', 't'), turn(3, 'turn/input/accepted', 't', { clientRequestId: 'r' })]);
        expect(s.latestWork).toBeUndefined();
    }
    expect(reduceOutcomeEvents(undefined, [turn(1, 'turn/started', 'unbound')]).latestWork).toBeUndefined();
});
it('a retry of an interrupted work request continues that work: the retry turn becomes the latest work turn', () => {
    // A restart interrupts the child; bb retries the request with an agent-only `Please continue.` (initiator system, no sender).
    let s = reduceOutcomeEvents(undefined, [request(1, 'spawn', { initiator: 'agent', senderThreadId: 'parent' }), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'spawn' }), turn(4, 'turn/completed', 't1'), { seq: 5, createdAt: 5, type: 'system/thread/interrupted', scope: { kind: 'thread' }, data: {} }]);
    s = reduceOutcomeEvents(s, [request(6, 'retry', { initiator: 'system', senderThreadId: null, retryOfRequestId: 'spawn' }), turn(7, 'turn/started', 't2'), turn(8, 'turn/input/accepted', 't2', { clientRequestId: 'retry' })]);
    expect(s.latestWork).toMatchObject({ id: 't2', kind: 'work', running: true });
    expect(s.active?.id).toBe('t2');
    s = reduceOutcomeEvents(JSON.parse(JSON.stringify(s)), [turn(9, 'turn/completed', 't2')]);
    expect(s.latestWork).toMatchObject({ id: 't2', kind: 'work', running: false });
    // A retry of the retry (a second restart) keeps the lineage.
    s = reduceOutcomeEvents(s, [request(10, 'retry2', { initiator: 'system', senderThreadId: null, retryOfRequestId: 'retry' }), turn(11, 'turn/started', 't3'), turn(12, 'turn/input/accepted', 't3', { clientRequestId: 'retry2' })]);
    expect(s.latestWork).toMatchObject({ id: 't3', kind: 'work', running: true });
});
it('retry and continuation turns keep the lineage of the request that started the work', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'rework'), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'rework' }), turn(4, 'turn/completed', 't1')]);
    s = reduceOutcomeEvents(s, [request(5, 'retry', { initiator: 'system', senderThreadId: null, retryOfRequestId: 'rework' }), turn(6, 'turn/started', 't2'), turn(7, 'turn/input/accepted', 't2', { clientRequestId: 'retry' }), turn(8, 'turn/completed', 't2')]);
    expect(s.latestWork).toMatchObject({ id: 't2', originRequestId: 'rework' });
    s = reduceOutcomeEvents(s, [turn(9, 'turn/started', 't3'), turn(10, 'turn/completed', 't3')]);
    expect(s.latestWork).toMatchObject({ id: 't3', originRequestId: 'rework' });
    expect(reduceOutcomeEvents(undefined, [request(1, 'r'), turn(2, 'turn/started', 't'), turn(3, 'turn/input/accepted', 't', { clientRequestId: 'r' })]).latestWork?.originRequestId).toBeUndefined();
});
it('a retry of an interrupted owner request keeps owner work but never opens a new owner episode', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'owner'), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'owner' }), turn(4, 'turn/completed', 't1')]);
    const episode = structuredClone(s.ownerEpisode);
    s = reduceOutcomeEvents(s, [request(5, 'retry', { initiator: 'system', senderThreadId: null, retryOfRequestId: 'owner' }), turn(6, 'turn/started', 't2'), turn(7, 'turn/input/accepted', 't2', { clientRequestId: 'retry' })]);
    expect(s.latestWork).toMatchObject({ id: 't2', kind: 'owner', running: true });
    expect(s.ownerEpisode).toEqual(episode);
});
it('a retry of a hidden service turn stays internal', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'r1', { initiator: 'agent', senderThreadId: 'parent' }), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'r1' }), turn(4, 'turn/completed', 't1'),
        request(5, 'wake', delivery('helper-result')), turn(6, 'turn/started', 't2'), turn(7, 'turn/input/accepted', 't2', { clientRequestId: 'wake' }), turn(8, 'turn/completed', 't2')]);
    s = reduceOutcomeEvents(s, [request(9, 'retry', { initiator: 'system', senderThreadId: null, retryOfRequestId: 'wake' }), turn(10, 'turn/started', 't3'), turn(11, 'turn/input/accepted', 't3', { clientRequestId: 'retry' })]);
    expect(s.latestWork?.id).toBe('t1');
});
it('a provider-started continuation turn (background task wake, no request) continues the latest work', () => {
    // thr_yuqtnsrjyg: work turn t1 ends "waiting for CI"; the background task wakes the thread into t2..t4 with no client request.
    let s = reduceOutcomeEvents(undefined, [request(1, 'spawn', { initiator: 'agent', senderThreadId: 'parent' }), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'spawn' }), turn(4, 'turn/completed', 't1')]);
    s = reduceOutcomeEvents(s, [turn(5, 'turn/started', 't2')]);
    expect(s.active).toMatchObject({ id: 't2', running: true });
    s = reduceOutcomeEvents(JSON.parse(JSON.stringify(s)), [turn(6, 'turn/completed', 't2')]);
    expect(s.latestWork).toMatchObject({ id: 't2', kind: 'work', running: false, endedAt: 6 });
    // An owner line stays an owner line without reopening its episode.
    let o = reduceOutcomeEvents(undefined, [request(1, 'owner'), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'owner' }), turn(4, 'turn/completed', 't1')]);
    const episode = structuredClone(o.ownerEpisode);
    o = reduceOutcomeEvents(o, [turn(5, 'turn/started', 't2'), turn(6, 'turn/completed', 't2')]);
    expect(o.latestWork).toMatchObject({ id: 't2', kind: 'owner' });
    expect(o.ownerEpisode).toEqual(episode);
});
it('a hidden service turn is never a continuation of work', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'spawn', { initiator: 'agent', senderThreadId: 'parent' }), turn(2, 'turn/started', 't1'), turn(3, 'turn/input/accepted', 't1', { clientRequestId: 'spawn' }), turn(4, 'turn/completed', 't1'),
        request(5, 'rem', delivery('self-reminder', 'reminder/t1')), turn(6, 'turn/started', 't2'), turn(7, 'turn/input/accepted', 't2', { clientRequestId: 'rem' }), turn(8, 'turn/completed', 't2')]);
    expect(s.latestWork?.id).toBe('t1');
});
it('late older terminal cannot finish a newer active owner turn', () => {
    const s = reduceOutcomeEvents(undefined, [request(1, 'r'), turn(2, 'turn/started', 'old'), turn(3, 'turn/input/accepted', 'old', { clientRequestId: 'r' }), request(4, 'new'), turn(5, 'turn/started', 'new'), turn(6, 'turn/input/accepted', 'new', { clientRequestId: 'new' }), turn(7, 'turn/completed', 'old')]);
    expect(s.active).toMatchObject({ id: 'new', running: true });
    expect(s.latestWork).toMatchObject({ id: 'new', running: true });
});
it('guards an accepted owner request before its provider turn starts; matching rejection closes it', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'owner')]);
    expect(s.ownerEpisode).toMatchObject({ requestId: 'owner', seq: 1, closed: false });
    s = reduceOutcomeEvents(s, [{ seq: 2, createdAt: 2, type: 'client/turn/rejected', scope: { kind: 'thread' }, data: { requestId: 'owner' } }]);
    expect(s.ownerEpisode?.closed).toBe(true);
});
it.each(['completed', 'failed', 'interrupted'])('owner %s terminal closes guard without requiring an outcome', status => {
    const s = reduceOutcomeEvents(undefined, [request(1, 'owner'), turn(2, 'turn/started', 't'), turn(3, 'turn/input/accepted', 't', { clientRequestId: 'owner' }), turn(4, 'turn/completed', 't', { status })]);
    expect(s.ownerEpisode).toMatchObject({ requestId: 'owner', turnId: 't', closed: true });
});
it('a late old request rejection and old terminal cannot close the next owner episode', () => {
    const s = reduceOutcomeEvents(undefined, [request(1, 'old'), turn(2, 'turn/started', 'old'), turn(3, 'turn/input/accepted', 'old', { clientRequestId: 'old' }), request(4, 'new'), { seq: 5, createdAt: 5, type: 'client/turn/rejected', scope: { kind: 'thread' }, data: { requestId: 'old' } }, turn(6, 'turn/completed', 'old')]);
    expect(s.ownerEpisode).toMatchObject({ requestId: 'new', closed: false });
});
it('JSON persistence cannot leave latestWork running after its matching completion', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'owner'), turn(2, 'turn/started', 't'), turn(3, 'turn/input/accepted', 't', { clientRequestId: 'owner' })]);
    s = reduceOutcomeEvents(JSON.parse(JSON.stringify(s)), [turn(4, 'turn/completed', 't')]);
    expect(s.latestWork).toMatchObject({ id: 't', running: false });
    expect(s.active).toBeUndefined();
});

it.each(['wprojects', 'other'])('a user request with plugin origin %s is work and never opens an owner episode', originPluginId => {
    const s = reduceOutcomeEvents(undefined, [request(1, 'spawn', { source: 'tell', originPluginId }), turn(2, 'turn/started', 'child'), turn(3, 'turn/input/accepted', 'child', { clientRequestId: 'spawn' })]);
    expect(s.ownerEpisode).toBeUndefined();
    expect(s.latestWork).toMatchObject({kind: 'work', running: true});
});
it('preserved spawn sender is work while real app owner input opens its own episode', () => {
    let s = reduceOutcomeEvents(undefined, [request(1, 'spawn', { source: 'spawn', initiator: 'agent', senderThreadId: 'parent', originPluginId: 'wprojects' }), turn(2, 'turn/started', 'child'), turn(3, 'turn/input/accepted', 'child', { clientRequestId: 'spawn' })]);
    expect(s.ownerEpisode).toBeUndefined();
    expect(s.latestWork).toMatchObject({kind: 'work'});
    s = reduceOutcomeEvents(s, [request(4, 'owner', { source: 'tell', originPluginId: null }), turn(5, 'turn/started', 'owner'), turn(6, 'turn/input/accepted', 'owner', { clientRequestId: 'owner' })]);
    expect(s.ownerEpisode).toMatchObject({requestId: 'owner', turnId: 'owner', closed: false});
});
// Stock bb attributes a plugin spawn to the plugin even when the owner asked for it in the plugin UI, and a CLI or SDK
// client request carries no origin at all: the first is work, the second counts as the owner's (stock limits, reported).
it('a plugin spawn the owner started from the plugin UI is work on stock; an origin-less user request is the owner', () => {
    const task = reduceOutcomeEvents(undefined, [request(1, 'owner-task', { source: 'spawn', originPluginId: 'wprojects' }), turn(2, 'turn/started', 'task'), turn(3, 'turn/input/accepted', 'task', {clientRequestId: 'owner-task'})]);
    expect(task.ownerEpisode).toBeUndefined();
    const client = reduceOutcomeEvents(undefined, [request(1, 'cli', { source: 'tell', originPluginId: null }), turn(2, 'turn/started', 'c'), turn(3, 'turn/input/accepted', 'c', {clientRequestId: 'cli'})]);
    expect(client.ownerEpisode).toMatchObject({requestId: 'cli', turnId: 'c'});
});
it('observation replay memo never re-takes progress KV already holds from a late observer, and stays bounded', () => {
    const at = (seq: number) => ({ seq, requests: {}, turns: [] });
    const memo = new ReplayAhead(2);
    memo.keep('t', 100, at(1100));
    expect(memo.start('t', 100)?.seq).toBe(1100);
    // A durable reader persisted 2600 while observer B, which loaded KV at 100, was still replaying.
    memo.retire('t', 2600);
    memo.keep('t', 100, at(2100));
    expect(memo.start('t', 100)).toBeUndefined();
    // Progress beyond what KV holds is still kept, even from an older cursor.
    memo.keep('t', 100, at(3100));
    expect(memo.start('t', 2600)?.seq).toBe(3100);
    memo.keep('u', 0, at(10)); memo.keep('v', 0, at(10));
    expect(memo.start('t', 2600)).toBeUndefined();
    expect(memo.start('v', 0)?.seq).toBe(10);
    memo.close();
    memo.keep('v', 0, at(20));
    expect(memo.start('v', 0)).toBeUndefined();
    memo.retire('w', 5);
    expect(memo.size).toBe(0);
});
it('observation replay memo keeps its KV floor without an entry and across eviction', () => {
    const at = (seq: number) => ({ seq, requests: {}, turns: [] });
    const memo = new ReplayAhead(1);
    memo.retire('t', 2600);
    memo.keep('t', 100, at(2100));
    expect(memo.start('t', 100)).toBeUndefined();
    memo.keep('t', 100, at(3100));
    memo.keep('u', 0, at(10));
    memo.keep('t', 100, at(2100));
    expect(memo.start('t', 100)).toBeUndefined();
});
