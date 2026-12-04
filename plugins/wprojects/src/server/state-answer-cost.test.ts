// Bytes per state answer and client work per unchanged read, on the archived-state fixture (versioned-project-state 0.1).
// `server`/`client` repeat the baseline measures on the current code; `after` measures the versioned path.
import { expect, it } from 'vitest';
import { archivedFixture } from './archived-state-fixture';
import { createProjectFacts } from '../app/project-facts';
import { createTaskSnapshots } from '../app/task-snapshot';
import { versioned } from './state-versions';
import { stateWire } from '../bb-adapter-server';
import type { EnabledProjectState, ProjectState, ProjectStateAnswer } from '../types';

const SIZE = { archivedDirections: 300, helpersPerArchived: 4, liveDirections: 10, helpersPerLive: 3 };
/** UTF-8 bytes of the JSON (the stored `before` receipt of 2026-11-22 counted UTF-16 units). */
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');

/** Counts bytes that JSON.stringify produces and JSON.parse consumes while `job` runs. */
function jsonWork(job: () => void): { stringified: number; parsed: number; parses: number } {
  const { stringify, parse } = JSON;
  const work = { stringified: 0, parsed: 0, parses: 0 };
  JSON.stringify = ((...args: Parameters<typeof stringify>) => { const out = stringify(...args); work.stringified += out?.length ?? 0; return out; }) as typeof stringify;
  JSON.parse = ((text: string, reviver?: Parameters<typeof parse>[1]) => { work.parsed += text.length; work.parses++; return parse(text, reviver); }) as typeof parse;
  try { job(); } finally { JSON.stringify = stringify; JSON.parse = parse; }
  return work;
}

it('measures answer bytes and client work per unchanged read', async () => {
  const f = await archivedFixture(SIZE);
  try {
    await f.appRead('explicit');
    const first = await f.appRead('event') as EnabledProjectState, again = await f.appRead('event') as EnabledProjectState;
    const outcomes = Object.entries(first.outcomes ?? {});
    const settled = Object.fromEntries(outcomes.filter(([, o]) => o.taskStatus === 'done'));
    const server = { answer: bytes(again), outcomes: bytes(first.outcomes), settled: bytes(settled), entries: outcomes.length, settledEntries: Object.keys(settled).length, board: bytes(first.board) };
    // Client: a structurally equal answer arrives as a new object, as over RPC.
    const facts = createProjectFacts();
    facts.set('coord', { status: 'ready', state: first as ProjectState });
    const factsWork = jsonWork(() => facts.set('coord', { status: 'ready', state: structuredClone(again) as ProjectState }));
    const entries = new Map<string, string>();
    const storage = () => ({ getItem: (k: string) => entries.get(k) ?? null, setItem: (k: string, v: string) => { entries.set(k, v); }, removeItem: (k: string) => { entries.delete(k); }, get length() { return entries.size; }, key: (i: number) => [...entries.keys()][i] ?? null });
    const snapshot = (s: EnabledProjectState) => ({ outcomes: s.outcomes ?? {}, marks: {}, lastResults: s.lastResults ?? {}, waiting: s.waiting, questions: s.questions, turnOutcomes: s.turnOutcomes });
    const snapshots = createTaskSnapshots(storage);
    snapshots.set('coord', snapshot(first));
    const snapshotWork = jsonWork(() => snapshots.set('coord', snapshot(structuredClone(again))));
    for (let i = 0; i < 120; i++) entries.set(`wprojects:tasks:v1:other${i}`, JSON.stringify({ version: 1, outcomes: {}, marks: {}, lastResults: {}, savedAt: i }));
    const pruneWork = jsonWork(() => snapshots.set('coord', { ...snapshot(first), lastResults: { changed: 'x' } }));
    // Versioned path (after): the owner sends the held versions and merges into the same state object. Snapshot calls and
    // Storage writes on unchanged event, reconnect, deadline and visibility reads are asserted zero by spies in
    // app/overview-versioned.test.tsx, not measured here.
    const known = first.sectionVersions!;
    // versionMs as production logs it: the answer line of a fresh RPC build (output-schema parse, split and hashing).
    const lines: string[] = [], log = (line: string) => { if (line.startsWith('wprojects-state-answer ')) lines.push(line); };
    (f.adapter as { deliveryLog?: (line: string) => void }).deliveryLog = log;
    const unchanged = await f.rpc.state({ threadId: 'coord', fresh: true, caller: 'event', known });
    const all = await f.rpc.state({ threadId: 'coord', fresh: true, caller: 'event', known: {} });
    const logged = lines.map(line => JSON.parse(line.slice('wprojects-state-answer '.length)) as { kind: string; bytes: number; versionMs: number });
    expect(logged.map(line => line.kind)).toEqual(['unchanged', 'delta']);
    const fresh = await f.appRead('event') as EnabledProjectState;
    const versioning = { ms: logged.map(line => line.versionMs), sections: versioned(fresh, stateWire)!.bytes };
    const merged = createProjectFacts();
    merged.commit('coord', merged.merge('coord', structuredClone(all) as ProjectStateAnswer)!);
    const held = merged.get('coord').state;
    const mergeWork = jsonWork(() => merged.commit('coord', merged.merge('coord', structuredClone(unchanged) as ProjectStateAnswer)!));
    expect(merged.get('coord').state).toBe(held);
    // Prune by savedAt tails (owner decision qst_mvqcr4sevh): 120 stored payloads, then one more write; payload reads counted.
    entries.clear();
    for (let i = 0; i < 120; i++) entries.set(`wprojects:tasks:v1:other${i}`, JSON.stringify({ version: 1, outcomes: {}, marks: {}, lastResults: {}, savedAt: i }));
    let reads = 0, readChars = 0;
    // Only getItem is wrapped: a spread would freeze the `length` getter before the 121st key is written.
    const disk = storage(), counted = () => Object.assign(Object.create(disk) as typeof disk, { getItem: (k: string) => { const raw = entries.get(k) ?? null; reads++; readChars += raw?.length ?? 0; return raw; } });
    const tails = { ...jsonWork(() => createTaskSnapshots(counted).set('coord', snapshot(first))), payloadReads: reads, payloadChars: readChars, kept: [...entries.keys()].filter(k => k.startsWith('wprojects:tasks:v1:')).length };
    expect(entries.has('wprojects:tasks:v1:coord')).toBe(true);
    const after = { server: { fullLegacyAnswer: bytes(again), everySection: bytes(all), unchangedAnswer: bytes(unchanged), unchangedKind: 'unchanged' in (unchanged as object), versionMs: versioning.ms, sectionBytes: versioning.sections },
      client: { mergeCommitUnchanged: mergeWork, sameStateObject: merged.get('coord').state === held, snapshotWriteWith120StoredTails: tails } };
    const receipt = { server, client: { factsSetUnchanged: factsWork, snapshotSetUnchanged: snapshotWork, snapshotWriteWith120Stored: pruneWork }, after };
    if (process.env.STATE_ANSWER_OUT) (await import('node:fs')).writeFileSync(process.env.STATE_ANSWER_OUT, JSON.stringify(receipt, null, 1));
    expect(server.entries).toBeGreaterThan(1500);
    expect(after.server.unchangedKind).toBe(true);
    expect(after.client.snapshotWriteWith120StoredTails).toMatchObject({ parses: 0, payloadReads: 120, kept: 100 });
  } finally { await f.close(); }
}, 120_000);
