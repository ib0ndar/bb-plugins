// Archive path cleanup (change disk-retention, slice 3 / R3). Once the provider has removed an archived WProjects task's
// managed worktree, the task's remaining worktrees and local branches in each repository it used get the artifact-retention
// sweep rules: merged work is removed, unmerged work is tagged `preserve/<thread>` at its tip and its branch is kept (so an
// unarchive restores it: the provider reuses an existing branchName), dirty or foreign entries are kept. Coordinators, plain chats and other projects' threads are never touched.
// No SDK here: the adapter supplies the host reads as ports (bb-adapter-server.ts, createLifecycleOps).
import {execFile} from 'node:child_process';
import {lstat, readdir, realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {THREAD_ID, preserveRefOf} from './safe-archive-source';

export type GitResult = {code: number; out: string; err: string};
/** Runs git in `cwd`; resolves with the exit code (non-zero included), rejects only when git could not run or timed out. */
export type Git = (cwd: string, args: readonly string[], timeoutMs?: number) => Promise<GitResult>;
const run = promisify(execFile);
export const execGit: Git = async (cwd, args, timeoutMs = 60_000) => {
  const env = {...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_TERMINAL_PROMPT: '0'};
  try {
    const r = await run('git', ['-C', cwd, ...args], {timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env});
    return {code: 0, out: r.stdout, err: r.stderr};
  } catch (error) {
    const e = error as {code?: unknown; stdout?: string; stderr?: string};
    if (typeof e.code !== 'number') throw error;
    return {code: e.code, out: e.stdout ?? '', err: e.stderr ?? ''};
  }
};

export type CloseAction = 'remove' | 'tag+remove' | 'preserve' | 'keep-dirty' | 'keep-provider-managed' | 'keep-other-thread' | 'keep-tag-taken' | 'failed';
export interface CloseEntry {action: CloseAction; repo: string; kind: 'worktree' | 'branch'; path: string | null; branch: string | null; sha: string | null; note: string}

/** A thread id is a whole token: `thr_` and ten characters, not part of a longer word (artifact-retention ownership rule). */
const TOKEN = /(?<![A-Za-z0-9_])thr_[a-z0-9]{10}(?![a-z0-9])/g;
const idsIn = (...texts: (string | null)[]) => new Set(texts.flatMap(text => text?.match(TOKEN) ?? []));
const PROVIDER_MANAGED = '/environment-git-worktree/host-data/worktrees/';
const REMOVE_TIMEOUT_MS = 15 * 60 * 1000;

interface Worktree {path: string; head: string | null; branch: string | null}
function parseWorktrees(porcelain: string): Worktree[] {
  const out: Worktree[] = [];
  for (const block of porcelain.split('\n\n')) {
    let path = '', head: string | null = null, branch: string | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice(9);
      else if (line.startsWith('HEAD ')) head = line.slice(5);
      else if (line.startsWith('branch refs/heads/')) branch = line.slice(18);
    }
    if (path) out.push({path, head, branch});
  }
  return out;
}

const must = (r: GitResult, what: string) => { if (r.code !== 0) throw Error(`${what}: ${r.err.trim() || `exit ${r.code}`}`); return r.out; };
const exists = async (path: string) => { try { await lstat(path); return true; } catch { return false; } };

/** The main checkout of the repository `path` belongs to (first `git worktree list` entry), or null when it is no repository. */
export async function mainCheckout(path: string, git: Git = execGit): Promise<string | null> {
  const r = await git(path, ['worktree', 'list', '--porcelain']);
  return r.code === 0 ? parseWorktrees(r.out)[0]?.path ?? null : null;
}

/**
 * Applies the sweep rules to one archived thread in each checkout's repository: its worktrees (path or branch carries the
 * id, the main checkout never) and its local branches (name carries the id; a branch without it, such as a shared
 * `develop` the worktree was made on, is never the thread's). Writes happen in the order tag, worktree, branch, and a
 * branch is deleted by compare-and-swap on the sha it was judged at, and only when merged: unmerged work keeps its branch
 * beside `preserve/<thread>` (owner decision tag-keep, qst_tf48adaubv, 2026-11-18).
 */
