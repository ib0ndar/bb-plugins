// `bb models apply` (owner, one confirmation): a whole catalog file replaces the global catalog. This module parses and
// checks the file with named refusal codes, builds the state it means (project scopes reset or restored) and the diff the
// confirmation shows. Pure: no SDK, no storage; the service writes the result through the owner edit path.
import { z } from "zod";
import {
  MAX_CARDS,
  MAX_PACKS,
  emptyScope,
  packSchema,
  scopeSchema,
  type CatalogState,
  type ProjectScope,
} from "./catalog-state";
import { EditRefusal } from "./refusal";
import { cardSchema, slug } from "./source-schema";
import type { Card } from "./types";

/** Why a file cannot be applied. Raised before any confirmation; inside the write it surfaces as `invalid` with this code
 * in `detail.code`, so the `models.v1` refusal codes stay as they are. */
export type ApplyCode =
  | "invalid-file"
  | "duplicate-id"
  | "unknown-card"
  | "pack-default"
  | "unknown-pack"
  | "unknown-fallback"
  | "unknown-reference";
export class ApplyRefusal extends EditRefusal {
  constructor(
    readonly applyCode: ApplyCode,
    message: string,
    readonly field?: string,
  ) {
    super("invalid", message, { code: applyCode, ...(field ? { field } : {}) });
  }
}
const refuse = (code: ApplyCode, message: string, field?: string): never => {
  throw new ApplyRefusal(code, message, field);
};

/** The file: the stored shapes `bb models export --json` prints. Other top-level fields of an export are ignored. */
export const applyFileSchema = z.object({
  defaultPack: slug.nullable(),
  cards: z.array(cardSchema).max(MAX_CARDS),
  packs: z.array(packSchema).max(MAX_PACKS),
  projects: z.union([
    z.literal("reset-all"),
    z.record(z.string().min(1), scopeSchema),
  ]),
});
export type ApplyFile = {
  defaultPack: string | null;
  cards: Card[];
  packs: CatalogState["packs"];
  projects: "reset-all" | Record<string, ProjectScope>;
};

/** Parse the file text and check every reference; throws `ApplyRefusal`. */
export function parseApplyFile(text: string): ApplyFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return refuse(
      "invalid-file",
      `The file is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = applyFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const field = issue.path.join(".") || "(file)";
    return refuse("invalid-file", `${field}: ${issue.message}`, field);
  }
  const file = parsed.data as ApplyFile;
  check(file);
  return file;
}

function check(file: ApplyFile): void {
  const cardIds = new Set<string>();
  file.cards.forEach((c, i) => {
    if (cardIds.has(c.id))
      refuse("duplicate-id", `Card ${c.id} appears twice.`, `cards.${i}.id`);
    cardIds.add(c.id);
  });
  const packIds = new Set<string>();
  file.packs.forEach((p, i) => {
    if (packIds.has(p.id))
      refuse("duplicate-id", `Pack ${p.id} appears twice.`, `packs.${i}.id`);
    packIds.add(p.id);
    p.cards.forEach((id, j) => {
      if (!cardIds.has(id))
        refuse(
          "unknown-card",
          `Pack ${p.id} names card ${id}, which the file does not define.`,
          `packs.${i}.cards.${j}`,
        );
    });
    if (!p.cards.includes(p.default))
      refuse(
        "pack-default",
        `The default ${p.default} of pack ${p.id} is not one of its cards.`,
        `packs.${i}.default`,
      );
  });
  if (file.defaultPack !== null && !packIds.has(file.defaultPack))
    refuse(
      "unknown-pack",
      `Default pack ${file.defaultPack} is not one of the file's packs.`,
      "defaultPack",
    );
  file.cards.forEach((c, i) =>
    c.fallback.forEach((id, j) => {
      if (!cardIds.has(id))
        refuse(
          "unknown-fallback",
          `Card ${c.id} falls back to ${id}, which the file does not define.`,
          `cards.${i}.fallback.${j}`,
        );
    }),
  );
  if (file.projects === "reset-all") return;
  for (const [projectId, s] of Object.entries(file.projects)) {
    const at = `projects.${projectId}`;
    const unknown = (what: string, field: string): never =>
      refuse("unknown-reference", `${projectId}: ${what}.`, `${at}.${field}`);
    if (s.pack !== undefined && !packIds.has(s.pack))
      unknown(`pack ${s.pack} is not one of the file's packs`, "pack");
    const local = new Set<string>();
    s.local.forEach((c, i) => {
      if (local.has(c.id))
        refuse(
          "duplicate-id",
          `${projectId}: local card ${c.id} appears twice.`,
          `${at}.local.${i}.id`,
        );
      local.add(c.id);
    });
    for (const [id, fork] of Object.entries(s.forks)) {
      if (!cardIds.has(id))
        unknown(
          `fork ${id} names a card the file does not define`,
          `forks.${id}`,
        );
      if (fork.profile.id !== id)
        refuse(
          "invalid-file",
          `${projectId}: fork ${id} holds card ${fork.profile.id}.`,
          `${at}.forks.${id}.profile.id`,
        );
    }
    const known = new Set([...cardIds, ...local]);
    s.hidden.forEach((id, i) => {
      if (!cardIds.has(id))
        unknown(
          `hidden ${id} names a card the file does not define`,
          `hidden.${i}`,
        );
    });
    if (s.default !== undefined && !known.has(s.default))
      unknown(`default ${s.default} names an unknown card`, "default");
    (s.order ?? []).forEach((id, i) => {
      if (!known.has(id))
        unknown(`order names unknown card ${id}`, `order.${i}`);
    });
    const own: [string, Card][] = [
      ...s.local.map((c, i): [string, Card] => [`local.${i}`, c]),
      ...Object.entries(s.forks).map(([id, f]): [string, Card] => [
        `forks.${id}.profile`,
        f.profile,
      ]),
    ];
    for (const [field, c] of own)
      c.fallback.forEach((id, j) => {
        if (!known.has(id))
          unknown(
            `card ${c.id} falls back to unknown card ${id}`,
            `${field}.fallback.${j}`,
          );
      });
  }
}

