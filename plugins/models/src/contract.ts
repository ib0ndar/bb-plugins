// Contract `models.v1` (design D2): the zod shapes of every method's input and result. `server.ts` registers them with
// the SDK; other plugins call them through `bb.sdk.plugins.callRpc({ pluginId: "models", method, input })`.
import { z } from "zod";
import { PROJECT_ID } from "./mirror";

export const CONTRACT = "models.v1" as const;
const header = {
  contract: z.literal(CONTRACT),
  mode: z.enum(["mirror", "authoritative"]),
  revision: z.number().int().nonnegative(),
};
const projectId = z.string().regex(PROJECT_ID);
const effort = z.object({
  min: z.string(),
  default: z.string(),
  max: z.string(),
});

const card = z.object({
  id: z.string(),
  name: z.string(),
  recommendedUse: z.string(),
  providerId: z.string(),
  model: z.string(),
  effort: effort.optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]),
  serviceTier: z.string().optional(),
  enabled: z.boolean(),
  fallback: z.array(z.string()),
  autoFallback: z.boolean(),
  explicitOnly: z.boolean(),
  maxConcurrent: z.number().int().nonnegative().optional(),
  source: z.enum(["synced", "forked", "local"]),
  globalChanged: z.boolean(),
  status: z.enum(["ready", "excluded"]),
  code: z.string().optional(),
  reason: z.string().optional(),
  /** Present with `code`: whether the exclusion can heal without a card change (see `transient` in `resolve`). */
  transient: z.boolean().optional(),
  suggestion: z.string().optional(),
  effortUnverified: z.literal(true).optional(),
});
const provider = z.object({
  id: z.string(),
  displayName: z.string(),
  family: z.string().nullable(),
  state: z.enum(["ready", "unavailable", "models-failed"]),
  loadError: z.object({ code: z.string(), message: z.string() }).optional(),
  permissionModes: z.array(z.string()),
  permissionEnforcement: z.enum(["host", "agent"]),
  serviceTiers: z.array(z.object({ id: z.string(), label: z.string() })),
  reasoningLevels: z.array(z.string()),
  modelCatalogScope: z.enum(["host", "workspace"]),
  models: z.array(
    z.object({
      model: z.string(),
      label: z.string(),
      reasoningDiscovery: z.enum(["known", "unknown"]),
      efforts: z.array(z.string()),
    }),
  ),
  readAt: z.string(),
});
const warning = z.object({
  code: z.string(),
  message: z.string(),
  card: z.string().optional(),
});
const sourceError = z.object({
  code: z.literal("source-unreadable"),
  file: z.string(),
  field: z.string(),
  reason: z.string(),
});
export const effectiveInput = z
  .object({
    projectId: projectId.optional(),
    pack: z.string().min(1).optional(),
    fresh: z.boolean().optional(),
  })
  .strict();
export const effectiveOutput = z.object({
  ...header,
  scope: z.string(),
  pack: z.string(),
  default: z.string().nullable(),
  implicit: z.boolean(),
  sourceError: sourceError.optional(),
  cards: z.array(card),
  providers: z.array(provider),
  /** `cache`: only providers read so far in this load (cards' providers and earlier fresh reads); `fresh`: every
   * provider bb lists, read now. */
  providerList: z.object({
    source: z.enum(["cache", "fresh"]),
    oldestReadAt: z.string().nullable(),
    ageSeconds: z.number().int().nonnegative().nullable(),
  }),
  warnings: z.array(warning),
});
const custom = z
  .object({
    providerId: z.string().min(1),
    model: z.string().min(1),
    effort: z.string().min(1).optional(),
    permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(),
  })
  .strict();
export const resolveInput = z
  .object({
    projectId: projectId.optional(),
    card: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    serviceTier: z.string().min(1).optional(),
    custom: custom.optional(),
  })
  .strict()
  .refine(
    (input) => !(input.card && input.custom),
    "name a card or a custom choice, not both",
  );
const candidate = z.object({
  card: z.string(),
  providerId: z.string(),
  model: z.string(),
  effort: z.string().nullable(),
  permissionMode: z.string().nullable(),
  serviceTier: z.string().optional(),
  fallbackFrom: z.string().optional(),
  clamped: z
    .object({ requested: z.string(), effective: z.string() })
    .optional(),
  effortIgnored: z.string().optional(),
  effortUnverified: z.literal(true).optional(),
});
export const resolveOutput = z.object({
  ...header,
  scope: z.string(),
  card: z.string(),
  candidates: z.array(candidate),
  /** `transient`: the skip can heal without a card change, so a caller should wait and retry rather than refuse
   * (plugins/projects/architecture-profiles-guidance.md § Reason codes): a provider-level code or an unreadable catalog
   * for a card; `models-failed:timeout|failed` for a custom choice. */
  skipped: z.array(
    z.object({
      card: z.string(),
      code: z.string(),
      reason: z.string(),
      transient: z.boolean(),
    }),
  ),
});
export const revisionInput = z.object({}).strict().nullish();
export const revisionOutput = z.object(header);
/** The cutover import as a dry run (screens.md § Import): per scope, the card ids by source and the hidden ids. A read
 * for the Models page; it writes nothing and confirms nothing. */
