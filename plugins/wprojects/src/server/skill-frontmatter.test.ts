import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The host parses the frontmatter as YAML; a plain scalar with `: ` or ` #` fails to parse and the skill is dropped from the catalog
// (found live in the lab: configure() then selected an unknown skill and the thread got no skill and no tools).
const dir = join(import.meta.dirname, "../../skills");
// Size budgets in bytes; K is 1024 (the coordinator skill is "4K", the helper skill "2.25K"; each raised 0.25K by project-memory for its one memory line, the coordinator skill another 0.25K by coordinator-rotation for its one handoff line; the coordinator skill another 0.25K by coordination-design-v2 for its proactivity line and the 1–3 sentence reply rule, the coordinator skill another 0.25K by coordinator-reopen-waiver for its waiver and recent-reopen lines; the helper skill another 0.5K by long-command-rules for its wait checklist; the direction skill another 0.25K by observability-plan-contract for its plan line, which also adds the 3.5K wprojects-plan skill; the helper skill another 0.5K for its plan section; h1-native-leaf-notice: the direction skill another 0.25K for its notice line, the helper skill another 0.25K for its report and background-work rules; operating-model (docs/operating-model.md): the helper skill another 1K for its principles section; board-v12 slice 4: the helper skill another 0.5K for naming what a wait step awaits and the reviewer verdict line; w2-p16a: the helper skill another 0.5K for its takeover packet and admission-queue lines, the direction skill another 0.25K for reviewer reuse and the status pull; close-custody-check: the coordinator skill another 0.25K for its check, receipt and custody-lines example; any-provider-spawn: the helper skill another 0.75K for its any-provider delegation, permission and ACP outcome rules; coordinator-rhythm: the coordinator skill another 0.25K for its quiet, visible and slot turn line; simplify item 5: the coordinator skill another 0.25K for its one-mention-per-thread rule).
// plane-coordination adds its own 4K budget and the conditional memory and native-question rules.
const budget: Record<string, number> = { "plane-coordination": 4 * 1024, "wprojects-coordinator": 5.75 * 1024, "wprojects-direction": 4.5 * 1024, "wprojects-plan": 3.5 * 1024, "wprojects-thread": 5.75 * 1024 };
describe("plugin skill frontmatter", () => {
  for (const name of readdirSync(dir)) it(`${name} has a plain name and a one-line description the host can parse`, () => {
    const text = readFileSync(join(dir, name, "SKILL.md"), "utf8");
    const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
    expect(budget[name], `no size budget for ${name}`).toBeDefined();
    expect(Buffer.byteLength(text), `${name} is over its size budget`).toBeLessThanOrEqual(budget[name]!);
    expect(match).not.toBeNull();
    const fields = new Map(match![1]!.split("\n").map(line => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()] as const));
    expect([...fields.keys()]).toEqual(["name", "description"]);
    expect(fields.get("name")).toBe(name);
    const description = fields.get("description")!;
    expect(description.length).toBeGreaterThan(0);
    if (!/^["']/.test(description)) { expect(description).not.toMatch(/: |\s#/); expect(description).not.toMatch(/[`@%&*!|>{}\[\],]\s*$|^[`@%&*!|>{}\[\]]/); }
  });
});

it('the coordinator mentions each thread once per reply (owner, 2026-12-05: pills crowded coordinator chats)', () => {
  const skill = readFileSync(new URL('../../skills/wprojects-coordinator/SKILL.md', import.meta.url), 'utf8');
  expect(skill).toContain('One mention per thread per reply');
  expect(skill).not.toContain('once per thread. Posts');
});
