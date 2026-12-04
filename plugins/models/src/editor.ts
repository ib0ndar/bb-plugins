// Catalog edits (design D3, D6; spec "Owner editor and CLI parity"): the owner operations and the coordinator mutation
// set as pure functions over a copy of the catalog. Each returns the next state or throws `EditRefusal`; the service
// applies the result in one transaction guarded by the revision. The rules for Synced, Forked and Local cards, hiding and
// promotion carry over from global-profile-catalog unchanged.
import {
  MAX_CARDS,
  MAX_PACKS,
  packSchema,
  scopeCatalog,
  type CatalogState,
  type Pack,
  type ProjectScope,
} from "./catalog-state";
import { cardHash, cardSchema } from "./source-schema";
import claude from "./templates/claude.json";
import defaultTemplate from "./templates/default.json";
import gpt from "./templates/gpt.json";
import lowCost from "./templates/low-cost.json";
import type { Card } from "./types";
import { EditRefusal, type EditCode } from "./refusal";
import { applyTarget, type ApplyFile } from "./apply";

export { EditRefusal, type EditCode } from "./refusal";
const refuse = (
  code: EditCode,
  message: string,
  detail?: Record<string, unknown>,
): never => {
  throw new EditRefusal(code, message, detail);
};

/** The four former WProjects presets as pack templates, with each one's catch-all default card (presets-decision.md). */
export const TEMPLATES: Record<string, { cards: Card[]; default: string }> = {
  "low-cost": { cards: lowCost as Card[], default: "general" },
  default: { cards: defaultTemplate as Card[], default: "general" },
  claude: { cards: claude as Card[], default: "main" },
  gpt: { cards: gpt as Card[], default: "general" },
};

/** Every operation the owner can make from the page or the CLI (shared code: both send one of these). */
export type OwnerOp =
  | { kind: "saveCard"; projectId?: string; card: Card }
  | { kind: "setEnabled"; projectId?: string; id: string; enabled: boolean }
  | { kind: "removeCard"; projectId?: string; id: string }
  | { kind: "setDefault"; projectId?: string; id: string }
  | { kind: "hide"; projectId: string; id: string; hidden: boolean }
  | { kind: "selectPack"; projectId?: string; pack: string }
  | { kind: "savePack"; pack: Pack }
  | { kind: "removePack"; id: string }
  | { kind: "fork"; projectId: string; id: string }
  | { kind: "revert"; projectId: string; id: string }
  | { kind: "acknowledge"; projectId: string; id: string }
  | {
      kind: "promote";
      projectId: string;
      id: string;
      globalHash: string;
      forkHash: string;
    }
  | { kind: "applyTemplate"; template: string; mode?: "merge" | "replace" }
  | { kind: "reset"; projectId?: string }
  /** `bb models apply`: the whole catalog becomes `file` (CLI only, not in the `models.v1` `edit` input). */
  | { kind: "replaceCatalog"; file: ApplyFile; sha256: string };

/** Ops that change the global catalog (the CLI asks for native confirmation for these, design D2). */
export const isGlobal = (op: { kind: string; projectId?: string }): boolean =>
  op.projectId === undefined;

