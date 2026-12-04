import { randomBytes } from "node:crypto";
import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
  type PluginAgentConfiguration,
  type PluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk";
import { BindingStore, canonicalPath, isReleased, type Binding } from "./bindings.js";
import { accountWorkersHostContract, type InstructionFile } from "./contract.js";
import { safeDecide } from "./dispatch.js";
import { accountWorkersAppContract, type WorkerChoice } from "./app-contract.js";
import { noteProviderStart, resolveProjectWorkspace, WorkspaceProblem, workerProvider } from "./provider.js";
import { ARCHIVE_UNDO_MS, isLive, Releaser, type ReleaseOutcome, type ThreadState } from "./release.js";
import { DEFAULT_PROVIDER, PROFILES, profileById, profileForProvider } from "./profiles/index.js";
import {
  applyAccount,
  describeThreadAccount,
  discoverPool,
  findReader,
  LIST_TIMEOUT_MS,
  ON_LIMIT,
  POOL_TIMEOUT_MS,
  POOLED_PROVIDERS,
  PROBE_THREAD_ID,
  readThreadAccount,
  resetToAuto,
  resolveAccount,
  THREAD_ACCOUNT_V1,
  within,
  type AppliedAccount,
  type ChosenAccount,
  type OnLimit,
  type ThreadAccountView,
} from "./thread-account.js";
import type { ProviderProfile } from "./profiles/types.js";
import {
  execCallTimeout,
  execTimeout,
  formatExec,
  runTool,
  TOOL_NAMES,
  toolDescriptions,
  toolParameters,
  SAME_HOST,
  transportFailure,
  brokenText,
  type HostClient,
} from "./tools.js";

function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const marker = "`".repeat(longest + 1);
  return `${marker}markdown\n${text}\n${marker}`;
}

export function workspaceInstructions(binding: Binding): string {
  const lines = [
    "## Workspace on another machine (account-workers)",
    `This thread runs on a worker machine. Its workspace is on the machine \`${binding.workspaceHostName}\`, root \`${binding.root}\`.`,
    "Local file and shell tools are disabled in this thread: they would act on the worker, not the workspace.",
    "Use the workspace_* tools for all file and command work. Paths are relative to the workspace root; absolute paths inside the root also work. A file path the user mentions is relative to the workspace root; read it with workspace_read. workspace_exec runs `bash -c` in the root on the workspace machine.",
    "A failed write, edit or exec whose outcome is unknown must be checked (re-read, git status) before retrying.",
  ];
  for (const file of binding.instructions) {
    lines.push(
      "",
      `### Workspace instructions from ${file.file} (read-only, quoted from the workspace${file.truncated ? ", truncated" : ""})`,
      fence(file.text),
    );
  }
  return lines.join("\n");
}

export const MOVED_INSTRUCTIONS =
  "## account-workers\nWorkspace tools are disabled: this thread no longer runs in the scratch directory it was bound to.";

export const OTHER_PROVIDER_INSTRUCTIONS =
  "## account-workers\nWorkspace tools are disabled: this thread now runs on a provider its workspace binding was not prepared for.";

export function httpStatus(error: unknown): number | null {
  const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" ? status : null;
}

export function state(b: Binding): string {
  if (b.cleanedAt !== null) return `  RELEASED (${b.releaseReason})`;
  if (b.releaseError !== null) return `  RELEASE FAILED (${b.releaseReason}): ${b.releaseError}; run unbind to retry`;
  if (b.releasedAt !== null) return `  RELEASING (${b.releaseReason})`;
  if (b.brokenReason !== null) return "  BROKEN";
  return b.ready ? "" : "  NOT READY";
}

export function releaseText(threadId: string, b: Binding, outcome: ReleaseOutcome): { exitCode: number; stdout?: string; stderr?: string } {
  switch (outcome.kind) {
    case "cleaned":
      return { exitCode: 0, stdout: `Unbound ${threadId}; released binding ${b.id} on the worker (scratch removed${b.profile === "codex" ? ", Codex trust removed" : ""})` };
    case "live":
      return { exitCode: 1, stderr: `Binding ${b.id} is released but its thread is running; the worker cleanup runs when it stops` };
    case "not-due":
      return { exitCode: 1, stderr: `Binding ${b.id} is released; the worker cleanup is not due yet` };
    case "failed":
      return { exitCode: 1, stderr: `Binding ${b.id} is released, but the worker cleanup failed: ${outcome.error}. Run unbind again to retry.` };
  }
}

