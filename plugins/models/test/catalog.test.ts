// Card statuses and resolution (task 1.4, design D3–D5) over the daily-shaped provider fixtures.
import { beforeAll, describe, expect, it } from "vitest";
import { cardStatuses, resolveCard, resolveCustom } from "../src/catalog";
import { ProviderCache, type ProviderView } from "../src/provider-cache";
import type { Card, ScopeCatalog } from "../src/types";
import { countingSource } from "./fixtures";

let view: ProviderView;
beforeAll(async () => {
  view = await new ProviderCache(countingSource().source).fresh(
    "proj_forks10",
    new Set(),
  );
});
const card = (id: string, patch: Partial<Card> = {}): Card => ({
  id,
  name: id,
  recommendedUse: "Test",
  providerId: "codex",
  model: "gpt-6-astra",
  effort: { min: "low", default: "high", max: "xhigh" },
  permissionMode: "auto",
  enabled: true,
  fallback: [],
  autoFallback: false,
  explicitOnly: false,
  ...patch,
});
const scope = (
  cards: Card[],
  patch: Partial<ScopeCatalog> = {},
): ScopeCatalog => ({
  implicit: false,
  default: cards[0]?.id ?? null,
  cards,
  states: {},
  conflicts: [],
  hidden: [],
  warnings: [],
  ...patch,
});
const statusOf = (cards: Card[], patch?: Partial<ScopeCatalog>) =>
  cardStatuses(scope(cards, patch), view);
const resolve = (
  cards: Card[],
  input: Parameters<typeof resolveCard>[3] = {},
  patch?: Partial<ScopeCatalog>,
) => {
  const c = scope(cards, patch);
  return resolveCard(c, cardStatuses(c, view), view, input);
};

describe("status codes", () => {
  const cases: [string, Partial<Card>, string][] = [
    [
      "provider-missing",
      { providerId: "ghost" },
      "Provider ghost is not listed by bb.",
    ],
    [
      "provider-unavailable",
      { providerId: "gemini", model: "gemini-2.5-pro" },
      "Provider gemini is unavailable in bb.",
    ],
    [
      "models-failed:failed",
      { providerId: "acp-mwapi", model: "x", permissionMode: "full" },
      "Provider acp-mwapi model read failed: failed (",
    ],
    [
      "models-failed:failed",
      { providerId: "acp-google-pool", model: "x" },
      "Provider acp-google-pool model read failed: failed (provider model read failed).",
    ],
    [
      "model-not-listed",
      { model: "gpt-9" },
      "Model gpt-9 is not listed by codex.",
    ],
    [
      "effort-unsupported",
      { effort: { min: "low", default: "high", max: "max" } },
      "Effort max is not supported by codex/gpt-6-astra; supported: low, medium, high, xhigh.",
    ],
    [
      "effort-unsupported",
      { effort: { min: "high", default: "low", max: "xhigh" } },
      "effort range must follow provider order",
    ],
    [
      "effort-unsupported",
      {
        providerId: "claude-code",
        model: "claude-haiku-5-5",
        permissionMode: "auto",
      },
      "Model claude-haiku-5-5 lists no efforts on claude-code; a profile needs effort levels",
    ],
    [
      "permission-unsupported",
      {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        effort: { min: "low", default: "high", max: "max" },
        permissionMode: "full",
      },
      "permission mode full is not supported by claude-code; supported: accept-edits, auto.",
    ],
    [
      "permission-unsupported",
      {
        providerId: "acp-assistant",
        model: "custom:mwapi:claude-sonnet-5-5",
        effort: { min: "low", default: "medium", max: "high" },
        permissionMode: "auto",
      },
      "(agent-enforced: bb sees only the permission requests the agent sends)",
    ],
    [
      "tier-unsupported",
      { serviceTier: "priority" },
      "Service tier priority is not supported by codex. Choose one of: default, fast",
    ],
    [
      "fallback-missing",
      { fallback: ["nowhere"] },
      "fallback nowhere does not exist",
    ],
    ["disabled", { enabled: false }, "profile disabled"],
  ];
  for (const [code, patch, reason] of cases)
    it(`${code}: ${reason.slice(0, 60)}`, () => {
      const status = statusOf([card("a", patch)]).get("a")!;
      expect(status).toMatchObject({ status: "excluded", code });
      expect(status.reason).toContain(reason);
    });

  it("local-conflict, after the card's own checks", () => {
    const s = statusOf([card("a"), card("b", { model: "gpt-9" })], {
      conflicts: ["a", "b"],
    });
    expect(s.get("a")).toMatchObject({
      code: "local-conflict",
      reason: "Local profile conflicts with global profile",
    });
    expect(s.get("b")!.code).toBe("model-not-listed");
  });

  it("a failed provider list: every card on a named provider is excluded as a failed read", () => {
    const failed: ProviderView = {
      providers: [],
      listFailed: new Set(["codex"]),
    };
    const c = scope([card("a")]);
    expect(cardStatuses(c, failed).get("a")).toMatchObject({
      code: "models-failed:failed",
      reason: "Provider catalog read failed",
    });
  });

  it("astra on gpt-6.2-astra suggests the listed gpt-6-astra, never applies it", () => {
    const s = statusOf([card("astra", { model: "gpt-6.2-astra" })]).get(
      "astra",
    )!;
    expect(s).toMatchObject({
      code: "model-not-listed",
      suggestion: "gpt-6-astra",
      reason:
        "Model gpt-6.2-astra is not listed by codex; provider lists gpt-6-astra.",
    });
    expect(
      resolve([card("astra", { model: "gpt-6.2-astra" })]).candidates,
    ).toEqual([]);
  });

  it("ready, and effortUnverified while bb has not discovered the model's efforts", () => {
    const s = statusOf([
      card("a"),
      card("pool", {
        providerId: "acp-assistant",
        model: "custom:bb-pool:claude-sonnet-5-5",
        permissionMode: "full",
        effort: { min: "low", default: "high", max: "max" },
      }),
    ]);
    expect(s.get("a")).toEqual({ status: "ready" });
    expect(s.get("pool")).toEqual({ status: "ready", effortUnverified: true });
  });

  it("a card without effort is valid on a model without effort control", () => {
    const s = statusOf([
      card("haiku", {
        providerId: "claude-code",
        model: "claude-haiku-5-5",
        effort: undefined,
      }),
    ]);
    expect(s.get("haiku")).toEqual({ status: "ready" });
  });
});

