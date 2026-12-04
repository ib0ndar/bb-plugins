// disk-retention R3: the archive close path on scratch repositories (specs/task-closing "Archiving a task ...").
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {ARCHIVE_CLOSE_MAX_AGE_MS, ARCHIVE_CLOSE_PREFIX, checkoutsUnder, createArchiveClose, execGit, sweepThreadGit, type ArchiveClosePorts, type Git} from './archive-close';

const T = 'thr_aaaaaaaaaa', OTHER = 'thr_bbbbbbbbbb', ENV = 'env_1';
let root: string;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', '-C', cwd, ...args], {env, encoding: 'utf8'}).trim();
const ref = (repo: string, name: string) => { try { return git(repo, 'rev-parse', '-q', '--verify', `${name}^{commit}`); } catch { return null; } };
const commit = (cwd: string, file: string) => { writeFileSync(join(cwd, file), file); git(cwd, 'add', file); git(cwd, 'commit', '-qm', file); return git(cwd, 'rev-parse', 'HEAD'); };
/** A repository whose main checkout is on `main` (or `base`), one commit. */
const repo = (name: string, base = 'main') => { const dir = join(root, name); mkdirSync(dir, {recursive: true}); git(dir, 'init', '-q', '-b', base); commit(dir, 'README'); return dir; };
const managedPath = (name: string) => join(root, 'plugins/environment-git-worktree/host-data/worktrees', `${T}-1`, name);

type HostState = {archived: boolean; task: boolean; enabled: boolean; threadError: boolean; removed: boolean; envError: boolean; managed: boolean; path: string | null; branch: string | null; storage: string | null; now: number};
function host(over: Partial<HostState> = {}, kv = new Map<string, unknown>(), gitPort?: Git) {
  const state: HostState = {archived: true, task: true, enabled: true, threadError: false, removed: false, envError: false, managed: true, path: null, branch: null, storage: null, now: 1_000, ...over};
  const notices: string[] = [], logs: string[] = [], retries: (() => void)[] = [];
  const ports: ArchiveClosePorts = {
    thread: async id => { if (id !== T || state.threadError) throw Error('thread read failed'); return {archived: state.archived, environmentId: ENV, task: state.task, enabled: state.enabled}; },
    environment: async id => { if (id !== ENV || state.envError) throw Error('environment read failed'); return {managedWorktree: state.managed, removed: state.removed, path: state.path, branch: state.branch}; },
    storageRoot: async () => state.storage,
    kv: {get: async <V,>(k: string) => kv.get(k) as V | undefined, set: async (k, v) => { kv.set(k, v); }, delete: async k => { kv.delete(k); }, list: async prefix => [...kv.keys()].filter(k => k.startsWith(prefix))},
    notice: async (_id, text) => { notices.push(text); },
    log: line => { logs.push(line); },
    now: () => state.now,
    schedule: run => { retries.push(run); return () => { retries.splice(retries.indexOf(run), 1); }; },
    ...(gitPort ? {git: gitPort} : {}),
  };
  /** Runs the pending retry, as its timer would, and waits for it. */
  const retry = async () => { const run = retries.shift(); expect(run).toBeDefined(); run!(); await new Promise(r => setTimeout(r, 50)); };
  return {state, kv, notices, logs, retries, retry, close: createArchiveClose(ports)};
}
/** A git port that runs `before` once, ahead of the first call matching `match`: a concurrent writer. */
const raceGit = (match: (args: readonly string[]) => boolean, before: () => void): Git => {
  let done = false;
  return async (cwd, args, ms) => { if (!done && match(args)) { done = true; before(); } return execGit(cwd, args, ms); };
};
/** The provider's teardown of the managed worktree (its branch stays, as the git-worktree provider leaves it). */
const providerRemoves = (lab: string, path: string) => git(lab, 'worktree', 'remove', '--force', path);

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'archive-close-')); });
afterEach(() => { rmSync(root, {recursive: true, force: true}); });

