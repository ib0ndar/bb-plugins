import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INBOX_MAX_PER_THREAD, InboxFull, REMEMBER_MAX_CHARS, checkRemember, countInbox, listInbox, writeProposal } from "./memory-inbox";

let brain: string;
beforeEach(async () => { brain = await mkdtemp(join(tmpdir(), "wp-inbox-")); });
afterEach(async () => { await rm(brain, { recursive: true, force: true }); });

describe("checkRemember", () => {
  it("accepts plain text and trims it", () => { expect(checkRemember("  Use the release script.  ")).toEqual({ ok: true, text: "Use the release script." }); });
  it.each([undefined, "", "   ", 5])("refuses empty or non-string %p", raw => { expect(checkRemember(raw).ok).toBe(false); });
  it("refuses text over the limit", () => { expect(checkRemember("a".repeat(REMEMBER_MAX_CHARS + 1)).ok).toBe(false); expect(checkRemember("a".repeat(REMEMBER_MAX_CHARS)).ok).toBe(true); });
  it.each([
    "-----BEGIN OPENSSH " + "PRIVATE KEY-----\nabc",
    "token sk-abcdefghijklmnopqrstuv",
    "ghp_abcdefghijklmnopqrstuvwx",
    "github_pat_abcdefghijklmnopqrstuvwx",
    "xoxb-1234567890-abcdef",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc",
    "sk" + "_live_" + "abcdefghijklmnopqrstuvwx",
    "AI" + "za" + "SyA-abcdefghijklmnopqrstuvwxyz012345",
    "AKIA" + "ABCDEFGHIJKLMNOP", // assembled so secret scanners do not flag the fixture
    "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4",
  ])("refuses a credential shape without echoing it: %s", raw => {
    const check = checkRemember(raw);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.message).not.toContain(raw.slice(0, 12));
  });
});

describe("writeProposal / listInbox", () => {
  it("writes one file per proposal with from/at front matter and lists newest first", async () => {
    const a = await writeProposal(brain, "thr_a", "First lesson", new Date("2026-11-05T10:00:00Z"));
    const b = await writeProposal(brain, "thr_b", "Second lesson\nmore detail", new Date("2026-11-05T11:00:00Z"));
    expect(a).toBe("20261105T100000.000Z.md");
    expect(await readFile(join(brain, "memory/inbox/thr_a", a), "utf8")).toBe("---\nfrom: thr_a\nat: 2026-11-05T10:00:00.000Z\n---\nFirst lesson\n");
    const { entries, total } = await listInbox(brain);
    expect(total).toBe(2);
    expect(entries.map(e => [e.threadId, e.file, e.text])).toEqual([["thr_b", b, "Second lesson\nmore detail"], ["thr_a", a, "First lesson"]]);
    expect(entries[0]!.at).toBe(Date.parse("2026-11-05T11:00:00Z"));
    expect(await countInbox(brain)).toBe(2);
  });
  it("never overwrites: two proposals in the same millisecond get distinct files", async () => {
    const at = new Date("2026-11-05T10:00:00Z");
    const names = [await writeProposal(brain, "thr_a", "one", at), await writeProposal(brain, "thr_a", "two", at)];
    expect(new Set(names).size).toBe(2);
    expect((await listInbox(brain)).entries.map(e => e.text).sort()).toEqual(["one", "two"]);
  });
  it("refuses a proposal once the thread folder holds the cap, but not another thread's", async () => {
    for (let n = 0; n < INBOX_MAX_PER_THREAD; n++) await writeProposal(brain, "thr_a", `m${n}`, new Date(Date.UTC(2026, 10, 5, 10, 0, n)));
    await expect(writeProposal(brain, "thr_a", "one too many", new Date())).rejects.toBeInstanceOf(InboxFull);
    await expect(writeProposal(brain, "thr_b", "fine", new Date())).resolves.toMatch(/\.md$/);
  });
  it("is empty when there is no inbox", async () => { expect(await listInbox(brain)).toEqual({ entries: [], total: 0 }); expect(await countInbox(brain)).toBe(0); });
  it("rejects a thread id that is not a plain name", async () => {
    for (const id of ["", "../x", "a/b", "a".repeat(65)]) await expect(writeProposal(brain, id, "x", new Date())).rejects.toThrow("Invalid thread id");
  });
  it("counts topic files Claude auto memory wrote into a thread folder but not its MEMORY.md index", async () => {
    const dir = join(brain, "memory/inbox/thr_c"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "MEMORY.md"), "- [x](x.md)\n"); await writeFile(join(dir, "x.md"), "---\nname: x\n---\nA note body\n"); await writeFile(join(dir, "notes.txt"), "ignored");
    const { entries, total } = await listInbox(brain);
    expect(total).toBe(1); expect(entries[0]).toMatchObject({ threadId: "thr_c", file: "x.md", text: "A note body" });
  });
  it("skips non-folder entries and folders with odd names", async () => {
    await mkdir(join(brain, "memory/inbox/bad name"), { recursive: true }); await writeFile(join(brain, "memory/inbox/bad name/a.md"), "x");
    await writeFile(join(brain, "memory/inbox/stray.md"), "x");
    expect(await countInbox(brain)).toBe(0);
  });
  it("refuses a symlinked inbox or thread folder", async () => {
    const outside = await mkdtemp(join(tmpdir(), "wp-outside-"));
    try {
      await mkdir(join(brain, "memory"), { recursive: true }); await symlink(outside, join(brain, "memory/inbox"));
      await expect(writeProposal(brain, "thr_a", "x", new Date())).rejects.toThrow();
      expect(await readdir(outside)).toEqual([]);
      await rm(join(brain, "memory/inbox")); await mkdir(join(brain, "memory/inbox"));
      await symlink(outside, join(brain, "memory/inbox/thr_a"));
      await expect(writeProposal(brain, "thr_a", "x", new Date())).rejects.toThrow();
      expect(await readdir(outside)).toEqual([]);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });
  it("lists at most 200 entries but reports the real total, and caps what it reads of one file", async () => {
    const dir = join(brain, "memory/inbox/thr_d"); await mkdir(dir, { recursive: true });
    for (let i = 0; i < 205; i++) await writeFile(join(dir, `n${i}.md`), `note ${i}`);
    await writeFile(join(dir, "big.md"), "x".repeat(50_000));
    const { entries, total } = await listInbox(brain);
    expect(total).toBe(206); expect(entries).toHaveLength(200);
    expect(entries.every(e => e.text.length <= 20_000)).toBe(true);
  });
});
