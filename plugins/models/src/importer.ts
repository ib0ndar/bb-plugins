// Import and re-import (design D4): the catalog the WProjects files define, and the three-way comparison of the import
// snapshot (base), Models' current rows and the current source rows. Pure functions; no storage, no SDK.
import {
  emptyScope,
  EMPTY,
  MAX_CARDS,
  type CatalogState,
  type Pack,
  type ProjectScope,
} from "./catalog-state";
import type { MirrorSources } from "./mirror";
import type { Card } from "./types";

/** `recommendedUse` prefix of a routing card (design § Context): the only difference between the two row families. */
export const ROUTING_PREFIX =
  "Only in projects whose § Routing adopts model-routing";
export const ALL = "all";

/** Scopes the import cannot carry: a source file that does not parse resolves nothing, so it is never guessed. */
export function blockers(sources: MirrorSources): string[] {
  return [undefined, ...sources.projects].flatMap((id) =>
    sources.catalog(id).sourceError ? [id ?? "global"] : [],
  );
}

/** Why the source cannot be imported although every file reads: its global default is not one of its profiles, so pack
 * `all` would have no valid default. `undefined` when it can. */
export function invalidSource(sources: MirrorSources): string | undefined {
  const global = sources.raw().global;
  if (global && !global.profiles.some((c) => c.id === global.default))
    return `The WProjects default ${global.default} is not one of its profiles. Fix the default in Project settings → Profiles, then import.`;
  return undefined;
}

/** The catalog the source files define: global rows as cards, pack `all` (every global card, the global default; the
 * default pack, so every project reads it without selecting it), packs `roles` and `routing` offered, and each project's
 * layer carried whole, hidden forks included. Call only when `blockers` is empty. */
export function fromSources(sources: MirrorSources): CatalogState {
  const global = sources.raw().global;
  if (!global) {
    const projects: Record<string, ProjectScope> = {};
    for (const id of sources.projects) {
      const layer = sources.raw(id).layer;
      if (layer) projects[id] = scopeOf(layer);
    }
    return { ...EMPTY, projects };
  }
  const cards: Card[] = global.profiles;
  const ids = (list: Card[]) => list.map((c) => c.id);
  const routing = cards.filter((c) =>
    c.recommendedUse.startsWith(ROUTING_PREFIX),
  );
  const roles = cards.filter((c) => !routing.includes(c));
  const packs: Pack[] = [
    {
      id: ALL,
      name: "All",
      description: "Every card of the imported WProjects catalog.",
      cards: ids(cards),
      default: global.default,
    },
  ];
  if (roles.length)
    packs.push({
      id: "roles",
      name: "Roles",
      description:
        "Role cards (lead, builder, reviewer…) of the imported catalog.",
      cards: ids(roles),
      default: roles.some((c) => c.id === global.default)
        ? global.default
        : roles[0]!.id,
    });
  if (routing.length)
    packs.push({
      id: "routing",
      name: "Routing",
      description:
        "Routing cards for projects whose § Routing adopts model-routing.",
      cards: ids(routing),
      default: routing[0]!.id,
    });
  const projects: Record<string, ProjectScope> = {};
  for (const id of sources.projects) {
    const layer = sources.raw(id).layer;
    // No `pack`: every project reads the default pack `all`, as before, and the coordinator may still apply a pack once
    // (design D4/D6). A project without a layer gets no row.
    if (layer) projects[id] = scopeOf(layer);
  }
  return { defaultPack: ALL, cards, packs, projects };
}
function scopeOf(
  layer: NonNullable<ReturnType<MirrorSources["raw"]>["layer"]>,
): ProjectScope {
  return {
    ...(layer.default ? { default: layer.default } : {}),
    ...(layer.order ? { order: layer.order } : {}),
    hidden: layer.hidden,
    forks: layer.forks,
    local: layer.local,
  };
}

// ---- Three-way comparison ----------------------------------------------------------------------------------------

