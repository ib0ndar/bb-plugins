import { describe, expect, it } from "vitest";
import type { CatalogModel, CatalogProvider } from "../profiles-types";
import type { ModelChoice } from "../types";
import { effortUnverified, validateExecution } from "./execution";
import { CatalogRefusal } from "./provider-checks";

const efforts = (...levels: string[]) => levels.map(reasoningEffort => ({ reasoningEffort }));
const model = (id: string, levels: string[], discovery: "known" | "unknown" = "known"): CatalogModel =>
  ({ model: id, supportedReasoningEfforts: efforts(...levels), defaultReasoningEffort: levels[0] ?? "", reasoningDiscovery: discovery });
const providers: CatalogProvider[] = [
  { id: "codex", available: true, state: "ready", permissionModes: ["accept-edits", "auto", "full"], reasoningLevels: ["low", "medium", "high", "xhigh"],
    serviceTiers: [{ id: "default", label: "Default" }], models: [model("gpt", ["low", "medium", "high"])] },
  { id: "claude-code", available: true, state: "ready", permissionModes: ["accept-edits", "auto", "full"], models: [model("opus", ["low", "medium"])] },
  // The shape bb listed for acp-assistant on 2026-12-04: an undiscovered bb-pool model, a known one with `ultra` off the ladder.
  { id: "acp-assistant", available: true, state: "ready", permissionModes: ["accept-edits", "full"], permissionEnforcement: "agent-enforced",
    reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    models: [model("custom:bb-pool:claude-opus-5-5", [], "unknown"), model("custom:opencode-go:deepseek-v4.1-flash", ["low", "medium", "high", "ultra"]), model("fx-plain", [])] },
  { id: "acp-mwapi", available: true, state: "models-failed", loadError: { code: "failed", message: "signin" }, permissionModes: [], models: [] },
];
const refusal = (choice: ModelChoice) => { try { validateExecution(choice, providers); } catch (e) { return e as CatalogRefusal; } return null; };
const assistant = { providerId: "acp-assistant", model: "custom:bb-pool:claude-opus-5-5", effort: "medium" } as const;

describe("Project chat on any provider bb lists (any-harness-coordinator D1–D2)", () => {
  it("accepts codex and claude-code exactly as before", () => {
    expect(refusal({ providerId: "codex", model: "gpt", effort: "high", permissionMode: "auto", serviceTier: "default" })).toBeNull();
    expect(refusal({ providerId: "claude-code", model: "opus", effort: "low" })).toBeNull();
  });
  it("accepts an ACP choice with an explicit mode, including an undiscovered model with a ladder effort", () => {
    expect(refusal({ ...assistant, permissionMode: "full" })).toBeNull();
    expect(refusal({ ...assistant, permissionMode: "accept-edits" })).toBeNull();
    expect(refusal({ providerId: "acp-assistant", model: "custom:opencode-go:deepseek-v4.1-flash", effort: "high", permissionMode: "full" })).toBeNull();
  });
  it("refuses an ACP choice without a permission mode and says why", () => {
    const r = refusal(assistant);
    expect(r).toBeInstanceOf(CatalogRefusal);
    expect(r?.code).toBe("permission-unsupported");
    expect(r?.message).toMatch(/needs an explicit permission mode: accept-edits or full \(agent-enforced/);
    expect(r?.message).toMatch(/accept-edits bb denies those requests in turns the plugin starts/);
  });
  it("refuses auto on ACP, naming the supported modes", () => {
    expect(refusal({ ...assistant, permissionMode: "auto" })?.message).toMatch(/permission mode auto is not supported by acp-assistant; supported: accept-edits, full/);
  });
  it("refuses efforts the host or model would not take", () => {
    expect(refusal({ ...assistant, effort: "ultra", permissionMode: "full" })?.code).toBe("effort-unsupported");
    expect(refusal({ providerId: "acp-assistant", model: "custom:opencode-go:deepseek-v4.1-flash", effort: "ultra", permissionMode: "full" })?.code).toBe("effort-unsupported");
    expect(refusal({ providerId: "claude-code", model: "opus", effort: "high" })?.code).toBe("effort-unsupported");
    const plain = refusal({ providerId: "acp-assistant", model: "fx-plain", effort: "low", permissionMode: "full" });
    expect(plain?.code).toBe("effort-unsupported"); expect(plain?.message).toMatch(/no effort control/);
  });
  it("names provider and model failures with their codes", () => {
    expect(refusal({ providerId: "acp-gone", model: "x", effort: "low" })?.code).toBe("provider-missing");
    expect(refusal({ providerId: "acp-mwapi", model: "x", effort: "low", permissionMode: "full" })?.code).toBe("models-failed:failed");
    expect(refusal({ providerId: "codex", model: "gpt-x", effort: "low" })?.code).toBe("model-not-listed");
    expect(refusal({ providerId: "codex", model: "gpt", effort: "low", serviceTier: "turbo" })?.code).toBe("tier-unsupported");
  });
  it("marks only undiscovered models as effort-unverified", () => {
    expect(effortUnverified(assistant, providers)).toBe(true);
    expect(effortUnverified({ providerId: "acp-assistant", model: "custom:opencode-go:deepseek-v4.1-flash" }, providers)).toBe(false);
    expect(effortUnverified({ providerId: "codex", model: "gpt" }, providers)).toBe(false);
  });
});
