// Pure view logic of the Models page (screens.md): grouping, copy, the Needs-attention list. No React, no SDK.
import type { EffectiveResult } from "../src/contract";

export type Card = EffectiveResult["cards"][number];
export type Provider = EffectiveResult["providers"][number];

/** Provider load errors can quote secret lookups. Cap the line at 200 characters and show only the last two segments of
 * any path or `scheme://` reference (screens.md § Errors; design D2). */
export function safeMessage(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const masked = oneLine.replace(
    /(?:[a-z][a-z0-9+.-]*:\/\/|~\/|\/)[^\s"'`,;)]*[/][^\s"'`,;)]*/gi,
    (path) => {
      const parts = path.split("/").filter(Boolean);
      return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : path;
    },
  );
  return masked.length > 200 ? `${masked.slice(0, 199)}…` : masked;
}

/** An excluded card's one-line explanation: bb's reason, plus its suggestion when the reason does not already name it. */
export const explain = (card: Pick<Card, "reason" | "suggestion">): string => {
  const reason = card.reason ?? "Excluded";
  return card.suggestion && !reason.includes(card.suggestion)
    ? `${reason} ${card.suggestion}`
    : reason;
};

/** A card's effort range: `low…max`, a single level, or `Provider default` when it has none. */
export const effortText = (card: Pick<Card, "effort">): string =>
  !card.effort
    ? "Provider default"
    : card.effort.min === card.effort.max
      ? card.effort.default
      : `${card.effort.min}…${card.effort.max}`;

/** A provider model's efforts: its range, `No effort control`, or `Not discovered yet` for an unknown model. */
export function modelEffortText(m: Provider["models"][number]): string {
  if (m.reasoningDiscovery === "unknown" && m.efforts.length === 0)
    return "Not discovered yet";
  if (m.efforts.length === 0) return "No effort control";
  const first = m.efforts[0]!;
  return m.efforts.length === 1
    ? first
    : `${first}…${m.efforts[m.efforts.length - 1]}`;
}

export const sourceLabel = (source: Card["source"]): string =>
  source[0]!.toUpperCase() + source.slice(1);

export function groups(cards: Card[]) {
  return {
    ready: cards.filter((c) => c.enabled && c.status === "ready"),
    excluded: cards.filter((c) => c.enabled && c.status === "excluded"),
    disabled: cards.filter((c) => !c.enabled),
  };
}

/** The card's flag chips in the table: default, explicit-only and its fallback list. */
export function flags(card: Card, defaultCard: string | null): string[] {
  return [
    card.id === defaultCard ? "default" : null,
    card.explicitOnly ? "explicit-only" : null,
    card.fallback.length ? `→ ${card.fallback.join(", ")}` : null,
  ].filter((f): f is string => f !== null);
}

export function providerState(p: Provider): string {
  if (p.state === "ready")
    return `Ready · ${p.models.length} ${p.models.length === 1 ? "model" : "models"}`;
  if (p.state === "models-failed")
    return `Models failed to load (${p.loadError?.code ?? "failed"})`;
  return "Unavailable: the provider plugin is not loaded";
}

export const permissionLine = (p: Provider): string =>
  p.permissionEnforcement === "agent"
    ? "Permissions enforced by the agent"
    : p.permissionModes.join(" · ") || "No permission modes";

export const unreadableText = (
  e: NonNullable<EffectiveResult["sourceError"]>,
): string => `Couldn't read ${e.file}: ${e.field} ${e.reason}`;

/** `Cached · read 3 min ago`, `Fresh · read just now`, or `Not read yet`. */
export function readText(list: EffectiveResult["providerList"]): string {
  if (list.ageSeconds === null) return "Not read yet";
  const age = list.ageSeconds;
  const when =
    age < 60
      ? "just now"
      : age < 3600
        ? `${Math.round(age / 60)} min ago`
        : `${Math.round(age / 3600)} h ago`;
  return `${list.source === "fresh" ? "Fresh" : "Cached"} · read ${when}`;
}

export type Attention =
  | { kind: "source"; key: string; title: string; detail: string }
  | {
      kind: "card";
      key: string;
      title: string;
      code: string;
      detail: string;
      card: string;
    }
  | {
      kind: "provider";
      key: string;
      title: string;
      code: string;
      detail: string;
    };

/** What needs the owner's eye, in order: an unreadable source, excluded cards, failed providers. Empty hides the block. */
export function attention(result: EffectiveResult): Attention[] {
  const out: Attention[] = [];
  if (result.sourceError)
    out.push({
      kind: "source",
      key: "source",
      title: `Scope ${result.scope} has no cards`,
      detail: unreadableText(result.sourceError),
    });
  const failed = new Set(
    result.providers
      .filter((p) => p.state === "models-failed")
      .map((p) => p.id),
  );
  // A card excluded only because its provider failed is covered by that provider's own item below.
  for (const c of groups(result.cards).excluded) {
    if (failed.has(c.providerId) && c.code?.startsWith("models-failed"))
      continue;
    out.push({
      kind: "card",
      key: `card:${c.id}`,
      card: c.id,
      title: `Card ${c.id} is excluded`,
      code: c.code ?? "excluded",
      detail: safeMessage(explain(c)),
    });
  }
  for (const p of result.providers)
    if (p.state === "models-failed")
      out.push({
        kind: "provider",
        key: `provider:${p.id}`,
        title: `Provider ${p.id} failed to load models`,
        code: p.loadError?.code ?? "failed",
        detail: safeMessage(p.loadError?.message ?? ""),
      });
  return out;
}

export interface Chip {
  text: string;
  tone: "ok" | "warn" | "bad" | "neutral";
}
/** Header chips: card health, then `Mirroring WProjects` (decision 2: both show with an excluded card). */
export function statusChips(result: EffectiveResult): Chip[] {
  const excluded = groups(result.cards).excluded.length;
  const chips: Chip[] = [];
  if (result.sourceError)
    chips.push({ text: "Source unreadable", tone: "bad" });
  else if (excluded)
    chips.push({
      text: `${excluded} ${excluded === 1 ? "card" : "cards"} excluded`,
      tone: "warn",
    });
  else chips.push({ text: "All cards ready", tone: "ok" });
  if (result.mode === "mirror")
    chips.push({ text: "Mirroring WProjects", tone: "neutral" });
  return chips;
}
