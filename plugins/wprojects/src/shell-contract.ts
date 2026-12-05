import {STATE_RECOVERY_CAUSES} from './state-read-caller';
import {waitingSchema,questionSchema} from './server/waiting';
import {latestWorkSchema} from './server/work-outcome-view';
export const routeViewSchema=z.object({failureAt:z.number().optional(),loopAt:z.number().optional(),failureId:z.string().optional(),loop:z.boolean(),retrying:z.boolean(),retried:z.boolean(),failedTwice:z.boolean(),deliveryFailed:z.boolean().optional(),deliveryDeferred:z.literal("parent-choice").optional(),queued:z.boolean().optional(),sendAt:z.number().optional(),staleBackground:z.object({since:z.number(),tasks:z.number(),notified:z.boolean()}).optional()});
export const waitingStateFields={waiting:waitingSchema.optional(),questions:z.record(z.string(),questionSchema).optional(),turnOutcomes:z.record(z.string(),latestWorkSchema).optional()};
import { entitySchema, appearanceRecordSchema, appearanceValueSchema, visualSchema } from './appearance-contract';
import { z } from 'zod';
import type { CatalogProvider, ProfilesView, ProfilesFile } from './profiles-types';
export const agentCountsSchema = z.object({unread:z.number().optional(),needsYou:z.number(),failed:z.number(),working:z.number(),ready:z.number(),waiting:z.number(),resolved:z.number()});
export const runningSlotsSchema = z.object({used:z.number(),cap:z.number().optional()});
export const projectIdSchema = z.string().regex(/^proj_[a-zA-Z0-9]+$/);
export const threadIdSchema = z.string().regex(/^thr_[a-zA-Z0-9]+$/);
import { appearanceSchema, DEFAULT_APPEARANCE } from './appearance-contract';
export { COLORS, ICONS, appearanceSchema, DEFAULT_APPEARANCE, type Appearance } from './appearance-contract';
export const prefsSchema = z.object({ version: z.number().int().nonnegative(), pinned: z.array(projectIdSchema), order: z.array(projectIdSchema), archived: z.array(projectIdSchema).optional(), resolvedArchiveDays: z.union([z.literal('never'), z.number().int().min(1).max(365)]).optional() });
export type ShellPreferences = z.infer<typeof prefsSchema>;
export const shellProjectSchema = z.object({ id: projectIdSchema, name: z.string(), enabled: z.boolean(),
  coordinatorId: z.string().nullable(), coordinatorStatus: z.enum(['none','ready','missing','unavailable']),
  agents: agentCountsSchema.optional(), running: runningSlotsSchema.optional(),
  visual: visualSchema.optional(), presentation: appearanceSchema, presentationVersion: z.string(), notice: z.string().optional(), presentationNotice: z.string().optional(), transition: z.boolean(), canCancelTransition:z.boolean() });