describe("resolve", () => {
  it("the scope default, its execution values and the clamp to the card's bounds", () => {
    const r = resolve(
      [card("a", { effort: { min: "medium", default: "high", max: "high" } })],
      { effort: "xhigh" },
    );
    expect(r).toEqual({
      candidates: [
        {
          card: "a",
          providerId: "codex",
          model: "gpt-6-astra",
          effort: "high",
          permissionMode: "auto",
          clamped: { requested: "xhigh", effective: "high" },
        },
      ],
      skipped: [],
    });
    expect(
      resolve(
        [
          card("a", {
            effort: { min: "medium", default: "high", max: "high" },
          }),
        ],
        { effort: "low" },
      ).candidates[0],
    ).toMatchObject({
      effort: "medium",
      clamped: { requested: "low", effective: "medium" },
    });
  });

  it("an effort the model does not list is a skip with its reason, not a clamp", () => {
    const r = resolve([card("a")], { effort: "max" });
    expect(r.candidates).toEqual([]);
    expect(r.skipped).toEqual([
      {
        card: "a",
        code: "effort-unsupported",
        reason:
          "Effort max is not supported by codex/gpt-6-astra; supported: low, medium, high, xhigh.",
      },
    ]);
  });

  it("effort by discovery state: undiscovered efforts pass unless off the provider ladder", () => {
    const pool = card("pool", {
      providerId: "acp-assistant",
      model: "custom:bb-pool:claude-sonnet-5-5",
      permissionMode: "full",
      effort: { min: "low", default: "medium", max: "high" },
    });
    expect(resolve([pool], { effort: "high" }).candidates[0]).toMatchObject({
      effort: "high",
      effortUnverified: true,
    });
    // Not one of the bounds and not orderable: refused.
    expect(resolve([pool], { effort: "max" }).skipped[0]!.code).toBe(
      "effort-unsupported",
    );
  });

  it("effort: null for a card without effort, with the requested level reported as ignored", () => {
    const haiku = card("haiku", {
      providerId: "claude-code",
      model: "claude-haiku-5-5",
      effort: undefined,
      permissionMode: "auto",
    });
    expect(resolve([haiku]).candidates[0]).toMatchObject({ effort: null });
    expect(resolve([haiku], { effort: "high" }).candidates[0]).toMatchObject({
      effort: null,
      effortIgnored: "high",
    });
  });

  it("autoFallback consent: fallbacks are candidates only when the card opts in", () => {
    const cards = [
      card("a", { model: "gpt-9", fallback: ["b"] }),
      card("b", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        effort: { min: "low", default: "high", max: "max" },
      }),
    ];
    expect(resolve(cards).candidates).toEqual([]);
    cards[0] = { ...cards[0]!, autoFallback: true };
    const r = resolve(cards);
    expect(r.candidates.map((c) => [c.card, c.fallbackFrom])).toEqual([
      ["b", "a"],
    ]);
    expect(r.skipped.map((s) => s.code)).toEqual(["model-not-listed"]);
  });

  it("explicit-only cards are never automatic fallbacks, and an explicit-only default must be named", () => {
    const cards = [
      card("a", { autoFallback: true, fallback: ["p"] }),
      card("p", { explicitOnly: true }),
    ];
    const r = resolve(cards);
    expect(r.candidates.map((c) => c.card)).toEqual(["a"]);
    expect(r.skipped).toEqual([
      {
        card: "p",
        code: "explicit-only",
        reason: "explicitOnly cards are never automatic fallbacks",
      },
    ]);
    expect(resolve(cards, {}, { default: "p" }).skipped[0]!.code).toBe(
      "default-explicit-only",
    );
    expect(resolve(cards, { card: "p" }).candidates.map((c) => c.card)).toEqual(
      ["p"],
    );
  });

  it("a fallback that does not exist excludes the card", () => {
    const r = resolve([card("a", { fallback: ["gone"], autoFallback: true })]);
    expect(r.skipped).toEqual([
      {
        card: "a",
        code: "fallback-missing",
        reason: "fallback gone does not exist",
      },
    ]);
  });

  it("a service tier override is checked per candidate", () => {
    const cards = [
      card("a", { autoFallback: true, fallback: ["b"] }),
      card("b", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        effort: { min: "low", default: "high", max: "max" },
      }),
    ];
    const r = resolve(cards, { serviceTier: "fast" });
    expect(r.candidates.map((c) => [c.card, c.serviceTier])).toEqual([
      ["a", "fast"],
    ]);
    expect(r.skipped).toEqual([
      {
        card: "b",
        code: "tier-unsupported",
        reason:
          "Service tier fast is not supported by claude-code. Choose one of: none (omit serviceTier)",
      },
    ]);
  });

  it("scope-level skips: unreadable source, implicit catalog, missing card", () => {
    const sourceError = {
      code: "source-unreadable" as const,
      file: "profiles.json",
      field: "$",
      reason: "Invalid JSON",
    };
    expect(resolve([], {}, { sourceError }).skipped).toEqual([
      {
        card: "default",
        code: "source-unreadable",
        reason: "profiles.json: $: Invalid JSON",
      },
    ]);
    expect(resolve([], {}, { implicit: true }).skipped[0]!.code).toBe(
      "catalog-implicit",
    );
    expect(resolve([card("a")], { card: "nope" }).skipped).toEqual([
      {
        card: "nope",
        code: "card-missing",
        reason: "card nope does not exist",
      },
    ]);
  });

  it("custom choices carry only the caller's values", () => {
    expect(
      resolveCustom(view, { providerId: "codex", model: "gpt-6-astra" }),
    ).toEqual({
      candidates: [
        {
          card: "custom",
          providerId: "codex",
          model: "gpt-6-astra",
          effort: null,
          permissionMode: null,
        },
      ],
      skipped: [],
    });
    expect(
      resolveCustom(view, {
        providerId: "claude-code",
        model: "claude-haiku-5-5",
        effort: "high",
      }).candidates[0],
    ).toMatchObject({
      effort: null,
      effortIgnored: "high",
    });
    expect(
      resolveCustom(view, { providerId: "codex", model: "gpt-6.2-astra" })
        .skipped[0],
    ).toMatchObject({ code: "model-not-listed" });
    expect(
      resolveCustom(view, { providerId: "acp-mwapi", model: "x" }).skipped[0]!
        .code,
    ).toBe("models-failed:failed");
  });
});
