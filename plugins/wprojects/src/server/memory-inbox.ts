// Project memory inbox (openspec/changes/project-memory): any managed thread proposes a memory as one file under `memory/inbox/<threadId>/`;
// the coordinator accepts it into `memory/` by hand. Nothing here writes `memory/MEMORY.md` or a topic file.
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";

export const REMEMBER_MAX_CHARS = 2000;
export const INBOX_DIR = "memory/inbox";
/** The Memory page shows at most this many proposals (the real total is still reported) and reads at most `READ_MAX_BYTES` of each. */
export const INBOX_MAX_ENTRIES = 200;
/** `wprojects_remember` refuses once a thread's folder holds this many files, so a looping agent cannot grow the directory the digest counts on every composition. */
export const INBOX_MAX_PER_THREAD = 50;
const READ_MAX_BYTES = 20_000;
const THREAD_DIR = /^[A-Za-z0-9_-]{1,64}$/;
/** Claude auto memory keeps its own index beside the topic files it writes into a thread's folder; the index is not a proposal. */
const INDEX_FILE = "MEMORY.md";

const SECRET_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b[sr]k_live_[A-Za-z0-9]{16,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
];

export interface InboxEntry { threadId: string; file: string; at: number; text: string }
export class InboxFull extends Error { constructor() { super(`Your memory inbox already holds ${INBOX_MAX_PER_THREAD} pending proposals; wait for the coordinator to accept or drop them.`); } }
export type RememberCheck = { ok: true; text: string } | { ok: false; message: string };

/** A floor, not a guarantee: known credential shapes are refused and the refused text is never echoed. */
export function checkRemember(raw: unknown): RememberCheck {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, message: "Memory text is empty." };
  if (raw.length > REMEMBER_MAX_CHARS) return { ok: false, message: `Memory text is longer than ${REMEMBER_MAX_CHARS} characters; shorten it.` };
  if (SECRET_SHAPES.some(shape => shape.test(raw))) return { ok: false, message: "The text looks like a credential or private key; it was not stored. Remove the secret and propose the lesson without it." };
  return { ok: true, text: raw.trim() };
}

async function directory(path: string, create: boolean): Promise<boolean> {
  try { if (!(await lstat(path)).isDirectory()) throw new Error("Memory inbox path is not a directory"); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!create) return false;
    await mkdir(path, { mode: 0o700 });
    return true;
  }
}

/** Walks `memory/inbox[/<threadId>]` one level at a time and refuses a symlink anywhere on it. */
async function inboxPath(brain: string, threadId: string | null, create: boolean): Promise<string | null> {
  let path = brain;
  for (const part of [...INBOX_DIR.split("/"), ...(threadId ? [threadId] : [])]) {
    path = join(path, part);
    if (!await directory(path, create)) return null;
  }
  return path;
}

const stamp = (at: Date) => at.toISOString().replace(/[-:]/g, "");

/** Stores one proposal and returns its file name. Caller has validated the thread and `checkRemember`. */
export async function writeProposal(brain: string, threadId: string, text: string, at: Date): Promise<string> {
  if (!THREAD_DIR.test(threadId)) throw new Error("Invalid thread id");
  const dir = (await inboxPath(brain, threadId, true))!;
  if ((await readdir(dir, { withFileTypes: true })).filter(f => f.isFile() && f.name.endsWith(".md") && f.name !== INDEX_FILE).length >= INBOX_MAX_PER_THREAD) throw new InboxFull();
  const body = `---\nfrom: ${threadId}\nat: ${at.toISOString()}\n---\n${text}\n`;
  for (let n = 0; n < 100; n++) {
    const name = `${stamp(at)}${n ? `-${n}` : ""}.md`;
    try {
      const file = await open(join(dir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(body); } finally { await file.close(); }
      return name;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  throw new Error("Could not allocate a proposal file name");
}

async function folders(brain: string): Promise<{ threadId: string; dir: string; files: string[] }[]> {
  const root = await inboxPath(brain, null, false);
  if (!root) return [];
  const result: { threadId: string; dir: string; files: string[] }[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !THREAD_DIR.test(entry.name)) continue;
    const dir = join(root, entry.name);
    const files = (await readdir(dir, { withFileTypes: true })).filter(f => f.isFile() && f.name.endsWith(".md") && f.name !== INDEX_FILE).map(f => f.name);
    if (files.length) result.push({ threadId: entry.name, dir, files });
  }
  return result;
}

/** Pending proposals: the files `wprojects_remember` wrote and the topic files a Claude thread's auto memory wrote into its own folder. */
export async function countInbox(brain: string): Promise<number> {
  return (await folders(brain)).reduce((sum, f) => sum + f.files.length, 0);
}

function parse(name: string, raw: string, mtime: number): { at: number; text: string } {
  const head = /^---\nfrom: [^\n]*\nat: ([^\n]+)\n---\n([\s\S]*)$/.exec(raw);
  if (head) { const at = Date.parse(head[1]!); if (Number.isFinite(at)) return { at, text: head[2]!.trim() }; }
  const loose = /^---\n[\s\S]*?\n---\n([\s\S]*)$/.exec(raw);
  return { at: mtime, text: (loose ? loose[1]! : raw).trim() || name };
}

/** Newest first, at most `INBOX_MAX_ENTRIES`. Unreadable or oversize files are skipped, never fatal. */
export async function listInbox(brain: string): Promise<{ entries: InboxEntry[]; total: number }> {
  const all = await folders(brain);
  const total = all.reduce((sum, f) => sum + f.files.length, 0);
  const entries: InboxEntry[] = [];
  for (const { threadId, dir, files } of all) {
    for (const file of files) {
      try {
        const handle = await open(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) continue;
          const buffer = Buffer.alloc(Math.min(stat.size, READ_MAX_BYTES));
          await handle.read(buffer, 0, buffer.length, 0);
          entries.push({ threadId, file, ...parse(file, buffer.toString("utf8"), Math.floor(stat.mtimeMs)) });
        } finally { await handle.close(); }
      } catch { /* a file that vanished or cannot be opened is not shown */ }
    }
  }
  entries.sort((a, b) => b.at - a.at || a.file.localeCompare(b.file));
  return { entries: entries.slice(0, INBOX_MAX_ENTRIES), total };
}