export type ShellProject = z.infer<typeof shellProjectSchema>;
export const gateSchema = z.object({ projectId: z.string(), coordinatorId: z.string(), threadId: z.string(), resolved: z.boolean(), pending: z.boolean(), notice: z.string().optional(), error: z.string().optional() });
const choiceSchema = z.object({ providerId: z.string().min(1), model: z.string().min(1), effort: z.string().min(1), permissionMode: z.enum(['full','auto','accept-edits']), serviceTier: z.string().optional() });
export class ProjectCreateRejected extends Error {}
export const shellRpcFields = {
  appearanceRead: {input:z.object({entities:z.array(entitySchema).min(1).max(100),revisions:z.record(z.string(),z.string().max(128)).optional()}).strict(),output:z.object({records:z.record(z.string(),appearanceRecordSchema),errors:z.array(z.string())})},
  appearanceSave: {input:z.object({entity:entitySchema,baseVersion:z.string().max(128),value:appearanceValueSchema}).strict(),output:appearanceRecordSchema},
  reportAt: { input: z.object({coordinatorId:z.string().min(1).max(128),threadId:z.string().min(1).max(128),turn:z.number().int().positive().safe()}).strict(), output:z.object({text:z.string().nullable(),truncated:z.boolean()}).nullable() },
  projectSources: { input:z.object({projectId:projectIdSchema}).strict(), output:z.array(z.object({hostId:z.string(),path:z.string(),index:z.number(),isGit:z.boolean(),branch:z.string().optional()})) },
  projectFiles: { input:z.object({projectId:projectIdSchema,sourceIndex:z.number().int().nonnegative()}).strict(), output:z.object({hostId:z.string(),root:z.string(),files:z.array(z.string()),truncated:z.boolean()}) },
  projectFile: { input:z.object({projectId:projectIdSchema,sourceIndex:z.number().int().nonnegative(),path:z.string().max(4096)}).strict(), output:z.object({hostId:z.string(),path:z.string(),text:z.string()}) },
  brainContext: { input:z.object({projectId:projectIdSchema,kind:z.enum(['goal','instructions','memory']),topic:z.string().max(1024).optional()}).strict(), output:z.object({text:z.string(),version:z.string()}) },
  memoryInbox: { input:z.object({projectId:projectIdSchema}).strict(), output:z.object({total:z.number().int().nonnegative(),entries:z.array(z.object({threadId:z.string(),file:z.string(),at:z.number(),text:z.string(),title:z.string().nullable()}))}) },
  libraryList: { input:z.object({projectId:projectIdSchema}).strict(), output:z.object({threadFiles:z.enum(['available','unavailable']),groups:z.array(z.object({id:z.string(),kind:z.enum(['direction','chat','brain']),title:z.string(),threadId:z.string().nullable(),hidden:z.number().int().nonnegative(),moreExact:z.boolean(),files:z.array(z.object({path:z.string(),name:z.string(),absolutePath:z.string(),size:z.number().int().nonnegative(),modifiedAt:z.number(),threadId:z.string().nullable(),threadTitle:z.string().nullable(),role:z.enum(['direction','helper','chat','brain']),folder:z.enum(['briefs','handoff']).nullable()}))}))}) },
  libraryFile: { input:z.object({projectId:projectIdSchema,threadId:threadIdSchema.optional(),folder:z.enum(['briefs','handoff']).optional(),path:z.string().min(1).max(4096)}).strict().refine(v=>(v.threadId===undefined)!==(v.folder===undefined)), output:z.discriminatedUnion('kind',[z.object({kind:z.literal('text'),text:z.string(),size:z.number()}),z.object({kind:z.literal('image'),mime:z.string(),dataUrl:z.string(),size:z.number()}),z.object({kind:z.literal('none'),reason:z.enum(['too-large','unsupported']),size:z.number()})]) },
  goalSave: { input:z.object({projectId:projectIdSchema,baseVersion:z.string().min(1),text:z.string().max(8000)}).strict(), output:z.object({text:z.string(),version:z.string()}) },
  brainSave: { input:z.object({projectId:projectIdSchema,baseVersion:z.string().min(1),text:z.string().max(16000)}).strict(), output:z.object({text:z.string(),version:z.string()}) },
  profileRead: { input: z.object({projectId:projectIdSchema,fresh:z.boolean().optional()}).strict(), output: z.custom<ProfilesView>(value => !!value && typeof value === 'object') },
  agentActivity: { input:z.object({threadIds:z.array(threadIdSchema).max(40)}).strict(), output:z.object({activity:z.record(z.string(),z.object({turnStartedAt:z.number().optional(),activity:z.string().optional()}))}) },
  threadDetails: { input: z.object({threadIds:z.array(threadIdSchema).min(1).max(200)}).strict(), output:z.object({details:z.record(z.string(),z.object({model:z.string().nullable().optional(),effort:z.string().nullable().optional(),profileId:z.string().optional(),fallbackFrom:z.string().optional(),serviceTier:z.string().optional()}))}) },
  taskGates: { input: z.object({threadIds:z.array(threadIdSchema).min(1).max(200)}).strict(), output:z.object({gates:z.record(z.string(),gateSchema),errors:z.array(z.string()),families:z.record(z.string(),z.array(z.string()))}) },
  profileSummary: { input: z.object({projectId:projectIdSchema}).strict(), output: z.object({implicit:z.boolean(),default:z.string(),errors:z.array(z.string()),rows:z.array(z.object({id:z.string(),name:z.string(),model:z.string(),effort:z.string(),use:z.string(),enabled:z.boolean(),autoFallback:z.boolean(),explicitOnly:z.boolean(),reason:z.string().optional()}))}) },
  roster: { input: z.object({ counts: z.boolean().optional(), recovery:z.enum(STATE_RECOVERY_CAUSES).optional() }).strict(), output: z.object({ projects: z.array(shellProjectSchema), preferences: prefsSchema }) },
  project: { input: z.object({ projectId: projectIdSchema }).strict(), output: shellProjectSchema },
  setup: { input: z.object({ projectId: projectIdSchema }).strict(), output: shellProjectSchema },
  presentation: { input: z.object({ projectId: projectIdSchema, baseVersion: z.string(), value: appearanceSchema }).strict(), output: shellProjectSchema },
  preferences: { input: prefsSchema.strict(), output: prefsSchema },
  catalog: { input: z.object({ projectId: projectIdSchema }).strict(), output: z.custom<CatalogProvider[]>(v => Array.isArray(v)) },
  coordinatorExecution: { input: z.object({ projectId: projectIdSchema }).strict(), output: choiceSchema.extend({environmentId:z.string().nullable()}) },
  setCoordinatorExecution: { input: z.object({ projectId: projectIdSchema, base: choiceSchema, model: z.string().min(1), effort: z.string().min(1) }).strict(), output: choiceSchema.extend({environmentId:z.string().nullable()}) },
  coordinator: { input: z.object({ projectId: projectIdSchema, choice: choiceSchema.optional(), replace: z.boolean().optional(), recover: z.boolean().optional(), cancel: z.boolean().optional() }).strict(), output: shellProjectSchema },
  createProject: { input: z.object({ requestId: z.string().uuid(), name: z.string().trim().min(1).max(200), hostId: z.string().min(1), path: z.string().min(1), goal: z.string().max(16000).optional(), appearance: appearanceSchema }).strict(), output: z.union([shellProjectSchema,z.object({outcome:z.literal("rejected"),message:z.string()})]) },
  /** Stock `pendingTodos` and pending interactions as plan views, read when Tasks renders (L7). */
  threadPlans: { input: z.object({ threadIds: z.array(threadIdSchema).min(1).max(200) }).strict(), output: z.object({ plans: z.record(z.string(), z.custom<import('./app/thread-plans').ThreadPlanView>()), errors: z.record(z.string(), z.string()) }) },
  judgedEndings: {input:z.object({threadIds:z.array(threadIdSchema), expectedClocks:z.record(z.string(),z.object({attentionAt:z.number(),statusChangedAt:z.number().optional()})).optional()}).strict(),output:z.object({facts:z.record(z.string(),z.custom<import('./thread-turn').JudgedEnding>()),unavailable:z.array(threadIdSchema)})},
  chatMarks: { input: z.object({ threadIds: z.array(threadIdSchema).min(1).max(200) }).strict(), output: z.object({ resolved: z.record(z.string(), z.number().nullable()) }) },
  taskGate: { input: z.object({ threadId: threadIdSchema, projectId: projectIdSchema.optional(), coordinatorId: threadIdSchema.optional() }).strict(), output: gateSchema },
  acceptResult: { input: z.unknown(), output: z.never() },
  returnResult: { input: z.unknown(), output: z.never() },
  setResolved: { input: z.object({ threadId: threadIdSchema, resolved: z.boolean(), projectId: projectIdSchema.optional(), coordinatorId: threadIdSchema.optional() }).strict(), output: gateSchema },
};
export type ShellRpc = { [M in keyof typeof shellRpcFields]: { input: z.input<typeof shellRpcFields[M]['input']>; output: z.output<typeof shellRpcFields[M]['output']> } };
export interface ProjectRecord { id: string; name: string; sources: { hostId: string; path: string }[] }
export interface ShellRuntime {
  projects(): Promise<ProjectRecord[]>;
  create(name: string, hostId: string, path: string): Promise<ProjectRecord>;
  defaults(projectId: string): Promise<import('./types').ModelChoice>;
}
