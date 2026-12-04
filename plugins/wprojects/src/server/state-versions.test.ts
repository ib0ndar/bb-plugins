// Section versions and per-caller answers (versioned-project-state 1.1–1.4).
import { expect, it } from 'vitest';
import { archivedFixture } from './archived-state-fixture';
import { canonicalJson, stateAnswer, stateSections, versioned } from './state-versions';
import { rpcContract, stateWire } from '../bb-adapter-server';
import { mergeAnswer } from '../app/project-facts';
import { STATE_SECTIONS, STATE_SECTION_FIELDS, type EnabledProjectState, type KnownSections, type OutcomeView, type ProjectState, type ProjectStateAnswer } from '../types';

const SMALL = { archivedDirections: 6, helpersPerArchived: 2, liveDirections: 5, helpersPerLive: 2 };
const NOT_CONTENT = new Set(['nextChangeInMs', 'nextChangeKey', 'version', 'sectionVersions']);
/** The exhaustive key guard: every content key of an enabled state must belong to a section. */
const unmapped = (keys: string[]) => keys.filter(key => !NOT_CONTENT.has(key) && !(key in STATE_SECTION_FIELDS));
const outcome = (taskStatus?: OutcomeView['taskStatus'], since = 1) => ({ since, ...(taskStatus ? { taskStatus, taskManaged: true } : {}) }) as OutcomeView;
const base = (extra: Partial<Record<string, unknown>> = {}) => ({
  enabled: true, projectId: 'p', next: null, coordinatorThreadId: 'c', paused: false, spawnsUsed: 0, brainPath: '/b', claudeAcceptEditsInPlay: false,
  waiting: { revision: 'w', attention: [], ready: [] }, outcomes: { live: outcome('working'), done: outcome('done'), raw: outcome() }, ...extra,
}) as unknown as EnabledProjectState;
const schemaKeys = () => {
  // state output: nullable(union[delta, unchanged, discriminatedUnion[enabled, disabled]])
  const answer = (rpcContract.state.output as any).unwrap();
  return Object.keys(answer.options[2].options[0].shape);
};

it('maps every content key of a populated build and of the output schema to a section, and catches an unmapped key', async () => {
  const f = await archivedFixture(SMALL);
  try {
    const state = await f.appRead('explicit') as EnabledProjectState;
    expect(Object.keys(state).length).toBeGreaterThan(15);
    expect(unmapped(Object.keys(state))).toEqual([]);
    expect(unmapped(schemaKeys())).toEqual([]);
    expect(unmapped([...Object.keys(state), 'injected'])).toEqual(['injected']);
  } finally { await f.close(); }
}, 60_000);

it('splits outcomes by the done status and keeps their union equal to the build map', () => {
  const state = base();
  const { outcomes, settledOutcomes } = stateSections(state);
  expect(Object.keys(outcomes.outcomes as object)).toEqual(['live', 'raw']);
  expect(Object.keys(settledOutcomes.settledOutcomes as object)).toEqual(['done']);
  expect({ ...(outcomes.outcomes as object), ...(settledOutcomes.settledOutcomes as object) }).toEqual(state.outcomes);
  // An unmanaged thread (no task status) stays live; nothing appears in both.
  expect(Object.keys(settledOutcomes.settledOutcomes as object)).not.toContain('raw');
});

it('moves an outcome between sections on archive, unarchive, resolve and reopen, changing both versions', async () => {
  const f = await archivedFixture(SMALL);
  try {
    const read = async () => { const s = await f.appRead('explicit') as EnabledProjectState; return { s, sec: stateSections(s), v: s.sectionVersions! }; };
    const where = (r: Awaited<ReturnType<typeof read>>, id: string) => [id in (r.sec.outcomes.outcomes as object), id in (r.sec.settledOutcomes.settledOutcomes as object)];
    const before = await read();
    expect(where(before, 'thr_ld0')).toEqual([true, false]);
    expect(where(before, 'thr_ld4')).toEqual([false, true]); // resolved live direction
    const moves: Array<[string, () => Promise<void>, [boolean, boolean]]> = [
      ['archive', () => f.update('thr_ld0', { archivedAt: 900 } as never, 'thread.archived'), [false, true]],
      ['unarchive', () => f.update('thr_ld0', { archivedAt: null } as never, 'thread.unarchived'), [true, false]],
      ['resolve', async () => { await f.adapter.patchMetadata('thr_ld2', { resolved: true }); }, [false, true]],
      ['reopen', async () => { await f.adapter.patchMetadata('thr_ld2', { resolved: false }); }, [true, false]],
    ];
    let previous = before;
    for (const [name, move, expected] of moves) {
      await move();
      const after = await read(), id = name === 'archive' || name === 'unarchive' ? 'thr_ld0' : 'thr_ld2';
      expect([name, where(after, id)]).toEqual([name, expected]);
      expect([name, after.v.outcomes !== previous.v.outcomes, after.v.settledOutcomes !== previous.v.settledOutcomes]).toEqual([name, true, true]);
      expect(after.s.outcomes).toEqual({ ...(after.sec.outcomes.outcomes as object), ...(after.sec.settledOutcomes.settledOutcomes as object) });
      previous = after;
    }
  } finally { await f.close(); }
}, 120_000);