/** The state `file` means on top of `current`: its global catalog, and the projects restored as the file has them or,
 * with `reset-all`, every project scope of `current` back to all-Synced (no pack, default, order, forks, local, hidden). */
export function applyTarget(
  current: CatalogState,
  file: ApplyFile,
): CatalogState {
  check(file);
  return structuredClone({
    defaultPack: file.defaultPack,
    cards: file.cards,
    packs: file.packs,
    projects:
      file.projects === "reset-all"
        ? Object.fromEntries(
            Object.keys(current.projects).map((id) => [id, emptyScope()]),
          )
        : file.projects,
  });
}

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}
export interface ApplyWarning {
  code: string;
  card: string;
  reason: string;
  scopes: string[];
}
export interface ApplyDiff {
  cards: {
    added: string[];
    removed: string[];
    changed: { id: string; fields: FieldChange[] }[];
    reordered: boolean;
  };
  packs: {
    added: string[];
    removed: string[];
    changed: { id: string; fields: FieldChange[] }[];
    reordered: boolean;
  };
  defaultPack: { from: string | null; to: string | null } | null;
  projects: {
    mode: "reset-all" | "restore";
    changed: {
      projectId: string;
      change: "reset" | "restored" | "added" | "removed";
      loses: string[];
      gains: string[];
    }[];
  };
  warnings: ApplyWarning[];
  /** Nothing would change: apply writes nothing. */
  empty: boolean;
}

/** Stable JSON (sorted keys, arrays in order) for equality. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        )
      : v,
  );
const same = (a: unknown, b: unknown) => stable(a) === stable(b);

function fields<T extends object>(from: T, to: T): FieldChange[] {
  const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort();
  return keys
    .filter((k) => !same(from[k as keyof T], to[k as keyof T]))
    .map((k) => ({
      field: k,
      from: from[k as keyof T] ?? null,
      to: to[k as keyof T] ?? null,
    }));
}
function rows<T extends { id: string }>(from: T[], to: T[]) {
  const before = new Map(from.map((r) => [r.id, r]));
  const after = new Map(to.map((r) => [r.id, r]));
  const kept = (list: T[], other: Map<string, T>) =>
    list.filter((r) => other.has(r.id)).map((r) => r.id);
  return {
    added: to.filter((r) => !before.has(r.id)).map((r) => r.id),
    removed: from.filter((r) => !after.has(r.id)).map((r) => r.id),
    changed: to
      .filter((r) => before.has(r.id) && !same(before.get(r.id), r))
      .map((r) => ({ id: r.id, fields: fields(before.get(r.id)!, r) })),
    reordered: !same(kept(from, after), kept(to, before)),
  };
}

/** What a scope holds beyond all-Synced: one row per pack, default, order, fork, local card and hidden id, with its
 * label and content, so a changed row shows as lost and gained. */
function scopeRows(s: ProjectScope): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>();
  const put = (key: string, label: string, value: unknown) =>
    out.set(key, [label, stable(value)]);
  if (s.pack !== undefined) put("pack", `pack ${s.pack}`, s.pack);
  if (s.default !== undefined)
    put("default", `default ${s.default}`, s.default);
  if (s.order !== undefined) put("order", "order", s.order);
  for (const [id, f] of Object.entries(s.forks))
    put(`fork:${id}`, `fork ${id}`, f);
  for (const c of s.local) put(`local:${c.id}`, `local ${c.id}`, c);
  for (const id of s.hidden) put(`hidden:${id}`, `hidden ${id}`, id);
  return out;
}

