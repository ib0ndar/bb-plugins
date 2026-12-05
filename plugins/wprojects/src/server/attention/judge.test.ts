import { describe, expect, it } from "vitest";
import { JUDGE_KEY_REJECTED, JUDGE_NO_CREDITS, normalizeJudgeKey } from "./contract.js";
import { checkJudgeKey, createJudge } from "./judge.js";

const judgeReply = (answers: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ model: "jev-1.13.0", answers, ...extra }), { status: 200 });

const permission = { type: "choice", choice: "permission", confidence: 0.9, probabilities: { none: 0.05, blocker: 0.03, permission: 0.9, uncertainty: 0.02 } };
const boundaryContinue = { type: "choice", choice: "continue", confidence: 0.6, probabilities: { continue: 0.6, finished: 0.2, uncertainty: 0.2 } };

describe("createJudge", () => {
  it("keeps usage and the ending and consequence answers, which become blocker facts", async () => {
    const judge = createJudge({
      apiKey: "test-key",
      fetch: async () =>
        judgeReply(
          {
            obstacle: permission,
            boundary: boundaryContinue,
            ending: { type: "choice", choice: "request", confidence: 0.9, probabilities: { request: 0.9, operator_chosen: 0.05, report: 0.05 } },
            consequence: { type: "choice", choice: "money", confidence: 0.8, probabilities: { money: 0.8, data: 0.05, production: 0.05, "priority-product": 0.04, irreversible: 0.03, none: 0.03 } },
          },
          { usage: { input_tokens: 200, output_tokens: 30 } },
        ),
    });
    const result = await judge.classify("Provisioning needs a paid instance. Please authorize the charge.");
    expect(result.classification).toBe("permission");
    expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 30, cost: null });
    expect(result.questions?.boundary?.choice).toBe("continue");
    expect(result.questions?.ending?.choice).toBe("request");
    expect(result.questions?.consequence?.choice).toBe("money");
  });

  it("reads OpenRouter-shaped usage too", async () => {
    const judge = createJudge({
      apiKey: "test-key",
      fetch: async () => judgeReply({ obstacle: permission, boundary: boundaryContinue }, { usage: { prompt_tokens: 11, completion_tokens: 2 } }),
    });
    const result = await judge.classify("Publishing needs your authorization.");
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 2, cost: null });
  });

  it("refuses a malformed answer instead of defaulting to a continuation", async () => {
    const judge = createJudge({ apiKey: "test-key", fetch: async () => judgeReply({}) });
    await expect(judge.classify("I will continue the remaining work.")).rejects.toThrow();
  });

  it("names a billing failure, a refused key and any other HTTP failure apart", async () => {
    const billing = createJudge({ apiKey: "test-key", fetch: async () => new Response("{}", { status: 402 }) });
    await expect(billing.classify("Done.")).rejects.toThrow(JUDGE_NO_CREDITS);
    const refused = createJudge({ apiKey: "revoked-key", fetch: async () => new Response("{}", { status: 401 }) });
    await expect(refused.classify("Done.")).rejects.toThrow(JUDGE_KEY_REJECTED);
    const outage = createJudge({ apiKey: "test-key", fetch: async () => new Response("", { status: 503 }) });
    await expect(outage.classify("Done.")).rejects.toThrow("Judge evaluation failed with HTTP 503");
  });

  it("refuses an empty key or an empty ending", async () => {
    expect(() => createJudge({ apiKey: "  " })).toThrow();
    const judge = createJudge({ apiKey: "test-key", fetch: async () => judgeReply({ obstacle: permission, boundary: boundaryContinue }) });
    await expect(judge.classify("   ")).rejects.toThrow();
  });
});

describe("normalizeJudgeKey", () => {
  it("strips whitespace and anything a header cannot carry", () => {
    expect(normalizeJudgeKey("  sk-abc\u200b123\n")).toBe("sk-abc123");
    expect(normalizeJudgeKey(" \n\t ")).toBe("");
  });
});

describe("checkJudgeKey", () => {
  it("reads a free catalogue call as connected, 401 as rejected and anything else as unreachable", async () => {
    expect((await checkJudgeKey("sk-abc", { fetch: async () => new Response("{}", { status: 200 }) })).result).toBe("connected");
    expect((await checkJudgeKey("sk-abc", { fetch: async () => new Response("", { status: 401 }) })).result).toBe("rejected");
    const outage = await checkJudgeKey("sk-abc", { fetch: async () => new Response("", { status: 503 }) });
    expect(outage.result).toBe("unreachable");
    expect(outage.detail).toContain("503");
  });

  it("rejects an empty key without calling the provider", async () => {
    let called = false;
    const result = await checkJudgeKey("   ", { fetch: async () => ((called = true), new Response("{}", { status: 200 })) });
    expect(result.result).toBe("rejected");
    expect(called).toBe(false);
  });
});
