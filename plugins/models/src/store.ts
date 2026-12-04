// The catalog's persistence (design D3): tables `cards`, `packs`, `project_scopes`, `audit` and `meta` (mode, default
// pack, the import receipt) in the plugin database. A write replaces every catalog row in one transaction, guarded by
// the revision; there is no file machinery (lock, `.bak`, pending-operation recovery).
import { z } from "zod";
import {
  MAX_CARDS,
  MAX_PACKS,
  packSchema,
  scopeSchema,
  type CatalogState,
} from "./catalog-state";
import type { Db } from "./db";
import { cardSchema } from "./source-schema";
import type { Card } from "./types";

export type Mode = "mirror" | "authoritative";

/** What a confirmed import recorded: the source digest it read (the fingerprint `adopt` must match), when, and the
 * snapshot of the catalog the source files defined then, the base of the next three-way re-import (design D4). */
export interface ImportReceipt {
  fingerprint: string;
  importedAt: string;
  snapshot: CatalogState;
  /** Set by a release of authority: `adopt` refuses until a new confirmed import replaces this receipt. */
  released?: true;
}
const stateSchema = z
  .object({
    defaultPack: z.string().nullable(),
    cards: z.array(cardSchema).max(MAX_CARDS),
    packs: z.array(packSchema).max(MAX_PACKS),
    projects: z.record(z.string(), scopeSchema),
  })
  .strict();
const receiptSchema = z
  .object({
    fingerprint: z.string(),
    importedAt: z.string(),
    snapshot: stateSchema,
    released: z.literal(true).optional(),
  })
  .strict();

export interface AuditEntry {
  seq: number;
  time: string;
  action: string;
  body: Record<string, unknown>;
}

export class Store {
  constructor(
    private db: Db,
    private now: () => Date = () => new Date(),
  ) {}

  mode(): Mode {
    return this.meta("mode") === "authoritative" ? "authoritative" : "mirror";
  }
  setMode(mode: Mode): void {
    this.setMeta("mode", mode);
  }

  read(): CatalogState {
    const rows = (table: "cards" | "packs") =>
      (
        this.db
          .prepare(`SELECT body FROM ${table} ORDER BY position`)
          .all() as { body: string }[]
      ).map((r) => JSON.parse(r.body) as unknown);
    const scopes = this.db
      .prepare(
        "SELECT project_id, body FROM project_scopes ORDER BY project_id",
      )
      .all() as { project_id: string; body: string }[];
    return stateSchema.parse({
      defaultPack: this.meta("defaultPack") ?? null,
      cards: rows("cards"),
      packs: rows("packs"),
      projects: Object.fromEntries(
        scopes.map((s) => [s.project_id, JSON.parse(s.body)]),
      ),
    }) as CatalogState;
  }
  /** Whether any catalog row exists (an import or a template wrote one). */
  empty(): boolean {
    const count = (table: string) =>
      (
        this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
          n: number;
        }
      ).n;
    return (
      count("cards") === 0 &&
      count("packs") === 0 &&
      count("project_scopes") === 0
    );
  }

  /** Replace every catalog row with `state`. Call inside `transaction`. */
  write(state: CatalogState): void {
    const parsed = stateSchema.parse(state);
    for (const table of ["cards", "packs", "project_scopes"])
      this.db.prepare(`DELETE FROM ${table}`).run();
    const insert = (table: "cards" | "packs", rows: { id: string }[]) => {
      const statement = this.db.prepare(
        `INSERT INTO ${table} (id, position, body) VALUES (?, ?, ?)`,
      );
      rows.forEach((row, i) => statement.run(row.id, i, JSON.stringify(row)));
    };
    insert("cards", parsed.cards as Card[]);
    insert("packs", parsed.packs);
    const scope = this.db.prepare(
      "INSERT INTO project_scopes (project_id, body) VALUES (?, ?)",
    );
    for (const [id, body] of Object.entries(parsed.projects))
      scope.run(id, JSON.stringify(body));
    if (parsed.defaultPack === null) this.deleteMeta("defaultPack");
    else this.setMeta("defaultPack", parsed.defaultPack);
  }

  receipt(): ImportReceipt | undefined {
    const text = this.meta("import");
    return text
      ? (receiptSchema.parse(JSON.parse(text)) as ImportReceipt)
      : undefined;
  }
  setReceipt(receipt: ImportReceipt): void {
    this.setMeta("import", JSON.stringify(receiptSchema.parse(receipt)));
  }

  audit(action: string, body: Record<string, unknown>): void {
    this.db
      .prepare("INSERT INTO audit (time, action, body) VALUES (?, ?, ?)")
      .run(this.now().toISOString(), action, JSON.stringify(body));
  }
  auditLog(limit = 200): AuditEntry[] {
    return (
      this.db
        .prepare(
          "SELECT seq, time, action, body FROM audit ORDER BY seq DESC LIMIT ?",
        )
        .all(limit) as {
        seq: number;
        time: string;
        action: string;
        body: string;
      }[]
    ).map((r) => ({ ...r, body: JSON.parse(r.body) }));
  }

  /** Run `fn` in one immediate transaction: every write in it lands together or not at all. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  private meta(key: string): string | undefined {
    return (
      this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
        { value: string } | undefined
    )?.value;
  }
  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
  private deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }
}
