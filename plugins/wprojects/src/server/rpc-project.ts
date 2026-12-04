// RPC handlers for the project page: sources, brain files, summary model, roster/setup and coordinator execution.
import { effortUnverified, validateExecution } from "./execution";
import { effectiveCoordinatorChoice, transitionKey } from "./coordinator";
import { RpcRefusal } from "./rpc-refusal";
import type { RpcHandlers, ServerCtx } from "./server-context";
import { ProjectCreateRejected } from "../shell-contract";

import { listInbox } from "./memory-inbox";

type ProjectKeys = "projectSources" | "projectFiles" | "projectFile" | "libraryList" | "libraryFile" | "brainContext" | "memoryInbox" | "goalSave" | "brainSave" |
  "appearanceRead" | "appearanceSave" | "roster" | "project" | "setup" | "presentation" | "preferences" | "createProject" | "coordinatorExecution" | "setCoordinatorExecution" | "coordinator" | "catalog";

export function projectRpc({ adapter, brain, protocol, shell, sourceFiles, library, projectState }: ServerCtx): Pick<RpcHandlers, ProjectKeys> {
  return {
    appearanceRead: async ({entities,revisions}) => {
      const records:Record<string,import('../appearance-contract').AppearanceRecord>={};const errors:string[]=[];
      await Promise.all([...new Map(entities.map(e=>[`${e.kind}:${e.id}`,e])).values()].map(async entity=>{
        const key=`${entity.kind}:${entity.id}`;
        try {const record=await shell.appearances.read(entity);if(record.revision!==revisions?.[key])records[key]=record;}catch {errors.push(key);}
      }));return {records,errors};
    },
    appearanceSave: input => protocol.write([`appearance:${input.entity.kind}:${input.entity.id}`],async()=>{
      if(input.entity.kind==='project') await shell.project(input.entity.id);
      else if(!await (adapter.getThreadIdentity?adapter.getThreadIdentity(input.entity.id):adapter.getThread(input.entity.id))) throw new RpcRefusal('not_found','This chat is no longer available.');
      return shell.appearances.write(input.entity,input.baseVersion,input.value);
    }),
    projectSources: input => protocol.observe(() => sourceFiles.sources(input.projectId)),
    projectFiles: input => protocol.observe(() => sourceFiles.list(input.projectId,input.sourceIndex)),
    projectFile: input => protocol.observe(() => sourceFiles.read(input.projectId,input.sourceIndex,input.path)),
    libraryList: ({ projectId }) => library.list(projectId),
    libraryFile: ({ projectId, threadId, folder, path }) => library.file(projectId, threadId ? { threadId } : { folder: folder! }, path),
    brainContext: input => protocol.observe(() => brain.readContext(input.projectId, input.kind, input.topic)),
    memoryInbox: ({ projectId }) => protocol.observe(async () => {
      if (!brain.isEnabled(projectId)) throw new RpcRefusal('forbidden', 'WProjects is off for this project');
      const inbox = await listInbox(brain.path(projectId));
      const titles = new Map<string, string | null>();
      for (const id of new Set(inbox.entries.map(e => e.threadId))) titles.set(id, await adapter.getThread(id).then(t => t?.projectId === projectId ? t.title : null, () => null));
      return { total: inbox.total, entries: inbox.entries.map(e => ({ ...e, title: titles.get(e.threadId) ?? null })) };
    }),
    goalSave: input => protocol.mutate(input.projectId,() => brain.saveGoal(input.projectId, input.baseVersion, input.text)),
    brainSave: input => protocol.mutate(input.projectId,() => brain.saveInstructions(input.projectId, input.baseVersion, input.text)),
    // The sidebar's read: like `project`, it must not queue behind spawns, mutations or state builds (cold, that wait was seconds).
    // `counts: false` also skips the per-project state rebuilds that only the Landing page needs.
    roster: async ({ counts,recovery }) => {
      const roster = await shell.roster();
      if (counts === false) return roster;
      const projects = roster.projects.filter(p => p.enabled && p.coordinatorStatus === 'ready');
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, projects.length) }, async () => {
        while (next < projects.length) {
          const p = projects[next++]!;
          try { const state = await projectState(p.id, 'display', 'roster',recovery); if (state.enabled && state.coordinatorThreadId === p.coordinatorId) { p.agents = state.agents; p.running = state.running; } } catch { /* Unavailable counts stay absent. */ }
        }
      }));
      return roster;
    },
    // Read-only navigation must not queue behind spawns/profile mutations.
    project: ({projectId}) => shell.project(projectId),
    setup: async ({projectId}) => {const defaults=await shell.prepareSetup(projectId);return protocol.write([`project:${projectId}`,'global-profiles'],() => shell.setup(projectId,defaults));},
    presentation: ({projectId, baseVersion, value}) => protocol.write([`appearance:project:${projectId}`],() => shell.appearance(projectId, baseVersion, value)),
    preferences: input => protocol.write(['shell-preferences'],() => shell.preferences(input)),
    createProject: async input => {
      try {
        const key=`project-creation:${input.requestId}`;
        const id=await protocol.write([key],()=>shell.ensureCreated(input));
        const defaults=await shell.prepareSetup(id);
        return await protocol.write([key,`project:${id}`,`appearance:project:${id}`,'global-profiles'],()=>shell.finishCreate(input,id,defaults));
      } catch(error) {if(error instanceof ProjectCreateRejected)return {outcome:'rejected' as const,message:error.message};throw error;}
    },
    coordinatorExecution: ({projectId}) => protocol.observe(async () => {
      if (!brain.isEnabled(projectId)) throw Error("WProjects is off for this project");
      const config = await brain.read(projectId, false);
      if (!config.coordinatorThreadId || await adapter.kvGet(transitionKey(projectId))) throw Error("Project chat missing or transition pending");
      const native = await adapter.getThread(config.coordinatorThreadId);
      if (!native || native.projectId !== projectId) throw Error("Project chat unavailable");
      const { language: _language, ...choice } = effectiveCoordinatorChoice(config, native);
      if (!choice.permissionMode) throw Error("Project chat execution options unavailable");
      return { ...choice, permissionMode: choice.permissionMode, environmentId: native.environmentId };
    }),
    setCoordinatorExecution: ({projectId, base, model, effort}) => protocol.catalogWrite(projectId,async () => {
      if (!brain.isEnabled(projectId)) throw Error("WProjects is off for this project");
      const config = await brain.read(projectId, false);
      if (!config.coordinatorThreadId || await adapter.kvGet(transitionKey(projectId))) throw Error("Project chat missing or transition pending");
      const native = await adapter.getThread(config.coordinatorThreadId);
      if (!native || native.projectId !== projectId) throw Error("Project chat unavailable");
      const { language: _language, ...current } = effectiveCoordinatorChoice(config, native);
      if (current.providerId !== base.providerId || current.model !== base.model || current.effort !== base.effort || current.permissionMode !== base.permissionMode || current.serviceTier !== base.serviceTier) throw Error("Coordinator settings changed. Reload before saving.");
      const next = { ...current, model, effort };
      const providers = await adapter.providerCatalog(projectId);
      validateExecution(next, providers);
      await adapter.updateCoordinatorExecution(config.coordinatorThreadId, model, effort);
      const updated = await adapter.getThread(config.coordinatorThreadId);
      if (!updated || updated.projectId !== projectId) throw Error("Coordinator readback unavailable");
      const unverified = effortUnverified(next, providers);
      const { language: _ignored, ...actual } = effectiveCoordinatorChoice(config, updated, !updated.effort && unverified ? { effort } : {});
      if (actual.providerId !== next.providerId || actual.model !== model || (actual.effort !== effort && !unverified) || actual.permissionMode !== next.permissionMode || actual.serviceTier !== next.serviceTier || !actual.permissionMode) throw Error("Coordinator readback mismatch; reload and inspect.");
      // bb recorded no level for an undiscovered model: later reads fall back to the configured choice, so it names this model (D3).
      if (!updated.effort && unverified) await brain.save({ ...config, coordinator: { ...config.coordinator, providerId: next.providerId, model, effort } });
      adapter.publishStateChanged(projectId);
      return { ...actual, permissionMode: actual.permissionMode, environmentId: updated.environmentId };
    }),
    coordinator: input => protocol.catalogWrite(input.projectId,() => shell.coordinator(input)),
    catalog: ({projectId}) => protocol.observe(() => adapter.providerCatalog(projectId)),
  };
}