export function applyOwner(state: CatalogState, op: OwnerOp): CatalogState {
  if (op.kind === "replaceCatalog") {
    const replaced = applyTarget(state, op.file);
    validate(replaced);
    return replaced;
  }
  const next = structuredClone(state);
  switch (op.kind) {
    case "saveCard":
      saveCard(next, parseCard(op.card), op.projectId);
      break;
    case "setEnabled": {
      const card = op.projectId
        ? editable(next, op.projectId, op.id)
        : globalCard(next, op.id);
      saveCard(next, { ...card, enabled: op.enabled }, op.projectId);
      break;
    }
    case "removeCard":
      removeCard(next, op.id, op.projectId);
      break;
    case "setDefault":
      setDefault(next, op.id, op.projectId);
      break;
    case "hide":
      hide(next, op.projectId, op.id, op.hidden);
      break;
    case "selectPack":
      pack(next, op.pack);
      if (op.projectId) scope(next, op.projectId).pack = op.pack;
      else next.defaultPack = op.pack;
      break;
    case "savePack":
      savePack(next, op.pack);
      break;
    case "removePack":
      removePack(next, op.id);
      break;
    case "fork":
    case "revert":
    case "acknowledge":
      return applyCoordinator(next, op.kind, op.projectId, op.id);
    case "promote":
      promote(next, op);
      break;
    case "applyTemplate":
      applyTemplate(next, op.template, op.mode);
      break;
    case "reset":
      if (op.projectId) {
        const kept = next.projects[op.projectId]?.pack;
        next.projects[op.projectId] = {
          ...(kept ? { pack: kept } : {}),
          hidden: [],
          forks: {},
          local: [],
        };
      } else {
        next.cards = [];
        next.packs = [];
        next.defaultPack = null;
      }
      break;
  }
  validate(next);
  return next;
}

/** The coordinator mutation set (design D2; `promoteRequest` is a read, see `promoteProposal`). */
export function applyCoordinator(
  state: CatalogState,
  kind: "fork" | "revert" | "acknowledge" | "applyPack",
  projectId: string,
  id: string,
): CatalogState {
  const next = structuredClone(state);
  const s = scope(next, projectId);
  if (kind === "applyPack") {
    pack(next, id);
    // Carries the preset rule: the coordinator sets a pack only on the owner's choice and only once, when none is set.
    if (s.pack !== undefined)
      refuse(
        "pack-already-set",
        `Project ${projectId} already uses pack ${s.pack}; the owner changes it in Models.`,
      );
    s.pack = id;
  } else if (kind === "fork") {
    const global = globalCard(next, id);
    if (sourceOf(next, projectId, id) !== "synced")
      refuse(
        "invalid",
        `Card ${id} is not a Synced card of ${projectId}; only a Synced card can be forked.`,
      );
    s.forks[id] = { base: cardHash(global), profile: structuredClone(global) };
  } else {
    const fork =
      s.forks[id] ??
      refuse("not-found", `Card ${id} is not forked in ${projectId}.`);
    if (kind === "revert") delete s.forks[id];
    else fork.base = cardHash(globalCard(next, id));
  }
  validate(next);
  return next;
}

export interface PromoteProposal {
  outcome: "needs-confirmation" | "conflict";
  id: string;
  globalHash: string;
  forkHash: string;
  diff: string[];
  global: Card;
  fork: Card;
}
/** What a promotion would overwrite. `conflict` when the global card changed since the fork. Writes nothing. */
export function promoteProposal(
  state: CatalogState,
  projectId: string,
  id: string,
): PromoteProposal {
  const fork =
    state.projects[projectId]?.forks[id] ??
    refuse("not-found", `Card ${id} is not forked in ${projectId}.`);
  const global = globalCard(state, id),
    globalHash = cardHash(global);
  const keys = new Set([...Object.keys(global), ...Object.keys(fork.profile)]);
  return {
    outcome: fork.base === globalHash ? "needs-confirmation" : "conflict",
    id,
    globalHash,
    forkHash: cardHash(fork.profile),
    diff: [...keys]
      .filter(
        (k) =>
          JSON.stringify(global[k as keyof Card]) !==
          JSON.stringify(fork.profile[k as keyof Card]),
      )
      .sort(),
    global,
    fork: fork.profile,
  };
}

function promote(
  state: CatalogState,
  op: Extract<OwnerOp, { kind: "promote" }>,
): void {
  const proposal = promoteProposal(state, op.projectId, op.id);
  if (proposal.outcome === "conflict")
    refuse(
      "conflict",
      `The global card ${op.id} changed after the fork; nothing was written. Compare both versions with the owner.`,
      { global: proposal.global, fork: proposal.fork },
    );
  if (
    proposal.globalHash !== op.globalHash ||
    proposal.forkHash !== op.forkHash
  )
    refuse(
      "stale",
      `Card ${op.id} changed since the confirmation; request the promotion again.`,
    );
  const at = state.cards.findIndex((c) => c.id === op.id);
  state.cards[at] = proposal.fork;
  delete state.projects[op.projectId]!.forks[op.id];
}

