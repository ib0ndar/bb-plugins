import { shellProjectSchema, type ShellProject } from '../shell-contract';
import type { ProjectThread } from '../types';
import { z } from 'zod';

// Display only: never use these snapshots to authorize navigation or mutations.
const MAX_AGE = 24 * 60 * 60 * 1000;
const rowSchema = z.object({id:z.string(),title:z.string(),parentId:z.string().nullable(),status:z.enum(['idle','active','starting','stopping','pending','error']),hasPendingInteraction:z.boolean(),isUnread:z.boolean(),backgroundCommands:z.number(),indicator:z.enum(['background-agent','background-command','draft','none','plan-mode','queued-failed','queued-waiting','runtime','unread-error','unread-success','waiting-for-input','workflow','working-draft']),indicatorLabel:z.string().nullable(),providerId:z.string(),updatedAt:z.number(),createdAt:z.number(),archivedAt:z.number().nullable().optional()});
const savedSchema = z.object({version:z.literal(1),at:z.number(),projectAt:z.number().optional(),rowsAt:z.number().optional(),project:shellProjectSchema.optional(),coordinator:z.string().optional(),rows:z.array(rowSchema).max(2000).optional()});
type Saved = {version:1;at:number;projectAt?:number;rowsAt?:number;project?:ShellProject;coordinator?:string;rows?:readonly ProjectThread[]};
export function createProjectPresentation(storage:()=>Pick<Storage,'getItem'|'setItem'> = ()=>localStorage) {
  const saved = new Map<string, Saved>();
  function read(id:string): Saved | undefined {
    if (!saved.has(id)) {
      try {
        const raw=storage().getItem(`wprojects:project:v1:${id}`);
        const parsed=raw && raw.length<1000000 ? savedSchema.safeParse(JSON.parse(raw)) : null;
        if(parsed?.success && Date.now()-parsed.data.at<MAX_AGE && parsed.data.at<=Date.now() && (!parsed.data.project || parsed.data.project.id===id)) saved.set(id,parsed.data as Saved);
      } catch { /* unavailable storage */ }
    }
    const value=saved.get(id);
    return value && Date.now()-value.at<MAX_AGE ? value : undefined;
  }
  function persist(id:string, value:Partial<Saved>) {
    const now=Date.now();
    const next={...read(id),...value,version:1 as const,at:now,...(value.project ? {projectAt:now} : {}),...(value.rows ? {rowsAt:now} : {})};
    saved.set(id,next);
    try {storage().setItem(`wprojects:project:v1:${id}`,JSON.stringify(next));} catch { /* memory remains usable */ }
  }
  // Display-only Project chat id for the background-turn display policy: unlike the snapshot above it never expires,
  // so a device that last fetched the roster days ago still collapses the chat on its first render.
  const coordinatorKey=(id:string)=>`wprojects:coordinator:v1:${id}`;
  function storedCoordinator(id:string): string|null|undefined {
    try {
      const raw=storage().getItem(coordinatorKey(id));
      const parsed=raw===null ? undefined : JSON.parse(raw);
      return typeof parsed==='string' || parsed===null ? parsed : undefined;
    } catch { return undefined; }
  }
  const projects = new Map<string, {project:ShellProject; order:number; mutation:number}>();
  const listeners = new Set<() => void>();
  let sequence = 0;
  return {
    beginRequest: () => ++sequence,
    get: (id: string) => {const value=read(id);return projects.get(id)?.project ?? (value && Date.now()-(value.projectAt??value.at)<MAX_AGE ? value.project : undefined);},
    getThreads: (id:string, coordinator:string) => {const value=read(id);return value?.coordinator===coordinator && Date.now()-(value.rowsAt??value.at)<MAX_AGE ? value.rows : undefined;},
    seedThreads(id:string, coordinator:string, rows:readonly ProjectThread[]) {persist(id,{coordinator,rows:rows.slice(0,2000)});},
    /** The enabled Project chat id, null when the project is disabled or has none, undefined when this device has never seen it. */
    displayCoordinator(id:string): string|null|undefined {
      const live=projects.get(id)?.project;
      return live ? (live.enabled ? live.coordinatorId : null) : storedCoordinator(id);
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    seed(project: ShellProject, request = ++sequence, mutation = false) {
      // Live counts belong to the roster snapshot, never the identity cache.
      project = {...project}; delete project.agents; delete project.running;
      const previous = projects.get(project.id);
      if (mutation ? request < (previous?.mutation ?? 0) : request < (previous?.order ?? 0)) return;
      // Successful writes fence every read started before their response, including
      // polls started while the write was in flight. Versions are hashes, not clocks.
      const order = mutation ? ++sequence : request;
      projects.set(project.id, {project, order, mutation:mutation ? request : previous?.mutation ?? 0});
      persist(project.id,{project});
      const coordinator=project.enabled ? project.coordinatorId : null;
      if (storedCoordinator(project.id)!==coordinator) try {storage().setItem(coordinatorKey(project.id),JSON.stringify(coordinator));} catch { /* memory remains usable */ }
      if (!previous || JSON.stringify(previous.project) !== JSON.stringify(project))
        listeners.forEach(listener => listener());
    },
  };

}
export const projectPresentation = createProjectPresentation();