export type RowKind =
  "card" | "default" | "fork" | "local" | "hidden" | "order";
/** One comparable row: a global card, the global default (pack `all`), or a project's fork, local card, hidden mark,
 * default or order. Packs and pack selections exist only in Models and are kept as they are. */
interface Row {
  key: string;
  scope: string;
  kind: RowKind;
  id?: string;
}
type Rows = Map<string, { row: Row; value: unknown }>;

function rows(state: CatalogState): Rows {
  const out: Rows = new Map();
  const add = (row: Row, value: unknown) => out.set(row.key, { row, value });
  for (const card of state.cards)
    add(
      {
        key: `global:card:${card.id}`,
        scope: "global",
        kind: "card",
        id: card.id,
      },
      card,
    );
  const all = state.packs.find((p) => p.id === ALL);
  if (all)
    add(
      { key: "global:default", scope: "global", kind: "default" },
      all.default,
    );
  for (const [scope, s] of Object.entries(state.projects)) {
    for (const [id, fork] of Object.entries(s.forks))
      add({ key: `${scope}:fork:${id}`, scope, kind: "fork", id }, fork);
    for (const card of s.local)
      add(
        { key: `${scope}:local:${card.id}`, scope, kind: "local", id: card.id },
        card,
      );
    for (const id of s.hidden)
      add({ key: `${scope}:hidden:${id}`, scope, kind: "hidden", id }, true);
    if (s.default !== undefined)
      add({ key: `${scope}:default`, scope, kind: "default" }, s.default);
    if (s.order !== undefined)
      add({ key: `${scope}:order`, scope, kind: "order" }, s.order);
  }
  return out;
}
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

export interface Conflict {
  key: string;
  scope: string;
  kind: RowKind;
  id?: string;
  /** `null`: the row is absent (deleted) on that side. */
  base: unknown;
  models: unknown;
  source: unknown;
}
export type Choice = "models" | "source";
export interface Comparison {
  conflicts: Conflict[];
  /** The row keys a choice applies to: the conflicts and the rows changed only in WProjects. */
  choosable: string[];
  /** The merged catalog for the given per-row choices; throws `Unresolved` when a conflict has no choice. `models` on a
   * row changed only in WProjects keeps Models' row (how the owner resolves a `Problem`). */
  merge(choices: Record<string, Choice>): CatalogState;
  /** What the merge for `choices` keeps, takes and breaks: the one computation behind the dry run, the page's re-check
   * and confirm. Unchosen conflicts count as Keep Models. */
  check(choices: Record<string, Choice>): Check;
}
export interface Check {
  /** Rows changed only in Models, plus the rows changed only in WProjects the owner chose to keep (`keptSource`). */
  keptModels: number;
  /** Rows changed only in WProjects that the merge takes. */
  takenSource: number;
  keptSource: string[];
  /** What the merge would break that neither side breaks now; empty when the choices resolve everything. */
  problems: Problem[];
}
/** A reference or limit the merge would break (design D4): resolved by choosing Keep Models for `need` of `keys`. With
 * no `keys` only a fix in WProjects (or, after cutover, in Models) resolves it. */
export interface Problem {
  /** The breakage, stable across choices (`pack-default:<pack>:<card>`, `fallback:<scope>:<card>:<target>`,
   * `default:<scope>:<card>`, `card-limit`). */
  ref: string;
  code: "pack-default" | "fallback" | "default" | "card-limit";
  message: string;
  keys: string[];
  need: number;
}
export class Unresolved extends Error {
  constructor(readonly keys: string[]) {
    super(`Choose Keep Models or Take WProjects for: ${keys.join(", ")}`);
  }
}

/** Compare base (the last import's snapshot), mine (Models now) and theirs (the source now), row by row. A row changed
 * only in Models is kept, one changed only in the source is taken, one changed on both sides differently is a conflict;
 * a deletion is a change. With no earlier import the base is empty. */
