import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SettledReads } from './settled-reads';

const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const store = () => {
  const kv = new Map<string, unknown>(); let gets = 0, lists = 0;
  return {
    kv, gets: () => gets, lists: () => lists,
    get: async (key: string) => { gets++; return kv.has(key) ? structuredClone(kv.get(key)) : undefined; },
    list: async (prefix: string) => { lists++; return [...kv.keys()].filter(k => k.startsWith(prefix)); },
  };
};

describe('settled KV reads', () => {
  it('serve only scoped reads from memory', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('a', { n: 1 });
    await s.get('a', () => h.get('a')); await s.get('a', () => h.get('a'));
    expect(h.gets()).toBe(2);
    await s.scope(() => s.get('a', () => h.get('a'))); await s.scope(() => s.get('a', () => h.get('a')));
    expect(h.gets()).toBe(3);
    // Outside a scope the host answers even when a value is kept.
    await s.get('a', () => h.get('a'));
    expect(h.gets()).toBe(4);
  });

  it('keep absent keys and hand out copies', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('a', { n: 1 });
    const first = await s.scope(() => s.get('a', () => h.get('a') as Promise<{ n: number } | undefined>));
    first!.n = 99;
    expect(await s.scope(() => s.get('a', () => h.get('a')))).toEqual({ n: 1 });
    expect(await s.scope(() => s.get('missing', () => h.get('missing')))).toBeUndefined();
    await s.scope(() => s.get('missing', () => h.get('missing')));
    expect(h.gets()).toBe(2);
  });

  it('drop a key and every listed prefix of it on write and delete', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('p/1', 1);
    const read = () => s.scope(async () => [await s.get('p/1', () => h.get('p/1')), await s.list('p/', () => h.list('p/'))]);
    expect(await read()).toEqual([1, ['p/1']]);
    await s.write('p/2', async () => { h.kv.set('p/2', 2); });
    expect(await read()).toEqual([1, ['p/1', 'p/2']]);
    await s.write('p/1', async () => { h.kv.delete('p/1'); });
    expect(await read()).toEqual([undefined, ['p/2']]);
    expect(h.lists()).toBe(3);
  });

  it('take the written value for a kept key', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('a', 1);
    await s.scope(() => s.get('a', () => h.get('a')));
    await s.write('a', async () => { h.kv.set('a', { at: 2, gone: undefined }); }, { at: 2, gone: undefined });
    const value = await s.scope(() => s.get('a', () => h.get('a')));
    expect(value).toEqual({ at: 2 }); expect(Object.keys(value as object)).toEqual(['at']);
    expect(h.gets()).toBe(1);
  });

  it('never keep a read that overlaps a write', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('a', 'old');
    const gate = deferred<void>();
    const read = s.scope(() => s.get('a', async () => { const v = await h.get('a'); await gate.promise; return v; }));
    await s.write('a', async () => { h.kv.set('a', 'new'); });
    gate.resolve();
    expect(await read).toBe('old');
    expect(await s.scope(() => s.get('a', () => h.get('a')))).toBe('new');
  });

  it('never keep a read or list that starts while a write is in flight', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('p/a', 'old');
    const gate = deferred<void>();
    const write = s.write('p/a', async () => { await gate.promise; h.kv.set('p/a', 'new'); });
    expect(await s.scope(() => s.get('p/a', () => h.get('p/a')))).toBe('old');
    await s.scope(() => s.list('p/', () => h.list('p/')));
    gate.resolve(); await write;
    expect(await s.scope(() => s.get('p/a', () => h.get('p/a')))).toBe('new');
    expect(h.lists()).toBe(1); await s.scope(() => s.list('p/', () => h.list('p/'))); expect(h.lists()).toBe(2);
  });

  it('do not take a value from overlapping writes, whose order is unknown', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('a', 0);
    await s.scope(() => s.get('a', () => h.get('a')));
    const first = deferred<void>();
    const a = s.write('a', async () => { h.kv.set('a', 1); await first.promise; }, 1);
    const b = s.write('a', async () => { h.kv.set('a', 2); }, 2);
    await b; first.resolve(); await a;
    expect(await s.scope(() => s.get('a', () => h.get('a')))).toBe(2);
  });

  it('hand out a copy on every hit, so a caller that edits it changes nothing kept', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('j', { seq: 1, rowAt: 5 });
    await s.scope(() => s.get('j', () => h.get('j')));
    const hit = await s.scope(() => s.get('j', () => h.get('j'))) as { rowAt?: number };
    delete hit.rowAt;
    expect(await s.scope(() => s.get('j', () => h.get('j')))).toEqual({ seq: 1, rowAt: 5 });
    const list = await s.scope(() => s.list('', () => h.list(''))); await s.scope(async () => (await s.list('', () => h.list(''))).push('x'));
    expect(await s.scope(() => s.list('', () => h.list('')))).toEqual(list);
    expect(h.gets()).toBe(1);
  });

  it('read the host inside refresh and keep what it returns', async () => {
    const s = new SettledReads(), h = store(); h.kv.set('a', 'old'); h.kv.set('p/1', 1);
    await s.scope(async () => { await s.get('a', () => h.get('a')); await s.list('p/', () => h.list('p/')); });
    h.kv.set('a', 'new'); h.kv.set('p/2', 2);
    expect(await s.scope(() => s.get('a', () => h.get('a')))).toBe('old');
    expect(await s.refresh(() => s.scope(async () => [await s.get('a', () => h.get('a')), await s.list('p/', () => h.list('p/'))]))).toEqual(['new', ['p/1', 'p/2']]);
    const gets = h.gets(), lists = h.lists();
    expect(await s.scope(async () => [await s.get('a', () => h.get('a')), await s.list('p/', () => h.list('p/'))])).toEqual(['new', ['p/1', 'p/2']]);
    expect([h.gets(), h.lists()]).toEqual([gets, lists]);
  });

  it('expire entries after the safety age', async () => {
    let now = 0; const s = new SettledReads(100, 1000, () => now), h = store(); h.kv.set('a', 'old');
    await s.scope(() => s.get('a', () => h.get('a')));
    h.kv.set('a', 'new'); now = 999;
    expect(await s.scope(() => s.get('a', () => h.get('a')))).toBe('old');
    now = 1000;
    expect(await s.scope(() => s.get('a', () => h.get('a')))).toBe('new');
    s.keepFact('plan', 't', 'f', s.epoch('t'), 1); now = 2000;
    expect(s.fact('plan', 't', 'f')).toBeUndefined();
  });

  it('restart cold at the size bound', async () => {
    const s = new SettledReads(2), h = store();
    for (const key of ['a', 'b', 'c']) await s.scope(() => s.get(key, () => h.get(key)));
    await s.scope(() => s.get('a', () => h.get('a')));
    expect(h.gets()).toBe(4);
  });
});

