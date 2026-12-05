/**
 * The judge client: one typed call per stopped ending, plus the free key check.
 *
 * Ported from bb-plugin-nudger v0.1.1 (`detectors.ts`, `jev-key.ts`; Apache-2.0, upstream
 * ComicBit/bb-plugin-nudger). The request shape, the error mapping and the usage reporting are
 * kept verbatim; the endpoint, model and key-check URL stay configurable, as they were in
 * Nudger's fork, so any System One-compatible provider can answer.
 */
import {
  DEFAULT_JUDGE_ENDPOINT,
  DEFAULT_KEY_CHECK_URL,
  JUDGE_KEY_REJECTED,
  JUDGE_MODEL,
  JUDGE_NO_CREDITS,
  JUDGE_QUESTIONS,
  judgeResponseSchema,
  normalizeJudgeKey,
  type JudgeClassifier,
  type JudgeJudgment,
} from "./contract.js";
import { routeJudgeAnswers } from "./policy.js";

export function createJudge(options: {
  apiKey: string;
  endpoint?: string;
  model?: string;
  fetch?: typeof fetch;
}): JudgeClassifier {
  const apiKey = normalizeJudgeKey(options.apiKey);
  if (!apiKey) throw new Error("The judge needs an API key");
  const endpoint = options.endpoint?.trim() || DEFAULT_JUDGE_ENDPOINT;
  const model = options.model?.trim() || JUDGE_MODEL;
  const request = options.fetch ?? fetch;
  return {
    id: `judge-${model}`,
    async classify(finalAssistantMessage, callOptions): Promise<JudgeJudgment> {
      if (!finalAssistantMessage.trim()) throw new Error("A non-empty final assistant message is required");
      const startedAt = performance.now();
      const response = await request(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, state: { final_assistant_message: finalAssistantMessage }, questions: JUDGE_QUESTIONS }),
        signal: callOptions?.signal,
      });
      // 402 is the provider's billing_error: the organisation has no credits left. Every call fails until credits are added.
      if (response.status === 402) throw new Error(JUDGE_NO_CREDITS);
      if (response.status === 401 || response.status === 403) throw new Error(JUDGE_KEY_REJECTED);
      if (!response.ok) throw new Error(`Judge evaluation failed with HTTP ${response.status}`);
      const result = judgeResponseSchema.parse(await response.json());
      const { obstacle, boundary, ending, waits_on: waitsOn, consequence } = result.answers;
      const { classification, confidence } = routeJudgeAnswers(result.answers);
      return {
        classification,
        model: result.model,
        latencyMs: performance.now() - startedAt,
        usage: {
          inputTokens: result.usage?.input_tokens ?? result.usage?.prompt_tokens ?? null,
          outputTokens: result.usage?.output_tokens ?? result.usage?.completion_tokens ?? null,
          cost: null,
        },
        confidence,
        questions: {
          obstacle,
          boundary,
          ...(ending ? { ending } : {}),
          ...(waitsOn ? { waits_on: waitsOn } : {}),
          ...(consequence ? { consequence } : {}),
        },
      };
    },
  };
}

export type JudgeKeyResult = "connected" | "rejected" | "unreachable";

/** One free call: GET /v1/models lists the models a key may use, and answers 401 for a key the provider does not accept. */
export async function checkJudgeKey(rawKey: string, options: { fetch?: typeof fetch; signal?: AbortSignal; url?: string } = {}): Promise<{ result: JudgeKeyResult; detail: string | null }> {
  const key = normalizeJudgeKey(rawKey);
  if (!key) return { result: "rejected", detail: null };
  const timeout = AbortSignal.timeout(10_000);
  try {
    const response = await (options.fetch ?? fetch)(options.url?.trim() || DEFAULT_KEY_CHECK_URL, {
      headers: { Authorization: `Bearer ${key}` },
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    await response.body?.cancel();
    if (response.ok) return { result: "connected", detail: null };
    if (response.status === 401 || response.status === 403) return { result: "rejected", detail: null };
    return { result: "unreachable", detail: `The judge answered HTTP ${response.status}` };
  } catch (cause) {
    options.signal?.throwIfAborted();
    return { result: "unreachable", detail: timeout.aborted ? "The judge did not answer within 10 seconds" : cause instanceof Error ? cause.message : String(cause) };
  }
}
