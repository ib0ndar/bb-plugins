import { describe, expect, it } from "vitest";
import { descendantsOf, normalizeIndicator, normalizeStatus } from "./tree";

const t = (id: string, parentId: string | null) => ({ id, parentId });

describe("descendantsOf", () => {
  const threads = [t("root", null), t("a", "root"), t("b", "root"), t("a1", "a"), t("a1x", "a1"), t("other", null), t("o1", "other")];

  it("returns children at any depth, in input order, without the root", () => {
    expect(descendantsOf("root", threads).map((x) => x.id)).toEqual(["a", "b", "a1", "a1x"]);
  });

  it("returns nothing for a leaf or an unknown root", () => {
    expect(descendantsOf("b", threads)).toEqual([]);
    expect(descendantsOf("nope", threads)).toEqual([]);
  });

  it("survives a parent cycle", () => {
    const cyclic = [t("x", "y"), t("y", "x"), t("root", null), t("z", "root"), t("root2", "z")];
    expect(descendantsOf("root", cyclic).map((x) => x.id)).toEqual(["z", "root2"]);
    expect(descendantsOf("x", cyclic).map((x) => x.id)).toEqual(["y"]);
  });
});

describe("tolerant parsing of bb values", () => {
  it("keeps known statuses and degrades unknown ones to idle", () => {
    expect(normalizeStatus("active")).toBe("active");
    expect(normalizeStatus("stopping")).toBe("stopping");
    expect(normalizeStatus("something-new")).toBe("idle");
  });

  it("keeps known indicators and degrades unknown ones to none", () => {
    expect(normalizeIndicator("waiting-for-input")).toBe("waiting-for-input");
    expect(normalizeIndicator("brand-new-kind")).toBe("none");
  });
});
