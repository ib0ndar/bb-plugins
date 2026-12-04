// Models plugin entry: the only module that imports the bb plugin SDK. It wires the core (`src/service.ts`) to plugin RPC
// `models.v1` (reads, coordinator mutations and `adopt` for WProjects, owner operations for the page), the read-only
// agent tools, the CLI `bb models` with its native confirmations, the 5-minute provider pass and bb's provider signals.
import { randomUUID } from "node:crypto";
import {
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { commands } from "./src/cli";
import { rpcContract } from "./rpc-contract";
import { MIGRATIONS, Revision } from "./src/revision";
import { ModelsService, UnknownPack, type Caller } from "./src/service";
import {
  catalogParameters,
  catalogTool,
  resolveParameters,
  resolveTool,
} from "./src/tools";

export const PASS_MS = 5 * 60_000;
export { rpcContract };

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const service = new ModelsService(
    bb.server.experimental_dataDir,
    {
      list: () => bb.sdk.providers.list(),
      models: (providerId, projectId) =>
        bb.sdk.providers.models({
          providerId,
          ...(projectId ? { projectId } : {}),
        }),
    },
    new Revision(db),
  );

  const refused = (error: unknown): never => {
    if (error instanceof UnknownPack)
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: error.message,
      });
    throw error;
  };
  const caller = (ctx: { experimental_caller?: Caller }) =>
    ctx.experimental_caller;
  const page = { interactionId: null, via: "page" } as const;
  bb.rpc.register(
    rpcContract,
    {
      effective: (input) => service.effective(input).catch(refused),
      resolve: (input) => service.resolve(input),
      revision: () => service.revision(),
      importPreview: (input) => service.importPreview(input ?? undefined),
      catalog: () => service.catalog(),
      promotePreview: async (input) => service.promotePreview(input),
      fork: (input, ctx) => service.coordinator("fork", input, caller(ctx)),
      revert: (input, ctx) => service.coordinator("revert", input, caller(ctx)),
      promoteRequest: (input, ctx) =>
        service.promoteRequest(input, caller(ctx)),
      applyPack: (input, ctx) =>
        service.coordinator("applyPack", input, caller(ctx)),
      acknowledgeGlobalChange: (input, ctx) =>
        service.coordinator("acknowledgeGlobalChange", input, caller(ctx)),
      adopt: (input, ctx) => service.adopt(input, caller(ctx)),
      // The page is the owner's UI: its own confirmation dialog is the boundary, as for the WProjects page seed.
      edit: (input, ctx) => service.edit(input, caller(ctx), page),
      importConfirm: (input, ctx) =>
        service.importConfirm(input, caller(ctx), page),
      releaseAuthority: (_input, ctx) =>
        service.releaseAuthority(caller(ctx), page),
    },
    {
      experimental_discoverable: true,
      experimental_description: "Model catalog contract models.v1",
    },
  );

  bb.agents.registerTool({
    name: "models_catalog",
    description:
      "List the model cards of this thread's project (or the global catalog) with status ready or excluded, reason codes and suggestions, plus provider states. Read-only; reads cached provider data.",
    parameters: catalogParameters,
    presentation: {
      label: {
        pending: "Reading model catalog",
        completed: "Read model catalog",
      },
    },
    execute: catalogTool(service),
  });
  bb.agents.registerTool({
    name: "models_resolve",
    description:
      "Resolve a model card (or a custom provider/model choice) to execution values: provider, model, effort or null, permission mode, service tier, fallback origin, plus skipped candidates with reasons and bb's native spawn flags. Creates no thread.",
    parameters: resolveParameters,
    presentation: {
      label: {
        pending: "Resolving model card",
        completed: "Resolved model card",
      },
    },
    execute: resolveTool(service),
  });

  const kit = {
    fail: (message: string, exitCode: number, hint?: string) =>
      new PluginCliError(message, { exitCode, ...(hint ? { hint } : {}) }),
    /** The native owner confirmation in the calling thread (renderer `confirm-change` in app.tsx). The answer must echo
     * this request's nonce; responder and source stay unknown (soft boundary, design D2). */
    async confirm(
      threadId: string,
      title: string,
      payload: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      const nonce = randomUUID();
      const result = await bb.ui.requestInput(
        {
          threadId,
          rendererId: "confirm-change",
          title,
          payload: JSON.parse(JSON.stringify({ ...payload, nonce })),
        },
        signal ? { signal } : undefined,
      );
      const value = (result.outcome === "submitted" ? result.value : null) as {
        confirmed?: unknown;
        interactionId?: unknown;
        nonce?: unknown;
      } | null;
      const confirmed = value?.confirmed === true && value.nonce === nonce;
      return {
        confirmed,
        interactionId:
          typeof value?.interactionId === "string" ? value.interactionId : null,
        outcome: confirmed
          ? "confirmed"
          : result.outcome === "cancelled"
            ? "cancelled"
            : "invalid",
      };
    },
  };
  const cli = commands(service, kit);
  bb.cli.register(
    defineCli({
      name: "models",
      summary:
        "The model catalog: cards, statuses, providers and packs; import, edits and release of authority",
      commands: Object.fromEntries(
        Object.entries(cli).map(([name, command]) => [
          name,
          cliCommand(command as Parameters<typeof cliCommand>[0]),
        ]),
      ),
    }),
  );

  // The pass and the signals share one runner: a signal during a pass runs one more pass after it.
  let running: Promise<void> | undefined,
    again = false;
  const pass = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await service
          .pass()
          .catch((error) =>
            bb.log.warn(`Models provider pass failed: ${String(error)}`),
          );
      } while (again);
    })().finally(() => (running = undefined));
    return running;
  };
  bb.background.service("provider-pass", {
    async start(signal) {
      const stops = [
        bb.sdk.subscribe({
          event: "host:changed",
          callback: (event) => {
            if (
              event.changes.some(
                (c) =>
                  c === "provider-model-catalog-changed" ||
                  c === "host-connected" ||
                  c === "host-disconnected",
              )
            )
              void pass();
          },
        }),
        bb.sdk.subscribe({
          event: "system:changed",
          callback: (event) => {
            if (event.changes.includes("provider-registrations-changed"))
              void pass();
          },
        }),
      ];
      const timer = setInterval(() => void pass(), PASS_MS);
      void pass();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      clearInterval(timer);
      for (const stop of stops) stop();
      await running;
    },
  });
}
