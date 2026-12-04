// The catalog revision (design D2): one integer persisted in the plugin database, bumped when the source files' contents change or
// the card statuses of a scope whose providers were read change (the basis is stored with it). It survives reloads and never decreases.
// In mirror mode, before an import, this is the plugin's only persisted state.

import type { Db } from "./db";
export { MIGRATIONS } from "./db";
export type RevisionDb = Db;

/** What the revision was computed from: the source files' digest and each scope's card-status digest. */
export interface Basis {
  sources: string;
  scopes: Record<string, string>;
}

export class Revision {
  constructor(readonly db: RevisionDb) {}
  get value(): number {
    return Number(this.get("revision") ?? 0);
  }
  /** The revision after observing `sources` and the status digests of the scopes whose providers are read in this load.
   * It bumps when the source digest changed or an observed scope's statuses differ from the stored ones. A scope not
   * observed keeps its stored digest, so a reload (cold cache) changes nothing; a scope observed for the first time
   * since a source change is recorded without a bump. */
  observe(sources: string, scopes: Record<string, string>): number {
    return this.db
      .transaction(() => {
        const revision = this.value,
          stored = this.basis();
        const sourcesChanged = stored?.sources !== sources;
        const changed =
          sourcesChanged ||
          Object.entries(scopes).some(
            ([scope, digest]) =>
              stored!.scopes[scope] !== undefined &&
              stored!.scopes[scope] !== digest,
          );
        const next: Basis = {
          sources,
          scopes: { ...(sourcesChanged ? {} : stored!.scopes), ...scopes },
        };
        if (JSON.stringify(next) !== JSON.stringify(stored))
          this.set("revision-basis", JSON.stringify(next));
        if (!changed) return revision;
        this.set("revision", String(revision + 1));
        return revision + 1;
      })
      .immediate();
  }
  /** A write (design D2): the next revision, with the basis reset to the digest the current mode reads after the write,
   * so the next observation records the scopes without a second bump. Call inside the write's transaction. */
  bump(sources: string): number {
    const next = this.value + 1;
    this.set("revision", String(next));
    this.set("revision-basis", JSON.stringify({ sources, scopes: {} }));
    return next;
  }
  private basis(): Basis | undefined {
    try {
      const value = JSON.parse(this.get("revision-basis") ?? "null") as Basis;
      return value && typeof value.sources === "string" ? value : undefined;
    } catch {
      return undefined; // an older basis format: the next observation bumps once
    }
  }
  private get(key: string): string | undefined {
    return (
      this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
        { value: string } | undefined
    )?.value;
  }
  private set(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}
