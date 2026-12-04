import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { dropDenyRules, mergeAutoMemoryDirectory, type SettingsFile } from "./memory-redirect";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function fake(initial: string | null, opts: { conflictOnce?: string; readThrows?: boolean; writeThrows?: boolean } = {}) {
  const state = { text: initial, writes: [] as { text: string; expected: string | null }[], conflict: opts.conflictOnce };
  const file: SettingsFile = {
    async read() { if (opts.readThrows) throw new Error("host down"); return state.text; },
    async write(text, expected) {
      if (opts.writeThrows) throw new Error("denied");
      state.writes.push({ text, expected });
      if (state.conflict !== undefined) { state.text = state.conflict; state.conflict = undefined; return false; }
      if ((state.text === null ? null : sha(state.text)) !== expected) return false;
      state.text = text; return true;
    },
  };
  return { state, file };
}

describe("mergeAutoMemoryDirectory", () => {
  it("creates the file when missing, with no hash guard", async () => {
    const { state, file } = fake(null);
    expect(await mergeAutoMemoryDirectory(file, "/brain/memory")).toBe("written");
    expect(JSON.parse(state.text!)).toEqual({ autoMemoryDirectory: "/brain/memory" }); expect(state.writes[0]!.expected).toBeNull();
  });
  it("keeps other keys and guards the write with the hash it read", async () => {
    const original = '{"env":{"A":"1"},"permissions":{"allow":["x"]}}';
    const { state, file } = fake(original);
    expect(await mergeAutoMemoryDirectory(file, "/d")).toBe("written");
    expect(JSON.parse(state.text!)).toEqual({ env: { A: "1" }, permissions: { allow: ["x"] }, autoMemoryDirectory: "/d" });
    expect(state.writes[0]!.expected).toBe(sha(original));
  });
  it("is a no-op when already set to the directory", async () => {
    const { state, file } = fake('{"autoMemoryDirectory":"/d"}');
    expect(await mergeAutoMemoryDirectory(file, "/d")).toBe("unchanged"); expect(state.writes).toEqual([]);
  });
  it("never replaces a different directory (another thread in a shared environment, or the owner's own)", async () => {
    const raw = '{"autoMemoryDirectory":"/old"}';
    const { state, file } = fake(raw);
    expect(await mergeAutoMemoryDirectory(file, "/new")).toBe("unavailable"); expect(state.writes).toEqual([]); expect(state.text).toBe(raw);
  });
  it("rereads once after a conflict and keeps the other writer's keys", async () => {
    const { state, file } = fake("{}", { conflictOnce: '{"other":true}' });
    expect(await mergeAutoMemoryDirectory(file, "/d")).toBe("written");
    expect(JSON.parse(state.text!)).toEqual({ other: true, autoMemoryDirectory: "/d" }); expect(state.writes).toHaveLength(2);
  });
  it("gives up after a second conflict", async () => {
    const f = fake("{}"); let n = 0;
    const file: SettingsFile = { read: async () => `{"n":${n++}}`, write: async () => false };
    expect(await mergeAutoMemoryDirectory(file, "/d")).toBe("unavailable"); expect(f.state.writes).toEqual([]);
  });
  it.each(["not json", "[1]", "null", "5"])("leaves a file that is not a JSON object alone: %s", async raw => {
    const { state, file } = fake(raw);
    expect(await mergeAutoMemoryDirectory(file, "/d")).toBe("unavailable"); expect(state.writes).toEqual([]); expect(state.text).toBe(raw);
  });
  it("reports unavailable when the host cannot read or write", async () => {
    expect(await mergeAutoMemoryDirectory(fake(null, { readThrows: true }).file, "/d")).toBe("unavailable");
    expect(await mergeAutoMemoryDirectory(fake(null, { writeThrows: true }).file, "/d")).toBe("unavailable");
  });
});

describe("dropDenyRules", () => {
  const ours = (rule: string) => rule.startsWith("G");
  it("drops only the matching rules; other keys, allow rules and the owner's deny entries keep their order; the write is guarded", async () => {
    const original = '{"env":{"A":"1"},"permissions":{"allow":["x"],"deny":["Read(.env)","G1","B","G2"],"ask":["y"]},"autoMemoryDirectory":"/m"}';
    const { state, file } = fake(original);
    expect(await dropDenyRules(file, ours)).toBe("written");
    expect(state.text).toBe(JSON.stringify({ env: { A: "1" }, permissions: { allow: ["x"], deny: ["Read(.env)", "B"], ask: ["y"] }, autoMemoryDirectory: "/m" }, null, 2) + "\n");
    expect(state.writes[0]!.expected).toBe(sha(original));
  });
  it("removes an emptied deny and an emptied permissions", async () => {
    const a = fake('{"autoMemoryDirectory":"/m","permissions":{"deny":["G1","G2"]}}');
    expect(await dropDenyRules(a.file, ours)).toBe("written"); expect(JSON.parse(a.state.text!)).toEqual({ autoMemoryDirectory: "/m" });
    const b = fake('{"permissions":{"allow":["x"],"deny":["G1"]}}');
    expect(await dropDenyRules(b.file, ours)).toBe("written"); expect(JSON.parse(b.state.text!)).toEqual({ permissions: { allow: ["x"] } });
  });
  it.each([null, "{}", '{"permissions":{"deny":["A"]}}', '{"permissions":[]}', '{"permissions":{"deny":"G1"}}', '{"permissions":null}'])("is a no-op without matching rules or with another shape: %s", async raw => {
    const { state, file } = fake(raw);
    expect(await dropDenyRules(file, ours)).toBe("unchanged"); expect(state.writes).toEqual([]); expect(state.text).toBe(raw);
  });
  it.each(["not json", "[1]"])("leaves a file that is not a JSON object alone: %s", async raw => {
    const { state, file } = fake(raw);
    expect(await dropDenyRules(file, ours)).toBe("unavailable"); expect(state.writes).toEqual([]); expect(state.text).toBe(raw);
  });
  it("rereads once after a conflict, gives up after a second and reports unavailable on host errors", async () => {
    const { state, file } = fake('{"permissions":{"deny":["G1"]}}', { conflictOnce: '{"other":true,"permissions":{"deny":["G1","B"]}}' });
    expect(await dropDenyRules(file, ours)).toBe("written");
    expect(JSON.parse(state.text!)).toEqual({ other: true, permissions: { deny: ["B"] } }); expect(state.writes).toHaveLength(2);
    expect(await dropDenyRules({ read: async () => '{"permissions":{"deny":["G1"]}}', write: async () => false }, ours)).toBe("unavailable");
    expect(await dropDenyRules(fake(null, { readThrows: true }).file, ours)).toBe("unavailable");
    expect(await dropDenyRules(fake('{"permissions":{"deny":["G1"]}}', { writeThrows: true }).file, ours)).toBe("unavailable");
  });
});
