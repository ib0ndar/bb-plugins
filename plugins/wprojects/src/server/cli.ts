// The `wprojects` CLI: tool bridge (invoke), project enable/disable/state/coordinator and the profile commands.
import { TOOL_NAMES, type ProjectConfig, type ToolName } from "../types";
import { CoordinatorService, effectiveCoordinatorChoice, parseCoordinatorFlags } from "./coordinator";
import { prepareOutcomeRollback } from "./outcome-rollback";
import { profilesCli } from "./profiles-cli";
import type { ServerCtx } from "./server-context";
import { cliText, cliHelp } from "./strings";

export function registerCli({ adapter, runtime, brain, protocol, projectState }: ServerCtx): void {
  adapter.registerCli({ name: "wprojects", summary: cliHelp.summary, async run(rawArgv, ctx) {
    const isProfiles = rawArgv.find(arg => arg !== "--json") === "profiles";
    const json = isProfiles && rawArgv.includes("--json");
    const argv = isProfiles ? rawArgv.filter(arg => arg !== "--json") : rawArgv;
    const profileArgs = (args: string[]) => json ? [...args, "--json"] : args;
    try {
      const [op, id] = argv;

      // Invoke is a CLI bridge to exactly the tool authorization path, using the real calling context.
      if (op === "invoke") {
        if (!ctx.threadId || !ctx.projectId) throw new Error(cliHelp.invokeContext);
        if (!Object.values(TOOL_NAMES).includes(id as ToolName)) throw new Error(cliHelp.unknownTool);
        const result = await protocol.invoke(id as ToolName, JSON.parse(argv[2] ?? "{}"), { threadId: ctx.threadId, projectId: ctx.projectId });
        return { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result) };
      }
      if(op === "profiles") {
        const rest=argv.slice(2), action=rest[0]??"list";
        const scope=id === "--global" ? "--global" : `--project ${id}`;
        const command=action === "acknowledge-global-change" ? "acknowledge" : action;
        const target=action === "add" || action === "edit" ? `bb models edit ${scope} --card '<whole-card-json>'`
          : action === "preset" ? `bb models template ${rest[2]??'<template>'} --global`
          : action === "seed" ? "bb models import"
          : ["reset","list","validate","providers"].includes(action) ? `bb models ${command} ${scope}`
          : ["default","enable","disable","remove","fork","revert","promote","hide","unhide","acknowledge"].includes(command) ? `bb models ${command} ${rest[1]??'<id>'} ${scope}` : "bb models --help";
        if(!["list","show","validate","providers"].includes(action)||id === "--global")return {exitCode:2,stderr:`Profiles are managed in Models. Use: ${target}`};
        if(!id)throw new Error(cliHelp.usage);
        if(!await runtime.projectExists(id))throw new Error(cliText("cli.error.unknownProject",{projectId:id}));
        if(!brain.isEnabled(id))throw new Error(cliText("cli.error.notEnabled",{projectId:id}));
        return protocol.observe(async()=>profilesCli(await brain.read(id),profileArgs(rest),protocol.models,adapter));
      }
      if (!id) throw new Error(cliHelp.usage);
      if (!await runtime.projectExists(id)) throw new Error(cliText("cli.error.unknownProject", { projectId: id }));
      if (op === "enable") {
        const defaults=brain.isEnabled(id)?undefined:await runtime.defaultThreads(id);
        return await protocol.write([`project:${id}`,'global-profiles'],async release => {
          if (brain.isEnabled(id)) return { exitCode: 0, stdout: cliText("cli.enable.already", { projectId: id }) };
          const changed = await brain.enable(id, defaults!);
          release(['global-profiles']);
          const config = await brain.read(id);
          let stdout = cliText(changed ? "cli.enable.done" : "cli.enable.already", { projectId: id, path: brain.path(id) });
          let coordinatorChoice: Pick<ProjectConfig["coordinator"], "providerId" | "permissionMode"> | null = config.coordinatorThreadId ? null : config.coordinator;
          if (config.coordinatorThreadId) {
            try { const native = await adapter.getThread(config.coordinatorThreadId); coordinatorChoice = native ? { providerId: native.providerId, ...(native.permissionMode ? { permissionMode: native.permissionMode } : {}) } : null; } catch { /* Unknown execution state is never replaced with the seed. */ }
          }
          if ([coordinatorChoice, config.threads].some(c => c?.providerId === "claude-code" && c.permissionMode === "accept-edits")) stdout += "\n" + cliText("cli.warn.brain", { path: brain.path(id) });
          return { exitCode: 0, stdout };
        });
      }
      if (op === "disable") {
        await protocol.write([`project:${id}`,'global-profiles'],() => brain.disable(id));
        return { exitCode: 0, stdout: cliText("cli.disable.done", { projectId: id, path: brain.path(id) }) };
      }
      if (op === "state" && !brain.isEnabled(id)) return { exitCode: 0, stdout: JSON.stringify(await projectState(id,'explicit','cli')) };
      if (!brain.isEnabled(id)) throw new Error(cliText("cli.error.notEnabled", { projectId: id }));
      if (op === "state") {
        const snapshot = await projectState(id,'explicit','cli');
        const config = await brain.read(id);
        if (!snapshot.enabled) return { exitCode: 0, stdout: JSON.stringify(snapshot) };
        let coordinatorExecution: ProjectConfig["coordinator"] | null = null;
        let coordinatorExecutionError: string | undefined;
        if (config.coordinatorThreadId) {
          try {
            const native = await adapter.getThread(config.coordinatorThreadId);
            if (!native || native.projectId !== id) throw Error("Project chat unavailable");
            coordinatorExecution = effectiveCoordinatorChoice(config, native);
          } catch { coordinatorExecutionError = "Project chat execution options unavailable"; }
        }
        return { exitCode: 0, stdout: JSON.stringify({ enabled: true, next: snapshot.next, message: snapshot.message,
          coordinatorStatus: snapshot.coordinatorStatus, config, coordinatorExecution, ...(coordinatorExecutionError ? {coordinatorExecutionError} : {}), counters: await protocol.counters(id),
          brainPath: brain.path(id), state: snapshot }) };
      }
      // Rollback phase 1 is an operator step; a thread's shell must not neutralise routing behind the owner.
      if (op === "rollback-prepare") {
        if (ctx.threadId) throw new Error("rollback-prepare runs from a terminal, not from a thread");
        if (!argv[2]) throw new Error("Usage: rollback-prepare <projectId> <operationId>");
        return await protocol.mutate(id,async () => {
          const coordinatorId = (await brain.read(id)).coordinatorThreadId;
          const receipt = await prepareOutcomeRollback({ kvGet: k => adapter.kvGet(k), kvSet: (k, v) => adapter.kvSet(k, v), kvDelete: k => adapter.kvDelete(k),
            directions: async p => coordinatorId ? (await adapter.listChildren(coordinatorId, p)).map(t => t.id) : [] }, id, argv[2]!);
          return { exitCode: 0, stdout: JSON.stringify(receipt) };
        });
      }
      if (op !== "coordinator") throw new Error(cliHelp.unknownCommand);
      return await protocol.catalogWrite(id,async () => {
        const request = parseCoordinatorFlags(argv.slice(2));
        const result = await new CoordinatorService(adapter, brain).run(id, request);
        const config = await brain.read(id);
        if (result.cancelled) return { exitCode: 0, stdout: `Project chat replacement cancelled. Previous Project chat: ${result.threadId ?? "none"}. ${result.notice}` };
        return { exitCode: 0, stdout: cliText(result.existing ? "cli.coordinator.exists" : "cli.coordinator.created", { projectId: id, threadId: result.threadId!, model: config.coordinator.model, effort: config.coordinator.effort }) + (result.notice ? `\n${result.notice}` : "") };

      });
    } catch (error) {
      const message = error instanceof Error ? error.message : cliHelp.failed;
      return json ? { exitCode: 1, stdout: JSON.stringify({ ok: false, message }) } : { exitCode: 1, stderr: message };
    }
  } });
}
