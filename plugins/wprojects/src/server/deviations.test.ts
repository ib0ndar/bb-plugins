import { describe, expect, it } from "vitest";
import { deviationEntries, deviationRecorded, deviationsHash, deviationsSection } from "./deviations";

const text = "# Project\n\n## Deviations from the general workflow\n- `ui-no-review`: UI, style, copy\n* `docs-only`: documents\n- not an entry\n\n## Owner\nx\n";

describe("deviations section", () => {
  it("takes the section up to the next level-2 heading, or to the end", () => {
    expect(deviationsSection(text)).toBe("## Deviations from the general workflow\n- `ui-no-review`: UI, style, copy\n* `docs-only`: documents\n- not an entry");
    expect(deviationsSection("## Deviations\n- `a`: b")).toBe("## Deviations\n- `a`: b");
    expect(deviationsSection("# Project\n## Owner\nx")).toBeNull();
    expect(deviationsSection("## Deviationsx\n- `a`")).toBeNull();
    expect(deviationsSection("## Deviations\n- `a`: b\n# Other\n- `c`: d")).toBe("## Deviations\n- `a`: b"); // a level-1 heading ends it too
  });
  it("lists only bullets that start with a backticked id", () => {
    expect([...deviationEntries(deviationsSection(text)!)]).toEqual(["ui-no-review", "docs-only"]);
    expect([...deviationEntries("-\n`split`: a")]).toEqual([]); // the bullet and the id stay on one line
  });
  it("hashes the section only: other edits keep the stamp, a section edit breaks it", () => {
    const stamp = deviationsHash(text)!;
    expect(deviationsHash(text.replace("x\n", "changed owner text\n"))).toBe(stamp);
    expect(deviationsHash(text.replace("UI, style, copy", "everything"))).not.toBe(stamp);
    expect(deviationsHash("# none")).toBeNull();
  });
  it("accepts an entry only while the stamp matches the current section", () => {
    const stamp = deviationsHash(text);
    expect(deviationRecorded(text, stamp, "ui-no-review")).toBe(true);
    expect(deviationRecorded(text, stamp, "missing")).toBe(false);
    expect(deviationRecorded(text, undefined, "ui-no-review")).toBe(false); // no stamp: fail closed
    expect(deviationRecorded(text, null, "ui-no-review")).toBe(false);
    expect(deviationRecorded(text.replace("docs-only", "release-skip"), stamp, "release-skip")).toBe(false); // coordinator edit after the owner's save
    expect(deviationRecorded("# none", stamp, "ui-no-review")).toBe(false);
  });
});
