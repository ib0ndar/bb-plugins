import { AppearanceStore } from './entity-appearance';
import { RpcRefusal } from './rpc-refusal';
import { readFile, writeFile, rename, lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { readTextCached } from './file-cache';
import { createHash, randomUUID } from 'node:crypto';
import { appearanceSchema, DEFAULT_APPEARANCE, prefsSchema, type Appearance, type ShellPreferences, type ShellProject, type ShellRuntime, type ShellRpc, type ProjectRecord, ProjectCreateRejected } from '../shell-contract';
import type { ServerAdapter } from '../types';
import type { BrainStore } from './brain';
import { CoordinatorService, canCancelCoordinatorTransition, transitionKey } from './coordinator';
const PREFS = 'shell-preferences:v1';
const version = (text: string) => createHash('sha256').update(text).digest('hex');

/** Owner-only shell operations. Mutations require explicit Protocol resource ownership; project reads are independent. */
export class ShellService {
  constructor(private runtime: ShellRuntime, private adapter: ServerAdapter, private brain: BrainStore) {}
  get appearances() { return new AppearanceStore(this.adapter, id => this.legacyPresentation(id)); }
  async presentation(id: string) {
    try {
      const value=await this.appearances.read({kind:'project',id});
      return {presentation:{version:1 as const,icon:value.visual.kind==='icon'?value.visual.icon:'Folder' as const,color:value.color!},presentationVersion:value.revision,visual:value.visual};
    } catch {return {presentation:DEFAULT_APPEARANCE,presentationVersion:'unavailable',presentationNotice:'Could not load appearance.'};}
  }
  private async legacyPresentation(id: string) {
    const file = join(this.brain.path(id), 'presentation.json');
    try {
      if ((await lstat(file)).isSymbolicLink()) throw Error('symlink');
      const text = await readTextCached(file);
      if (text.length > 4096) throw Error('oversized');
      const parsed = appearanceSchema.safeParse(JSON.parse(text));
      return { presentation: parsed.success ? parsed.data : DEFAULT_APPEARANCE, presentationVersion: version(text),
        ...(!parsed.success ? { presentationNotice: 'Presentation unavailable. Using Stone Folder.' } : {}) };
    } catch (error) {
      return { presentation: DEFAULT_APPEARANCE, presentationVersion: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unavailable',
        ...((error as NodeJS.ErrnoException).code !== 'ENOENT' ? { presentationNotice: 'Presentation unavailable. Using Stone Folder.' } : {}) };
    }
  }
  async project(id: string, known?: ProjectRecord): Promise<ShellProject> {
    const record = known ?? (await this.runtime.projects()).find(p => p.id === id);
    if (!record) throw new RpcRefusal('not_found', 'Project unavailable');
    const transition=await this.adapter.kvGet(transitionKey(id));
    const result: ShellProject = { id, name: record.name, enabled: this.brain.isEnabled(id), coordinatorId: null,
      coordinatorStatus: 'none', transition: !!transition, canCancelTransition:false, ...await this.presentation(id) };
    if (!result.enabled) {
      try {
        await lstat(join(this.brain.path(id), 'project.json'));
        const config=await this.brain.read(id,false);
        result.coordinatorId=config.coordinatorThreadId;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          result.coordinatorStatus='unavailable';
          result.notice='Project configuration unavailable';
        }
      }
      return result;
    }
    try {
      const config = await this.brain.read(id, false); result.coordinatorId = config.coordinatorThreadId; result.canCancelTransition=canCancelCoordinatorTransition(transition,config.coordinatorThreadId);
      if (config.coordinatorThreadId) {
        try { const thread = await (this.adapter.getThreadIdentity ? this.adapter.getThreadIdentity(config.coordinatorThreadId) : this.adapter.getThread(config.coordinatorThreadId)); result.coordinatorStatus = thread && thread.projectId === id ? 'ready' : 'missing'; }
        catch { result.coordinatorStatus = 'unavailable'; result.notice = 'Project chat lookup unavailable. Try again.'; }
      }
      // Reads can overlap replacement now: refuse a mixed identity snapshot.
      const latest = await this.brain.read(id, false);
      const latestTransition = await this.adapter.kvGet(transitionKey(id));
      result.transition = !!latestTransition;
      result.canCancelTransition = canCancelCoordinatorTransition(latestTransition, latest.coordinatorThreadId);
      if (latest.coordinatorThreadId !== result.coordinatorId || !this.brain.isEnabled(id)) {
        result.enabled = this.brain.isEnabled(id);
        result.coordinatorId = latest.coordinatorThreadId;
        result.coordinatorStatus = 'unavailable';
        result.notice = 'Project chat changed. Try again.';
      }
    } catch (e) { result.notice = e instanceof Error && /^(project|profiles)\.json:/.test(e.message) ? e.message : 'Project configuration unavailable'; result.coordinatorStatus = 'unavailable'; }
    return result;
  }
  async prefs(): Promise<ShellPreferences> { return prefsSchema.parse(await this.adapter.kvGet(PREFS) ?? { version: 0, pinned: [], order: [] }); }
  async roster() {
    // All bb projects remain discoverable, including disabled/broken-config ones.
    return { projects: await Promise.all((await this.runtime.projects()).map(p => this.project(p.id,p))), preferences: await this.prefs() };
  }
  async preferences(input: ShellPreferences) {
    const before = await this.prefs();
    if (before.version !== input.version) throw Error('Project order changed. Refresh before saving.');
    const ids = new Set((await this.runtime.projects()).map(p => p.id));
    const archived = input.archived ?? before.archived;
    const resolvedArchiveDays = input.resolvedArchiveDays ?? before.resolvedArchiveDays;
    const next = { version: before.version + 1, pinned: [...new Set(input.pinned)].filter(id => ids.has(id)), order: [...new Set(input.order)].filter(id => ids.has(id)), ...(archived ? {archived:[...new Set(archived)].filter(id => ids.has(id))} : {}), ...(resolvedArchiveDays!==undefined?{resolvedArchiveDays}:{}) };
    await this.adapter.kvSet(PREFS, next); this.adapter.publishStateChanged(''); return next;
  }
  async appearance(id: string, base: string, value: Appearance) {
    await this.project(id);
    const validated=appearanceSchema.parse(value);
    await this.appearances.write({kind:'project',id},base,{visual:{kind:'icon',icon:validated.icon},color:validated.color});
    this.adapter.publishStateChanged(id); return this.project(id);
  }
  prepareSetup(id: string) { return this.runtime.defaults(id); }
  async setup(id: string, defaults?: Awaited<ReturnType<ShellRuntime['defaults']>>) {
    await this.project(id); await this.brain.enable(id, defaults ?? await this.prepareSetup(id)); return this.project(id);
  }
  async ensureCreated(input: ShellRpc['createProject']['input']) {
    const key = 'project-creation:' + input.requestId;
    type Receipt = { fingerprint: string; before: string[]; projectId?: string; complete?: boolean };
    let receipt = await this.adapter.kvGet<Receipt>(key);
    if (receipt && receipt.fingerprint !== version(JSON.stringify(input))) throw Error('Creation receipt belongs to a different draft');
    if (!receipt) {
      receipt = { fingerprint: version(JSON.stringify(input)), before: (await this.runtime.projects()).map(p => p.id) };
      await this.adapter.kvSet(key, receipt);
      try { const project = await this.runtime.create(input.name, input.hostId, input.path); receipt.projectId = project.id; await this.adapter.kvSet(key, receipt); }
      catch(error) {
        // Reconcile even a definitive rejection in case the source failed after a record was made.
        const matches=(await this.runtime.projects()).filter(p=>!receipt!.before.includes(p.id)&&p.name===input.name&&p.sources.some(s=>s.hostId===input.hostId&&s.path===input.path));
        if(matches.length===1){receipt.projectId=matches[0]!.id;await this.adapter.kvSet(key,receipt);}
        else if(error instanceof ProjectCreateRejected && matches.length===0){await this.adapter.kvSet(key,null);throw error;}
        else throw Error('Project creation outcome unknown. Inspect native projects before retrying; no duplicate created.');
      }
    } else if (!receipt.projectId) {
      const matches = (await this.runtime.projects()).filter(p => !receipt!.before.includes(p.id) && p.name === input.name && p.sources.some(s => s.hostId === input.hostId && s.path === input.path));
      if (matches.length !== 1) throw Error('Project creation outcome unknown. Inspect native projects before retrying; no duplicate created.');
      receipt.projectId = matches[0]!.id; await this.adapter.kvSet(key, receipt);
    }
    return receipt.projectId;
  }
  async finishCreate(input: ShellRpc['createProject']['input'], id: string, defaults: Awaited<ReturnType<ShellRuntime['defaults']>>) {
    const key = 'project-creation:' + input.requestId;
    const receipt = await this.adapter.kvGet<{fingerprint:string; projectId?:string; complete?:boolean}>(key);
    if (!receipt || receipt.projectId !== id || receipt.fingerprint !== version(JSON.stringify(input))) throw Error('Creation receipt changed. Inspect the existing project.');
    if (!receipt.complete) {
      await this.setup(id, defaults);
      const current = await this.presentation(id);
      if (current.presentationVersion !== 'absent' && (current.visual?.kind !== 'icon' || current.presentation.icon !== input.appearance.icon || current.presentation.color !== input.appearance.color)) throw Error('Appearance changed during setup. Inspect the existing project; no duplicate created.');
      if (input.goal) {
        const goal=join(this.brain.path(id),'goal.md');
        if((await lstat(goal)).isSymbolicLink())throw Error('Goal source is a symlink; setup refused');
        const old=await readFile(goal,'utf8');const desired=input.goal+'\n';
        if(old!=='# Project goal\n'&&old!==desired)throw Error('Goal changed during setup. Inspect the existing project; no duplicate created.');
        const temp=goal+'.'+randomUUID()+'.tmp';
        try {await writeFile(temp,desired,{flag:'wx',mode:0o600});await rename(temp,goal);} finally {await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
      }
      await this.appearance(id, current.presentationVersion, input.appearance);
      receipt.complete = true; await this.adapter.kvSet(key, receipt);
    }
    return this.project(id);
  }
  /** Standalone caller must own both creation receipt and resulting project. RPC acquires them in separate phases. */
  async create(input: ShellRpc['createProject']['input']) {
    const id = await this.ensureCreated(input);
    return this.finishCreate(input, id, await this.prepareSetup(id));
  }
  async coordinator(input: ShellRpc['coordinator']['input']) {
    if (!this.brain.isEnabled(input.projectId)) throw new RpcRefusal('forbidden', 'WProjects is off for this project');
    if (!input.recover && !input.choice) throw Error('Choose execution options explicitly');
    await new CoordinatorService(this.adapter, this.brain).run(input.projectId, { ...input.choice,
      new: !input.replace && !input.recover, replace: input.replace, yes: input.replace, recover: input.recover, cancel: input.cancel });
    return this.project(input.projectId);
  }
}
