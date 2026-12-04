import { describe, expect, it } from "vitest";
import { readStalledTurn, stalledSummary, STALLED_AFTER_MS, type StalledEvent } from "./stalled-turn";

const ev = (seq: number, type: string, more: Partial<StalledEvent> = {}): StalledEvent => ({ seq, createdAt: seq * 1000, type, ...more });
const retryError = (seq: number, more: Partial<StalledEvent> = {}) => ev(seq, "provider/error", { turnId: "t1", willRetry: true, httpStatusCode: 429, category: "stream-disconnected", detail: "Reconnecting... 1/5\nexceeded retry limit, last status: 429 Too Many Requests", ...more });

describe("readStalledTurn", () => {
  it("reads the 2026-11-27 reviewer tail: accepted input, then a retryable 429 and nothing after", () => {
    const tail = [retryError(22), ev(21, "provider/unhandled"), ev(19, "turn/input/accepted", { turnId: "t1", clientRequestId: "creq_1" }), ev(18, "turn/started", { turnId: "t1" })];
    expect(readStalledTurn(tail)).toEqual({ requestId: "creq_1", turnId: "t1", since: 22_000, reason: "HTTP 429 stream-disconnected: Reconnecting... 1/5 exceeded retry limit, last status: 429 Too Many Requests" });
  });
  it("ignores bookkeeping events after the error", () => {
    expect(readStalledTurn([ev(24, "thread/extensionState/updated"), retryError(23)])?.since).toBe(23_000);
  });
  it("is not a stall when the provider made progress after the error", () => {
    expect(readStalledTurn([ev(24, "item/completed", { turnId: "t1" }), retryError(23)])).toBeNull();
  });
  it("is not a stall for a final error, a finished turn or an empty tail", () => {
    expect(readStalledTurn([retryError(23, { willRetry: false })])).toBeNull();
    expect(readStalledTurn([ev(24, "turn/completed", { turnId: "t1" }), retryError(23)])).toBeNull();
    expect(readStalledTurn([])).toBeNull();
  });
  it("has no request id when the input acceptance is not in the window", () => {
    expect(readStalledTurn([retryError(23)])?.requestId).toBeNull();
  });
  it("names the stall and the way out for the parent", () => {
    const text = stalledSummary(readStalledTurn([retryError(23)])!, STALLED_AFTER_MS);
    expect(text).toContain("silent for 10 min");
    expect(text).toContain("bb pool account list");
  });
});