describe('archive close path', () => {
  it('merged task archived: the provider removes its worktree, then its branch is deleted', async () => {
    const lab = repo('lab'), wt = managedPath('lab'), branch = `bb/task-${T}`;
    git(lab, 'worktree', 'add', '-q', '-b', branch, wt);
    const h = host({path: wt, branch});
    await h.close.archived(T);
    expect([...h.kv.keys()]).toEqual([`${ARCHIVE_CLOSE_PREFIX}${ENV}:${T}`]);
    expect(ref(lab, `refs/heads/${branch}`)).not.toBeNull(); // nothing before the provider's teardown
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV);
    expect(ref(lab, `refs/heads/${branch}`)).toBeNull();
    expect(ref(lab, `refs/tags/preserve/${T}`)).toBeNull();
    expect(h.kv.size).toBe(0);
    expect(h.notices).toEqual([]);
  });

  it('unmerged task archived: preserve/<thread> points at the branch tip and the branch is kept for an unarchive', async () => {
    const lab = repo('lab'), wt = managedPath('lab'), branch = `bb/task-${T}`;
    git(lab, 'worktree', 'add', '-q', '-b', branch, wt);
    const tip = commit(wt, 'work');
    const h = host({path: wt, branch});
    await h.close.archived(T);
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV);
    expect(ref(lab, `refs/tags/preserve/${T}`)).toBe(tip);
    expect(git(lab, 'cat-file', '-t', `refs/tags/preserve/${T}`)).toBe('commit'); // lightweight: safe-archive-source compares it to HEAD
    expect(ref(lab, `refs/heads/${branch}`)).toBe(tip); // the provider's restore reuses this branchName
    expect(h.notices).toEqual([]);
    expect(h.kv.size).toBe(0);
  });

  it('unmerged core worktree under thread storage: tagged in that repository, the worktree goes and the branch stays', async () => {
    const lab = repo('lab'), core = repo('core', 'fork/main'), wt = managedPath('lab'), storage = join(root, 'thread-storage', T);
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    const coreWt = join(storage, 'core-fix');
    git(core, 'worktree', 'add', '-q', '-b', 'fix/storage-race', coreWt);
    const tip = commit(coreWt, 'fix');
    const h = host({path: wt, branch: `bb/${T}`, storage});
    await h.close.archived(T);
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV);
    expect(ref(core, `refs/tags/preserve/${T}`)).toBe(tip);
    expect(existsSync(coreWt)).toBe(false);
    expect(ref(core, 'refs/heads/fix/storage-race')).toBe(tip);
    expect(ref(core, 'refs/heads/fork/main')).not.toBeNull(); // the main checkout's branch is the base, never an entry
  });

  it('a dirty worktree blocks nothing, is kept with its branch and shown as kept', async () => {
    const lab = repo('lab'), wt = managedPath('lab'), extra = join(root, `lab-${T}-scratch`);
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'worktree', 'add', '-q', '-b', `scratch-${T}`, extra);
    writeFileSync(join(extra, 'wip'), 'x');
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV);
    expect(ref(lab, `refs/heads/bb/${T}`)).toBeNull(); // the clean, merged managed branch still goes
    expect(existsSync(join(extra, 'wip'))).toBe(true);
    expect(ref(lab, `refs/heads/scratch-${T}`)).not.toBeNull();
    expect(h.notices).toEqual([expect.stringMatching(/^Archive cleanup kept 1: worktree .*-scratch \(uncommitted changes; kept\)$/)]);
    expect(h.kv.size).toBe(0);
  });

  it('closed, not archived: no worktree or branch of that task is touched', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'branch', `old-${T}`);
    const h = host({archived: false, path: wt, branch: `bb/${T}`, removed: true});
    await h.close.archived(T);
    await h.close.removed(ENV);
    await h.close.reconcile();
    expect(h.kv.size).toBe(0);
    expect(existsSync(wt)).toBe(true);
    expect(ref(lab, `refs/heads/bb/${T}`)).not.toBeNull();
    expect(ref(lab, `refs/heads/old-${T}`)).not.toBeNull();
  });

  it('unarchived inside the provider grace: the record goes and a later removal touches nothing', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'branch', `old-${T}`);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    h.state.archived = false; await h.close.forget(T);
    expect(h.kv.size).toBe(0);
    h.state.removed = true; await h.close.removed(ENV);
    expect(ref(lab, `refs/heads/old-${T}`)).not.toBeNull();
  });

  it('a record whose thread was unarchived without an event is dropped untouched at removal', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    providerRemoves(lab, wt); // the branch is no longer held by a worktree: only the archived check protects it
    h.state.archived = false; h.state.removed = true;
    await h.close.removed(ENV);
    expect(h.kv.size).toBe(0);
    expect(ref(lab, `refs/heads/bb/${T}`)).not.toBeNull();
  });

  it('waits for the provider: a removal event before teardown finished changes nothing and keeps the record', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'branch', `old-${T}`);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    await h.close.removed(ENV);
    expect(h.kv.size).toBe(1);
    expect(ref(lab, `refs/heads/old-${T}`)).not.toBeNull();
  });

  it('reconcile after a restart sweeps a record whose environment was removed meanwhile', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.reconcile();
    expect(ref(lab, `refs/heads/bb/${T}`)).toBeNull();
    expect(h.kv.size).toBe(0);
  });

  it('the owner\'s own checkout (no managed worktree) is never recorded', async () => {
    const lab = repo('lab');
    git(lab, 'branch', `old-${T}`);
    const h = host({managed: false, path: lab});
    await h.close.archived(T);
    expect(h.kv.size).toBe(0); // alive: a record would hold this checkout and sweep it at removal
    h.state.removed = true;
    await h.close.removed(ENV); await h.close.reconcile();
    expect(ref(lab, `refs/heads/old-${T}`)).not.toBeNull();
  });
});

