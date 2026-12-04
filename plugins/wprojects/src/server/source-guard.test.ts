import { describe, expect, it } from "vitest";
import { sourceGuardRuleMatcher } from "./source-guard";

/** Every rule a guarded plugin version wrote for the checkout `/home/u/wt/proj` (bdfb3ee9, 7548d099, cd5b910d). */
const WRITTEN = ["Read(//home/u/wt/proj/docs/**)", "Read(//home/u/wt/proj/plugins/**)", "Read(//home/u/wt/proj/open_spec-2.x/**)", "Read(//home/u/wt/proj/**)",
  "Bash(git diff:*)", "Bash(git show:*)", "Bash(npm:*)", "Bash(npx:*)", "Bash(vitest:*)", "Bash(tsc:*)", "Bash(node:*)", "Bash(python:*)", "Bash(git log:*)",
  "Bash(grep:*)", "Bash(rg:*)", "Bash(find:*)", "Bash(cat:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(sed:*)", "Edit(.claude/**)"];

describe("sourceGuardRuleMatcher", () => {
  it("recognises every rule the former guard wrote, with or without a trailing slash on the environment path", () => {
    for (const path of ["/home/u/wt/proj", "/home/u/wt/proj/"]) { const ours = sourceGuardRuleMatcher(path); for (const rule of WRITTEN) expect(ours(rule)).toBe(true); }
  });
  it("keeps the owner's entries and rules of other checkouts", () => {
    const ours = sourceGuardRuleMatcher("/home/u/wt/proj");
    for (const rule of ["Read(.env)", "Read(//home/u/wt/proj/docs/x.md)", "Read(//home/u/wt/proj/a/b/**)", "Read(//home/u/wt/proj/.git/**)", "Read(//home/u/wt/other/docs/**)",
      "Read(//home/u/wt/projX/docs/**)", "Read(/home/u/wt/proj/docs/**)", "Bash(git status:*)", "Bash(npm test:*)", "Bash(python3:*)", "Edit(.claude/settings.json)", "Edit(**)"]) expect(ours(rule)).toBe(false);
  });
  it("matches no Read rule for a path that is not absolute", () => {
    for (const path of ["relative/path", "//already"]) { const ours = sourceGuardRuleMatcher(path); expect(ours("Read(//relative/path/docs/**)")).toBe(false); expect(ours("Read(///already/docs/**)")).toBe(false); expect(ours("Bash(npm:*)")).toBe(true); }
  });
});
