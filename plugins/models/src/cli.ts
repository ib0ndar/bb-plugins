// The CLI `bb models` (design D2, D4; spec § Owner editor and CLI parity): reads, the import, release of authority,
// export and every owner edit, through the same service operations the page uses. A change to the global catalog needs
// the owner's native confirmation in the calling thread; a project change asks for it when run from a thread.
// `server.ts` passes the SDK's `PluginCliError` and `bb.ui.requestInput` as `kit`, so this module stays SDK-free.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ApplyRefusal,
  capLines,
  diffLines,
  parseApplyFile,
  type ApplyFile,
} from "./apply";
import type { EffectiveResult, MutationResult, OwnerOpInput } from "./contract";
import { isGlobal } from "./editor";
import type { Choice } from "./importer";
import { PROJECT_ID } from "./mirror";
import { MIRROR_REFUSAL, type Confirmed, type ModelsService } from "./service";
import { scopeOf } from "./views";

type Options = Record<string, string | boolean | undefined>;
interface Ctx {
  cwd?: string;
  projectId?: string;
  threadId?: string;
  signal?: AbortSignal;
}
interface Result {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}
export interface CliKit {
  fail(message: string, exitCode: number, hint?: string): Error;
  confirm(
    threadId: string,
    title: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    confirmed: boolean;
    interactionId: string | null;
    outcome: string;
  }>;
}
const OWNER = { kind: "client" } as const;
type Input = { options: Options; positionals: Record<string, unknown> };

const json = (value: unknown): Result => ({
  exitCode: 0,
  stdout: JSON.stringify(value, null, 2) + "\n",
});
const scopeOptions = {
  project: {
    type: "string",
    description:
      "Project id (proj_…); default: the calling thread's project, else global.",
  },
  global: { type: "boolean", description: "Read the global catalog." },
  json: { type: "boolean", description: "Print JSON." },
} as const;

/** The scopes a command reads: `--all` every project plus global, `--global`, `--project`, else the caller's project. */
async function scopes(
  service: ModelsService,
  options: Options,
  ctx: Ctx,
  kit: CliKit,
): Promise<(string | undefined)[]> {
  const project = options.project as string | undefined;
  if (project !== undefined && !PROJECT_ID.test(project))
    throw kit.fail(
      `Not a project id: ${project}`,
      2,
      "Project ids look like proj_abc123.",
    );
  if (options.all) return [undefined, ...(await service.sources()).projects];
  if (options.global) return [undefined];
  return [project ?? scopeOf(ctx.projectId)];
}
const scopeArg = (projectId: string | undefined) =>
  projectId ? { projectId } : {};

function cardLines(result: EffectiveResult): string[] {
  const head = `${result.scope}: default ${result.default ?? "none"}${result.implicit ? " (implicit: no catalog)" : ""}, revision ${result.revision}, mode ${result.mode}`;
  if (result.sourceError)
    return [
      head,
      `  source-unreadable ${result.sourceError.file}: ${result.sourceError.field}: ${result.sourceError.reason}`,
    ];
  const excluded = result.cards.filter((c) => c.status === "excluded").length;
  return [
    head + (excluded ? `, ${excluded} excluded` : ""),
    ...result.cards.map(
      (c) =>
        `  ${c.id} ${c.providerId}/${c.model}${c.effort ? ` ${c.effort.min}..${c.effort.default}..${c.effort.max}` : ""} ${c.permissionMode} ${c.source}${c.globalChanged ? " (global changed)" : ""} ${c.status}${c.code ? ` ${c.code}${c.transient ? " (transient)" : ""}: ${c.reason}` : ""}${c.suggestion ? ` [suggestion ${c.suggestion}]` : ""}`,
    ),
    ...result.warnings.map((w) => `  warning ${w.code}: ${w.message}`),
  ];
}