describe('only WProjects tasks of an enabled project', () => {
  it('a coordinator, plain chat or other project\'s thread (no task metadata) is never recorded, swept or noticed', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt); git(lab, 'branch', `old-${T}`);
    const h = host({task: false, path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    expect(h.kv.size).toBe(0); // checked at archive, before any removal could settle a record
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV); await h.close.reconcile();
    expect(h.kv.size).toBe(0);
    expect(ref(lab, `refs/heads/bb/${T}`)).not.toBeNull();
    expect(ref(lab, `refs/heads/old-${T}`)).not.toBeNull();
    expect(h.notices).toEqual([]);
  });

  it('a thread that stops being a task after the archive is dropped at removal and nothing is swept', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt); git(lab, 'branch', `old-${T}`);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    expect(h.kv.size).toBe(1);
    h.state.task = false;
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV);
    expect(h.kv.size).toBe(0);
    expect(ref(lab, `refs/heads/bb/${T}`)).not.toBeNull();
    expect(ref(lab, `refs/heads/old-${T}`)).not.toBeNull();
    expect(h.notices).toEqual([]);
  });

  it('a task of a disabled project is not recorded; disabling after the archive defers the record and sweeps nothing', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    const off = host({enabled: false, path: wt, branch: `bb/${T}`});
    await off.close.archived(T);
    expect(off.kv.size).toBe(0);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    providerRemoves(lab, wt); h.state.removed = true; h.state.enabled = false;
    await h.close.removed(ENV);
    expect(h.kv.size).toBe(1);
    expect(ref(lab, `refs/heads/bb/${T}`)).not.toBeNull();
    expect(h.retries).toHaveLength(1);
  });
});

