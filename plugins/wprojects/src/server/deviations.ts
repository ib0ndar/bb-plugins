// Recorded project deviations (openspec/changes/coordinator-reopen-waiver): the `## Deviations...` section of instructions.md.
// A verified close may waive the independent review for a listed entry. The coordinator is the brain's only editor, so an entry in the file
// proves nothing by itself: a waiver counts only while the section hash equals the stamp the owner's Brain save last wrote.
import { createHash } from "node:crypto";

/** The section from a `## Deviations...` heading to the next `#` or `##` heading, trimmed; null when there is none. */
export function deviationsSection(text: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex(line => /^## Deviations\b/.test(line));
  if (start < 0) return null;
  const length = lines.slice(start + 1).findIndex(line => /^#{1,2} /.test(line));
  return lines.slice(start, length < 0 ? undefined : start + 1 + length).join("\n").trim();
}

/** Entry ids: one bullet per entry, starting with the id in backticks (`` - `ui-no-review`: ... ``). */
export function deviationEntries(section: string): Set<string> {
  return new Set([...section.matchAll(/^[-*][ \t]+`([a-z0-9][a-z0-9-]{0,63})`/gm)].map(m => m[1]!));
}

export const deviationsHash = (text: string): string | null => {
  const section = deviationsSection(text);
  return section === null ? null : createHash("sha256").update(section).digest("hex");
};

/** The id is recorded in the instructions and the section is exactly what the owner last saved. */
export function deviationRecorded(text: string, stamp: unknown, id: string): boolean {
  const section = deviationsSection(text);
  return section !== null && typeof stamp === "string" && deviationsHash(text) === stamp && deviationEntries(section).has(id);
}
