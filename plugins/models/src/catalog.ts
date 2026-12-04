// Card status and resolution (design D3–D5): pure functions over a scope catalog and the cached provider view. The
// checks follow WProjects `profileExclusion`, `choices`, `clampEffort` and `resolveChoice` at 01c95ba0 with effort
// optional; reason texts are kept verbatim so the golden test compares them. No caps, no thread creation.
import {
  CatalogRefusal,
  checkPermission,
  effortAllowed,
  effortControl,
  effortRefusal,
  listedModel,
  readyProvider,
  tierError,
  undiscovered,
} from "./provider-checks";
import type { ProviderView } from "./provider-cache";
import type {
  Card,
  CatalogProvider,
  Exclusion,
  ExclusionCode,
  ScopeCatalog,
} from "./types";

const LIST_FAILED: Exclusion = {
  code: "models-failed:failed",
  reason: "Provider catalog read failed",
};

export interface CardStatus {
  status: "ready" | "excluded";
  code?: ExclusionCode;
  reason?: string;
  suggestion?: string;
  effortUnverified?: true;
}
export type SkipCode =
  | ExclusionCode
  | "source-unreadable"
  | "catalog-implicit"
  | "card-missing"
  | "default-explicit-only"
  | "explicit-only";
export interface Skip {
  card: string;
  code: SkipCode;
  reason: string;
}
export interface Candidate {
  card: string;
  providerId: string;
  model: string;
  effort: string | null;
  permissionMode: string | null;
  serviceTier?: string;
  fallbackFrom?: string;
  clamped?: { requested: string; effective: string };
  effortIgnored?: string;
  effortUnverified?: true;
}
export interface Resolution {
  candidates: Candidate[];
  skipped: Skip[];
}
export interface ResolveInput {
  card?: string;
  effort?: string;
  serviceTier?: string;
}
export interface CustomInput {
  providerId: string;
  model: string;
  effort?: string;
  permissionMode?: string;
  serviceTier?: string;
}

const refusal = (error: unknown): Exclusion => {
  if (!(error instanceof CatalogRefusal)) throw error;
  return {
    code: error.code,
    reason: error.message,
    ...(error.suggestion ? { suggestion: error.suggestion } : {}),
  };
};

/** The card's exclusion with its code, or null when the providers bb lists can run it. */
export function cardExclusion(
  card: Card,
  cards: readonly Card[],
  providers: CatalogProvider[],
): Exclusion | null {
  try {
    const p = readyProvider(providers, card.providerId),
      m = listedModel(p, card.model),
      control = effortControl(p, m);
    if (card.effort) {
      if (control.kind === "none")
        throw new CatalogRefusal(
          "effort-unsupported",
          `Model ${card.model} lists no efforts on ${p.id}; a profile needs effort levels`,
        );
      const bounds = [card.effort.min, card.effort.default, card.effort.max];
      for (const level of bounds)
        if (!effortAllowed(p, m, level)) throw effortRefusal(p, m, level);
      const order = control.levels,
        at = bounds.map((e) => order?.indexOf(e) ?? -1);
      if (at.every((i) => i >= 0) && (at[0]! > at[1]! || at[1]! > at[2]!))
        throw new CatalogRefusal(
          "effort-unsupported",
          "effort range must follow provider order",
        );
    }
    checkPermission(p, card.permissionMode);
    const tier = tierError(card, providers);
    if (tier) throw new CatalogRefusal("tier-unsupported", tier);
  } catch (error) {
    return refusal(error);
  }
  for (const id of card.fallback)
    if (!cards.some((r) => r.id === id))
      return {
        code: "fallback-missing",
        reason: `fallback ${id} does not exist`,
      };
  return null;
}

/** Every card's status: the first exclusion, then a local conflict, then disabled; ready otherwise. */
export function cardStatuses(
  catalog: ScopeCatalog,
  view: ProviderView,
): Map<string, CardStatus> {
  const out = new Map<string, CardStatus>();
  for (const card of catalog.cards) {
    const exclusion = view.listFailed.has(card.providerId)
      ? LIST_FAILED
      : (cardExclusion(card, catalog.cards, view.providers) ??
        (catalog.conflicts.includes(card.id)
          ? {
              code: "local-conflict" as const,
              reason: "Local profile conflicts with global profile",
            }
          : !card.enabled
            ? { code: "disabled" as const, reason: "profile disabled" }
            : null));
    if (exclusion) {
      out.set(card.id, { status: "excluded", ...exclusion });
      continue;
    }
    const m = view.providers
      .find((p) => p.id === card.providerId)
      ?.models.find((m) => m.model === card.model);
    out.set(card.id, {
      status: "ready",
      ...(card.effort && m && undiscovered(m)
        ? { effortUnverified: true as const }
        : {}),
    });
  }
  return out;
}

/** The card ids a resolution walks: the card, then (with autoFallback) its direct fallbacks that exist, each once. */
function walk(cards: readonly Card[], source: Card): Card[] {
  if (!source.autoFallback) return [source];
  const seen = new Set<string>();
  return [source.id, ...source.fallback].flatMap((id) => {
    if (seen.has(id)) return [];
    seen.add(id);
    const card = cards.find((r) => r.id === id);
    return card ? [card] : [];
  });
}

