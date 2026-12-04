// Mirror mode (design D3): reads the WProjects profile files read-only and computes each scope's catalog as WProjects'
// `ProfilesStore.load` does. Opens files only for reading; never writes, creates or renames anything. A file is hashed
// again only when its size, modification time, change time or inode changed; its parse is cached by content hash.
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  effectiveProfiles,
  layerSchema,
  profilesSchema,
  type ProfilesFile,
  type ProfilesLayer,
} from "./source-schema";
import type { ScopeCatalog, SourceError, Warning } from "./types";

export const PROJECT_ID = /^proj_[a-zA-Z0-9]+$/;
const PENDING = [
  ["profile-seed-pending.json", "A profile seed is pending recovery"],
  ["profile-promote-pending.json", "A profile promotion is pending recovery"],
] as const;
const GLOBAL_FILE = "profiles.json";
const layerFile = (id: string) => `projects/${id}/profile-layer.json`;
const legacyFile = (id: string) => `projects/${id}/profiles.json`;

/** One file as last seen: `null` text means absent, or unreadable when `failed`. */
interface Seen {
  stamp: string;
  text: string | null;
  hash: string;
  failed?: true;
}
const present = (seen: Seen) => seen.text !== null || !!seen.failed;
/** A file of a project with no `projects/<id>/` directory: WProjects reads it as absent too. */
const ABSENT: Seen = { stamp: "absent", text: null, hash: "absent" };
type Parsed<T> = { value: T } | { error: SourceError };
/** One consistent read of every source file. `digest` changes exactly when some file's content (or presence) changed. */
export interface Sources {
  digest: string;
  projects: string[];
  /** `pack` names a pack to read instead of the scope's own (authoritative mode; the mirror has only `all`). */
  catalog(projectId?: string, pack?: string): ScopeCatalog;
}
/** The mirror's read, plus the parsed files behind a scope whose catalog has no `sourceError` (the import reads them). */
export interface MirrorSources extends Sources {
  /** The import fingerprint (design D2/D4): like `digest`, but over the files present only. A project directory without
   * either profile file is left out, so a new WProjects project (its brain lives in `projects/<id>/` too) does not
   * change it. `digest` keeps every entry, so the mirror revision is unchanged. */
  fingerprint: string;
  raw(projectId?: string): {
    global: ProfilesFile | null;
    layer: ProfilesLayer | null;
  };
}

const fieldPath = (parts: readonly PropertyKey[]) =>
  parts.reduce<string>(
    (out, part) =>
      typeof part === "number"
        ? `${out}[${part}]`
        : out
          ? `${out}.${String(part)}`
          : String(part),
    "",
  ) || "$";
const unreadable = (
  file: string,
  field: string,
  reason: string,
): SourceError => ({
  code: "source-unreadable",
  file,
  field,
  reason,
});
const envelopeCount = z.array(z.unknown()).max(20);

export class Mirror {
  private seen = new Map<string, Seen>();
  private parsed = new Map<string, Parsed<unknown>>();
  /** Content hashes computed so far (tests check that an unchanged stamp is not hashed again). */
  hashes = 0;
  constructor(private dataDir: string) {}

