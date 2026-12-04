// Removal of the former coordinator source guard (bdfb3ee9 … 4f352c85, openspec change `coordinator-source-guard`, withdrawn).
// Owner 2026-11-20 (`qst_2j25x9kqs6`): the coordinator has no technical bans on what it can run; `wprojects-coordinator` § Look
// recommends routing source work to directions instead. Earlier versions merged deny rules into the coordinator environment's
// `.claude/settings.local.json`; this recognises exactly those rules so they can be dropped while the owner's own entries stay.
// Once every coordinator settings file is clean this module and its call can go.

/** Bash rules any guarded version wrote: bdfb3ee9 also denied the file readers (dropped by 7548d099 without a stale list), and `git log` stayed until cd5b910d. */
const BASH_RULES = new Set(["git diff", "git show", "npm", "npx", "vitest", "tsc", "node", "python", "git log", "grep", "rg", "find", "cat", "head", "tail", "sed"].map(c => `Bash(${c}:*)`));

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Null for a path that is not absolute: no guard rule could have been written for it. */
const root = (envPath: string): string | null => envPath.startsWith("/") && !envPath.startsWith("//") ? `/${envPath.replace(/\/+$/, "")}` : null;

/** Whether `rule` is one the source guard wrote for the checkout at `envPath`: its Bash rules, `Edit(.claude/**)`, the whole-checkout Read rule or a Read rule of one top-level directory of that checkout. */
export function sourceGuardRuleMatcher(envPath: string): (rule: string) => boolean {
  const base = root(envPath);
  const read = base === null ? null : new RegExp(`^Read\\(${escape(base)}(/[A-Za-z0-9_][A-Za-z0-9._-]*)?/\\*\\*\\)$`);
  return rule => BASH_RULES.has(rule) || rule === "Edit(.claude/**)" || (read !== null && read.test(rule));
}