describe('a failed read is never taken as an answer', () => {
  it('an unreadable environment keeps the record and sweeps nothing; the retry sweeps once it reads removed', async () => {
    const lab = repo('lab'), wt = managedPath('lab'), extra = join(root, `extra-${T}`);
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'worktree', 'add', '-q', '-b', `extra-${T}`, extra);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    h.state.envError = true;
    await h.close.removed(ENV);
    expect(h.kv.size).toBe(1);
    expect(existsSync(extra)).toBe(true); // the managed worktree is alive: the task may still be unarchived
    expect(h.retries).toHaveLength(1);
    h.state.envError = false;
    await h.retry();
    expect(h.kv.size).toBe(1); // read again: not removed yet, still waiting
    expect(existsSync(extra)).toBe(true);
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV);
    expect(existsSync(extra)).toBe(false);
    expect(h.kv.size).toBe(0);
  });

  it('reconcile at startup with an unreadable environment or thread keeps the record untouched', async () => {
    const lab = repo('lab'), wt = managedPath('lab'), extra = join(root, `extra-${T}`);
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'worktree', 'add', '-q', '-b', `extra-${T}`, extra);
    const first = host({path: wt, branch: `bb/${T}`});
    await first.close.archived(T);
    for (const broken of [{envError: true}, {threadError: true}]) {
      const restarted = host({path: wt, branch: `bb/${T}`, ...broken}, first.kv);
      await restarted.close.reconcile();
      expect(first.kv.size).toBe(1);
      expect(existsSync(extra)).toBe(true);
      expect(restarted.retries).toHaveLength(1);
    }
  });

  it('a record deferred past the maximum age is dropped untouched', async () => {
    const lab = repo('lab'), wt = managedPath('lab'), extra = join(root, `extra-${T}`);
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'worktree', 'add', '-q', '-b', `extra-${T}`, extra);
    const h = host({path: wt, branch: `bb/${T}`});
    await h.close.archived(T);
    h.state.envError = true; h.state.now += ARCHIVE_CLOSE_MAX_AGE_MS + 1;
    await h.close.reconcile();
    expect(h.kv.size).toBe(0);
    expect(existsSync(extra)).toBe(true);
    expect(h.retries).toHaveLength(0);
  });
});

