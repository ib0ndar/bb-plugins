import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Library, LIBRARY_IMAGE_MAX, LIBRARY_MAX_FILES, LIBRARY_TEXT_MAX, LIBRARY_WALK_CEILING, libraryDenied, type LibraryRuntime } from "./library";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function fixture(options: { supported?: boolean; failLocation?: boolean; enabled?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "wp-lib-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const storage = join(dir, "thread-storage"); const brain = join(dir, "brain");
  await mkdir(storage); await mkdir(brain);
  const threads = [
    { id: "coord", parentThreadId: null, title: "Acme" },
    { id: "dirA", parentThreadId: "coord", title: "Stage 8" },
    { id: "helperA", parentThreadId: "dirA", title: "Reviewer" },
    { id: "dirB", parentThreadId: "coord", title: "Rotation" },
    { id: "nostorage", parentThreadId: "coord", title: "Nothing here" },
  ];
  const write = async (thread: string, path: string, text: string | Buffer, at = Date.now()) => {
    const full = join(storage, thread, path); await mkdir(join(full, ".."), { recursive: true }); await writeFile(full, text); await utimes(full, at / 1000, at / 1000); return full;
  };
  const rt: LibraryRuntime = {
    isEnabled: () => options.enabled ?? true, brainPath: () => brain, coordinatorId: async () => "coord",
    threads: async () => threads, threadFilesSupported: () => options.supported ?? true,
    storageRoot: async id => { if (options.failLocation) throw new Error("boom"); return join(storage, id); },
  };
  return { dir, storage, brain, write, library: new Library(rt), rt };
}

describe("Library listing", () => {
  it("groups by direction with helpers under it, newest first, brain last", async () => {
    const f = await fixture(); const now = Date.now();
    await f.write("dirA", "screens.md", "# s", now - 5000);
    await f.write("helperA", "review.md", "# r", now - 1000);
    await f.write("dirB", "handoff.md", "# h", now - 9000);
    await f.write("coord", "notes.txt", "n", now - 20000);
    await mkdir(join(f.brain, "briefs")); await writeFile(join(f.brain, "briefs", "stage8.md"), "b");
    const view = await f.library.list("proj_test");
    expect(view.threadFiles).toBe("available");
    expect(view.groups.map(g => [g.kind, g.title])).toEqual([["direction", "Stage 8"], ["direction", "Rotation"], ["chat", "Project chat"], ["brain", "Project brain"]]);
    const stage = view.groups[0]!;
    expect(stage.files.map(file => [file.name, file.threadTitle, file.role])).toEqual([["review.md", "Reviewer", "helper"], ["screens.md", "Stage 8", "direction"]]);
    expect(view.groups[3]!.files[0]).toMatchObject({ name: "stage8.md", folder: "briefs", threadId: null, role: "brain" });
    expect(stage.files[0]!.absolutePath).toBe(join(f.storage, "helperA", "review.md"));
  });
  it("caps one thread at 200 files, keeps the newest and says more exist", async () => {
    const f = await fixture(); const now = Date.now();
    for (let i = 0; i < 350; i++) await f.write("dirA", `f${String(i).padStart(3, "0")}.txt`, "x", now - i * 1000);
    const group = (await f.library.list("proj_test")).groups[0]!;
    expect(group.files).toHaveLength(LIBRARY_MAX_FILES);
    expect(group.hidden).toBe(150); expect(group.moreExact).toBe(true);
    expect(group.files[0]!.name).toBe("f000.txt");
    expect(group.files.at(-1)!.name).toBe("f199.txt");
  });
  it("goes three levels deep and no deeper", async () => {
    const f = await fixture();
    await f.write("dirA", "a.md", "1"); await f.write("dirA", "x/b.md", "2"); await f.write("dirA", "x/y/c.md", "3"); await f.write("dirA", "x/y/z/d.md", "4");
    expect((await f.library.list("proj_test")).groups[0]!.files.map(file => file.path).sort()).toEqual(["a.md", "x/b.md", "x/y/c.md"]);
  });
  it("skips dotfiles, env files, key-like files and symlinks without following them", async () => {
    const f = await fixture();
    await f.write("dirA", "ok.md", "fine"); await f.write("dirA", ".env", "SECRET=1"); await f.write("dirA", ".env.local", "S=2");
    await f.write("dirA", "deploy.pem", "pem"); await f.write("dirA", "server.key", "key"); await f.write("dirA", "id_ed25519", "k"); await f.write("dirA", ".claude/notes.md", "hidden dir");
    const outside = join(f.dir, "outside.md"); await writeFile(outside, "outside");
    await symlink(outside, join(f.storage, "dirA", "link.md")); await mkdir(join(f.dir, "outdir")); await writeFile(join(f.dir, "outdir", "deep.md"), "d");
    await symlink(join(f.dir, "outdir"), join(f.storage, "dirA", "linkdir"));
    expect((await f.library.list("proj_test")).groups[0]!.files.map(file => file.path)).toEqual(["ok.md"]);
    for (const name of [".env", ".env.production", "a.pem", "A.KEY", "id_rsa", "ID_RSA", "Id_ed25519", ".hidden"]) expect(libraryDenied(name)).toBe(true);
    for (const name of ["identity.md", "keyboard.md", "pem.md"]) expect(libraryDenied(name)).toBe(false);
  });
  it("refuses a storage root that is a symlink or whose name is not the thread id", async () => {
    const f = await fixture();
    await mkdir(join(f.dir, "elsewhere")); await writeFile(join(f.dir, "elsewhere", "x.md"), "x");
    await symlink(join(f.dir, "elsewhere"), join(f.storage, "dirA"));
    expect((await f.library.list("proj_test")).groups).toEqual([]);
    f.rt.storageRoot = async () => join(f.dir, "elsewhere");
    expect((await f.library.list("proj_test")).groups).toEqual([]);
  });
  it("shows brain groups only with the unavailable flag when bb cannot locate thread storage", async () => {
    const f = await fixture({ supported: false });
    await f.write("dirA", "screens.md", "x");
    await mkdir(join(f.brain, "handoff")); await writeFile(join(f.brain, "handoff", "h.md"), "h");
    const view = await f.library.list("proj_test");
    expect(view.threadFiles).toBe("unavailable");
    expect(view.groups.map(g => g.kind)).toEqual(["brain"]);
  });
  it("reports unavailable when every location call fails", async () => {
    const f = await fixture({ failLocation: true });
    expect((await f.library.list("proj_test")).threadFiles).toBe("unavailable");
  });
  it("lists nothing (not an error) for threads with no storage directory", async () => {
    const f = await fixture();
    expect(await f.library.list("proj_test")).toEqual({ threadFiles: "available", groups: [] });
  });
  it("refuses a project that is off", async () => {
    const f = await fixture({ enabled: false });
    await expect(f.library.list("proj_test")).rejects.toThrow("off");
    await expect(f.library.file("proj_test", { threadId: "dirA" }, "a.md")).rejects.toThrow("off");
  });
});

describe("Library preview", () => {
  it("previews text, image and svg; lists other files without a preview", async () => {
    const f = await fixture();
    await f.write("dirA", "r.md", "# hello"); await f.write("dirA", "data.json", "{}");
    await f.write("dirA", "p.png", Buffer.from([137, 80, 78, 71])); await f.write("dirA", "i.svg", "<svg><script>alert(1)</script></svg>"); await f.write("dirA", "a.zip", "PK");
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "r.md")).toEqual({ kind: "text", text: "# hello", size: 7 });
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "data.json")).toMatchObject({ kind: "text" });
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "p.png")).toMatchObject({ kind: "image", mime: "image/png", dataUrl: "data:image/png;base64,iVBORw==" });
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "i.svg")).toMatchObject({ kind: "image", mime: "image/svg+xml" });
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "a.zip")).toEqual({ kind: "none", reason: "unsupported", size: 2 });
  });
  it("says a 3 MB log is too large and does not return its text", async () => {
    const f = await fixture();
    await f.write("dirA", "gates.log", "x".repeat(3_000_000)); await f.write("dirA", "edge.txt", "y".repeat(LIBRARY_TEXT_MAX));
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "gates.log")).toEqual({ kind: "none", reason: "too-large", size: 3_000_000 });
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "edge.txt")).toMatchObject({ kind: "text", size: LIBRARY_TEXT_MAX });
  });
  it("treats invalid utf-8 in a text file as unsupported", async () => {
    const f = await fixture(); await f.write("dirA", "bad.txt", Buffer.from([0xff, 0xfe, 0x00]));
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "bad.txt")).toMatchObject({ kind: "none", reason: "unsupported" });
  });
  it("refuses denied, escaping, symlinked and unlisted paths without reading", async () => {
    const f = await fixture();
    await f.write("dirA", "ok.md", "ok"); await f.write("dirA", ".env", "SECRET"); await f.write("dirA", "deploy.pem", "pem");
    await writeFile(join(f.dir, "outside.md"), "outside"); await symlink(join(f.dir, "outside.md"), join(f.storage, "dirA", "link.md"));
    for (const path of [".env", "deploy.pem", "../outside.md", "../../outside.md", "link.md", "/etc/passwd", "missing.md", "ok.md/../.env"])
      await expect(f.library.file("proj_test", { threadId: "dirA" }, path)).rejects.toThrow();
    await expect(f.library.file("proj_test", { threadId: "stranger" }, "ok.md")).rejects.toThrow("not in the project");
    await expect(f.library.file("proj_test", { folder: "memory" as never }, "x.md")).rejects.toThrow();
  });
  it("previews a brain file and refuses a file outside the two brain folders", async () => {
    const f = await fixture();
    await mkdir(join(f.brain, "briefs")); await writeFile(join(f.brain, "briefs", "b.md"), "brief"); await writeFile(join(f.brain, "goal.md"), "goal");
    expect(await f.library.file("proj_test", { folder: "briefs" }, "b.md")).toMatchObject({ kind: "text", text: "brief" });
    await expect(f.library.file("proj_test", { folder: "briefs" }, "../goal.md")).rejects.toThrow();
  });
});

