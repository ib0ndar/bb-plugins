// Project Library (openspec/changes/project-library): a read-only index of the files a project's threads left in their storage, plus the brain's
// `briefs/` and `handoff/` folders. Nothing is copied or written. The listing is the allow-list: a preview is served only for a path that is in a fresh listing.
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { RpcRefusal } from "./rpc-refusal";

export const LIBRARY_MAX_DEPTH = 3;
export const LIBRARY_MAX_FILES = 200;
/** Entries visited per root before the walk stops; a root this large is reported as "more not shown" without an exact count. */
export const LIBRARY_WALK_CEILING = 5000;
export const LIBRARY_TEXT_MAX = 1_000_000;
export const LIBRARY_IMAGE_MAX = 10_000_000;
const CONCURRENCY = 8;
export const BRAIN_FOLDERS = ["briefs", "handoff"] as const;
export type BrainFolder = typeof BRAIN_FOLDERS[number];

const TEXT_TYPES = new Set(["md", "markdown", "txt", "text", "json", "csv", "log"]);
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
const extension = (name: string) => { const dot = name.lastIndexOf("."); return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""; };
/** Dotfiles (this covers `.env*`), key-like files and anything else that should never be indexed. */
export const libraryDenied = (name: string) => name.startsWith(".") || /\.(pem|key)$/i.test(name) || /^id_/i.test(name);

export interface LibraryFile {
  /** Path relative to its root, `/`-separated. */
  path: string;
  name: string;
  absolutePath: string;
  size: number;
  modifiedAt: number;
  /** Null for brain files. */
  threadId: string | null;
  threadTitle: string | null;
  role: "direction" | "helper" | "chat" | "brain";
  /** Brain folder for brain files. */
  folder: BrainFolder | null;
}
export interface LibraryGroup {
  id: string;
  kind: "direction" | "chat" | "brain";
  title: string;
  threadId: string | null;
  files: LibraryFile[];
  /** Files beyond the per-thread cap; `moreExact` is false when a walk stopped at its ceiling. */
  hidden: number;
  moreExact: boolean;
}
export interface LibraryView { threadFiles: "available" | "unavailable"; groups: LibraryGroup[] }
export type LibraryPreview =
  | { kind: "text"; text: string; size: number }
  | { kind: "image"; mime: string; dataUrl: string; size: number }
  | { kind: "none"; reason: "too-large" | "unsupported"; size: number };
export type LibrarySource = { threadId: string } | { folder: BrainFolder };

export interface LibraryRuntime {
  isEnabled(projectId: string): boolean;
  brainPath(projectId: string): string;
  coordinatorId(projectId: string): Promise<string | null>;
  /** Every thread of the project, archived included. */
  threads(projectId: string): Promise<{ id: string; parentThreadId: string | null; title: string }[]>;
  /** False when the running bb has no supported way to locate a thread's storage. */
  threadFilesSupported(): boolean;
  /** The thread's storage directory, or null when bb reports none. Throws when the call itself fails. */
  storageRoot(threadId: string): Promise<string | null>;
}

interface Walked { files: { path: string; size: number; modifiedAt: number }[]; hidden: number; exact: boolean }

/** A root is usable only as a real directory that is not itself a symbolic link; returns its resolved path. */
async function usableRoot(root: string): Promise<string | null> {
  try {
    if (!(await lstat(root)).isDirectory()) return null;
    return await realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}

/** Newest-first listing of regular files at most `LIBRARY_MAX_DEPTH` levels deep; symlinks and denied names are skipped without being followed. */
export async function walkLibraryRoot(root: string): Promise<Walked> {
  const all: { path: string; size: number; modifiedAt: number }[] = [];
  let visited = 0; let exact = true;
  const visit = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (!exact) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      if (!exact) return;
      if (libraryDenied(entry.name) || entry.isSymbolicLink()) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (depth < LIBRARY_MAX_DEPTH) await visit(join(dir, entry.name), path, depth + 1); continue; }
      if (!entry.isFile()) continue;
      if (++visited > LIBRARY_WALK_CEILING) { exact = false; return; }
      try { const stat = await lstat(join(dir, entry.name)); if (stat.isFile()) all.push({ path, size: stat.size, modifiedAt: Math.round(stat.mtimeMs) }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  };
  await visit(root, "", 1);
  all.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path));
  return { files: all.slice(0, LIBRARY_MAX_FILES), hidden: Math.max(0, all.length - LIBRARY_MAX_FILES), exact };
}

async function mapLimited<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await run(items[i]!); } }));
  return out;
}

const refuseOff = () => new RpcRefusal("forbidden", "WProjects is off for this project");

export class Library {
  constructor(private rt: LibraryRuntime) {}

