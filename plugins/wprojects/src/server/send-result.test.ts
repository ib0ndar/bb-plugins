import { describe, expect, it } from "vitest";
import { classifySendError, errorFacts, NOT_SENT_STATUSES, type SendPhase } from "./send-result";
import { INVALID_SENDER } from "../types";

const http = (status: number, code: string | null = null) => Object.assign(new Error(`HTTP ${status}: x`), { name: "BbHttpError", status, code });

describe("classifySendError", () => {
  it.each<SendPhase>(["gate", "target", "reserve"])("phase %s proves nothing was sent, whatever the error", phase => {
    for (const error of [http(500), new Error("boom"), undefined, "text"]) expect(classifySendError(phase, error)).toBe("not-sent");
  });
  it.each([400, 404, 409])("host status %i is raised before the host accepts the message", status => {
    expect(classifySendError("send", http(status))).toBe("not-sent");
  });
  it.each([401, 403, 408, 422, 429, 500, 502, 503, 504])("host status %i does not prove non-acceptance", status => {
    expect(classifySendError("send", http(status))).toBe("unknown");
  });
  it("is unknown for errors without a status or a known class", () => {
    const timeout = Object.assign(new Error("timed out after 75000ms"), { name: "BbRequestTimeoutError" });
    for (const error of [timeout, new TypeError("fetch failed"), new Error("HTTP 404: looks like a status in the text"), undefined, null, "HTTP 404", { status: "404" }, Object.assign(new Error("x"), { status: Number.NaN })])
      expect(classifySendError("send", error)).toBe("unknown");
  });
  it("trusts the adapter's notSent tag and the invalid-sender code, never the message", () => {
    expect(classifySendError("send", Object.assign(new Error("before the call"), { notSent: true }))).toBe("not-sent");
    expect(classifySendError("send", Object.assign(new Error("x"), { code: INVALID_SENDER }))).toBe("not-sent");
    expect(classifySendError("send", Object.assign(new Error("x"), { notSent: "yes" }))).toBe("unknown");
  });
  it("keeps the not-sent set small and closed", () => { expect([...NOT_SENT_STATUSES].sort()).toEqual([400, 404, 409]); });
});

describe("errorFacts", () => {
  it("reads name, status and code by shape and never the message", () => {
    expect(errorFacts(http(404, "thread_not_found"))).toEqual({ name: "BbHttpError", status: 404, code: "thread_not_found" });
    expect(errorFacts(new TypeError("secret input text"))).toEqual({ name: "TypeError" });
    expect(errorFacts("text")).toEqual({ name: "unknown" });
    expect(errorFacts(null)).toEqual({ name: "unknown" });
  });
});