const choice = z.enum(["models", "source"]);
export const importPreviewInput = z
  .object({
    /** S3a: the owner's current per-row choices; the re-import counts and problems are computed for them. */
    choices: z.record(z.string(), choice).optional(),
  })
  .strict()
  .nullish();
export const importPreviewOutput = z.object({
  ...header,
  dryRun: z.literal(true),
  fingerprint: z.string(),
  defaultPack: z.string(),
  scopes: z.array(
    z.object({
      scope: z.string(),
      sourceError: sourceError.optional(),
      implicit: z.boolean(),
      default: z.string().nullable(),
      pack: z.string(),
      synced: z.array(z.string()),
      forked: z.array(z.string()),
      local: z.array(z.string()),
      hidden: z.array(z.string()),
      /** S3: hidden ids whose fork body the import carries (present only when there is one). */
      hiddenForks: z.array(z.string()).optional(),
    }),
  ),
  /** S3a: why confirm is refused although every file reads (`invalid`: the WProjects default is not one of its
   * profiles); absent when the import can go ahead. */
  blocked: z
    .object({ code: z.literal("invalid"), reason: z.string() })
    .optional(),
  /** S3, after a confirmed import: when, its fingerprint, and whether the source files still match it. */
  imported: z
    .object({
      at: z.string(),
      fingerprint: z.string(),
      sourceUnchanged: z.boolean(),
      /** Authority was released after this import: `adopt` refuses `import-released` until a new import. */
      released: z.literal(true).optional(),
    })
    .optional(),
  /** S3, after a confirmed import: the three-way comparison a re-import would apply for the input `choices` (design
   * D4). */
  reimport: z
    .object({
      /** Rows changed only in Models, plus `keptSource`. */
      keptModels: z.number().int().nonnegative(),
      takenSource: z.number().int().nonnegative(),
      /** Rows changed only in WProjects that the choices keep as Models has them. */
      keptSource: z.array(z.string()),
      conflicts: z.array(
        z.object({
          key: z.string(),
          scope: z.string(),
          kind: z.enum(["card", "default", "fork", "local", "hidden", "order"]),
          id: z.string().optional(),
          base: z.unknown(),
          models: z.unknown(),
          source: z.unknown(),
        }),
      ),
      /** What the merge for these choices would break (design D4); confirm is refused while any is listed. Choosing
       * Keep Models for `need` of `keys` resolves one (`need` 0: fix it in WProjects and import again). */
      problems: z.array(
        z.object({
          ref: z.string(),
          code: z.enum(["pack-default", "fallback", "default", "card-limit"]),
          message: z.string(),
          keys: z.array(z.string()),
          need: z.number().int().nonnegative(),
        }),
      ),
    })
    .optional(),
});
/** Why a mutation wrote nothing. `caller-refused` and `mirror-mode` come before any read of the catalog (S1); the rest are
 * S3's (design D2). */
export const REFUSAL_CODES = [
  "caller-refused",
  "mirror-mode",
  "import-missing",
  "import-stale",
  "import-released",
  "source-unreadable",
  "conflicts-unresolved",
  "revision-conflict",
  "invalid",
  "not-found",
  "fork-required",
  "in-use",
  "local-conflict",
  "template-conflict",
  "pack-already-set",
  "conflict",
  "stale",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];
export const refusalOutput = z.object({
  ...header,
  ok: z.literal(false),
  code: z.enum(REFUSAL_CODES),
  reason: z.string(),
  /** Code-specific data: `conflicts` keys for `conflicts-unresolved`, `cards` for `template-conflict`, both versions for
   * a promote `conflict`, `scopes` for `source-unreadable`. */
  detail: z.record(z.string(), z.unknown()).optional(),
});
const done = z.object({ ...header, ok: z.literal(true) });
const result = <T extends z.ZodRawShape>(extra: T) =>
  z.union([refusalOutput, done.extend(extra)]);
export const mutationOutput = result({});
const rawCard = z.record(z.string(), z.unknown());
const promoteProposal = z.object({
  outcome: z.enum(["needs-confirmation", "conflict"]),
  id: z.string(),
  globalHash: z.string(),
  forkHash: z.string(),
  diff: z.array(z.string()),
  global: rawCard,
  fork: rawCard,
});
/** `promoteRequest` without `confirmation` writes nothing and returns the proposal; with the owner's confirmation (bound
 * to both hashes, raised natively by WProjects in the requesting thread) it applies, or refuses `conflict`/`stale`. */