export function commands(service: ModelsService, kit: CliKit) {
  return {
    list: {
      summary: "List the effective cards of a scope with their status",
      options: {
        ...scopeOptions,
        all: {
          type: "boolean",
          description: "Every project and the global catalog.",
        },
      },
      async run(input: { options: Options }, ctx: Ctx): Promise<Result> {
        const results = [];
        for (const projectId of await scopes(service, input.options, ctx, kit))
          results.push(await service.effective(scopeArg(projectId)));
        if (input.options.json)
          return json(input.options.all ? results : results[0]);
        return {
          exitCode: 0,
          stdout: results.flatMap(cardLines).join("\n") + "\n",
        };
      },
    },
    show: {
      summary: "Show one card with its status",
      options: scopeOptions,
      positionals: [{ name: "id", description: "Card id", required: true }],
      async run(
        input: { options: Options; positionals: Record<string, unknown> },
        ctx: Ctx,
      ): Promise<Result> {
        const [projectId] = await scopes(service, input.options, ctx, kit);
        const result = await service.effective(scopeArg(projectId)),
          id = input.positionals.id as string;
        const card = result.cards.find((c) => c.id === id);
        if (!card)
          throw kit.fail(
            `Card ${id} is not in ${result.scope}`,
            1,
            "Run bb models list to see the cards.",
          );
        const out = {
          contract: result.contract,
          mode: result.mode,
          revision: result.revision,
          scope: result.scope,
          card,
        };
        return input.options.json
          ? json(out)
          : { exitCode: 0, stdout: JSON.stringify(card, null, 2) + "\n" };
      },
    },
    validate: {
      summary:
        "Read every provider fresh and check every card; exit 1 when a card is excluded",
      options: {
        ...scopeOptions,
        all: {
          type: "boolean",
          description: "Every project and the global catalog.",
        },
      },
      async run(input: { options: Options }, ctx: Ctx): Promise<Result> {
        const results = [];
        for (const projectId of await scopes(service, input.options, ctx, kit))
          results.push(
            await service.effective({ ...scopeArg(projectId), fresh: true }),
          );
        const failed = results.some(
          (r) =>
            r.sourceError ||
            r.cards.some(
              (c) => c.status === "excluded" && c.code !== "disabled",
            ),
        );
        const out = input.options.json
          ? JSON.stringify(input.options.all ? results : results[0], null, 2)
          : results.flatMap(cardLines).join("\n");
        return { exitCode: failed ? 1 : 0, stdout: out + "\n" };
      },
    },
    providers: {
      summary: "List providers with state, permission modes and models",
      options: {
        ...scopeOptions,
        fresh: {
          type: "boolean",
          description: "Read every provider now (may start agent processes).",
        },
      },
      async run(input: { options: Options }, ctx: Ctx): Promise<Result> {
        const [projectId] = await scopes(service, input.options, ctx, kit);
        const result = await service.effective({
          ...scopeArg(projectId),
          ...(input.options.fresh ? { fresh: true } : {}),
        });
        const out = {
          contract: result.contract,
          mode: result.mode,
          revision: result.revision,
          scope: result.scope,
          providerList: result.providerList,
          providers: result.providers,
        };
        if (input.options.json) return json(out);
        const list = result.providerList;
        return {
          exitCode: 0,
          stdout:
            (list.source === "fresh"
              ? "Fresh read of every provider bb lists.\n"
              : `Cached: only providers read so far in this load${list.ageSeconds === null ? "" : `, age ${list.ageSeconds}s`}; use --fresh to read every provider bb lists.\n`) +
            result.providers
              .map(
                (p) =>
                  `${p.id} ${p.state}${p.loadError ? ` ${p.loadError.code}: ${p.loadError.message}` : ""} [${p.modelCatalogScope}] permissions ${p.permissionModes.join(",") || "none"} (${p.permissionEnforcement}) models ${p.models.map((m) => m.model).join(", ") || "none"}`,
              )
              .join("\n") +
            "\n",
        };
      },
    },
    packs: {
      summary:
        "List packs (mirror mode: only `all`, the effective set; after cutover the stored packs)",
      options: scopeOptions,
      async run(input: { options: Options }, ctx: Ctx): Promise<Result> {
        const [projectId] = await scopes(service, input.options, ctx, kit);
        const result = await service.effective(scopeArg(projectId));
        if (result.mode === "authoritative") {
          const catalog = await service.catalog();
          const out = {
            contract: result.contract,
            mode: result.mode,
            revision: result.revision,
            scope: result.scope,
            defaultPack: catalog.defaultPack,
            pack: result.pack ?? "",
            packs: catalog.packs,
          };
          return input.options.json
            ? json(out)
            : {
                exitCode: 0,
                stdout:
                  (catalog.packs.length
                    ? catalog.packs
                        .map(
                          (p) =>
                            `${p.id}${p.id === catalog.defaultPack ? " (default pack)" : ""}${p.id === out.pack ? " (this scope)" : ""}: ${p.cards.join(", ") || "no cards"}; default card ${p.default}`,
                        )
                        .join("\n")
                    : "No packs.") + "\n",
              };
        }
        const pack = {
          id: "all",
          name: "All",
          description: "Every effective card of the scope (mirror mode)",
          cards: result.cards.map((c) => c.id),
          default: result.default,
        };
        const out = {
          contract: result.contract,
          mode: result.mode,
          revision: result.revision,
          scope: result.scope,
          defaultPack: "all",
          packs: [pack],
        };
        return input.options.json
          ? json(out)
          : {
              exitCode: 0,
              stdout: `all (default): ${pack.cards.join(", ") || "no cards"}; default card ${pack.default ?? "none"}\n`,
            };
      },
    },
    import: {
      summary:
        "Import the WProjects catalog: --dry-run shows the plan; --confirm <fingerprint> applies it after native confirmation",
      options: {
        "dry-run": {
          type: "boolean",
          description: "Show the plan without writing.",
        },
        confirm: {
          type: "string",
          description:
            "Apply the dry run with this fingerprint (asks the owner natively).",
        },
        "keep-models": {
          type: "string",
          description:
            "Comma-separated rows to keep as Models has them: conflicts, and rows a listed problem names (with --dry-run: show the plan for these choices).",
        },
        "take-source": {
          type: "string",
          description:
            "Comma-separated conflict rows to take from the WProjects files (with --dry-run: show the plan for these choices).",
        },
        json: { type: "boolean", description: "Print JSON." },
      },
      async run(input: { options: Options }, ctx: Ctx): Promise<Result> {
        const choices: Record<string, Choice> = {};
        for (const [option, choice] of [
          ["keep-models", "models"],
          ["take-source", "source"],
        ] as const)
          for (const key of list(input.options[option])) choices[key] = choice;
        if (Object.keys(choices).length) {
          const choosable = new Set(await service.importChoosable());
          const unknown = Object.keys(choices).filter((k) => !choosable.has(k));
          if (unknown.length)
            throw kit.fail(
              `Not a row changed in both or only in WProjects: ${unknown.join(", ")}`,
              2,
              "bb models import --dry-run lists the rows",
            );
        }
        // The plan for these choices: the same counts and problems confirm checks.
        const plan = await service.importPlan(choices);
        const fingerprint = input.options.confirm as string | undefined;
        if (fingerprint === undefined) {
          if (!input.options["dry-run"])
            throw kit.fail(
              "Run the dry run first, then confirm its fingerprint.",
              2,
              "bb models import --dry-run, then bb models import --confirm <fingerprint>",
            );
          if (input.options.json) return json(plan);
          return {
            exitCode: 0,
            stdout: planLines(plan, choices).join("\n") + "\n",
          };
        }
        if (plan.blocked)
          throw kit.fail(
            `invalid: ${plan.blocked.reason} Nothing was written.`,
            1,
          );
        const confirmed = await confirm(
          ctx,
          "import",
          true,
          "Confirm the Models import",
          {
            action: "import",
            fingerprint,
            scopes: plan.scopes.length,
            ...(plan.reimport
              ? {
                  keptModels: plan.reimport.keptModels,
                  takenSource: plan.reimport.takenSource,
                  keptSource: plan.reimport.keptSource,
                  conflicts: plan.reimport.conflicts.map((c) => ({
                    key: c.key,
                    choice: choices[c.key] ?? null,
                  })),
                  problems: plan.reimport.problems.map((p) => p.ref),
                }
              : {}),
          },
        );
        const result = await service.importConfirm(
          { fingerprint, choices },
          OWNER,
          confirmed,
        );
        if (!result.ok) throw refusal(result);
        return input.options.json
          ? json(result)
          : {
              exitCode: 0,
              stdout: `Imported ${result.importedAt}: ${result.keptModels} kept from Models, ${result.takenSource} taken from WProjects. Mode ${result.mode}, revision ${result.revision}.\n`,
            };
      },
    },
    authority: {
      summary:
        "Release authority back to the WProjects files (--release; native confirmation; catalog data is kept)",
      options: {
        release: {
          type: "boolean",
          description: "Return Models to mirror mode.",
        },
        json: { type: "boolean", description: "Print JSON." },
      },
      async run(input: { options: Options }, ctx: Ctx): Promise<Result> {
        if (!input.options.release)
          throw kit.fail("Nothing to do.", 2, "bb models authority --release");
        const { adoptedInLoad } = await service.catalog();
        if (service.mode() === "mirror")
          return { exitCode: 0, stdout: "Models is already in mirror mode.\n" };
        const confirmed = await confirm(
          ctx,
          "release",
          true,
          "Release Models authority",
          {
            action: "release",
            warning: adoptedInLoad
              ? "WProjects adopted the catalog in this load: managed spawns will refuse until WProjects is rolled back, or the owner imports again and WProjects adopts."
              : null,
          },
        );
        const result = await service.releaseAuthority(OWNER, confirmed);
        if (!result.ok) throw refusal(result);
        return input.options.json
          ? json(result)
          : {
              exitCode: 0,
              stdout: `Released: Models reads the WProjects files again (mirror mode); its catalog is kept. WProjects adopts again only after a new import. Revision ${result.revision}.\n`,
            };
      },
    },
    export: {
      summary:
        "Print the stored catalog, the import receipt and the audit log as JSON (a readable backup)",
      options: {
        json: { type: "boolean", description: "Print JSON (default)." },
      },
      async run(): Promise<Result> {
        return json(await service.exportAll());
      },
    },
    apply: {
      summary:
        'Replace the whole global catalog with a file (the shape of export --json; projects "reset-all" or as exported): --dry-run shows the diff; otherwise one native confirmation',
      options: {
        file: {
          type: "string",
          description:
            "The catalog JSON: {defaultPack, packs, cards, projects}; other fields of an export are ignored.",
        },
        "dry-run": {
          type: "boolean",
          description: "Show the diff and warnings without writing.",
        },
        json: { type: "boolean", description: "Print JSON." },
      },
      async run(input: { options: Options }, ctx: Ctx): Promise<Result> {
        if (service.mode() === "mirror")
          throw kit.fail(`mirror-mode: ${MIRROR_REFUSAL}`, 1);
        const path = input.options.file;
        if (typeof path !== "string" || !path)
          throw kit.fail(
            "--file is required",
            2,
            "bb models apply --file catalog.json --dry-run",
          );
        let text: string;
        try {
          text = await readFile(
            resolve(ctx.cwd ?? process.cwd(), path),
            "utf8",
          );
        } catch (error) {
          throw kit.fail(
            `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
            2,
          );
        }
        const sha256 = createHash("sha256").update(text).digest("hex");
        let preview: ReturnType<ModelsService["applyPreview"]>,
          revision: number,
          file: ApplyFile;
        try {
          file = parseApplyFile(text);
          // No await between the revision and the preview: the diff is the one of this revision.
          revision = (await service.revision()).revision;
          preview = service.applyPreview(file);
        } catch (error) {
          if (error instanceof ApplyRefusal)
            throw kit.fail(
              `${error.applyCode}: ${error.message} Nothing was written.`,
              1,
            );
          if (error instanceof Error && "code" in error)
            throw kit.fail(
              `${String((error as { code: unknown }).code)}: ${error.message} Nothing was written.`,
              1,
            );
          throw error;
        }
        const { diff } = preview,
          lines = diffLines(diff, preview.next.cards);
        const report = { sha256, revision, diff };
        if (input.options["dry-run"] || diff.empty) {
          const note = diff.empty
            ? "Nothing to apply."
            : "Dry run: nothing was written.";
          return input.options.json
            ? json({
                ...report,
                dryRun: !!input.options["dry-run"],
                written: false,
              })
            : {
                exitCode: 0,
                stdout:
                  [
                    `file sha256 ${sha256}, revision ${revision}`,
                    ...lines,
                    note,
                  ].join("\n") + "\n",
              };
        }
        const confirmed = await confirm(
          ctx,
          "apply",
          true,
          "Replace the global Models catalog",
          {
            action: "apply",
            sha256,
            revision,
            cards: `${diff.cards.added.length} added, ${diff.cards.removed.length} removed, ${diff.cards.changed.length} changed`,
            packs: `${diff.packs.added.length} added, ${diff.packs.removed.length} removed, ${diff.packs.changed.length} changed`,
            projects: `${diff.projects.mode}: ${diff.projects.changed.length} changed`,
            warnings: diff.warnings.length,
            diff: capLines(lines),
          },
        );
        const op = { kind: "replaceCatalog" as const, file, sha256 };
        const result = await service.edit({ revision, op }, OWNER, confirmed);
        if (!result.ok) throw refusal(result);
        return input.options.json
          ? json({ ...result, sha256, basedOn: revision, diff, written: true })
          : {
              exitCode: 0,
              stdout:
                [
                  ...lines,
                  `Applied ${sha256}. Revision ${result.revision}.`,
                ].join("\n") + "\n",
            };
      },
    },
    edit: ownerCommand(
      "Save a card (whole card JSON) globally or in a project",
      [],
      (i, scope) => ({
        kind: "saveCard",
        ...scope,
        card: parseJson(i.options.card, "--card"),
      }),
      { card: { type: "string", description: "The whole card as JSON." } },
    ),
    enable: ownerCommand("Enable a card", ID, (i, scope) => ({
      kind: "setEnabled",
      ...scope,
      id: id(i),
      enabled: true,
    })),
    disable: ownerCommand("Disable a card", ID, (i, scope) => ({
      kind: "setEnabled",
      ...scope,
      id: id(i),
      enabled: false,
    })),
    remove: ownerCommand(
      "Remove a global card or a project's local card",
      ID,
      (i, scope) => ({ kind: "removeCard", ...scope, id: id(i) }),
    ),
    default: ownerCommand(
      "Set the default card (global: of the default pack)",
      ID,
      (i, scope) => ({ kind: "setDefault", ...scope, id: id(i) }),
    ),
    hide: ownerCommand("Hide a global card in a project", ID, (i, scope) => ({
      kind: "hide",
      projectId: project(scope),
      id: id(i),
      hidden: true,
    })),
    unhide: ownerCommand(
      "Show a hidden card in a project again",
      ID,
      (i, scope) => ({
        kind: "hide",
        projectId: project(scope),
        id: id(i),
        hidden: false,
      }),
    ),
    "use-pack": ownerCommand(
      "Select a project's pack, or with --global the default pack (every project without its own pack)",
      [{ name: "pack", description: "Pack id", required: true }],
      (i, scope) => ({
        kind: "selectPack",
        ...scope,
        pack: i.positionals.pack as string,
      }),
    ),
    "pack-save": ownerCommand(
      "Save a pack (JSON {id, name, description, cards, default})",
      [],
      (i) => ({ kind: "savePack", pack: parseJson(i.options.pack, "--pack") }),
      { pack: { type: "string", description: "The pack as JSON." } },
    ),
    "pack-remove": ownerCommand("Remove a pack no scope uses", ID, (i) => ({
      kind: "removePack",
      id: id(i),
    })),
    fork: ownerCommand("Fork a Synced card into a project", ID, (i, scope) => ({
      kind: "fork",
      projectId: project(scope),
      id: id(i),
    })),
    revert: ownerCommand(
      "Revert a project's fork to Synced",
      ID,
      (i, scope) => ({ kind: "revert", projectId: project(scope), id: id(i) }),
    ),
    acknowledge: ownerCommand(
      "Acknowledge a global change on a fork",
      ID,
      (i, scope) => ({
        kind: "acknowledge",
        projectId: project(scope),
        id: id(i),
      }),
    ),
    promote: ownerCommand(
      "Overwrite the global card with a project's fork (native confirmation bound to both hashes)",
      ID,
      (i, scope) => {
        const projectId = project(scope),
          proposal = service.proposal(projectId, id(i));
        return {
          kind: "promote",
          projectId,
          id: id(i),
          globalHash: proposal.globalHash,
          forkHash: proposal.forkHash,
        };
      },
    ),
    template: ownerCommand(
      "Apply a pack template (low-cost, default, claude, gpt)",
      [{ name: "template", description: "Template id", required: true }],
      (i) => ({
        kind: "applyTemplate",
        template: i.positionals.template as string,
        ...(i.options.merge
          ? { mode: "merge" as const }
          : i.options.replace
            ? { mode: "replace" as const }
            : {}),
      }),
      {
        merge: {
          type: "boolean",
          description: "Keep edited cards of the same id.",
        },
        replace: {
          type: "boolean",
          description: "Overwrite edited cards of the same id.",
        },
      },
    ),
    reset: ownerCommand(
      "Reset a project to all-Synced, or with --global clear the global catalog (projects untouched)",
      [],
      (_i, scope) => ({ kind: "reset", ...scope }),
    ),
  };

  /** One owner edit: scope, the native confirmation, then the edit guarded by the revision read before it. */
  function ownerCommand(
    summary: string,
    positionals: { name: string; description: string; required: boolean }[],
    build: (input: Input, scope: { projectId?: string }) => OwnerOpInput,
    options: Record<string, { type: string; description: string }> = {},
  ) {
    return {
      summary,
      options: { ...scopeOptions, ...options },
      positionals,
      async run(input: Input, ctx: Ctx): Promise<Result> {
        if (service.mode() === "mirror")
          throw kit.fail(`mirror-mode: ${MIRROR_REFUSAL}`, 1);
        const project = input.options.project as string | undefined;
        if (project !== undefined && !PROJECT_ID.test(project))
          throw kit.fail(
            `Not a project id: ${project}`,
            2,
            "Project ids look like proj_abc123.",
          );
        const projectId = input.options.global
          ? undefined
          : (project ?? scopeOf(ctx.projectId));
        let op: OwnerOpInput;
        try {
          op = build(input, projectId ? { projectId } : {});
        } catch (error) {
          if (error instanceof Error && "code" in error)
            throw kit.fail(
              `${String((error as { code: unknown }).code)}: ${error.message}`,
              1,
            );
          throw error;
        }
        const { revision } = await service.revision();
        const global = isGlobal(op) || op.kind === "promote";
        const payload: Record<string, unknown> = {
          action: op.kind,
          scope: "projectId" in op && op.projectId ? op.projectId : "global",
          revision,
          op,
        };
        // The default pack is what every project without its own pack reads, imported projects included.
        if (op.kind === "selectPack" && !op.projectId)
          payload.projectsWithoutPack = Object.values(
            (await service.catalog()).projects,
          ).filter((p) => !(p as { pack?: string }).pack).length;
        if (op.kind === "promote") {
          const proposal = service.proposal(op.projectId, op.id);
          Object.assign(payload, {
            global: proposal.global,
            fork: proposal.fork,
            diff: proposal.diff,
          });
        }
        const confirmed = await confirm(
          ctx,
          op.kind,
          global,
          global ? "Confirm a global Models change" : "Confirm a Models change",
          payload,
        );
        const result = await service.edit({ revision, op }, OWNER, confirmed);
        if (!result.ok) throw refusal(result);
        return input.options.json
          ? json(result)
          : {
              exitCode: 0,
              stdout: `Done: ${op.kind} (${payload.scope}). Revision ${result.revision}.\n`,
            };
      },
    };
  }
  /** The native confirmation: required for a global change (refused without a thread), asked for a project change when
   * run from a thread. A refusal or cancellation is audited and writes nothing. */
  async function confirm(
    ctx: Ctx,
    action: string,
    global: boolean,
    title: string,
    payload: Record<string, unknown>,
  ): Promise<Confirmed> {
    if (!ctx.threadId) {
      if (global)
        throw kit.fail(
          `${action} changes the global catalog and needs the owner's native confirmation: run it from a bb thread, or use the Models page.`,
          2,
          "Settings → Plugins → Models",
        );
      return { interactionId: null, via: "cli" };
    }
    const answer = await kit.confirm(ctx.threadId, title, payload, ctx.signal);
    if (!answer.confirmed) {
      service.store.audit(action, {
        outcome: answer.outcome,
        interactionId: answer.interactionId,
        responder: "unknown",
        source: "unknown",
        via: "cli",
      });
      throw kit.fail(
        `Not confirmed (${answer.outcome}); nothing was written.`,
        1,
      );
    }
    return { interactionId: answer.interactionId, via: "cli" };
  }
  function refusal(result: Extract<MutationResult, { ok: false }>): Error {
    return kit.fail(
      `${result.code}: ${result.reason}`,
      result.code === "caller-refused" ? 2 : 1,
      result.code === "revision-conflict"
        ? "Run the command again."
        : undefined,
    );
  }
  function parseJson(value: unknown, option: string): Record<string, unknown> {
    if (typeof value !== "string") throw kit.fail(`${option} is required`, 2);
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      throw kit.fail(`${option} is not valid JSON`, 2);
    }
  }
  function project(scope: { projectId?: string }): string {
    if (!scope.projectId)
      throw kit.fail(
        "This operation needs a project: run it in a project's thread or pass --project proj_….",
        2,
      );
    return scope.projectId;
  }
}

const ID = [{ name: "id", description: "Card id", required: true }];
const id = (input: Input) => input.positionals.id as string;
const list = (value: unknown): string[] =>
  typeof value === "string"
    ? value
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    : [];

function planLines(
  plan: Awaited<ReturnType<ModelsService["importPlan"]>>,
  choices: Record<string, Choice> = {},
): string[] {
  const lines = plan.scopes.map((s) =>
    s.sourceError
      ? `${s.scope}: source-unreadable ${s.sourceError.file}: ${s.sourceError.field}: ${s.sourceError.reason}`
      : `${s.scope}: ${s.implicit ? "implicit" : `default ${s.default}`}; synced ${s.synced.length}, forked ${s.forked.length}, local ${s.local.length}, hidden ${s.hidden.length}; pack all${s.hiddenForks ? `; hidden forks carried: ${s.hiddenForks.join(", ")}` : ""}`,
  );
  const blocked = plan.blocked ? [`blocked: ${plan.blocked.reason}`] : [];
  const imported = plan.imported
    ? [
        `Imported ${plan.imported.at}. ${plan.imported.sourceUnchanged ? "Source unchanged." : "Source changed since the import."}`,
        ...(plan.imported.released
          ? [
              "Authority was released after this import: WProjects adopts again only after a new import.",
            ]
          : []),
      ]
    : [];
  const reimport = plan.reimport
    ? [
        `${plan.reimport.keptModels} kept from Models · ${plan.reimport.takenSource} taken from WProjects · ${plan.reimport.conflicts.length} changed in both`,
        ...(plan.reimport.keptSource.length
          ? [
              `  kept as Models has them: ${plan.reimport.keptSource.join(", ")}`,
            ]
          : []),
        ...plan.reimport.conflicts.map((c) =>
          choices[c.key]
            ? `  conflict ${c.key}: chosen ${choices[c.key] === "models" ? "Keep Models" : "Take WProjects"}`
            : `  conflict ${c.key}: choose --keep-models ${c.key} or --take-source ${c.key}`,
        ),
        ...plan.reimport.problems.map(
          (p) =>
            `  would break ${p.ref}: ${p.message}${p.keys.length ? ` (--keep-models on ${p.need} of ${p.keys.join(",")})` : ""}`,
        ),
      ]
    : [];
  return [
    `fingerprint ${plan.fingerprint}`,
    ...lines,
    ...blocked,
    ...imported,
    ...reimport,
    "Dry run: nothing was written.",
  ];
}