it('derives versions from content only: deadlines, key order and other sections do not move them', () => {
  const a = versioned(base({ nextChangeInMs: 100, nextChangeKey: 'k' }));
  const b = versioned(base({ nextChangeInMs: 900, nextChangeKey: 'k' }));
  expect(b.versions).toEqual(a.versions);
  expect(b.version).toBe(a.version);
  const reordered = Object.fromEntries(Object.entries(base()).reverse()) as unknown as EnabledProjectState;
  (reordered as unknown as Record<string, unknown>).outcomes = Object.fromEntries(Object.entries(base().outcomes!).reverse());
  expect(versioned(reordered).versions).toEqual(a.versions);
  expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }));
  const changed = versioned(base({ outcomes: { ...base().outcomes, live: outcome('needs-you') } }));
  expect(STATE_SECTIONS.filter(name => changed.versions[name] !== a.versions[name])).toEqual(['outcomes']);
  const paused = versioned(base({ paused: true }));
  expect(STATE_SECTIONS.filter(name => paused.versions[name] !== a.versions[name])).toEqual(['summary']);
});

it('computes versions once per build result, so joiners share them', () => {
  const state = base();
  const first = versioned(state);
  expect(versioned(state)).toBe(first);
  expect(stateAnswer(state, {}).ms).toBe(first.ms);
  expect(versioned({ ...state })).not.toBe(first);
});

it('answers each caller from one build: legacy full, every section, unchanged or only the differing ones', () => {
  const state = base({ nextChangeInMs: 50, nextChangeKey: 'k' }), v = versioned(state);
  const legacy = stateAnswer(state, undefined);
  expect(legacy.kind).toBe('full');
  expect(legacy.answer).toEqual({ ...state, version: v.version, sectionVersions: v.versions });
  const all = stateAnswer(state, {});
  expect(all.kind).toBe('delta');
  expect((all.answer as { changed: string[] }).changed).toEqual([...STATE_SECTIONS]);
  expect(all.answer).toMatchObject({ settledOutcomes: { done: state.outcomes!.done }, outcomes: { live: state.outcomes!.live, raw: state.outcomes!.raw } });
  const same = stateAnswer(state, v.versions);
  // `bytes` is the UTF-8 JSON size of the answer itself, headers and unchanged answers included.
  expect(same.kind).toBe('unchanged');
  expect(same.bytes).toBe(Buffer.byteLength(JSON.stringify(same.answer)));
  expect(same.bytes).toBeGreaterThan(100);
  expect(same.answer).toEqual({ enabled: true, projectId: 'p', unchanged: true, version: v.version, sectionVersions: v.versions, nextChangeInMs: 50, nextChangeKey: 'k' });
  const partial = stateAnswer(state, { ...v.versions, outcomes: 'old' });
  expect(partial.kind).toBe('delta');
  expect(partial.answer).toEqual({ enabled: true, projectId: 'p', delta: true, changed: ['outcomes'], outcomes: { live: state.outcomes!.live, raw: state.outcomes!.raw }, version: v.version, sectionVersions: v.versions, nextChangeInMs: 50, nextChangeKey: 'k' });
  for (const answer of [legacy, all, partial]) expect(answer.bytes).toBe(Buffer.byteLength(JSON.stringify(answer.answer)));
  // Every answer kind carries the current deadline.
  for (const answer of [legacy, all, same, partial]) expect(answer.answer).toMatchObject({ nextChangeInMs: 50, nextChangeKey: 'k' });
});