describe('sweep rules (artifact-retention)', () => {
  it('keeps entries that carry another thread id and never touches another thread', async () => {
    const lab = repo('lab');
    git(lab, 'branch', `pair-${T}-${OTHER}`); git(lab, 'branch', `bb/${OTHER}`); git(lab, 'branch', `bb/${T}x`);
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => [e.action, e.branch])).toEqual([['keep-other-thread', `pair-${T}-${OTHER}`]]);
    for (const b of [`pair-${T}-${OTHER}`, `bb/${OTHER}`, `bb/${T}x`]) expect(ref(lab, `refs/heads/${b}`)).not.toBeNull();
  });

  it('writes only preserve/<thread>: when it names another commit, the branch is kept', async () => {
    const lab = repo('lab');
    git(lab, 'switch', '-q', '-c', `a-${T}`); const first = commit(lab, 'a');
    git(lab, 'switch', '-q', 'main'); git(lab, 'switch', '-q', '-c', `b-${T}`); const second = commit(lab, 'b'); git(lab, 'switch', '-q', 'main');
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => e.action).sort()).toEqual(['keep-tag-taken', 'preserve']);
    const tagged = ref(lab, `refs/tags/preserve/${T}`);
    expect([first, second]).toContain(tagged);
    expect(git(lab, 'tag', '--list', 'preserve/*')).toBe(`preserve/${T}`);
    expect(ref(lab, `refs/heads/a-${T}`)).toBe(first);
    expect(ref(lab, `refs/heads/b-${T}`)).toBe(second);
  });

  it('unique commits already inside a preserve tag keep their branch without a new tag; patch-equivalent ones count as merged', async () => {
    const lab = repo('lab');
    git(lab, 'switch', '-q', '-c', `kept-${T}`); const tip = commit(lab, 'k'); git(lab, 'tag', `preserve/${T}`, tip);
    git(lab, 'switch', '-q', 'main'); git(lab, 'switch', '-q', '-c', `picked-${T}`); commit(lab, 'p');
    git(lab, 'switch', '-q', 'main'); commit(lab, 'later'); git(lab, 'cherry-pick', `picked-${T}`); // a new commit, the same patch
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => [e.action, e.branch, e.note.split(';')[0]]).sort()).toEqual([
      ['preserve', `kept-${T}`, `already inside tag preserve/${T}`], ['remove', `picked-${T}`, 'patch-equivalent to main']]);
    expect(ref(lab, `refs/tags/preserve/${T}`)).toBe(tip);
    expect(ref(lab, `refs/heads/kept-${T}`)).toBe(tip);
    expect(ref(lab, `refs/heads/picked-${T}`)).toBeNull();
  });

  it('a branch whose only unique content is a merge commit is never patch-equivalent: it is tagged and kept', async () => {
    const lab = repo('lab');
    git(lab, 'switch', '-q', '-c', 'other'); const other = commit(lab, 'o');
    git(lab, 'switch', '-q', 'main'); git(lab, 'switch', '-q', '-c', `side-${T}`); const side = commit(lab, 's');
    git(lab, 'merge', '-q', '--no-ff', '--no-commit', 'other');
    writeFileSync(join(lab, 'resolution'), 'only in the merge'); git(lab, 'add', 'resolution'); git(lab, 'commit', '-qm', 'merge other');
    git(lab, 'switch', '-q', 'main'); commit(lab, 'later'); git(lab, 'cherry-pick', side, other); // main carries both patches, so `git cherry` sees nothing
    git(lab, 'branch', '-D', 'other'); git(lab, 'switch', '-q', `side-${T}`);
    const tip = git(lab, 'rev-parse', 'HEAD'); git(lab, 'switch', '-q', 'main');
    expect(git(lab, 'cherry', 'main', tip).split('\n').some(l => l.startsWith('+'))).toBe(false); // the trap: cherry alone says merged
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => [e.action, e.branch, e.note.split(';')[0]])).toEqual([['preserve', `side-${T}`, 'unique commits']]);
    expect(ref(lab, `refs/tags/preserve/${T}`)).toBe(tip);
    expect(ref(lab, `refs/heads/side-${T}`)).toBe(tip);
  });

  it('leaves a provider-managed worktree to the provider, and a stale worktree record is judged and removed by itself', async () => {
    const lab = repo('lab'), wt = managedPath('lab'), gone = join(root, `gone-${T}`);
    git(lab, 'worktree', 'add', '-q', '-b', `bb/${T}`, wt);
    git(lab, 'worktree', 'add', '-q', '-b', `gone-${T}`, gone); rmSync(gone, {recursive: true});
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => [e.action, e.kind, e.branch]).sort()).toEqual([['keep-provider-managed', 'worktree', `bb/${T}`], ['remove', 'worktree', `gone-${T}`]]);
    expect(existsSync(wt)).toBe(true);
    expect(git(lab, 'worktree', 'list', '--porcelain')).not.toContain(gone);
    expect(ref(lab, `refs/heads/gone-${T}`)).toBeNull();
  });

  it('a stale detached record with unique commits is tagged before its record goes; other stale records are left alone', async () => {
    const lab = repo('lab'), own = join(root, `scratch-${T}`), owners = join(root, 'owner-scratch');
    git(lab, 'worktree', 'add', '-q', '--detach', own); const head = commit(own, 'agent work');
    git(lab, 'worktree', 'add', '-q', '--detach', owners); const ownerHead = commit(owners, 'owner work');
    rmSync(own, {recursive: true}); rmSync(owners, {recursive: true}); // `rm -rf` instead of `git worktree remove`
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => [e.action, e.kind, e.sha, e.note.split(';')[0]])).toEqual([['tag+remove', 'worktree', head, 'stale record, directory gone']]);
    expect(ref(lab, `refs/tags/preserve/${T}`)).toBe(head);
    const list = git(lab, 'worktree', 'list', '--porcelain');
    expect(list).not.toContain(own);
    expect(list).toContain(owners); // no repository-wide prune: the owner's stale HEAD still holds its commit
    expect(list).toContain(`HEAD ${ownerHead}`);
  });

  it('a worktree whose path carries another thread id too is kept untouched and untagged', async () => {
    const lab = repo('lab'), pair = join(root, `pair-${T}-${OTHER}`);
    git(lab, 'worktree', 'add', '-q', '--detach', pair); commit(pair, 'joint');
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => [e.action, e.kind])).toEqual([['keep-other-thread', 'worktree']]);
    expect(existsSync(pair)).toBe(true);
    expect(ref(lab, `refs/tags/preserve/${T}`)).toBeNull();
  });

  it('creates preserve/<thread> only if absent: a tag written concurrently is never overwritten', async () => {
    const lab = repo('lab'), mainSha = git(lab, 'rev-parse', 'HEAD');
    git(lab, 'switch', '-q', '-c', `bb/${T}`); const tip = commit(lab, 'work'); git(lab, 'switch', '-q', 'main');
    const racing = raceGit(args => args[0] === 'update-ref' && args[1] === `refs/tags/preserve/${T}`, () => git(lab, 'tag', `preserve/${T}`, mainSha));
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab], git: racing});
    expect(entries.map(e => e.action)).toEqual(['failed']);
    expect(ref(lab, `refs/tags/preserve/${T}`)).toBe(mainSha);
    expect(ref(lab, `refs/heads/bb/${T}`)).toBe(tip);
  });

  it('a branch without the thread id is never its own, even when it is the environment branch (a shared develop)', async () => {
    const lab = repo('lab'), wt = managedPath('lab');
    git(lab, 'branch', 'develop'); git(lab, 'worktree', 'add', '-q', wt, 'develop');
    const h = host({path: wt, branch: 'develop'});
    await h.close.archived(T);
    providerRemoves(lab, wt); h.state.removed = true;
    await h.close.removed(ENV);
    expect(ref(lab, 'refs/heads/develop')).not.toBeNull();
    expect(h.kv.size).toBe(0);
  });

  it('deletes a merged branch by compare-and-swap: a branch moved after it was judged is kept', async () => {
    const lab = repo('lab');
    git(lab, 'branch', `bb/${T}`);
    let moved = '';
    const racing = raceGit(args => args[0] === 'update-ref' && args[1] === '-d', () => {
      git(lab, 'switch', '-q', `bb/${T}`); moved = commit(lab, 'late'); git(lab, 'switch', '-q', 'main');
    });
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab], git: racing});
    expect(entries.map(e => e.action)).toEqual(['failed']);
    expect(ref(lab, `refs/heads/bb/${T}`)).toBe(moved);
  });

  it('removes a worktree without --force: a file written after the status check stops the removal', async () => {
    const lab = repo('lab'), extra = join(root, `extra-${T}`);
    git(lab, 'worktree', 'add', '-q', '-b', `extra-${T}`, extra);
    const racing = raceGit(args => args[0] === 'worktree' && args[1] === 'remove', () => writeFileSync(join(extra, 'late'), 'x'));
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab], git: racing});
    expect(entries.map(e => [e.action, e.kind])).toEqual([['failed', 'worktree']]);
    expect(existsSync(join(extra, 'late'))).toBe(true);
    expect(ref(lab, `refs/heads/extra-${T}`)).not.toBeNull();
  });

  it('a repository without main or a main-checkout branch is reported, not judged', async () => {
    const lab = repo('lab', 'trunk'); git(lab, 'checkout', '-q', '--detach'); git(lab, 'branch', '-D', 'trunk'); git(lab, 'branch', `bb/${T}`);
    const entries = await sweepThreadGit({threadId: T, checkouts: [lab]});
    expect(entries.map(e => e.action)).toEqual(['failed']);
    expect(ref(lab, `refs/heads/bb/${T}`)).not.toBeNull();
  });

  it('finds checkouts under thread storage, not through symlinks', async () => {
    const core = repo('core', 'fork/main'), storage = join(root, 'storage'), deep = join(storage, 'a', 'wt');
    mkdirSync(join(storage, 'a'), {recursive: true});
    git(core, 'worktree', 'add', '-q', '-b', `x-${T}`, deep);
    execFileSync('ln', ['-s', core, join(storage, 'link')]);
    expect(await checkoutsUnder(storage)).toEqual([core]);
    expect(await checkoutsUnder(null)).toEqual([]);
  });
});