  async read(): Promise<MirrorSources> {
    let projects: string[] = [];
    try {
      projects = (
        await readdir(join(this.dataDir, "projects"), { withFileTypes: true })
      )
        .filter((d) => d.isDirectory() && PROJECT_ID.test(d.name))
        .map((d) => d.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const files = [
      GLOBAL_FILE,
      ...PENDING.map(([file]) => file),
      ...projects.flatMap((id) => [layerFile(id), legacyFile(id)]),
    ];
    const seen = new Map<string, Seen>();
    for (const file of files) seen.set(file, await this.look(file));
    for (const file of [...this.seen.keys()])
      if (!seen.has(file)) this.seen.delete(file);
    const entries = files.map((file) => [file, seen.get(file)!.hash]);
    const sha = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const bare = new Set(
      projects.filter(
        (id) =>
          seen.get(layerFile(id))!.hash === "absent" &&
          seen.get(legacyFile(id))!.hash === "absent",
      ),
    );
    const skipped = new Set(
      [...bare].flatMap((id) => [layerFile(id), legacyFile(id)]),
    );
    return {
      digest: sha(entries),
      fingerprint: sha(entries.filter(([file]) => !skipped.has(file!))),
      projects,
      catalog: (projectId) => this.catalog(seen, projectId),
      raw: (projectId) => this.raw(seen, projectId),
    };
  }

  private async look(file: string): Promise<Seen> {
    const path = join(this.dataDir, file);
    const code = (error: unknown) =>
      (error as NodeJS.ErrnoException).code ?? "unknown";
    let stamp: string;
    try {
      const s = await stat(path, { bigint: true });
      stamp = [s.size, s.mtimeNs, s.ctimeNs, s.ino].join(":");
    } catch (error) {
      stamp = code(error) === "ENOENT" ? "absent" : `failed:${code(error)}`;
    }
    const before = this.seen.get(file);
    if (before?.stamp === stamp && !before.failed) return before;
    let text: string | null = null,
      failed = stamp.startsWith("failed:");
    if (stamp !== "absent" && !failed)
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        failed = code(error) !== "ENOENT";
      }
    this.hashes++;
    const hash = failed
      ? "failed"
      : text === null
        ? "absent"
        : createHash("sha256").update(text).digest("hex");
    const seen: Seen = {
      stamp,
      text,
      hash,
      ...(failed ? { failed: true as const } : {}),
    };
    this.seen.set(file, seen);
    return seen;
  }

  private parse<T>(
    file: string,
    seen: Seen,
    schema: z.ZodType<T>,
  ): Parsed<T> | null {
    if (seen.failed)
      return { error: unreadable(file, "$", "Cannot read file") };
    if (seen.text === null) return null;
    const key = `${file}\0${seen.hash}`;
    let result = this.parsed.get(key) as Parsed<T> | undefined;
    if (!result) {
      let raw: unknown;
      try {
        raw = JSON.parse(seen.text);
        const parsed = schema.safeParse(raw);
        const issue = parsed.success ? undefined : parsed.error.issues[0]!;
        result = parsed.success
          ? { value: parsed.data }
          : { error: unreadable(file, fieldPath(issue!.path), issue!.message) };
      } catch {
        result = { error: unreadable(file, "$", "Invalid JSON") };
      }
      for (const old of this.parsed.keys())
        if (old.startsWith(`${file}\0`)) this.parsed.delete(old);
      this.parsed.set(key, result);
    }
    return result;
  }

  private raw(files: Map<string, Seen>, projectId?: string) {
    const value = <T>(parsed: Parsed<T> | null): T | null =>
      parsed && "value" in parsed ? parsed.value : null;
    const look = (file: string) => files.get(file) ?? ABSENT;
    const layerName = projectId ? layerFile(projectId) : undefined;
    return {
      global: value(
        this.parse<ProfilesFile>(
          GLOBAL_FILE,
          look(GLOBAL_FILE),
          profilesSchema,
        ),
      ),
      layer: layerName
        ? value(
            this.parse<ProfilesLayer>(layerName, look(layerName), layerSchema),
          )
        : null,
    };
  }

  private catalog(files: Map<string, Seen>, projectId?: string): ScopeCatalog {
    // Every listed project's files are in `files`; a project without a directory has no files (no path is opened).
    const seen = { get: (file: string) => files.get(file) ?? ABSENT };
    const empty = {
      implicit: false,
      default: null,
      cards: [],
      states: {},
      conflicts: [],
      hidden: [],
      warnings: [],
    };
    const scope = projectId ? { projectId } : {};
    const failed = (sourceError: SourceError): ScopeCatalog => ({
      ...scope,
      ...empty,
      sourceError,
    });
    for (const [file, reason] of PENDING)
      if (present(seen.get(file))) return failed(unreadable(file, "$", reason));
    const global = this.parse<ProfilesFile>(
      GLOBAL_FILE,
      seen.get(GLOBAL_FILE),
      profilesSchema,
    );
    if (global && "error" in global) return failed(global.error);
    const g = global?.value ?? null;
    if (!projectId) {
      if (!g) return { ...empty, implicit: true };
      const states = Object.fromEntries(
        g.profiles.map((r) => [
          r.id,
          { source: "synced" as const, globalChanged: false },
        ]),
      );
      return {
        ...empty,
        default: g.default,
        cards: g.profiles,
        states,
        warnings: defaultWarnings(g.profiles, g.default),
      };
    }
    const layerName = layerFile(projectId),
      legacyName = legacyFile(projectId);
    const layer = this.parse<ProfilesLayer>(
      layerName,
      seen.get(layerName),
      layerSchema,
    );
    if (layer && "error" in layer) return failed(layer.error);
    const l = layer?.value ?? null,
      legacy = present(seen.get(legacyName));
    if ((g && (l || !legacy)) || (!g && l)) {
      const base = g ?? {
        version: 1 as const,
        profiles: [],
        default: l?.default ?? "default",
        presets: [],
        minted: {},
      };
      const effective = effectiveProfiles(
        base,
        l ?? { hidden: [], forks: {}, local: [] },
      );
      const warnings: Warning[] =
        l && legacy
          ? [
              {
                code: "legacy-inactive",
                message: `Legacy ${legacyName} is inactive; the catalog resolves through ${layerName}.`,
              },
            ]
          : [];
      if (
        !g &&
        l &&
        !l.default &&
        l.local.length === 0 &&
        Object.keys(l.forks).length === 0
      )
        return { ...scope, ...empty, implicit: true, warnings };
      const count = envelopeCount.safeParse(effective.profiles);
      if (!count.success)
        return failed(
          unreadable(layerName, "profiles", count.error.issues[0]!.message),
        );
      return {
        ...scope,
        implicit: false,
        default: effective.default,
        cards: effective.profiles,
        states: effective.states,
        conflicts: effective.conflicts,
        hidden: l?.hidden ?? [],
        warnings: [
          ...warnings,
          ...defaultWarnings(effective.profiles, effective.default),
          ...effective.conflicts.map((id) => ({
            code: "local-conflict" as const,
            card: id,
            message: "Local profile conflicts with global profile",
          })),
        ],
      };
    }
    // The legacy per-project file: WProjects still reads it when no layer exists; daily has none (design § Context).
    if (legacy)
      return failed(
        unreadable(
          legacyName,
          "$",
          "legacy per-project catalog is not mirrored; open Project settings → Profiles in WProjects to migrate it",
        ),
      );
    return { ...scope, ...empty, implicit: true };
  }
}

export function defaultWarnings(
  cards: { id: string; explicitOnly: boolean }[],
  id: string,
): Warning[] {
  const card = cards.find((r) => r.id === id);
  if (!card)
    return [
      {
        code: "default-missing",
        message: "default profile does not exist",
        card: id,
      },
    ];
  if (card.explicitOnly)
    return [
      {
        code: "default-explicit-only",
        message: "default profile must not be explicitOnly",
        card: id,
      },
    ];
  return [];
}