describe('settled display builds', () => {
  it('mark a display build only while it runs, and not for work that leaves it', async () => {
    const s = new SettledReads();
    expect(s.displayBuild()).toBeUndefined();
    let inner: object | undefined, outside: object | undefined, late: () => object | undefined = () => undefined;
    await s.display(async () => { inner = s.displayBuild(); outside = s.outsideDisplay(() => s.displayBuild()); late = () => s.displayBuild(); });
    expect(inner).toBeDefined(); expect(outside).toBeUndefined();
    expect(late()).toBeUndefined();
  });

  it('keep membership until refresh or the safety age; only a seed restarts the age', () => {
    let now = 0;
    const s = new SettledReads(100, 1000, () => now);
    s.keepMembership(s.membershipRead('p'), ['a'], ['l'], true);
    expect([...s.membership('p')!.archived]).toEqual(['a']);
    expect(s.refresh(() => s.membership('p'))).toBeUndefined();
    now = 900; s.keepMembership(s.membershipRead('p'), ['a', 'b'], ['l'], false);
    now = 1000; expect(s.membership('p')).toBeUndefined();
    s.keepMembership(s.membershipRead('p'), ['a'], ['l'], true); expect(s.membership('p')).toBeDefined();
  });

  it('a host event drops every kept fact of the thread and names a new thread to its project', () => {
    const s = new SettledReads();
    for (const kind of ['plan', 'row', 'options'] as const) s.keepFact(kind, 't', 'f', s.epoch('t'), kind);
    s.keepMembership(s.membershipRead('p'), ['t'], [], true);
    s.threadChanged('t', 'p'); s.threadChanged('n', 'p');
    for (const kind of ['plan', 'row', 'options'] as const) expect(s.fact(kind, 't', 'f')).toBeUndefined();
    expect([...s.membership('p')!.live]).toEqual(['n']);
    expect([...s.membership('p')!.archived]).toEqual(['t']);
  });

  it('carry host events that arrive during a membership read into what it keeps (review P6 #2)', () => {
    const s = new SettledReads();
    const read = s.membershipRead('p');
    s.threadChanged('new', 'p'); s.threadChanged('old', 'p'); s.threadChanged('elsewhere', 'q');
    s.keepMembership(read, ['old'], ['coord'], true);
    expect([...s.membership('p')!.live].sort()).toEqual(['coord', 'new']);
    expect([...s.membership('p')!.archived]).toEqual(['old']);
    const failed = s.membershipRead('p'); s.abandonMembership(failed);
    s.keepMembership(failed, [], [], true);
    expect([...s.membership('p')!.archived]).toEqual(['old']);
  });

  it('bound kept membership ids across projects and drop an expired set on access (review P6 #4)', () => {
    let now = 0;
    const s = new SettledReads(5, 1000, () => now);
    s.keepMembership(s.membershipRead('a'), ['a1', 'a2'], ['a3'], true);
    s.keepMembership(s.membershipRead('b'), ['b1', 'b2', 'b3'], [], true);
    expect(s.membership('a')).toBeUndefined();
    expect(s.membership('b')).toBeDefined();
    s.keepMembership(s.membershipRead('c'), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], [], true);
    expect(s.membership('c')).toBeUndefined();
    s.threadChanged('b4', 'b');
    s.keepMembership(s.membershipRead('d'), ['d1', 'd2'], [], true);
    expect(s.membership('b')).toBeUndefined();
    expect(s.membership('d')).toBeDefined();
    now = 1000; expect(s.membership('d')).toBeUndefined();
    expect((s as unknown as { members: Map<string, unknown>; memberIds: number }).members.size).toBe(0);
    expect((s as unknown as { memberIds: number }).memberIds).toBe(0);
  });

  // Review-2 P6 #1: P is evicted by Q while P's live-only build runs; that build must not put P's old list back.
  it('never restore a membership another project evicted during a partial read', () => {
    let now = 0;
    const s = new SettledReads(2, 1000, () => now);
    s.keepMembership(s.membershipRead('p'), [], ['coord'], true);
    // The host gains an archived child of P with no event. At 999 P's next build lists live threads only...
    now = 999;
    const partial = s.membershipRead('p');
    // ...and Q's cold build evicts P meanwhile.
    s.keepMembership(s.membershipRead('q'), ['q1', 'q2'], [], true);
    expect(s.membership('p')).toBeUndefined();
    s.keepMembership(partial, [], ['coord'], false);
    // The next build of P lists fully (finding the child), at once and after P's original TTL.
    expect(s.membership('p')).toBeUndefined();
    now = 1001; expect(s.membership('p')).toBeUndefined();
    // A partial read whose entry is still in place updates it and keeps its age.
    now = 2000; s.keepMembership(s.membershipRead('r'), ['r1'], [], true);
    now = 2500; s.keepMembership(s.membershipRead('r'), ['r1'], ['r2'], false);
    expect([...s.membership('r')!.live]).toEqual(['r2']);
    now = 3000; expect(s.membership('r')).toBeUndefined();
  });

  // Review-2 P6 #2: ids an event adds count against the shared bound at once.
  it('bound membership ids that host events add', () => {
    const s = new SettledReads(2);
    s.keepMembership(s.membershipRead('p'), [], ['coord'], true);
    s.threadChanged('one', 'p');
    expect(s.membership('p')!.live.size).toBe(2);
    s.threadChanged('two', 'p'); s.threadChanged('three', 'p');
    const p = s.membership('p');
    expect((p?.live.size ?? 0) + (p?.archived.size ?? 0)).toBeLessThanOrEqual(2);
    expect((s as unknown as { memberIds: number }).memberIds).toBeLessThanOrEqual(2);
    s.keepMembership(s.membershipRead('a'), ['a1'], [], true);
    s.keepMembership(s.membershipRead('b'), ['b1'], [], true);
    s.threadChanged('b2', 'b');
    expect(s.membership('a')).toBeUndefined();
    expect([...s.membership('b')!.live]).toEqual(['b2']);
    expect((s as unknown as { memberIds: number }).memberIds).toBe(2);
  });

  it('keep a fact read after a mark only if no event for its thread came since', () => {
    const s = new SettledReads(), mark = s.mark();
    s.threadChanged('t');
    expect(s.epoch('t')).toBeGreaterThan(mark);
    expect(s.epoch('u')).toBeLessThanOrEqual(mark);
  });
});