function parseCard(card: unknown): Card {
  const parsed = cardSchema.safeParse(card);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    refuse("invalid", `${issue.path.join(".") || "card"}: ${issue.message}`);
  }
  return parsed.data as Card;
}

function saveCard(state: CatalogState, card: Card, projectId?: string): void {
  if (!projectId) {
    const at = state.cards.findIndex((c) => c.id === card.id);
    if (at >= 0) {
      state.cards[at] = card;
      return;
    }
    state.cards.push(card);
    // A new card joins the default pack and pack `all`; on an empty catalog it starts pack `all` as its default.
    if (!state.packs.length) {
      state.packs.push({
        id: "all",
        name: "All",
        description: "Every card.",
        cards: [],
        default: card.id,
      });
      state.defaultPack = "all";
    }
    for (const p of state.packs)
      if (
        (p.id === state.defaultPack || p.id === "all") &&
        !p.cards.includes(card.id)
      )
        p.cards.push(card.id);
    return;
  }
  const s = scope(state, projectId);
  if (s.forks[card.id]) {
    s.forks[card.id]!.profile = card;
    return;
  }
  const local = s.local.findIndex((c) => c.id === card.id);
  if (local >= 0) {
    s.local[local] = card;
    return;
  }
  if (state.cards.some((c) => c.id === card.id))
    refuse(
      "fork-required",
      `Card ${card.id} is Synced from the global catalog; fork it in ${projectId} or edit it globally.`,
    );
  s.local.push(card);
}

function removeCard(state: CatalogState, id: string, projectId?: string): void {
  if (!projectId) {
    globalCard(state, id);
    const owner = state.packs.find((p) => p.default === id);
    if (owner)
      refuse(
        "in-use",
        `Card ${id} is the default of pack ${owner.id}; choose another default first.`,
      );
    referenced(state, id);
    state.cards = state.cards.filter((c) => c.id !== id);
    for (const p of state.packs) p.cards = p.cards.filter((c) => c !== id);
    return;
  }
  const s = scope(state, projectId);
  if (s.forks[id])
    refuse(
      "invalid",
      `Card ${id} is forked in ${projectId}; revert it instead.`,
    );
  const at = s.local.findIndex((c) => c.id === id);
  if (at < 0)
    refuse(
      state.cards.some((c) => c.id === id) ? "fork-required" : "not-found",
      state.cards.some((c) => c.id === id)
        ? `Card ${id} is Synced; hide it in ${projectId} instead.`
        : `Card ${id} is not in ${projectId}.`,
    );
  if (scopeCatalog(state, projectId).default === id)
    refuse(
      "in-use",
      `Card ${id} is the default of ${projectId}; choose another default first.`,
    );
  referenced(state, id, projectId);
  s.local.splice(at, 1);
}

/** Refuse removing `id` while a stored row names it, whatever pack or scope is selected now: a fallback of any global card
 * (every pack), and in every project its stored default or a fallback of a fork or local card; a project whose local
 * card has the same id keeps resolving it, so it is skipped. A local card is checked against its project's effective
 * catalog and every stored fork and local card of the project (a fork outside the selected pack or hidden included).
 * Pack defaults are checked by the caller. */