export async function sweepThreadGit({threadId, checkouts, git = execGit}: {threadId: string; checkouts: readonly string[]; git?: Git}): Promise<CloseEntry[]> {
  const preserveRef = preserveRefOf(threadId);
  const entries: CloseEntry[] = [];
  const seen = new Set<string>();
  for (const checkout of checkouts) {
    const top = await mainCheckout(checkout, git).catch(() => null);
    if (!top) { entries.push({action: 'failed', repo: checkout, kind: 'branch', path: null, branch: null, sha: null, note: 'not a git repository'}); continue; }
    const key = await realpath(top).catch(() => top);
    if (seen.has(key)) continue;
    seen.add(key);
    try { await sweepRepo(top); }
    catch (error) { entries.push({action: 'failed', repo: top, kind: 'branch', path: null, branch: null, sha: null, note: error instanceof Error ? error.message : String(error)}); }
  }
  return entries;

  async function sweepRepo(repo: string) {
    const g = (...args: string[]) => git(repo, args);
    const trees = parseWorktrees(must(await g('worktree', 'list', '--porcelain'), 'worktree list'));
    const bases = [...new Set([trees[0]?.branch, 'main'].filter((b): b is string => !!b))];
    for (const base of [...bases]) if ((await g('rev-parse', '-q', '--verify', `refs/heads/${base}^{commit}`)).code !== 0) bases.splice(bases.indexOf(base), 1);
    if (!bases.length) throw Error('no base branch (main checkout branch or main) to judge merges by');
    const entry = (e: Omit<CloseEntry, 'repo'>) => entries.push({repo, ...e});
    /** whose: the thread's own (only its id), another's too (its id beside another id) or none. */
    const owner = (path: string | null, branch: string | null) => {
      const ids = idsIn(path, branch);
      if (!ids.has(threadId)) return 'none';
      return ids.size > 1 ? 'shared' : 'own';
    };
    const judge = async (sha: string): Promise<{state: 'merged' | 'covered' | 'unique'; note: string}> => {
      for (const base of bases) {
        const r = await g('merge-base', '--is-ancestor', sha, `refs/heads/${base}`);
        if (r.code === 0) return {state: 'merged', note: `merged into ${base}`};
        if (r.code !== 1) must(r, 'merge-base');
      }
      // `git cherry` compares non-merge commits only: a merge commit (a conflict resolution, say) can carry the sole unique
      // content, so a range with a merge is never patch-equivalent.
      for (const base of bases) {
        if (must(await g('cherry', `refs/heads/${base}`, sha), 'cherry').split('\n').some(line => line.startsWith('+'))) continue;
        if (!must(await g('rev-list', '--merges', '--max-count=1', `refs/heads/${base}..${sha}`), 'merge list').trim()) return {state: 'merged', note: `patch-equivalent to ${base}`};
      }
      const covering = must(await g('tag', '--list', 'preserve/*', '--contains', sha), 'tag --contains').split('\n').find(Boolean);
      return covering ? {state: 'covered', note: `already inside tag ${covering}`} : {state: 'unique', note: 'unique commits'};
    };
    /** Writes `preserve/<thread>` at sha unless it exists; null when it names another commit (one form only, never a -<n>). */
    const preserve = async (sha: string): Promise<string | null> => {
      const at = await g('rev-parse', '-q', '--verify', `${preserveRef}^{commit}`);
      if (at.code === 0) return at.out.trim() === sha ? `tag ${preserveRef.slice(10)} already at the tip` : null;
      if ((await g('for-each-ref', '--count=1', '--format=x', `${preserveRef}/`)).out.trim()) return null;
      must(await g('update-ref', preserveRef, sha, ''), 'tag');
      if ((await g('rev-parse', '-q', '--verify', `${preserveRef}^{commit}`)).out.trim() !== sha) throw Error(`${preserveRef} does not point at ${sha} after writing it`);
      return `tagged ${preserveRef.slice(10)}`;
    };
    const tagTaken = `${preserveRef.slice(10)} already names another commit; kept`;
    const deleteBranch = async (branch: string, sha: string) => (await g('update-ref', '-d', `refs/heads/${branch}`, sha)).code === 0;

    const checkedOut = new Set<string>();
    const handled = new Set<string>();
    /** Judges sha, tags unique work, removes the worktree (when treePath) and, for merged work only, the branch. Resolves true when the worktree is gone. */
    const close = async (base: Omit<CloseEntry, 'repo' | 'action' | 'note'>, sha: string, treePath: string | null, prefix = ''): Promise<boolean> => {
      const verdict = await judge(sha);
      let note = prefix + verdict.note;
      if (verdict.state === 'unique') {
        const tagged = await preserve(sha);
        if (!tagged) { entry({...base, action: 'keep-tag-taken', note: tagTaken}); return false; }
        note += `; ${tagged}`;
      }
      if (treePath) {
        const removed = await git(repo, ['worktree', 'remove', treePath], REMOVE_TIMEOUT_MS);
        if (removed.code !== 0) { entry({...base, action: 'failed', note: `${note}; worktree remove failed: ${removed.err.trim()}`}); return false; }
      }
      if (base.branch) handled.add(base.branch);
      if (base.branch && verdict.state !== 'merged') { entry({...base, action: 'preserve', note: `${note}; branch kept`}); return true; }
      if (base.branch && !(await deleteBranch(base.branch, sha))) {
        if (!treePath) { entry({...base, action: 'failed', note: `${note}; branch moved or undeletable, kept`}); return true; }
        note += '; branch moved or undeletable, kept';
      }
      entry({...base, action: verdict.state === 'unique' ? 'tag+remove' : 'remove', note});
      return true;
    };
    for (const tree of trees.slice(1)) {
      if (tree.branch) checkedOut.add(tree.branch);
      const whose = owner(tree.path, tree.branch);
      if (whose === 'none') continue;
      const base = {kind: 'worktree' as const, path: tree.path, branch: tree.branch, sha: tree.head};
      if (whose === 'shared') { entry({...base, action: 'keep-other-thread', note: 'carries another thread id too'}); continue; }
      if (tree.path.includes(PROVIDER_MANAGED)) { entry({...base, action: 'keep-provider-managed', note: 'only the provider removes its worktrees'}); continue; }
      // A stale record (its directory is gone) still holds its HEAD, a reachability root even when detached: it is judged
      // and tagged like a live worktree, then only this record is removed (`worktree remove` accepts a missing directory).
      // Never the repository-wide `worktree prune`: it would drop other threads' and the owner's stale detached HEADs untagged.
      const stale = !(await exists(tree.path));
      if (!stale) {
        const status = await git(tree.path, ['status', '--porcelain']);
        if (status.code !== 0 || status.out.trim()) { entry({...base, action: status.code ? 'failed' : 'keep-dirty', note: status.code ? 'status unreadable; kept' : 'uncommitted changes; kept'}); continue; }
      }
      if (!tree.head) { entry({...base, action: 'failed', note: 'no HEAD; kept'}); continue; }
      if (await close(base, tree.head, tree.path, stale ? 'stale record, directory gone; ' : '')) checkedOut.delete(tree.branch ?? '');
    }

    const refs = must(await g('for-each-ref', '--format=%(refname:lstrip=2)%00%(objectname)', 'refs/heads'), 'branch list');
    for (const line of refs.split('\n').filter(Boolean)) {
      const [branch, sha] = line.split('\0') as [string, string];
      if (checkedOut.has(branch) || handled.has(branch) || bases.includes(branch) || branch === trees[0]?.branch || branch.startsWith('preserve/')) continue;
      const whose = owner(null, branch);
      if (whose === 'none') continue;
      const base = {kind: 'branch' as const, path: null, branch, sha};
      if (whose === 'shared') { entry({...base, action: 'keep-other-thread', note: 'carries another thread id too'}); continue; }
      await close(base, sha, null);
    }
  }
}

