// The plugin database (`bb.storage.database()`, better-sqlite3): the part of its API Models uses, and the migrations.

export interface Statement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}
export interface Db {
  prepare(sql: string): Statement;
  transaction<T>(fn: () => T): { immediate(): T };
}

/** Append-only (design D3): never edit or reorder a shipped statement. The first one shipped with S1. */
export const MIGRATIONS = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
  // S3: the authoritative catalog. Each row's body is the JSON of one card, pack or project scope; `position` keeps order.
  "CREATE TABLE cards (id TEXT PRIMARY KEY, position INTEGER NOT NULL, body TEXT NOT NULL) STRICT",
  "CREATE TABLE packs (id TEXT PRIMARY KEY, position INTEGER NOT NULL, body TEXT NOT NULL) STRICT",
  "CREATE TABLE project_scopes (project_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT",
  "CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT NOT NULL, action TEXT NOT NULL, body TEXT NOT NULL) STRICT",
];