export function compare(
  base: CatalogState,
  mine: CatalogState,
  theirs: CatalogState,
): Comparison {
  const b = rows(base),
    m = rows(mine),
    t = rows(theirs);
  let keptModels = 0;
  const conflicts: Conflict[] = [],
    take = new Map<string, { row: Row; value: unknown }>();
  for (const key of new Set([...b.keys(), ...m.keys(), ...t.keys()])) {
    const row = (b.get(key) ?? m.get(key) ?? t.get(key))!.row;
    const bv = b.get(key)?.value ?? null,
      mv = m.get(key)?.value ?? null,
      tv = t.get(key)?.value ?? null;
    const mineChanged = !same(mv, bv),
      theirsChanged = !same(tv, bv);
    if (!theirsChanged || same(mv, tv)) {
      if (mineChanged && !same(mv, tv)) keptModels++;
      continue;
    }
    if (!mineChanged) {
      take.set(key, { row, value: tv });
      continue;
    }
    conflicts.push({
      key,
      scope: row.scope,
      kind: row.kind,
      ...(row.id ? { id: row.id } : {}),
      base: bv,
      models: mv,
      source: tv,
    });
  }
  return {
    conflicts,
    choosable: [...conflicts.map((c) => c.key), ...take.keys()],
    merge(choices) {
      const missing = conflicts.filter(
        (c) => choices[c.key] !== "models" && choices[c.key] !== "source",
      );
      if (missing.length) throw new Unresolved(missing.map((c) => c.key));
      return apply(choices).state;
    },
    check(choices) {
      const keptSource = [...take.keys()].filter(
        (k) => choices[k] === "models",
      );
      return {
        keptModels: keptModels + keptSource.length,
        takenSource: take.size - keptSource.length,
        keptSource,
        problems: problems(choices),
      };
    },
  };
  function problems(choices: Record<string, Choice>): Problem[] {
    const { state, applied } = apply(choices);
    const before = new Set([...broken(mine).keys(), ...broken(theirs).keys()]);
    const out: Problem[] = [];
    for (const [ref, { message, rows: causes }] of broken(state))
      if (!before.has(ref)) {
        const keys = causes.filter((k) => applied.has(k));
        out.push({
          ref,
          code: ref.split(":")[0] as Problem["code"],
          message: keys.length
            ? `${message} Choose Keep Models for ${keys.join(" or ")}.`
            : `${message} Fix it in WProjects and import again.`,
          keys,
          need: keys.length ? 1 : 0,
        });
      }
    const excess = state.cards.length - Math.max(MAX_CARDS, mine.cards.length);
    if (excess > 0) {
      const added = state.cards
        .map((c) => `global:card:${c.id}`)
        .filter((k) => applied.has(k) && !m.has(k));
      out.push({
        ref: "card-limit",
        code: "card-limit",
        message: `The merge would hold ${state.cards.length} cards (at most ${MAX_CARDS}). Choose Keep Models for ${excess} of the cards added in WProjects: ${added.join(", ")}.`,
        keys: added,
        need: excess,
      });
    }
    return out;
  }
  /** The merge: source-only rows unless kept from Models, and conflicts chosen as WProjects; `applied` names them. */
  function apply(choices: Record<string, Choice>) {
    const state = structuredClone(mine);
    const applied = new Set<string>();
    const set = (key: string, row: Row, value: unknown) => {
      setRow(state, row, value);
      applied.add(key);
    };
    for (const [key, { row, value }] of take)
      if (choices[key] !== "models") set(key, row, value);
    for (const c of conflicts)
      if (choices[c.key] === "source")
        set(c.key, t.get(c.key)?.row ?? m.get(c.key)!.row, c.source);
    return { state, applied };
  }
}

/** Every dangling reference of a catalog, keyed so the same breakage compares across states, with the rows that cause
 * it: a pack default outside its pack, a fallback to a card its scope does not hold, a project default that is not a
 * card of the project. */