describe("Library edge cases", () => {
  it("lists the other threads when one thread's storage cannot be located, and is unavailable only when every call fails", async () => {
    const f = await fixture(); await f.write("dirA", "a.md", "a"); await f.write("dirB", "b.md", "b");
    const partial = new Library({ ...f.rt, storageRoot: async id => { if (id === "dirA") throw new Error("boom"); return join(f.storage, id); } });
    const view = await partial.list("proj_test");
    expect(view.threadFiles).toBe("available"); expect(view.groups.map(g => g.title)).toEqual(["Rotation"]);
  });
  it("refuses a thread preview when thread files are unsupported", async () => {
    const f = await fixture({ supported: false }); await f.write("dirA", "a.md", "a");
    await expect(f.library.file("proj_test", { threadId: "dirA" }, "a.md")).rejects.toThrow("unavailable");
  });
  it("refuses a path that goes through a symlinked directory", async () => {
    const f = await fixture(); await f.write("dirA", "ok.md", "ok");
    await mkdir(join(f.dir, "elsewhere")); await writeFile(join(f.dir, "elsewhere", "a.md"), "outside"); await symlink(join(f.dir, "elsewhere"), join(f.storage, "dirA", "sub"));
    expect((await f.library.list("proj_test")).groups[0]!.files.map(file => file.path)).toEqual(["ok.md"]);
    await expect(f.library.file("proj_test", { threadId: "dirA" }, "sub/a.md")).rejects.toThrow();
  });
  it("works without a coordinator and nests helpers of helpers under their direction", async () => {
    const f = await fixture(); await f.write("helperA", "r.md", "r");
    await f.write("deep", "d.md", "d");
    const library = new Library({ ...f.rt, coordinatorId: async () => null, threads: async () => [...(await f.rt.threads("p")), { id: "deep", parentThreadId: "helperA", title: "Deep helper" }] });
    const groups = (await library.list("proj_test")).groups;
    expect(groups.map(g => g.kind)).toEqual(["direction"]);
    expect(groups[0]!.files.map(file => [file.name, file.role]).sort()).toEqual([["d.md", "helper"], ["r.md", "helper"]]);
  });
  it("lists the chat after the directions even when its files are newer", async () => {
    const f = await fixture(); const now = Date.now();
    await f.write("dirA", "a.md", "a", now - 9000); await f.write("coord", "c.md", "c", now - 1000);
    expect((await f.library.list("proj_test")).groups.map(g => g.kind)).toEqual(["direction", "chat"]);
  });
  it("stops walking a huge root at the ceiling and says the count is not exact", async () => {
    const f = await fixture(); const root = join(f.storage, "dirA"); await mkdir(root);
    for (let start = 0; start < LIBRARY_WALK_CEILING + 1; start += 500) await Promise.all(Array.from({ length: 500 }, (_, i) => writeFile(join(root, `f${start + i}.txt`), "x")));
    const group = (await f.library.list("proj_test")).groups[0]!;
    expect(group.files).toHaveLength(LIBRARY_MAX_FILES); expect(group.moreExact).toBe(false);
  }, 60_000);
  it("says an image over 10 MB is too large", async () => {
    const f = await fixture(); await f.write("dirA", "big.png", Buffer.alloc(LIBRARY_IMAGE_MAX + 1));
    expect(await f.library.file("proj_test", { threadId: "dirA" }, "big.png")).toEqual({ kind: "none", reason: "too-large", size: LIBRARY_IMAGE_MAX + 1 });
  });
});