/** Git checkouts under a thread's storage (worktrees or clones), at most `depth` levels down; symlinks and big trees skipped. */
export async function checkoutsUnder(root: string | null, git: Git = execGit, depth = 3): Promise<string[]> {
  if (!root) return [];
  const found: string[] = [];
  let budget = 2000;
  const walk = async (dir: string, level: number): Promise<void> => {
    if (budget-- <= 0) return;
    const names = await readdir(dir, {withFileTypes: true}).catch(() => []);
    if (names.some(n => n.name === '.git')) { const top = await mainCheckout(dir, git).catch(() => null); if (top) found.push(top); return; }
    if (level >= depth) return;
    for (const n of names) if (n.isDirectory() && !n.isSymbolicLink() && n.name !== 'node_modules') await walk(join(dir, n.name), level + 1);
  };
  await walk(root, 0);
  return [...new Set(found)];
}

export interface ArchiveCloseRecord {threadId: string; environmentId: string; checkouts: string[]; storageRoot: string | null; branch: string | null; at: number}
export interface ArchiveClosePorts {
  /**
   * task: a child task of a WProjects project by its own metadata (never a coordinator or a plain chat); enabled: its
   * project is enabled now. Throws when the thread cannot be read; that is never taken as an answer.
   */
  thread(threadId: string): Promise<{archived: boolean; environmentId: string | null; task: boolean; enabled: boolean}>;
  /** managedWorktree: a provider-made worktree (the provider removes it); removed: its teardown has finished. Throws when unreadable. */
  environment(environmentId: string): Promise<{managedWorktree: boolean; removed: boolean; path: string | null; branch: string | null}>;
  storageRoot(threadId: string): Promise<string | null>;
  kv: {get<T>(key: string): Promise<T | null | undefined>; set(key: string, value: unknown): Promise<void>; delete(key: string): Promise<void>; list(prefix: string): Promise<string[]>};
  /** Shows what the cleanup kept on the task's board row; called only for a WProjects task. */
  notice(threadId: string, text: string): Promise<void>;
  log(line: string): void;
  git?: Git;
  now?: () => number;
  /** Schedules the retry of deferred records; returns a cancel. Default: an unref'd timer. */
  schedule?: (run: () => void, ms: number) => () => void;
}
export const ARCHIVE_CLOSE_PREFIX = 'archive-close:';
const recordKey = (environmentId: string, threadId: string) => `${ARCHIVE_CLOSE_PREFIX}${environmentId}:${threadId}`;
const KEPT_NOTICE_MAX = 500;
/** A record deferred this long (unreadable thread or environment, project disabled) is dropped and left to the R2 sweep. */
export const ARCHIVE_CLOSE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_FIRST_MS = 60_000, RETRY_MAX_MS = 30 * 60_000;
const timer = (run: () => void, ms: number) => { const t = setTimeout(run, ms); t.unref?.(); return () => clearTimeout(t); };

