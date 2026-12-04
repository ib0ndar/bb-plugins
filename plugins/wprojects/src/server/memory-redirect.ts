// Claude auto memory redirect (openspec/changes/project-memory): merges `autoMemoryDirectory` into a worktree's `.claude/settings.local.json`.
// Pure over a file port, so the SDK calls stay in the adapter. Other keys are kept and a file that changed since it was read is never overwritten.
import { createHash } from "node:crypto";

export const SETTINGS_RELATIVE = ".claude/settings.local.json";
export interface SettingsFile { read(): Promise<string | null>; write(text: string, expectedSha256: string | null): Promise<boolean> }
export type RedirectResult = "written" | "unchanged" | "unavailable";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

type Settings = Record<string, unknown>;
/** Returns the next settings object, "unchanged" when nothing is to be written, or "unavailable" when the content must not be touched. */
type Update = (settings: Settings) => Settings | "unchanged" | "unavailable";

/** One reread after a conflict; a second conflict or a file that is not a JSON object leaves the file alone. */
async function mergeSettings(file: SettingsFile, update: Update): Promise<RedirectResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let current: string | null;
    try { current = await file.read(); } catch { return "unavailable"; }
    let settings: Settings = {};
    if (current !== null && current.trim()) {
      try {
        const parsed: unknown = JSON.parse(current);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unavailable";
        settings = parsed as Settings;
      } catch { return "unavailable"; }
    }
    const next = update(settings);
    if (next === "unchanged" || next === "unavailable") return next;
    try { if (await file.write(JSON.stringify(next, null, 2) + "\n", current === null ? null : sha256(current))) return "written"; } catch { return "unavailable"; }
  }
  return "unavailable";
}

/** A different `autoMemoryDirectory` already in the file is another thread's redirect (a shared environment) or the owner's own setting: never replaced. */
export const mergeAutoMemoryDirectory = (file: SettingsFile, directory: string): Promise<RedirectResult> => mergeSettings(file, settings => {
  if (settings.autoMemoryDirectory === directory) return "unchanged";
  if (settings.autoMemoryDirectory !== undefined) return "unavailable";
  return { ...settings, autoMemoryDirectory: directory };
});

/** Drops the `permissions.deny` entries that `match` (rules an earlier plugin version wrote); the owner's entries and order stay, and an emptied `deny` or `permissions` is removed. A file without such rules, or with a `permissions`/`deny` of another shape, is left alone. */
export const dropDenyRules = (file: SettingsFile, match: (rule: string) => boolean): Promise<RedirectResult> => mergeSettings(file, settings => {
  const permissions = settings.permissions;
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) return "unchanged";
  const current = (permissions as Settings).deny;
  if (!Array.isArray(current)) return "unchanged";
  const deny = current.filter(rule => typeof rule !== "string" || !match(rule));
  if (deny.length === current.length) return "unchanged";
  const nextPermissions: Settings = { ...permissions as Settings, deny };
  if (!deny.length) delete nextPermissions.deny;
  const next: Settings = { ...settings, permissions: nextPermissions };
  if (!Object.keys(nextPermissions).length) delete next.permissions;
  return next;
});