export const promoteOutput = result({
  proposal: promoteProposal.optional(),
  promoted: z.literal(true).optional(),
});
const slugId = z.string().min(1);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const mutationInputs = {
  fork: z.object({ projectId, id: slugId }).strict(),
  revert: z.object({ projectId, id: slugId }).strict(),
  promoteRequest: z
    .object({
      projectId,
      id: slugId,
      confirmation: z
        .object({
          globalHash: hash,
          forkHash: hash,
          interactionId: z.string().min(1),
        })
        .strict()
        .optional(),
    })
    .strict(),
  applyPack: z.object({ projectId, pack: slugId }).strict(),
  acknowledgeGlobalChange: z.object({ projectId, id: slugId }).strict(),
  adopt: z.object({ importFingerprint: z.string().min(1) }).strict(),
} as const;

// ---- Owner operations (client callers: the Models page; the CLI calls the service directly) ----------------------

const scoped = { projectId: projectId.optional() };
const id = { id: slugId };
/** One owner edit (spec § Owner editor and CLI parity). Cards and packs are validated by the editor, which names the
 * failing field. */
export const ownerOp = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("saveCard"), ...scoped, card: rawCard }).strict(),
  z
    .object({
      kind: z.literal("setEnabled"),
      ...scoped,
      ...id,
      enabled: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("removeCard"), ...scoped, ...id }).strict(),
  z.object({ kind: z.literal("setDefault"), ...scoped, ...id }).strict(),
  z
    .object({ kind: z.literal("hide"), projectId, ...id, hidden: z.boolean() })
    .strict(),
  z.object({ kind: z.literal("selectPack"), ...scoped, pack: slugId }).strict(),
  z.object({ kind: z.literal("savePack"), pack: rawCard }).strict(),
  z.object({ kind: z.literal("removePack"), ...id }).strict(),
  z.object({ kind: z.literal("fork"), projectId, ...id }).strict(),
  z.object({ kind: z.literal("revert"), projectId, ...id }).strict(),
  z.object({ kind: z.literal("acknowledge"), projectId, ...id }).strict(),
  z
    .object({
      kind: z.literal("promote"),
      projectId,
      ...id,
      globalHash: hash,
      forkHash: hash,
    })
    .strict(),
  z
    .object({
      kind: z.literal("applyTemplate"),
      template: slugId,
      mode: z.enum(["merge", "replace"]).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("reset"), ...scoped }).strict(),
]);
export type OwnerOpInput = z.infer<typeof ownerOp>;
/** `revision`: the revision the edit was drafted on; a newer one refuses `revision-conflict` (spec § Global catalog). */
export const editInput = z
  .object({ revision: z.number().int().nonnegative(), op: ownerOp })
  .strict();
/** The confirmed import: `fingerprint` from the dry run it was confirmed on; `choices` per conflicting row key. */
export const importConfirmInput = z
  .object({
    fingerprint: z.string().min(1),
    choices: z.record(z.string(), choice).optional(),
  })
  .strict();
export const importConfirmOutput = result({
  importedAt: z.string(),
  fingerprint: z.string(),
  keptModels: z.number().int().nonnegative(),
  takenSource: z.number().int().nonnegative(),
});
/** The promote proposal as a read (the page's confirmation dialog shows it and binds the apply to its hashes). */
export const promotePreviewInput = z.object({ projectId, id: slugId }).strict();
export const releaseInput = z.object({}).strict().nullish();
/** The stored catalog as the editor and `bb models export --json` read it (empty before an import). */
export const catalogInput = z.object({}).strict().nullish();
export const catalogOutput = z.object({
  ...header,
  defaultPack: z.string().nullable(),
  cards: z.array(rawCard),
  packs: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      cards: z.array(z.string()),
      default: z.string(),
    }),
  ),
  projects: z.record(z.string(), rawCard),
  imported: z.object({ at: z.string(), fingerprint: z.string() }).optional(),
  /** WProjects adopted in this load: releasing authority makes managed spawns refuse until a new import is adopted (D2). */
  adoptedInLoad: z.boolean(),
  templates: z.array(
    z.object({
      id: z.string(),
      cards: z.array(z.string()),
      default: z.string(),
    }),
  ),
});
export type MutationMethod = keyof typeof mutationInputs;
export type EffectiveInput = z.infer<typeof effectiveInput>;
export type EffectiveResult = z.infer<typeof effectiveOutput>;
export type ResolveRpcInput = z.infer<typeof resolveInput>;
export type ResolveResult = z.infer<typeof resolveOutput>;
export type ImportPreviewResult = z.infer<typeof importPreviewOutput>;
export type RevisionResult = z.infer<typeof revisionOutput>;
export type RefusalResult = z.infer<typeof refusalOutput>;
export type MutationResult = z.infer<typeof mutationOutput>;
export type PromoteResult = z.infer<typeof promoteOutput>;
export type ImportConfirmResult = z.infer<typeof importConfirmOutput>;
export type CatalogResult = z.infer<typeof catalogOutput>;