describe('settled plans', () => {
  it('reuse a plan under the same row fingerprint until a host event for the thread', () => {
    const s = new SettledReads();
    s.keepFact('plan', 't', 'f1', s.epoch('t'), { revision: 1 });
    expect(s.fact('plan', 't', 'f1')).toEqual({ value: { revision: 1 } });
    expect(s.fact('plan', 't', 'f2')).toBeUndefined();
    s.threadChanged('t');
    expect(s.fact('plan', 't', 'f1')).toBeUndefined();
  });

  it('serve no plan inside refresh', () => {
    const s = new SettledReads();
    s.keepFact('plan', 't', 'f1', s.epoch('t'), 1);
    expect(s.refresh(() => s.fact('plan', 't', 'f1'))).toBeUndefined();
    expect(s.fact('plan', 't', 'f1')).toEqual({ value: 1 });
  });

  it('bound epochs: forget deleted threads and restart at the size bound, never keeping a read in flight', () => {
    const s = new SettledReads(2);
    const gone = s.epoch('t'); s.threadChanged('t'); s.threadGone('t');
    s.keepFact('plan', 't', 'f', gone, 1);
    expect(s.fact('plan', 't', 'f')).toBeUndefined();
    const before = s.epoch('u');
    s.threadChanged('a'); s.threadChanged('b'); s.threadChanged('c');
    expect((s as unknown as { epochs: Map<string, number> }).epochs.size).toBeLessThanOrEqual(2);
    s.keepFact('plan', 'u', 'f', before, 1);
    expect(s.fact('plan', 'u', 'f')).toBeUndefined();
    s.keepFact('plan', 'u', 'f', s.epoch('u'), 2);
    expect(s.fact('plan', 'u', 'f')).toEqual({ value: 2 });
  });

  it('do not keep a plan read that overlaps a host event', () => {
    const s = new SettledReads(), epoch = s.epoch('t');
    s.threadChanged('t');
    s.keepFact('plan', 't', 'f1', epoch, { revision: 1 });
    expect(s.fact('plan', 't', 'f1')).toBeUndefined();
  });
});

it('every server KV access goes through pluginKv, so settled reads see each write', () => {
  const root = join(__dirname, '..');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$|fixture/.test(e.name) ? [join(dir, e.name)] : []);
  const code = (line: string) => !/^\s*(\*|\/\/|\/\*)/.test(line);
  const uses = files(root).flatMap(file => readFileSync(file, 'utf8').split('\n').filter(line => code(line) && /\.storage\.kv\b/.test(line)).map(line => `${file.slice(root.length + 1)}: ${line.trim()}`));
  expect(uses).toEqual([
    'bb-adapter-server.ts: const kv=bb.storage.kv;let reads=settledReads.get(kv);',
    'bb-adapter-server.ts: const kv=bb.storage.kv;let wrapped=settledKv.get(kv);',
  ]);
});