/** Ordered candidates for a card (default: the scope's default) and the cards skipped with their reasons. */
export function resolveCard(
  catalog: ScopeCatalog,
  statuses: Map<string, CardStatus>,
  view: ProviderView,
  input: ResolveInput,
): Resolution {
  const skip = (card: string, code: SkipCode, reason: string): Resolution => ({
    candidates: [],
    skipped: [{ card, code, reason }],
  });
  const named = input.card ?? catalog.default ?? "default";
  if (catalog.sourceError) {
    const e = catalog.sourceError;
    return skip(
      named,
      "source-unreadable",
      `${e.file}: ${e.field}: ${e.reason}`,
    );
  }
  if (catalog.implicit)
    return skip(
      named,
      "catalog-implicit",
      "No profile catalog in this scope; WProjects uses its project task defaults",
    );
  const id = named,
    source = catalog.cards.find((r) => r.id === id);
  if (!source) return skip(id, "card-missing", `card ${id} does not exist`);
  // Why a walk target cannot run, in WProjects order: explicit-only fallback, disabled, then its status.
  const why = (card: Card): Skip | undefined => {
    if (card.id !== id && card.explicitOnly)
      return {
        card: card.id,
        code: "explicit-only",
        reason: "explicitOnly cards are never automatic fallbacks",
      };
    if (!card.enabled)
      return { card: card.id, code: "disabled", reason: "profile disabled" };
    const status = statuses.get(card.id);
    return status?.status === "excluded"
      ? { card: card.id, code: status.code!, reason: status.reason! }
      : undefined;
  };
  const targets = walk(catalog.cards, source),
    skipped: Skip[] = [];
  if (!source.enabled)
    return {
      candidates: [],
      skipped: targets.map(why).filter((s): s is Skip => !!s),
    };
  if (!input.card && source.explicitOnly)
    return skip(
      id,
      "default-explicit-only",
      "Invalid project default; choose a card explicitly",
    );
  const candidates: Candidate[] = [];
  for (const card of targets) {
    const reason = why(card);
    if (reason) {
      skipped.push(reason);
      continue;
    }
    const attempted = attempt(card, id, view.providers, input);
    if ("code" in attempted) skipped.push(attempted);
    else candidates.push(attempted);
  }
  return { candidates, skipped };
}

/** One walk candidate as it would be attempted: the tier override, then the requested effort clamped to the card. */
function attempt(
  card: Card,
  source: string,
  providers: CatalogProvider[],
  input: ResolveInput,
): Candidate | Skip {
  const serviceTier = input.serviceTier ?? card.serviceTier;
  const base = {
    card: card.id,
    providerId: card.providerId,
    model: card.model,
    permissionMode: card.permissionMode,
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(card.id !== source ? { fallbackFrom: source } : {}),
  };
  const tier = tierError(
    {
      providerId: card.providerId,
      ...(serviceTier !== undefined ? { serviceTier } : {}),
    },
    providers,
  );
  if (tier) return { card: card.id, code: "tier-unsupported", reason: tier };
  const p = providers.find((p) => p.id === card.providerId)!,
    m = p.models.find((m) => m.model === card.model)!;
  const unverified = undiscovered(m) ? { effortUnverified: true as const } : {};
  if (!card.effort)
    return {
      ...base,
      effort: null,
      ...(input.effort !== undefined ? { effortIgnored: input.effort } : {}),
    };
  try {
    return {
      ...base,
      ...clampEffort(card.effort, input.effort, p, m),
      ...unverified,
    };
  } catch (error) {
    const e = refusal(error);
    return { card: card.id, code: e.code, reason: e.reason };
  }
}

/** The default, or the requested level clamped to the card's bounds in provider order (WProjects `clampEffort`). */
function clampEffort(
  bounds: NonNullable<Card["effort"]>,
  requested: string | undefined,
  p: CatalogProvider,
  m: CatalogProvider["models"][number],
): Pick<Candidate, "effort" | "clamped"> {
  if (requested === undefined) return { effort: bounds.default };
  if (!effortAllowed(p, m, requested)) throw effortRefusal(p, m, requested);
  const control = effortControl(p, m),
    order = control.kind === "none" ? null : control.levels;
  const [i, min, max] = [requested, bounds.min, bounds.max].map(
    (e) => order?.indexOf(e) ?? -1,
  ) as [number, number, number];
  if (i < 0 || min < 0 || max < 0) {
    if ([bounds.min, bounds.default, bounds.max].includes(requested))
      return { effort: requested };
    throw effortRefusal(p, m, requested);
  }
  const effort = order![Math.max(min, Math.min(i, max))]!;
  return {
    effort,
    ...(effort !== requested
      ? { clamped: { requested, effective: effort } }
      : {}),
  };
}

/** A raw choice on any provider bb lists: only the caller's values, nothing inherited. */
export function resolveCustom(
  view: ProviderView,
  input: CustomInput,
): Resolution {
  const fail = (e: Exclusion): Resolution => ({
    candidates: [],
    skipped: [{ card: "custom", code: e.code, reason: e.reason }],
  });
  if (view.listFailed.has(input.providerId)) return fail(LIST_FAILED);
  try {
    const p = readyProvider(view.providers, input.providerId),
      m = listedModel(p, input.model);
    const control = effortControl(p, m);
    if (
      control.kind !== "none" &&
      input.effort !== undefined &&
      !effortAllowed(p, m, input.effort)
    )
      throw effortRefusal(p, m, input.effort);
    checkPermission(p, input.permissionMode);
    const tier = tierError(input, view.providers);
    if (tier) throw new CatalogRefusal("tier-unsupported", tier);
    const effort = control.kind === "none" ? null : (input.effort ?? null);
    return {
      candidates: [
        {
          card: "custom",
          providerId: p.id,
          model: m.model,
          effort,
          permissionMode: input.permissionMode ?? null,
          ...(input.serviceTier !== undefined
            ? { serviceTier: input.serviceTier }
            : {}),
          ...(control.kind === "none" && input.effort !== undefined
            ? { effortIgnored: input.effort }
            : {}),
          ...(effort !== null && undiscovered(m)
            ? { effortUnverified: true as const }
            : {}),
        },
      ],
      skipped: [],
    };
  } catch (error) {
    return fail(refusal(error));
  }
}