/** The diff between the stored catalog and the target. `warnings` come from the caller (provider state). */
export function applyDiff(
  current: CatalogState,
  next: CatalogState,
  mode: "reset-all" | "restore",
  warnings: ApplyWarning[] = [],
): ApplyDiff {
  const changed: ApplyDiff["projects"]["changed"] = [];
  const ids = [
    ...new Set([
      ...Object.keys(current.projects),
      ...Object.keys(next.projects),
    ]),
  ].sort();
  for (const projectId of ids) {
    const before = current.projects[projectId],
      after = next.projects[projectId];
    if (before && after && same(before, after)) continue;
    const a = scopeRows(before ?? emptyScope()),
      b = scopeRows(after ?? emptyScope());
    const lost = (x: typeof a, y: typeof a) =>
      [...x].filter(([k, [, v]]) => y.get(k)?.[1] !== v).map(([, [l]]) => l);
    changed.push({
      projectId,
      change: !after
        ? "removed"
        : !before
          ? "added"
          : mode === "reset-all"
            ? "reset"
            : "restored",
      loses: lost(a, b),
      gains: lost(b, a),
    });
  }
  const cards = rows(current.cards, next.cards),
    packs = rows(current.packs, next.packs);
  const defaultPack =
    current.defaultPack === next.defaultPack
      ? null
      : { from: current.defaultPack, to: next.defaultPack };
  const empty =
    !cards.added.length &&
    !cards.removed.length &&
    !cards.changed.length &&
    !cards.reordered &&
    !packs.added.length &&
    !packs.removed.length &&
    !packs.changed.length &&
    !packs.reordered &&
    !defaultPack &&
    !changed.length;
  return {
    cards,
    packs,
    defaultPack,
    projects: { mode, changed },
    warnings,
    empty,
  };
}

const show = (v: unknown) =>
  v === null || v === undefined ? "none" : JSON.stringify(v);
/** What an added card is, so the owner sees it in the confirmation and not only its id. */
const addedCard = (c: Card) =>
  [
    JSON.stringify(c.name),
    `${c.providerId}/${c.model}`,
    c.effort
      ? `effort ${c.effort.min}..${c.effort.max}, default ${c.effort.default}`
      : "no effort",
    `permission ${c.permissionMode}`,
    c.enabled ? "enabled" : "disabled",
    ...(c.fallback.length ? [`fallback ${c.fallback.join(", ")}`] : []),
  ].join("; ");

/** The diff as lines: the dry run's output and the confirmation's `diff`. `cards` are the target's cards, for the
 * content of added ones. */
export function diffLines(diff: ApplyDiff, cards: Card[] = []): string[] {
  if (diff.empty) return ["No changes: the catalog already equals the file."];
  const out: string[] = [];
  const section = (
    kind: "card" | "pack",
    d: ApplyDiff["cards"] | ApplyDiff["packs"],
  ) => {
    for (const id of d.added) {
      const c = kind === "card" ? cards.find((x) => x.id === id) : undefined;
      out.push(`+ ${kind} ${id}` + (c ? `: ${addedCard(c)}` : ""));
    }
    for (const id of d.removed) out.push(`- ${kind} ${id}`);
    for (const c of d.changed)
      out.push(
        `~ ${kind} ${c.id}: ${c.fields.map((f) => `${f.field} ${show(f.from)} → ${show(f.to)}`).join("; ")}`,
      );
    if (d.reordered) out.push(`~ ${kind} order changed`);
  };
  section("card", diff.cards);
  section("pack", diff.packs);
  if (diff.defaultPack)
    out.push(
      `~ default pack ${diff.defaultPack.from ?? "none"} → ${diff.defaultPack.to ?? "none"}`,
    );
  for (const p of diff.projects.changed)
    out.push(
      `~ project ${p.projectId} ${p.change}` +
        (p.loses.length ? `; loses ${p.loses.join(", ")}` : "") +
        (p.gains.length ? `; gains ${p.gains.join(", ")}` : ""),
    );
  for (const w of diff.warnings)
    out.push(
      `! warning ${w.card} would be excluded (${w.code}: ${w.reason}) in ${w.scopes.join(", ")}`,
    );
  return out;
}

/** Lines that fit in `maxBytes` of UTF-8 (bb caps a confirmation payload at 64 KiB); the rest is named, not shown. */
export function capLines(lines: string[], maxBytes = 48 * 1024): string[] {
  const out: string[] = [];
  let used = 0;
  for (const [i, line] of lines.entries()) {
    used += Buffer.byteLength(JSON.stringify(line), "utf8") + 1;
    if (used > maxBytes) {
      out.push(
        `… ${lines.length - i} more lines: run with --dry-run for the full diff.`,
      );
      break;
    }
    out.push(line);
  }
  return out;
}

/** The audit's counts of an applied file. */
export const applyCounts = (file: ApplyFile) => ({
  cards: file.cards.length,
  packs: file.packs.length,
  projects:
    file.projects === "reset-all"
      ? ("reset-all" as const)
      : Object.keys(file.projects).length,
});