/**
 * The archive close path. `archived` records where a task's work lives while its environment still exists; `removed`
 * (the provider finished teardown) sweeps it if the thread is still an archived task of an enabled project; `forget`
 * (unarchive, delete) drops the record, so a thread unarchived inside the provider's grace keeps everything. `reconcile`
 * replays records left by a restart. A read that fails, or a disabled project, defers the record: nothing is swept, and a
 * retry runs later with backoff until the record is older than ARCHIVE_CLOSE_MAX_AGE_MS.
 */
export function createArchiveClose(ports: ArchiveClosePorts) {
  const git = ports.git ?? execGit;
  const now = ports.now ?? Date.now;
  const schedule = ports.schedule ?? timer;
  const busy = new Set<string>();
  let retryMs = RETRY_FIRST_MS, cancelRetry: (() => void) | null = null, disposed = false;
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  /** done: the record is gone (swept or dropped); waiting: teardown not finished; deferred: retry later. */
  const settle = async (key: string): Promise<'done' | 'waiting' | 'deferred'> => {
    if (busy.has(key)) return 'waiting';
    busy.add(key);
    try {
      const record = await ports.kv.get<ArchiveCloseRecord>(key);
      if (!record || !THREAD_ID.test(record.threadId)) { await ports.kv.delete(key); return 'done'; }
      const defer = async (why: string) => {
        if (now() - record.at <= ARCHIVE_CLOSE_MAX_AGE_MS) { ports.log(JSON.stringify({threadId: record.threadId, deferred: why})); return 'deferred' as const; }
        ports.log(JSON.stringify({threadId: record.threadId, dropped: `deferred past ${ARCHIVE_CLOSE_MAX_AGE_MS / 86_400_000} days: ${why}`}));
        await ports.kv.delete(key);
        return 'done' as const;
      };
      let thread;
      try { thread = await ports.thread(record.threadId); } catch (error) { return defer(`thread unreadable: ${errorText(error)}`); }
      // Closed, unarchived or no task (any more): nothing is touched and nothing is written on the thread.
      if (!thread.archived || !thread.task) { await ports.kv.delete(key); return 'done'; }
      if (!thread.enabled) return defer('project not enabled');
      let environment;
      try { environment = await ports.environment(record.environmentId); } catch (error) { return defer(`environment unreadable: ${errorText(error)}`); }
      if (!environment.removed) return 'waiting'; // the provider has not removed its worktree yet; its event settles it
      const checkouts = [...new Set([...record.checkouts, ...await checkoutsUnder(record.storageRoot, git)])];
      const entries = await sweepThreadGit({threadId: record.threadId, checkouts, git});
      const kept = entries.filter(e => e.action.startsWith('keep-') || e.action === 'failed');
      ports.log(JSON.stringify({threadId: record.threadId, environmentId: record.environmentId, checkouts, entries}));
      if (kept.length) {
        const text = `Archive cleanup kept ${kept.length}: ${kept.map(e => `${e.kind} ${e.path ?? e.branch} (${e.note})`).join('; ')}`;
        await ports.notice(record.threadId, text.length > KEPT_NOTICE_MAX ? `${text.slice(0, KEPT_NOTICE_MAX - 1)}…` : text);
      }
      await ports.kv.delete(key);
      return 'done';
    } finally { busy.delete(key); }
  };
  const settleAll = async (keys: readonly string[]) => {
    let deferred = false;
    for (const key of keys) if (await settle(key) === 'deferred') deferred = true;
    if (deferred) retryLater(); else if (!cancelRetry) retryMs = RETRY_FIRST_MS;
  };
  const retryLater = () => {
    if (disposed || cancelRetry) return;
    const ms = retryMs;
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    cancelRetry = schedule(() => {
      cancelRetry = null;
      void api.reconcile().catch(error => ports.log(JSON.stringify({retry: errorText(error)})));
    }, ms);
  };
  const api = {
    async archived(threadId: string) {
      if (!THREAD_ID.test(threadId)) return;
      const thread = await ports.thread(threadId);
      if (!thread.archived || !thread.task || !thread.enabled || !thread.environmentId) return; // coordinators, chats, other projects: never
      const environment = await ports.environment(thread.environmentId);
      if (!environment.managedWorktree) return; // the owner's own checkout or no provider: never cleaned here
      const checkout = environment.path && !environment.removed ? await mainCheckout(environment.path, git).catch(() => null) : null;
      const record: ArchiveCloseRecord = {threadId, environmentId: thread.environmentId, checkouts: checkout ? [checkout] : [], storageRoot: await ports.storageRoot(threadId).catch(() => null), branch: environment.branch, at: now()};
      const key = recordKey(thread.environmentId, threadId);
      await ports.kv.set(key, record);
      if (environment.removed) await settleAll([key]);
    },
    /** Unarchive or delete: the thread's records go, nothing is swept. */
    async forget(threadId: string) {
      for (const key of await ports.kv.list(ARCHIVE_CLOSE_PREFIX)) if (key.endsWith(`:${threadId}`)) await ports.kv.delete(key);
    },
    async removed(environmentId: string) {
      await settleAll(await ports.kv.list(`${ARCHIVE_CLOSE_PREFIX}${environmentId}:`));
    },
    async reconcile() {
      await settleAll(await ports.kv.list(ARCHIVE_CLOSE_PREFIX));
    },
    dispose() { disposed = true; cancelRetry?.(); cancelRetry = null; },
  };
  return api;
}