it('counts answer bytes in UTF-8, not UTF-16 code units', () => {
  const ascii = stateAnswer(base({ brainPath: '/bbbbbb' }), undefined), russian = stateAnswer(base({ brainPath: '/мозгий' }), undefined);
  // Six Cyrillic letters are six UTF-16 units but twelve UTF-8 bytes.
  expect(JSON.stringify(russian.answer).length - JSON.stringify(ascii.answer).length).toBe(0);
  expect(russian.bytes - ascii.bytes).toBe(6);
});

it('answers disabled projects and missing threads as before', () => {
  const disabled = { enabled: false, projectId: 'p', next: 'enable', nextChangeInMs: 5 } as ProjectState;
  expect(stateAnswer(disabled, {}).answer).toBe(disabled);
  expect(stateAnswer(disabled, undefined).answer).toBe(disabled);
  expect(stateAnswer(null, {}).answer).toBeNull();
});

it('serves versions over both RPCs: unchanged on a repeat, a version learnt on one RPC is used on the other', async () => {
  const f = await archivedFixture(SMALL);
  try {
    const first = await f.rpc.state({ threadId: 'coord', fresh: true, caller: 'explicit', known: {} }) as ProjectStateAnswer;
    expect(first).toMatchObject({ delta: true, changed: [...STATE_SECTIONS] });
    const known = (first as { sectionVersions: KnownSections }).sectionVersions;
    expect(await f.rpc.state({ threadId: 'coord', fresh: true, caller: 'event', known })).toMatchObject({ unchanged: true });
    expect(await f.rpc.projectState({ projectId: 'proj_test', fresh: true, caller: 'event', known })).toMatchObject({ unchanged: true });
    // Joiners of one build with different versions each get their own answer.
    const [stale, current] = await Promise.all([
      f.rpc.state({ threadId: 'coord', fresh: true, caller: 'event', known: { ...known, attention: 'old' } }),
      f.rpc.state({ threadId: 'coord', fresh: true, caller: 'event', known }),
    ]);
    expect(stale).toMatchObject({ delta: true, changed: ['attention'] });
    expect(current).toMatchObject({ unchanged: true });
    // A caller without versions (the CLI, an older bundle) gets the full legacy shape with one outcome map.
    const legacy = await f.rpc.state({ threadId: 'coord', fresh: true, caller: 'explicit' }) as EnabledProjectState;
    expect(legacy).not.toHaveProperty('delta');
    expect(legacy).not.toHaveProperty('settledOutcomes');
    expect(Object.values(legacy.outcomes!).some(o => o.taskStatus === 'done')).toBe(true);
  } finally { await f.close(); }
}, 60_000);

it('validates the answer union and the strict known input through the SDK RPC schemas, and leaves setPaused on the full state', async () => {
  const state = base({ nextChangeInMs: 50, nextChangeKey: 'k' }), v = versioned(state);
  for (const known of [undefined, {}, v.versions, { ...v.versions, board: 'x' }]) {
    const { answer } = stateAnswer(state, known);
    for (const rpc of ['state', 'projectState'] as const) expect(await rpcContract[rpc].output['~standard'].validate(answer)).toEqual({ value: answer });
  }
  expect(await rpcContract.state.output['~standard'].validate(null)).toEqual({ value: null });
  expect(await rpcContract.state.input['~standard'].validate({ threadId: 't', known: v.versions })).toEqual({ value: { threadId: 't', known: v.versions } });
  expect(await rpcContract.projectState.input['~standard'].validate({ projectId: 'p', known: { bogus: 'x' } })).toHaveProperty('issues');
  // setPaused keeps the plain state schema: no answer kinds, so delta markers never survive its validation.
  expect(await rpcContract.setPaused.output['~standard'].validate(stateAnswer(state, { ...v.versions, attention: 'x' }).answer)).toHaveProperty('issues');
  const paused = await rpcContract.setPaused.output['~standard'].validate(stateAnswer(state, {}).answer) as { value?: object };
  expect(paused.value).not.toHaveProperty('delta');
  expect(paused.value).not.toHaveProperty('settledOutcomes');
  expect(await rpcContract.setPaused.output['~standard'].validate(state)).not.toHaveProperty('issues');
});