  async list(projectId: string): Promise<LibraryView> {
    if (!this.rt.isEnabled(projectId)) throw refuseOff();
    const groups: LibraryGroup[] = [];
    const brain = await this.brainGroup(projectId);
    const supported = this.rt.threadFilesSupported();
    let available = supported;
    if (supported) {
      const coordinator = await this.rt.coordinatorId(projectId);
      const threads = await this.rt.threads(projectId);
      const byId = new Map(threads.map(t => [t.id, t]));
      const top = (id: string) => { let cur = byId.get(id)!; const seen = new Set<string>(); while (cur.parentThreadId && cur.parentThreadId !== coordinator && byId.has(cur.parentThreadId) && !seen.has(cur.id)) { seen.add(cur.id); cur = byId.get(cur.parentThreadId)!; } return cur.id; };
      let attempted = 0; let failed = 0;
      const results = await mapLimited(threads, async thread => {
        attempted++;
        let root: string | null;
        try { root = await this.rt.storageRoot(thread.id); } catch { failed++; return null; }
        if (!root || basename(root) !== thread.id) return null;
        try {
          const real = await usableRoot(root);
          if (!real) return null;
          return { thread, walked: await walkLibraryRoot(real), real };
        } catch { return null; }
      });
      if (attempted > 0 && failed === attempted) available = false;
      const grouped = new Map<string, LibraryGroup>();
      for (const result of results) {
        if (!result || !result.walked.files.length && !result.walked.hidden) continue;
        const groupId = top(result.thread.id); const head = byId.get(groupId)!;
        const kind = groupId === coordinator ? "chat" : "direction";
        const group = grouped.get(groupId) ?? { id: `thread:${groupId}`, kind, title: kind === "chat" ? "Project chat" : head.title, threadId: groupId, files: [], hidden: 0, moreExact: true } satisfies LibraryGroup;
        const role = result.thread.id === groupId ? kind : "helper";
        for (const file of result.walked.files) group.files.push({ ...file, name: basename(file.path), absolutePath: join(result.real, file.path), threadId: result.thread.id, threadTitle: result.thread.title, role, folder: null });
        group.hidden += result.walked.hidden; group.moreExact &&= result.walked.exact;
        grouped.set(groupId, group);
      }
      for (const group of grouped.values()) group.files.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path));
      const newest = (a: LibraryGroup, b: LibraryGroup) => b.files[0]!.modifiedAt - a.files[0]!.modifiedAt;
      const shown = [...grouped.values()].filter(g => g.files.length);
      groups.push(...shown.filter(g => g.kind === "direction").sort(newest), ...shown.filter(g => g.kind === "chat"));
    }
    if (brain) groups.push(brain);
    return { threadFiles: available ? "available" : "unavailable", groups };
  }

  private async brainGroup(projectId: string): Promise<LibraryGroup | null> {
    const group: LibraryGroup = { id: "brain", kind: "brain", title: "Project brain", threadId: null, files: [], hidden: 0, moreExact: true };
    for (const folder of BRAIN_FOLDERS) {
      const real = await usableRoot(join(this.rt.brainPath(projectId), folder)).catch(() => null);
      if (!real) continue;
      const walked = await walkLibraryRoot(real);
      for (const file of walked.files) group.files.push({ ...file, name: basename(file.path), absolutePath: join(real, file.path), threadId: null, threadTitle: null, role: "brain", folder });
      group.hidden += walked.hidden; group.moreExact &&= walked.exact;
    }
    group.files.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path));
    return group.files.length || group.hidden ? group : null;
  }

  /** Serves a preview only for a path in a fresh listing of its root; every other request is refused without a read. */
  async file(projectId: string, source: LibrarySource, path: string): Promise<LibraryPreview> {
    if (!this.rt.isEnabled(projectId)) throw refuseOff();
    const root = await this.sourceRoot(projectId, source);
    const real = root && await usableRoot(root);
    if (!real) throw new RpcRefusal("not_found", "This file is no longer available.");
    const listed = (await walkLibraryRoot(real)).files.some(f => f.path === path);
    if (!listed) throw new RpcRefusal("not_found", "This file is not in the Library.");
    const full = join(real, ...path.split("/"));
    if (await realpath(full) !== full || !full.startsWith(real + sep)) throw new RpcRefusal("not_found", "This file is not in the Library.");
    const type = extension(basename(path));
    const text = TEXT_TYPES.has(type); const mime = IMAGE_TYPES[type];
    // O_NONBLOCK keeps a file swapped for a FIFO from hanging the call; the descriptor must still be the file at `full` once it is open.
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      const now = await lstat(full);
      if (!stat.isFile() || now.ino !== stat.ino || now.dev !== stat.dev || await realpath(full) !== full) throw new RpcRefusal("not_found", "This file is not in the Library.");
      if (!text && !mime) return { kind: "none", reason: "unsupported", size: stat.size };
      const cap = text ? LIBRARY_TEXT_MAX : LIBRARY_IMAGE_MAX;
      if (stat.size > cap) return { kind: "none", reason: "too-large", size: stat.size };
      const buffer = Buffer.alloc(Math.min(stat.size, cap) + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > cap) return { kind: "none", reason: "too-large", size: bytesRead };
      const bytes = buffer.subarray(0, bytesRead);
      if (!text) return { kind: "image", mime: mime!, dataUrl: `data:${mime};base64,${bytes.toString("base64")}`, size: bytesRead };
      try { return { kind: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), size: bytesRead }; }
      catch { return { kind: "none", reason: "unsupported", size: bytesRead }; }
    } finally { await handle.close(); }
  }

  private async sourceRoot(projectId: string, source: LibrarySource): Promise<string | null> {
    if ("folder" in source) return BRAIN_FOLDERS.includes(source.folder) ? join(this.rt.brainPath(projectId), source.folder) : null;
    if (!this.rt.threadFilesSupported()) throw new RpcRefusal("not_found", "Thread files are unavailable on this bb version.");
    if (!(await this.rt.threads(projectId)).some(t => t.id === source.threadId)) throw new RpcRefusal("not_found", "This thread is not in the project.");
    const root = await this.rt.storageRoot(source.threadId);
    return root && basename(root) === source.threadId ? root : null;
  }
}