export function configureThread(
  store: BindingStore,
  context: PluginAgentConfigurationContext,
): PluginAgentConfiguration {
  const none: PluginAgentConfiguration = { tools: [], skills: [] };
  let binding = store.byThread(context.thread.id);
  if (binding === null && context.environment.path !== null) {
    binding = store.claim(context.thread.id, context.host.id, context.environment.path);
  }
  if (binding === null) return none;
  const inScratch =
    context.host.id === binding.workerHostId &&
    context.environment.path !== null &&
    canonicalPath(context.environment.path) === binding.scratchPath;
  if (!inScratch) return { ...none, instructions: MOVED_INSTRUCTIONS };
  if (!profileById(binding.profile)?.providerIds.includes(context.provider.id)) {
    return { ...none, instructions: OTHER_PROVIDER_INSTRUCTIONS };
  }
  if (binding.brokenReason !== null) {
    return { ...none, instructions: `## account-workers\n${brokenText(binding.brokenReason)}` };
  }
  return { tools: [...TOOL_NAMES], skills: [], instructions: workspaceInstructions(binding) };
}

interface ResolvedWorkspace {
  hostId: string;
  hostName: string;
  root: string;
  instructions: InstructionFile[];
}

export default async function accountWorkersPlugin(bb: BbPluginApi): Promise<void> {
  const store = new BindingStore(bb.storage.database());
  const host: HostClient = bb.hosts.experimental_client({ contract: accountWorkersHostContract });
  const threadState = async (threadId: string): Promise<ThreadState> => {
    try {
      return isLive((await bb.sdk.threads.get({ threadId })).status) ? { kind: "live" } : { kind: "quiet" };
    } catch (error) {
      if (httpStatus(error) === 404) return { kind: "quiet" };
      throw error;
    }
  };
  const releaser = new Releaser({
    store,
    host,
    threadState,
    now: Date.now,
    log: (message) => bb.log.warn(message),
    setTimer: (run, ms) => {
      const timer = setTimeout(run, Math.max(0, ms));
      return { cancel: () => clearTimeout(timer) };
    },
  });
  bb.onDispose(() => releaser.dispose());
  const sweep = () => {
    releaser.sweep().catch((error: unknown) => bb.log.error(`account-workers: release sweep failed: ${String(error)}`));
  };
  setTimeout(sweep, 0);
  const deps = {
    host,
    bindingFor: (threadId: string) => store.byThread(threadId),
    verifies: (profile: string) => profileById(profile)?.verify !== undefined,
    markBroken: (bindingId: string, reason: string) => store.markBroken(bindingId, reason),
  };

  for (const name of TOOL_NAMES) {
    bb.agents.registerTool({
      name,
      description: toolDescriptions[name],
      parameters: toolParameters[name],
      presentation: { label: { pending: `Running ${name}`, completed: `Ran ${name}` } },
      execute: (params, ctx) => runTool(deps, name, params, ctx.threadId, ctx.signal),
    });
  }

  bb.agents.configure((context) => configureThread(store, context));

  bb.experimental_hooks.on("message.dispatch", (context) => {
    try {
      const start = noteProviderStart(store, context);
      if (start !== null) return start;
    } catch (error) {
      bb.log.error(`account-workers: recording a worker start failed: ${String(error)}`);
    }
    const verdict = safeDecide(bb.pluginId, context, (id) => store.recordByThread(id), Date.now(), (error) =>
      bb.log.error(`account-workers: dispatch check failed: ${String(error)}`),
    );
    const abandoned = verdict.abandoned;
    if (abandoned !== undefined) {
      try {
        releaser.retire(abandoned, Date.now(), "abandoned");
        if (abandoned.threadId !== null) {
          bb.sdk.threads.stop({ threadId: abandoned.threadId }).catch(() => undefined).finally(sweep);
        }
      } catch (error) {
        bb.log.error(`account-workers: retiring abandoned binding ${abandoned.id} failed: ${String(error)}`);
      }
    }
    return verdict.decision;
  });

  bb.events.on("thread.archived", ({ thread }) => {
    const binding = store.byThread(thread.id);
    if (binding !== null && binding.owner === "cli") releaser.retire(binding, (thread.archivedAt ?? Date.now()) + ARCHIVE_UNDO_MS, "archive");
  });
  bb.events.on("thread.unarchived", ({ thread }) => {
    const record = store.recordByThread(thread.id);
    if (record !== null && record.owner === "cli") releaser.restore(record);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    const record = store.recordByThread(thread.id);
    if (record !== null && record.owner === "cli" && record.cleanedAt === null) releaser.retire(record, Date.now() + ARCHIVE_UNDO_MS, "delete");
  });
  bb.events.on("thread.idle", sweep);
  bb.events.on("thread.failed", sweep);

  const workspaceDeps = {
    host,
    listHosts: (signal?: AbortSignal) => bb.sdk.hosts.list({ signal }),
    projectSources: async (projectId: string, signal?: AbortSignal) => (await bb.sdk.projects.get({ projectId, signal })).sources,
  };
  const provider = workerProvider({
    ...workspaceDeps,
    store,
    refusedMachineEnv,
    release: (binding) => releaser.release(binding),
    retire: (binding) => void releaser.retire(binding, Date.now(), "environment"),
    log: (message) => bb.log.warn(message),
  });
  bb.experimental_environments.register(provider as unknown as Parameters<typeof bb.experimental_environments.register>[0]);

  function workspacesFor<H extends { id: string }>(agent: H, hosts: H[], sources: { type: string; hostId: string; path: string }[]) {
    return sources.flatMap((source) => {
      const workspace = hosts.find((h) => h.id === source.hostId);
      return source.type !== "local_path" || workspace === undefined || workspace.id === agent.id ? [] : [{ workspace, root: source.path }];
    });
  }

  bb.rpc.register(accountWorkersAppContract, {
    async choices({ projectId }) {
      const [hosts, sources] = await Promise.all([workspaceDeps.listHosts(), workspaceDeps.projectSources(projectId)]);
      const choices: WorkerChoice[] = hosts.flatMap((agent) =>
        workspacesFor(agent, hosts, sources).map(({ workspace, root }) => {
          const offline = [agent, workspace].find((h) => h.status !== "connected");
          return {
            agentHostId: agent.id,
            agentHostName: agent.name,
            workspaceHostId: workspace.id,
            workspaceHostName: workspace.name,
            root,
            disabledReason: offline === undefined ? null : `${offline === agent ? "Worker" : "Workspace machine"} ${offline.name} is ${offline.status}`,
          };
        }),
      );
      return { choices };
    },
  });

  async function resolveMachine(idOrName: string, signal?: AbortSignal) {
    const hosts = await bb.sdk.hosts.list({ signal });
    const matches = hosts.filter((h) => h.id === idOrName || h.name === idOrName);
    if (matches.length !== 1) {
      throw new PluginCliError(
        matches.length === 0 ? `No machine ${idOrName}` : `Machine name ${idOrName} is ambiguous; use its id`,
        { code: "machine_not_found" },
      );
    }
    const match = matches[0]!;
    if (match.status !== "connected") {
      throw new PluginCliError(`Machine ${match.name} is ${match.status}`, { code: "machine_offline" });
    }
    return match;
  }

  async function resolveWorkspace(
    machine: string,
    path: string,
    workerHostId: string,
    signal?: AbortSignal,
  ): Promise<ResolvedWorkspace> {
    const target = await resolveMachine(machine, signal);
    if (target.id === workerHostId) {
      throw new PluginCliError(SAME_HOST, { code: "same_host" });
    }
    const result = await host.call("resolveRoot", { path }, { hostId: target.id, signal });
    if (!result.ok) throw new PluginCliError(`Workspace path refused: ${result.error}`, { code: "bad_workspace" });
    return { hostId: target.id, hostName: target.name, root: result.root, instructions: result.instructions };
  }

  /** A thread started from the new-thread picker moves only to its project's source on another machine. */
  async function resolvePickerWorkspace(binding: Binding, machine: string, path: string, signal?: AbortSignal): Promise<ResolvedWorkspace> {
    const target = await resolveMachine(machine, signal);
    const thread = await bb.sdk.threads.get({ threadId: binding.threadId!, signal });
    let workspace;
    try {
      workspace = await resolveProjectWorkspace(workspaceDeps, thread.projectId, target.id, binding.workerHostId, signal);
    } catch (error) {
      if (error instanceof WorkspaceProblem) throw new PluginCliError(error.message, { code: "bad_workspace" });
      throw error;
    }
    if (canonicalPath(path) !== canonicalPath(workspace.sourcePath) && canonicalPath(path) !== canonicalPath(workspace.root)) {
      throw new PluginCliError(
        `Thread ${binding.threadId} started from the new-thread picker moves only to its project's source; on ${workspace.hostName} that is ${workspace.sourcePath}`,
        { code: "not_project_source" },
      );
    }
    return workspace;
  }

  function bindingOrFail(threadId: string): Binding {
    const binding = store.byThread(threadId);
    if (binding === null) throw new PluginCliError(`Thread ${threadId} has no workspace binding`, { code: "not_bound" });
    return binding;
  }

  async function refusedMachineEnv(profile: ProviderProfile, projectId: string): Promise<string[]> {
    const names = profile.refusedMachineEnv ?? [];
    if (names.length === 0) return [];
    const env = await bb.sdk.projects.machineEnvironment({ projectId });
    const set = new Set([...env.variables, ...env.inheritedVariables].map((v) => v.name));
    return names.filter((name) => set.has(name));
  }

  const describe = (b: Binding, account?: ThreadAccountView | null) =>
    `${b.threadId ?? "(unclaimed)"}  ${b.workspaceHostName}:${b.root}  binding ${b.id}  profile ${b.profile}${state(b)}${account ? `  ${describeThreadAccount(account)}` : ""}`;

  async function abortSpawn(bindingId: string, threadId: string, cause: unknown, poolId: string | null): Promise<PluginCliError> {
    const problems: string[] = [];
    const record = store.byId(bindingId);
    if (record !== null) releaser.retire(record, Date.now(), "account-refused");
    let withdrawn: boolean | null = null;
    try {
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId, signal: AbortSignal.timeout(POOL_TIMEOUT_MS) });
      for (const row of rows) {
        await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: row.id }).catch((error: unknown) => {
          if (httpStatus(error) !== 404) throw error;
        });
      }
      withdrawn = rows.length > 0;
    } catch (error) {
      problems.push(`removing its queued messages failed: ${String(error)}`);
    }
    await bb.experimental_hooks.recheck("message.dispatch").catch(() => undefined);
    if (poolId !== null) {
      await resetToAuto(bb.sdk, poolId, threadId).catch((error: unknown) => {
        problems.push(`resetting its pool policy to auto failed: ${String(error)}`);
      });
    }
    let archived = true;
    try {
      await bb.sdk.threads.archive({ threadId, signal: AbortSignal.timeout(POOL_TIMEOUT_MS) });
    } catch (error) {
      archived = false;
      problems.push(`archiving it failed: ${String(error)}`);
    }
    let running = false;
    if (record !== null) {
      const outcome = await releaser.release(record);
      if (outcome.kind === "failed") problems.push(`the worker cleanup failed: ${outcome.error}; run unbind to retry`);
      running = outcome.kind === "live";
    }
    const original = cause instanceof PluginCliError ? cause : null;
    const text = cause instanceof Error ? cause.message : String(cause);
    const clean = archived && withdrawn === true && !running && problems.length === 0;
    const parts = [
      ...(archived ? ["archived"] : []),
      ...(withdrawn === true && !running ? ["nothing was sent"] : []),
      ...(withdrawn === false ? ["no queued prompt was left to withdraw (the hold rejected it, or Send now sent it)"] : []),
      ...(running ? ["a turn is running (Send now), so the worker cleanup waits until it stops"] : []),
      ...problems,
    ];
    const tail = clean ? `Thread ${threadId} was archived; nothing was sent.` : `Thread ${threadId}: ${parts.join("; ")}.`;
    return new PluginCliError(`${text}\n${tail}`, { code: original?.code ?? "account_pool_error" });
  }

  async function threadAccounts(bindings: Binding[]): Promise<Map<string, ThreadAccountView | null>> {
    const views = new Map<string, ThreadAccountView | null>();
    const live = bindings.filter((b) => b.threadId !== null && !isReleased(b));
    if (live.length === 0) return views;
    const pluginId = await findReader(bb.sdk);
    if (pluginId === null) return views;
    await Promise.all(
      live.map(async (b) => {
        views.set(b.threadId!, await readThreadAccount(bb.sdk, pluginId, b.threadId!, within(LIST_TIMEOUT_MS)).catch(() => null));
      }),
    );
    return views;
  }

  bb.cli.register(
    defineCli({
      name: "account-workers",
      summary: "Run a thread on a worker machine against a workspace on another machine",
      commands: {
        spawn: cliCommand({
          summary: "Start a thread on a worker machine bound to a workspace directory on another machine",
          options: {
            "workspace-machine": { type: "string", required: true, description: "Machine that holds the workspace (id or name)" },
            path: { type: "string", required: true, description: "Absolute workspace directory on that machine" },
            machine: { type: "string", required: true, description: "Worker machine the agent runs on (id or name)" },
            prompt: { type: "string", required: true, stdin: true, description: "First message; --prompt-stdin reads it from stdin" },
            project: { type: "string", description: "Project id (default: the calling thread's project)" },
            provider: { type: "string", description: `Provider id (default ${DEFAULT_PROVIDER}); one of ${PROFILES.flatMap((p) => p.providerIds).join(", ")}` },
            model: { type: "string", description: "Model id" },
            title: { type: "string", description: "Thread title" },
            "send-at": { type: "integer", min: 0, max: Number.MAX_SAFE_INTEGER, description: "Schedule the first message at this epoch ms instead of now; account-workers holds the thread's messages until then" },
            account: { type: "string", description: "Pool account (id or label) for this thread, set through the Account Pooler's thread-account.v1 before its first message; auto or absent: the pool picks" },
            "on-limit": { type: "string", description: `With a named --account: ${ON_LIMIT.join(" or ")} (default ${ON_LIMIT[0]}) when that account hits its limit` },
            json: { type: "boolean", description: "Print JSON" },
          },
          async run(input, ctx) {
            const o = input.options as Record<string, string | number | boolean | undefined>;
            const projectId = (o.project as string | undefined) ?? ctx.projectId;
            if (projectId === undefined) throw new PluginCliError("Pass --project", { code: "missing_project" });
            const providerId = (o.provider as string | undefined) || DEFAULT_PROVIDER;
            const profile = profileForProvider(providerId);
            if (profile === undefined) {
              throw new PluginCliError(
                `Provider ${providerId} has no account-workers profile; supported: ${PROFILES.flatMap((p) => p.providerIds).join(", ")}`,
                { code: "unsupported_provider" },
              );
            }
            const accountArg = o.account as string | undefined;
            const onLimitArg = o["on-limit"] as string | undefined;
            const named = accountArg !== undefined && accountArg !== "auto";
            if (onLimitArg !== undefined && !named) {
              throw new PluginCliError("--on-limit needs a named --account", { code: "on_limit_without_account" });
            }
            if (onLimitArg !== undefined && !(ON_LIMIT as readonly string[]).includes(onLimitArg)) {
              throw new PluginCliError(`--on-limit must be ${ON_LIMIT.join(" or ")}`, { code: "bad_on_limit" });
            }
            const onLimit = (onLimitArg ?? ON_LIMIT[0]) as OnLimit;
            if (named && POOLED_PROVIDERS[providerId] === undefined) {
              throw new PluginCliError(
                `--account: the Account Pooler does not route provider ${providerId}; pooled (${THREAD_ACCOUNT_V1} "Pooled providers"): ${Object.keys(POOLED_PROVIDERS).join(", ")}`,
                { code: "account_not_pooled" },
              );
            }
            const refused = await refusedMachineEnv(profile, projectId);
            if (refused.length > 0) {
              throw new PluginCliError(
                `BB machine variables ${refused.join(", ")} are set for project ${projectId}; they override or disable the scratch ${profile.id} config, so the worker's native tools would stay on. Remove them first.`,
                { code: "overriding_env" },
              );
            }
            let pool: { pluginId: string; account: ChosenAccount } | null = null;
            if (named) {
              const pluginId = await discoverPool(bb.sdk, ctx.signal);
              const account = await resolveAccount(bb.sdk, pluginId, POOLED_PROVIDERS[providerId]!, accountArg, ctx.threadId ?? PROBE_THREAD_ID, ctx.signal);
              pool = { pluginId, account };
            }
            const model = (o.model as string | undefined) || null;
            const worker = await resolveMachine(o.machine as string, ctx.signal);
            const workspace = await resolveWorkspace(o["workspace-machine"] as string, o.path as string, worker.id, ctx.signal);
            const bindingId = `aw_${randomBytes(8).toString("hex")}`;
            const scratch = await host.call(
              "prepareScratch",
              { bindingId, profile: profile.id, providerId, model },
              { hostId: worker.id, signal: ctx.signal },
            );
            if (!scratch.ok) throw new PluginCliError(`Scratch directory failed: ${scratch.error}`);
            store.create({
              id: bindingId,
              workerHostId: worker.id,
              scratchPath: scratch.path,
              workspaceHostId: workspace.hostId,
              workspaceHostName: workspace.hostName,
              root: workspace.root,
              instructions: workspace.instructions,
              profile: profile.id,
              ready: false,
              sendAt: (o["send-at"] as number | undefined) ?? null,
            });
            let threadId: string;
            try {
              const thread = await bb.sdk.threads.spawn({
                projectId,
                prompt: o.prompt as string,
                providerId,
                ...(model !== null ? { model } : {}),
                title: (o.title as string | undefined) ?? `Workspace ${workspace.hostName}:${workspace.root}`,
                ...(o["send-at"] !== undefined ? { sendAt: o["send-at"] as number } : {}),
                environment: {
                  type: "host",
                  hostId: worker.id,
                  workspace: { type: "unmanaged", path: scratch.path },
                },
              });
              threadId = thread.id;
            } catch (error) {
              const created = store.byId(bindingId);
              if (created !== null) {
                releaser.retire(created, Date.now(), "spawn-failed");
                await releaser.release(created);
              }
              throw error;
            }
            const binding = store.claimById(bindingId, threadId);
            if (binding?.threadId !== threadId) {
              throw new PluginCliError(`Binding ${bindingId} was claimed by ${binding?.threadId}, not ${threadId}`);
            }
            let applied: AppliedAccount | null = null;
            if (pool !== null) {
              try {
                applied = await applyAccount(bb.sdk, pool.pluginId, threadId, pool.account, onLimit, ctx.signal);
              } catch (error) {
                const refused = error instanceof PluginCliError && error.code === "account_refused";
                throw await abortSpawn(bindingId, threadId, error, refused ? null : pool.pluginId);
              }
            }
            if (!store.markReadyIfLive(bindingId)) {
              throw await abortSpawn(
                bindingId,
                threadId,
                new PluginCliError(
                  `Binding ${bindingId} was released before spawn readied it (the ready deadline passed, or the thread was archived or deleted)`,
                  { code: "spawn_abandoned" },
                ),
                pool?.pluginId ?? null,
              );
            }
            void bb.experimental_hooks.recheck("message.dispatch").catch(() => undefined);
            const account = applied === null ? null : { accountId: applied.accountId, accountLabel: applied.accountLabel, onLimit: applied.onLimit, revision: applied.revision };
            const warning = applied?.warning ?? null;
            return {
              exitCode: 0,
              stdout: o.json
                ? JSON.stringify({ threadId, bindingId, profile: profile.id, workerHostId: worker.id, scratchPath: scratch.path, workspaceHostId: workspace.hostId, root: workspace.root, account, ...(warning === null ? {} : { warning }) })
                : `Thread ${threadId} on ${worker.name}, workspace ${workspace.hostName}:${workspace.root}\nscratch ${scratch.path}` +
                  (account === null ? "" : `\naccount ${account.accountLabel} (${account.accountId}), on limit ${account.onLimit}`) +
                  (warning === null ? "" : `\nwarning: ${warning}`),
            };
          },
        }),
        rebind: cliCommand({
          summary: "Point a bound thread at another workspace (the next tool call goes there; instructions refresh at the next session)",
          options: {
            thread: { type: "string", required: true, description: "Thread id" },
            "workspace-machine": { type: "string", required: true, description: "Machine id or name" },
            path: { type: "string", required: true, description: "Absolute workspace directory" },
          },
          async run(input, ctx) {
            const o = input.options as Record<string, string>;
            const current = bindingOrFail(o.thread!);
            const w =
              current.owner === "provider"
                ? await resolvePickerWorkspace(current, o["workspace-machine"]!, o.path!, ctx.signal)
                : await resolveWorkspace(o["workspace-machine"]!, o.path!, current.workerHostId, ctx.signal);
            const binding = store.rebind(o.thread!, {
              workspaceHostId: w.hostId,
              workspaceHostName: w.hostName,
              root: w.root,
              instructions: w.instructions,
            });
            return { exitCode: 0, stdout: describe(binding!) };
          },
        }),
        unbind: cliCommand({
          summary: "Release a thread's workspace binding: refuse its turns and tools, then remove its scratch directory and provider trust on the worker. Refused while the thread runs; rerun to retry a failed cleanup.",
          options: { thread: { type: "string", required: true, description: "Thread id" } },
          async run(input) {
            const threadId = input.options.thread as string;
            const record = store.recordByThread(threadId);
            if (record === null) throw new PluginCliError(`Thread ${threadId} has no workspace binding`, { code: "not_bound" });
            if (record.cleanedAt !== null) return { exitCode: 0, stdout: `Binding ${record.id} was already released` };
            if (record.releasedAt === null) {
              if ((await threadState(threadId)).kind === "live") {
                throw new PluginCliError(`Thread ${threadId} is running; stop it first, then unbind`, { code: "thread_active" });
              }
              releaser.retire(record, Date.now(), "unbind");
            } else {
              store.dueNow(record.id);
            }
            return releaseText(threadId, record, await releaser.release(record));
          },
        }),
        list: cliCommand({
          summary: "List workspace bindings (released ones only with --all)",
          options: {
            json: { type: "boolean", description: "Print JSON" },
            all: { type: "boolean", description: "Include released bindings" },
          },
          async run(input) {
            await releaser.sweep();
            const all = store.list().filter((b) => input.options.all || b.cleanedAt === null);
            const accounts = await threadAccounts(all);
            const accountOf = (b: Binding) => (b.threadId === null ? null : (accounts.get(b.threadId) ?? null));
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(
                  all.map((b) => {
                    const { instructions, ...rest } = b;
                    return { ...rest, instructionFiles: instructions.map((f) => f.file), account: accountOf(b) };
                  }),
                ),
              };
            }
            return { exitCode: 0, stdout: all.length === 0 ? "No bindings" : all.map((b) => describe(b, accountOf(b))).join("\n") };
          },
        }),
        exec: cliCommand({
          summary: "Debug: run a command in a thread's workspace through the same path as workspace_exec",
          options: {
            thread: { type: "string", required: true, description: "Thread id" },
            "timeout-ms": { type: "integer", min: 1, max: 600_000, description: "Default 120000, max 600000" },
          },
          passthrough: true,
          async run(input, ctx) {
            const binding = bindingOrFail(input.options.thread as string);
            if (binding.workspaceHostId === binding.workerHostId) return { exitCode: 1, stderr: `refused: ${SAME_HOST}` };
            const command = input.passthrough.join(" ");
            if (command.length === 0) throw new PluginCliError("Pass the command after --");
            const timeoutMs = execTimeout(input.options["timeout-ms"] as number | undefined);
            const signal = ctx.signal ?? new AbortController().signal;
            try {
              const result = await host.call(
                "exec",
                { root: binding.root, command, timeoutMs },
                { hostId: binding.workspaceHostId, signal, timeoutMs: execCallTimeout(timeoutMs) },
              );
              if (!result.ok) return { exitCode: 1, stderr: `refused: ${result.error}` };
              return { exitCode: 0, stdout: formatExec(result) };
            } catch (error) {
              return { exitCode: 1, stderr: transportFailure("exec", error, signal.aborted) };
            }
          },
        }),
      },
    }),
  );
}
