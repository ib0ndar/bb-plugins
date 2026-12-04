import { describe, it, expect } from "vitest";
import type { Catalog } from "./preferences";
import { presentCatalog } from "./model-presentation";
describe("provider model presentation", () => {
  it("preserves identity and capabilities while separating ACP routes", () => {
    const row = {
      id: "openai-codex:gpt-6.1-sol",
      model: "openai-codex:gpt-6.1-sol",
      displayName: "Codex · gpt-6.1-sol",
      supportedReasoningEfforts: ["high"],
    };
    const data = {
      models: [row],
      selectedOnlyModels: [{ model: "llamacpp:Qwen3.8-27B-UD-Q4_K_M" }],
    };
    const result = presentCatalog(data, "acp-router");
    expect(result.models[0]).toEqual({
      ...row,
      displayName: "6.1-Sol",
      routeProviderId: "codex",
    });
    expect(result.selectedOnlyModels?.[0]).toMatchObject({
      routeProviderId: "local",
      displayName: "Qwen3.8-27B-UD-Q4_K_M",
    });
    expect(data.models[0]).toBe(row);
    expect(row.displayName).toBe("Codex · gpt-6.1-sol");
  });
  it("labels pool models without modifying their IDs", () => {
    const model = "google-pool/claude-opus-4-6-thinking";
    expect(
      presentCatalog({ models: [{ model }] }, "acp-pool").models[0],
    ).toEqual({
      model,
      displayName: "Claude Opus 4.6 Thinking",
      routeProviderId: "antigravity-pool",
    });
  });
  it("keeps subscription routes distinct and never invents a pinned DeepSeek version", () => {
    const ids = [
      "custom:opencode-go:mimo-v2.6-pro",
      "custom:opencode-go:deepseek-v4.1-flash",
      "custom:antigravity-pool:gemini-3.8-flash-high",
    ];
    const data: Catalog = { models: ids.map((model) => ({ model })) };
    const rows = presentCatalog(data, "acp-router").models;
    expect(rows.map((r) => r.model)).toEqual(ids);
    expect(rows.map((r) => [r.displayName, r.routeProviderId])).toEqual([
      ["MiMo V2.6 Pro", "opencode-go"],
      ["DeepSeek V4.1 Flash", "opencode-go"],
      ["Gemini 3.8 Flash High", "antigravity-pool"],
    ]);
  });
  it("leaves non-ACP providers and unknown ACP routes untouched", () => {
    const data = { models: [{ model: "unknown:x", displayName: "Custom" }] };
    expect(presentCatalog(data, "opencode")).toBe(data);
    expect(presentCatalog(data)).toBe(data);
    expect(presentCatalog(data, "acp-router").models[0]).toBe(data.models[0]);
  });
});
