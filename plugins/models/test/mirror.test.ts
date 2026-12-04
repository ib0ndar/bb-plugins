// Mirror reader (task 1.3, design D3): strict parse, `source-unreadable` with file, field and reason, change detection.
import { chmod, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Mirror } from "../src/mirror";
import { fileText, scenarioFiles, tree, writeFiles } from "./fixtures";

const aged = () => writeFiles(scenarioFiles("aged"));

describe("change detection", () => {
  it("hashes a file again only when its stamp changes, and the digest follows content", async () => {
    const dir = await aged(),
      mirror = new Mirror(dir);
    const first = await mirror.read(),
      hashed = mirror.hashes;
    expect(hashed).toBeGreaterThan(0);
    const second = await mirror.read();
    expect(mirror.hashes).toBe(hashed); // nothing changed: no file is read or hashed again
    expect(second.digest).toBe(first.digest);

    // Same content, new mtime: hashed again, digest unchanged.
    const layer = join(dir, "projects/proj_plain/profile-layer.json");
    await writeFile(
      layer,
      fileText({ version: 1, hidden: [], forks: {}, local: [] }),
    );
    const created = await mirror.read();
    const touchedAt = new Date(Date.now() + 5_000);
    await utimes(layer, touchedAt, touchedAt);
    const before = mirror.hashes;
    const touched = await mirror.read();
    expect(mirror.hashes).toBe(before + 1);
    expect(touched.digest).toBe(created.digest);

    // A content change of the same size is seen through the stamp and changes the digest.
    const text = await readFile(layer, "utf8");
    await writeFile(layer, text.replace('"version": 1', '"version": 2'));
    const changed = await mirror.read();
    expect(changed.digest).not.toBe(touched.digest);
    expect(changed.catalog("proj_plain").sourceError).toMatchObject({
      file: "projects/proj_plain/profile-layer.json",
      field: "version",
    });
  });

  it("never writes, creates or renames a source file", async () => {
    const dir = await aged(),
      before = await tree(dir);
    const sources = await new Mirror(dir).read();
    for (const id of [undefined, ...sources.projects]) sources.catalog(id);
    expect(await tree(dir)).toEqual(before);
  });
});

describe("source-unreadable", () => {
  it("names the file, the field path and the reason", async () => {
    const dir = await aged();
    await writeFile(
      join(dir, "projects/proj_plain/profile-layer.json"),
      "{ nope",
    );
    const sources = await new Mirror(dir).read();
    expect(sources.catalog("proj_plain").sourceError).toEqual({
      code: "source-unreadable",
      file: "projects/proj_plain/profile-layer.json",
      field: "$",
      reason: "Invalid JSON",
    });
    expect(sources.catalog("proj_badlayer").sourceError).toMatchObject({
      file: "projects/proj_badlayer/profile-layer.json",
      field: "forks.builder.profile.effort",
    });
    expect(sources.catalog("proj_toomany").sourceError).toMatchObject({
      field: "profiles",
    });
    // Other projects are unaffected.
    expect(sources.catalog("proj_forks10").sourceError).toBeUndefined();
  });

  it("a broken global file or a pending marker affects every scope", async () => {
    const broken = await writeFiles(scenarioFiles("global-unreadable"));
    const a = await new Mirror(broken).read();
    for (const id of [undefined, ...a.projects])
      expect(a.catalog(id).sourceError).toMatchObject({
        file: "profiles.json",
        field: "profiles[2].effort",
      });
    const pending = await writeFiles(scenarioFiles("seed-pending"));
    const b = await new Mirror(pending).read();
    for (const id of [undefined, ...b.projects])
      expect(b.catalog(id).sourceError).toEqual({
        code: "source-unreadable",
        file: "profile-seed-pending.json",
        field: "$",
        reason: "A profile seed is pending recovery",
      });
  });

  it("a file it may not read is unreadable, not absent", async () => {
    const dir = await aged(),
      file = join(dir, "projects/proj_plain/profile-layer.json");
    await writeFile(
      file,
      fileText({ version: 1, hidden: [], forks: {}, local: [] }),
    );
    await chmod(file, 0o000);
    try {
      const sources = await new Mirror(dir).read();
      expect(sources.catalog("proj_plain").sourceError).toMatchObject({
        field: "$",
        reason: "Cannot read file",
      });
    } finally {
      await chmod(file, 0o644);
    }
  });

  it("an active legacy per-project file is reported, not mirrored", async () => {
    const dir = await aged();
    await mkdir(join(dir, "projects/proj_legacyonly"), { recursive: true });
    await writeFile(join(dir, "projects/proj_legacyonly/profiles.json"), "{}");
    const sources = await new Mirror(dir).read();
    expect(sources.catalog("proj_legacyonly").sourceError).toMatchObject({
      file: "projects/proj_legacyonly/profiles.json",
      reason: expect.stringContaining("not mirrored"),
    });
    // With a layer the legacy file is inactive: a warning only.
    expect(
      sources.catalog("proj_legacyorder").warnings.map((w) => w.code),
    ).toContain("legacy-inactive");
  });
});

describe("scopes", () => {
  it("lists only project directories with a WProjects id and computes the global scope from the global file", async () => {
    const dir = await aged();
    await mkdir(join(dir, "projects/not-a-project"), { recursive: true });
    const sources = await new Mirror(dir).read();
    expect(sources.projects).toEqual([
      "proj_badlayer",
      "proj_defaultexplicit",
      "proj_forks10",
      "proj_legacyorder",
      "proj_plain",
      "proj_toomany",
    ]);
    const global = sources.catalog();
    expect(global.implicit).toBe(false);
    expect(global.default).toBe("builder");
    expect(global.cards).toHaveLength(18);
    expect(
      Object.values(global.states).every(
        (s) => s.source === "synced" && !s.globalChanged,
      ),
    ).toBe(true);
  });

  it("no files at all: every scope is implicit", async () => {
    const dir = await writeFiles({ "projects/proj_x/project.json": {} });
    const sources = await new Mirror(dir).read();
    expect(sources.catalog().implicit).toBe(true);
    expect(sources.catalog("proj_x").implicit).toBe(true);
  });

  it("a project layer forks, hides, adds local cards and marks stale forks", async () => {
    const sources = await new Mirror(await aged()).read();
    const c = sources.catalog("proj_forks10");
    expect(c.hidden).toEqual(["ghost", "old-gemini", "terra"]);
    expect(c.states.builder).toEqual({
      source: "forked",
      globalChanged: false,
    });
    expect(c.states.lead).toEqual({ source: "forked", globalChanged: true });
    expect(c.states.retired).toEqual({ source: "forked", globalChanged: true }); // a fork whose global row is gone
    expect(c.states["local-order"]).toEqual({
      source: "local",
      globalChanged: false,
    });
    expect(c.cards.find((r) => r.id === "astra")!.model).toBe("gpt-6-astra");
    const legacy = sources.catalog("proj_legacyorder");
    expect(legacy.cards.slice(0, 3).map((r) => r.id)).toEqual([
      "chain",
      "lead",
      "local-a",
    ]);
    expect(legacy.conflicts).toEqual(["reviewer"]);
    expect(legacy.warnings.map((w) => w.code)).toEqual([
      "legacy-inactive",
      "local-conflict",
    ]);
  });
});
