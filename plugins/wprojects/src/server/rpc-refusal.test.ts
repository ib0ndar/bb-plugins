import { describe, expect, it } from "vitest";
import { jsonResult } from "./rpc-refusal";

describe("jsonResult", () => {
  it("drops undefined properties at any depth, as the host's JSON check requires", () => {
    const out = jsonResult({ gates: { a: { resolved: false, notice: undefined } }, errors: [] as string[] });
    expect(out).toEqual({ gates: { a: { resolved: false } }, errors: [] });
    expect("notice" in out.gates.a).toBe(false);
  });
  it("passes void results through", () => { expect(jsonResult(undefined)).toBeUndefined(); });
});