function referenced(state: CatalogState, id: string, projectId?: string): void {
  const users: string[] = [];
  const fallbacks = (cards: Card[], where: string) => {
    for (const c of cards)
      if (c.id !== id && c.fallback.includes(id))
        users.push(`the fallback of ${c.id} (${where})`);
  };
  if (projectId) {
    const view = scopeCatalog(state, projectId),
      s = scope(state, projectId);
    if (view.default === id || s.default === id)
      users.push(`the default of ${projectId}`);
    fallbacks(
      [
        ...view.cards,
        ...s.local,
        ...Object.values(s.forks).map((f) => f.profile),
      ],
      projectId,
    );
  } else {
    fallbacks(state.cards, "global");
    for (const [scope, s] of Object.entries(state.projects)) {
      if (s.local.some((c) => c.id === id)) continue;
      if (s.default === id) users.push(`the default of ${scope}`);
      fallbacks(
        [...s.local, ...Object.values(s.forks).map((f) => f.profile)],
        scope,
      );
    }
  }
  const unique = [...new Set(users)];
  if (unique.length)
    refuse(
      "in-use",
      `Card ${id} is ${unique.join(", ")}; change ${unique.length === 1 ? "it" : "them"} first.`,
      { usedBy: unique },
    );
}

function setDefault(state: CatalogState, id: string, projectId?: string): void {
  const view = scopeCatalog(state, projectId);
  const card =
    view.cards.find((c) => c.id === id) ??
    refuse(
      "not-found",
      `Card ${id} is not in the ${projectId ?? "global"} catalog.`,
    );
  if (card.explicitOnly)
    refuse("invalid", `Card ${id} is explicit-only and cannot be the default.`);
  if (projectId) {
    scope(state, projectId).default = id;
    return;
  }
  pack(
    state,
    state.defaultPack ?? refuse("not-found", "There is no default pack."),
  ).default = id;
}

function hide(
  state: CatalogState,
  projectId: string,
  id: string,
  hidden: boolean,
): void {
  const s = scope(state, projectId);
  if (!hidden) {
    if (!s.hidden.includes(id))
      refuse("not-found", `Card ${id} is not hidden in ${projectId}.`);
    s.hidden = s.hidden.filter((h) => h !== id);
    return;
  }
  globalCard(state, id);
  if (s.hidden.includes(id)) return;
  const view = scopeCatalog(state, projectId);
  if (view.default === id)
    refuse(
      "in-use",
      `Card ${id} is the default of ${projectId}; choose another default first.`,
    );
  const user = view.cards.find((c) => c.id !== id && c.fallback.includes(id));
  if (user)
    refuse(
      "in-use",
      `Card ${id} is a fallback of ${user.id}; change that card first.`,
    );
  s.hidden.push(id);
}

function savePack(state: CatalogState, input: Pack): void {
  const parsed = packSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    refuse("invalid", `${issue.path.join(".") || "pack"}: ${issue.message}`);
  }
  const p = parsed.data!;
  for (const id of p.cards)
    if (!state.cards.some((c) => c.id === id))
      refuse("not-found", `Card ${id} does not exist.`);
  if (!p.cards.includes(p.default))
    refuse(
      "invalid",
      `The default ${p.default} must be one of the pack's cards.`,
    );
  const at = state.packs.findIndex((x) => x.id === p.id);
  if (at >= 0) state.packs[at] = p;
  else state.packs.push(p);
  state.defaultPack ??= p.id;
}

function removePack(state: CatalogState, id: string): void {
  pack(state, id);
  if (state.defaultPack === id)
    refuse("in-use", `Pack ${id} is the default pack; choose another first.`);
  const user = Object.entries(state.projects).find(([, s]) => s.pack === id);
  if (user)
    refuse(
      "in-use",
      `Project ${user[0]} uses pack ${id}; choose another pack there first.`,
    );
  state.packs = state.packs.filter((p) => p.id !== id);
}