function broken(
  state: CatalogState,
): Map<string, { message: string; rows: string[] }> {
  const out = new Map<string, { message: string; rows: string[] }>();
  const global = new Set(state.cards.map((c) => c.id));
  for (const p of state.packs)
    if (!p.cards.includes(p.default) || !global.has(p.default))
      out.set(`pack-default:${p.id}:${p.default}`, {
        message: `Pack ${p.id} would keep default ${p.default}, which is no longer one of its cards.`,
        rows: [
          `global:card:${p.default}`,
          ...(p.id === ALL ? ["global:default"] : []),
        ],
      });
  const fallbacks = (
    scope: string,
    cards: Card[],
    has: Set<string>,
    key: (id: string) => string,
  ) => {
    for (const c of cards)
      for (const f of c.fallback)
        if (!has.has(f))
          out.set(`fallback:${scope}:${c.id}:${f}`, {
            message: `Card ${c.id} (${scope}) would fall back to ${f}, which ${scope === "global" ? "the catalog" : scope} no longer holds.`,
            rows: [
              key(c.id),
              `global:card:${f}`,
              ...(scope === "global" ? [] : [`${scope}:local:${f}`]),
            ],
          });
  };
  fallbacks("global", state.cards, global, (id) => `global:card:${id}`);
  for (const [scope, s] of Object.entries(state.projects)) {
    const has = new Set([...global, ...s.local.map((c) => c.id)]);
    fallbacks(scope, s.local, has, (id) => `${scope}:local:${id}`);
    fallbacks(
      scope,
      Object.values(s.forks).map((f) => f.profile),
      has,
      (id) => `${scope}:fork:${id}`,
    );
    if (s.default !== undefined && !has.has(s.default))
      out.set(`default:${scope}:${s.default}`, {
        message: `Project ${scope} would keep default ${s.default}, which it no longer holds.`,
        rows: [
          `${scope}:default`,
          `global:card:${s.default}`,
          `${scope}:local:${s.default}`,
        ],
      });
  }
  return out;
}

/** Write one row into `state` (`null` deletes it). A new global card joins pack `all`; a deleted one leaves every pack. */
function setRow(state: CatalogState, row: Row, value: unknown): void {
  if (row.scope === "global") {
    if (row.kind === "default") {
      const all = state.packs.find((p) => p.id === ALL);
      if (all && typeof value === "string") all.default = value;
      return;
    }
    const at = state.cards.findIndex((c) => c.id === row.id);
    if (value === null) {
      if (at >= 0) state.cards.splice(at, 1);
      for (const pack of state.packs)
        pack.cards = pack.cards.filter((id) => id !== row.id);
      return;
    }
    if (at >= 0) state.cards[at] = value as Card;
    else {
      state.cards.push(value as Card);
      const all = state.packs.find((p) => p.id === ALL);
      if (all && !all.cards.includes(row.id!)) all.cards.push(row.id!);
    }
    return;
  }
  const scope = (state.projects[row.scope] ??= emptyScope());
  const id = row.id!;
  switch (row.kind) {
    case "fork":
      if (value === null) delete scope.forks[id];
      else scope.forks[id] = value as ProjectScope["forks"][string];
      return;
    case "local": {
      const at = scope.local.findIndex((c) => c.id === id);
      if (value === null) {
        if (at >= 0) scope.local.splice(at, 1);
      } else if (at >= 0) scope.local[at] = value as Card;
      else scope.local.push(value as Card);
      return;
    }
    case "hidden":
      scope.hidden = scope.hidden.filter((h) => h !== id);
      if (value !== null) scope.hidden.push(id);
      return;
    case "default":
      if (value === null) delete scope.default;
      else scope.default = value as string;
      return;
    case "order":
      if (value === null) delete scope.order;
      else scope.order = value as string[];
      return;
    default:
      return;
  }
}