// Review fix 1: versions hash what the RPC actually delivers, and the output schema keeps every displayed field.
const delivered = async (rpc: 'state' | 'projectState', answer: unknown) => {
  const out = await rpcContract[rpc].output['~standard'].validate(answer) as { value?: unknown; issues?: unknown };
  expect(out.issues).toBeUndefined();
  return out.value as ProjectStateAnswer;
};
const plain = (s: unknown) => { const { nextChangeInMs: _d, nextChangeKey: _k, ...rest } = s as Record<string, unknown>; return rest; };

it('keeps every section field in the output schema (field map to schema direction)', () => {
  expect(Object.keys(STATE_SECTION_FIELDS).filter(key => !schemaKeys().includes(key))).toEqual([]);
});

it('delivers every displayed field of a populated build through both RPC validators, and the merge equals the delivered full state', async () => {
  const f = await archivedFixture(SMALL);
  try {
    const built = await f.reads.projectState('proj_test', 'explicit', 'explicit') as EnabledProjectState;
    const [first] = Object.keys(built.outcomes!);
    const state = { ...built, helperProgress: { thr_lh0x0: 'result' }, rotation: { status: 'ready', usedTokens: 10, lastRotatedAt: 5, lastHandoff: 'handoff/x.md', rotations7d: 1, samples7d: 2, contextP50: 3, contextP90: 4 },
      outcomes: { ...built.outcomes, [first!]: { ...built.outcomes![first!]!, reopenedAt: 77 } } } as unknown as EnabledProjectState;
    for (const rpc of ['state', 'projectState'] as const) {
      const full = stateAnswer(state, undefined, stateWire).answer;
      expect(await delivered(rpc, full)).toEqual(full);
      const all = await delivered(rpc, stateAnswer(state, {}, stateWire).answer);
      const merged = mergeAnswer(undefined, all)!;
      expect(merged.state).toEqual(plain(full));
      expect((merged.state as EnabledProjectState).helperProgress).toEqual({ thr_lh0x0: 'result' });
      expect((merged.state as EnabledProjectState).rotation?.lastHandoff).toBe('handoff/x.md');
      expect((merged.state as EnabledProjectState).outcomes![first!]!.reopenedAt).toBe(77);
      // A helper result change alone reaches the client with its data.
      const next = { ...state, helperProgress: { thr_lh0x0: 'failure' } } as unknown as EnabledProjectState;
      const delta = await delivered(rpc, stateAnswer(next, (all as EnabledProjectState).sectionVersions, stateWire).answer);
      expect(delta).toMatchObject({ delta: true, changed: ['attention'], helperProgress: { thr_lh0x0: 'failure' } });
      expect(mergeAnswer(merged.held, delta)!.state).toEqual(plain(stateAnswer(next, undefined, stateWire).answer));
    }
  } finally { await f.close(); }
}, 60_000);

it('hashes the delivered shape: a field the schema strips moves no version', () => {
  const a = versioned(base(), stateWire)!, b = versioned(base({ notDelivered: 'x' } as never), stateWire)!;
  expect(b.versions).toEqual(a.versions);
});

it('fails both RPCs at the output check for a build that does not validate, whatever the caller knows', async () => {
  const badOutcome = base({ outcomes: { live: outcome('working'), done: outcome('done'), bad: { since: null, taskStatus: 'done', taskManaged: true } } });
  const { brainPath: _b, ...noBrain } = base() as unknown as Record<string, unknown>;
  const held = versioned(base(), stateWire)!.versions;
  for (const build of [badOutcome, noBrain as unknown as EnabledProjectState]) for (const rpc of ['state', 'projectState'] as const) {
    for (const known of [undefined, {}, held]) {
      const out = await rpcContract[rpc].output['~standard'].validate(stateAnswer(build, known, stateWire).answer) as { issues?: unknown };
      expect(out.issues, `${rpc} known=${JSON.stringify(known)}`).toBeDefined();
    }
  }
});

it('times the delivered-shape parse in versionMs', () => {
  const slow = (state: EnabledProjectState) => { const end = performance.now() + 15; while (performance.now() < end) { /* the output-schema parse stands in here */ } return state; };
  expect(stateAnswer(base(), {}, slow).ms).toBeGreaterThanOrEqual(15);
});