function applyTemplate(
  state: CatalogState,
  name: string,
  mode?: "merge" | "replace",
): void {
  const template =
    TEMPLATES[name] ??
    refuse(
      "not-found",
      `Unknown template ${name}. Templates: ${Object.keys(TEMPLATES).join(", ")}`,
    );
  const edited = template.cards.filter((t) => {
    const existing = state.cards.find((c) => c.id === t.id);
    return existing && cardHash(existing) !== cardHash(t);
  });
  if (edited.length && !mode)
    refuse(
      "template-conflict",
      `Template ${name} would overwrite edited cards: ${edited.map((c) => c.id).join(", ")}. Choose merge (keep them) or replace.`,
      { cards: edited.map((c) => c.id) },
    );
  for (const t of template.cards) {
    const at = state.cards.findIndex((c) => c.id === t.id);
    if (at < 0) state.cards.push(structuredClone(t));
    else if (mode === "replace") state.cards[at] = structuredClone(t);
  }
  const p: Pack = {
    id: name,
    name: name[0]!.toUpperCase() + name.slice(1),
    description: `Template ${name}.`,
    cards: template.cards.map((c) => c.id),
    default: template.default,
  };
  const at = state.packs.findIndex((x) => x.id === name);
  if (at >= 0) state.packs[at] = p;
  else state.packs.push(p);
  state.defaultPack ??= name;
}

/** Limits and references every stored catalog keeps (64 cards, 16 packs, unique ids, pack members exist). */
export function validate(state: CatalogState): void {
  const ids = state.cards.map((c) => c.id);
  if (ids.length > MAX_CARDS)
    refuse("invalid", `The catalog holds at most ${MAX_CARDS} cards.`);
  if (new Set(ids).size !== ids.length)
    refuse("invalid", "Duplicate card ids.");
  if (state.packs.length > MAX_PACKS)
    refuse("invalid", `The catalog holds at most ${MAX_PACKS} packs.`);
  const packIds = state.packs.map((p) => p.id);
  if (new Set(packIds).size !== packIds.length)
    refuse("invalid", "Duplicate pack ids.");
  for (const p of state.packs)
    for (const id of p.cards)
      if (!ids.includes(id))
        refuse(
          "invalid",
          `Pack ${p.id} names card ${id}, which does not exist.`,
        );
  for (const p of state.packs)
    if (!p.cards.includes(p.default))
      refuse(
        "invalid",
        `The default ${p.default} of pack ${p.id} is not one of its cards.`,
      );
  if (state.defaultPack !== null && !packIds.includes(state.defaultPack))
    refuse("invalid", `Default pack ${state.defaultPack} does not exist.`);
  for (const [projectId, s] of Object.entries(state.projects)) {
    const local = s.local.map((c) => c.id);
    if (new Set(local).size !== local.length)
      refuse("invalid", `Duplicate local cards in ${projectId}.`);
    if (local.length > MAX_CARDS)
      refuse("invalid", `${projectId} holds at most ${MAX_CARDS} local cards.`);
    for (const [id, fork] of Object.entries(s.forks))
      if (fork.profile.id !== id)
        refuse(
          "invalid",
          `Fork ${id} in ${projectId} holds card ${fork.profile.id}.`,
        );
  }
}

const globalCard = (state: CatalogState, id: string): Card =>
  state.cards.find((c) => c.id === id) ??
  refuse("not-found", `Card ${id} is not in the global catalog.`);
const pack = (state: CatalogState, id: string): Pack =>
  state.packs.find((p) => p.id === id) ??
  refuse("not-found", `Pack ${id} does not exist.`);
const scope = (state: CatalogState, projectId: string): ProjectScope =>
  (state.projects[projectId] ??= { hidden: [], forks: {}, local: [] });
const sourceOf = (state: CatalogState, projectId: string, id: string) =>
  scopeCatalog(state, projectId).states[id]?.source;
/** The project's own copy of a card (fork or local); a Synced card needs a fork first. */
function editable(state: CatalogState, projectId: string, id: string): Card {
  const s = state.projects[projectId];
  const own = s?.forks[id]?.profile ?? s?.local.find((c) => c.id === id);
  if (own) return own;
  return refuse(
    state.cards.some((c) => c.id === id) ? "fork-required" : "not-found",
    state.cards.some((c) => c.id === id)
      ? `Card ${id} is Synced from the global catalog; fork it in ${projectId} or edit it globally.`
      : `Card ${id} is not in ${projectId}.`,
  );
}
