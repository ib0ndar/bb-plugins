import { describe, expect, it } from "vitest";
import { isDirection, isHelper } from "./direction-role";

describe("isDirection", () => {
  const meta = { projectChild: true, coordinatorThreadId: "coord" };
  it("is a managed child of the coordinator recorded in its own metadata", () => {
    expect(isDirection({ parentThreadId: "coord" }, meta)).toBe(true);
  });
  it("is not a helper, even one moved under the coordinator", () => {
    expect(isDirection({ parentThreadId: "d1" }, meta)).toBe(false);
    expect(isDirection({ parentThreadId: "coord" }, { ...meta, parentRole: "direction" })).toBe(false);
  });
  it("is not a direction of a replaced coordinator", () => {
    expect(isDirection({ parentThreadId: "old" }, meta)).toBe(false);
  });
  it("needs project-child metadata", () => {
    expect(isDirection({ parentThreadId: "coord" }, { coordinatorThreadId: "coord" })).toBe(false);
  });
});

describe("isHelper", () => {
  it("uses the recorded helper role independently of parent links or coordinator identity", () => {
    expect(isHelper({ projectChild: true, coordinatorThreadId: "coord", parentRole: "direction" })).toBe(true);
    expect(isHelper({ projectChild: true, coordinatorThreadId: "foreign", parentRole: "direction" })).toBe(true); // membership belongs to authorization
    expect(isHelper({ projectChild: true, coordinatorThreadId: "coord" })).toBe(false);
    expect(isHelper({ coordinatorThreadId: "coord", parentRole: "direction" })).toBe(false);
    expect(isHelper({ projectChild: true, parentRole: "direction" })).toBe(false);
  });
});
