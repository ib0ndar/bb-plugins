import {eligibleJudgedThreadIds, type JudgedEnding} from './thread-turn';
import type {StateReadCaller,StateRecoveryCause} from './state-read-caller';
import {ArchiveFailure} from './app/resolved-pages';
import {nextRead,toCountdowns,type ContinuationsResult,type Countdown,type CountdownAction} from './app/continuations';
import {projectStateOwner} from './app/project-state-owner';
import {TasksReadProvider, useTasksReadPolicy} from "./app/tasks-read-policy";
import {boardCardView} from "./app/card-state";
import {projectFacts} from "./app/project-facts";
import { coveredPlans, threadGraph, unavailablePlans } from './app/thread-plans';
import { createMembershipRead } from './app/thread-membership';
import type { ThreadPlansResult } from './app/thread-plans';
import { parseViewSettings } from "./app/views";
import { requestAgentsFocus, requestAgentsPanel, useAgentsPanelOpen } from './app/agents-focus';
import { overlayTitle } from './app/overlay-routes';
import { BackgroundActivityTracker } from './background-activity';
import { createSidebarFeed } from './sidebar-feed';
import { createNavigationWarmReads, readNavigationProject, readNavigationTask } from './app/navigation-reads';
import { TabFavicon } from './app/TabFavicon';
import { mountTabFavicon } from './app/tab-favicon';
import { ThreadAppearance, ThreadAppearanceEditorHost, invalidateAppearances } from './app/ThreadAppearance';
import { statusPresentation } from './app/status-presentation';
import { projectPresentation } from './app/project-presentation';
import type { ShellProject } from './shell-contract';
// App-side adapter. Owner: P1. The only app file that may import `experimental_*` names or build SDK
// argument objects (slots, panel and navigation options). Everything else imports `appAdapter`.
// A bb break is fixed here; `tsc --noEmit` against the new SDK finds it. Design: spec/m1/Q6.md.
// Contract: src/types.ts `AppAdapter`; the extra helpers P1 needs are typed in src/app/adapter.tsx.
import { ThreadsHeaderButton } from "./app/ThreadsHeaderButton";
import { ShellDialogHost, shellDialog, type ShellDialogBodyProps } from "./app/ShellDialog";
import { useMounted } from './app/hooks';
import { createSharedRead } from './coalesce';
import { createPresentationReads } from './app/presentation-reads';
import { afterPaint, whenIdle, onVisible, pageHidden, pollWhileVisible, BACKSTOP_POLL_MS } from './app/poll';
import { createElement, Fragment, memo, useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentPropsWithRef, ComponentType, ReactNode } from "react";
import { Folder, Layers, BookOpen, FlaskConical, Code, Compass, Lightbulb, Box, Pin, PinOff, List, Plus, Ellipsis, Pencil, Settings, Palette, ArrowUp, ArrowDown, Archive, ExternalLink, Bell, Check, Undo2 } from 'lucide-react';
import { Briefcase, Calendar, Camera, ChartBar, CircleDollarSign, Cloud, Database, FileText, Flag, Globe, GraduationCap, Heart, Home, Laptop, Leaf, Map as MapIcon, Microscope, Music, Package, PenTool, Rocket, Search, Server, Shield, ShoppingBag, Sparkles, Star, Target, Terminal, Users, Wrench } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  ThreadChat, Markdown,
  experimental_FileLink,
  experimental_ProviderModelPicker,
  experimental_PermissionModePicker,
  UrlLink,
  experimental_ThreadStatusGlyph,
  experimental_useRpcKeyedQuery,
  useSettings,
  experimental_useAppPanel,
  experimental_usePanelTabs,
  experimental_showErrorToast,
  experimental_usePluginId,
  experimental_useTabVisible,
  experimental_useSidebarThreads,
  experimental_useSidebarThreadSplit,
  useSidebarThreadDraft,
  experimental_useThreadActions,
  experimental_THREAD_ACTION_GROUPS,
  experimental_ThreadActionsMenu,
  experimental_ThreadActionsContextMenu,
  useBbNavigate, useBbContext,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { PluginAppBuilder, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { GitFacts } from "./app/git-state";
import { OVERVIEW_TAB_ID, STATE_CHANNEL, THREAD_DIRECTIVE } from "./types";
import type {
  OpenOutcome,
  OpenThreadOptions,
  ProjectActions,
  ProjectState,
  ProjectStateAnswer,
  KnownSections,
  ProjectStateResult,
  ProjectThread,
  ProjectThreadsResult,
  WProjectsRpc,
  RemoteStatus,
  StatusGlyphProps,
} from "./types";
import type { AppAdapterExt, ResolvedMarksExt, ThreadCardComponentProps, ThreadTabDef, ThreadTabParams } from "./app/adapter";
import { createMarksStore } from "./app/marks-store";
import type { MarksBackend } from "./app/marks-store";
import { t } from "./app/strings";
import { descendantsOf, normalizeIndicator, normalizeStatus } from "./app/tree";
import { reportReference } from './app/report-reference';

/** Id of the closable per-thread tab (modified activation or pane fallback). */
export const THREAD_TAB_ID = "thread";
export const CHILD_TAB_ID = "child";
export const GoalMarkdown = Markdown;
export const hostFileLinkAvailable = !!experimental_FileLink;
export function HostFileLink({hostId,path,children}:{hostId:string;path:string;children:import('react').ReactNode}) {
  return experimental_FileLink ? createElement(experimental_FileLink, { target: { kind: 'host', hostId, path } }, children) : null;
}
export function ProfileModelPicker({providerId,model,effort,onChange,environmentId,allowProviderChange,serviceTier,onUnsupportedTier}:{providerId:string;model:string;effort:string;environmentId?:string|null;allowProviderChange?:boolean;serviceTier?:string;onUnsupportedTier?:()=>void;onChange:(value:{providerId:string;model:string;effort:string})=>void}) {
  const value = {providerId,model,reasoningLevel:effort,...(serviceTier ? {serviceTier} : {})} as import('react').ComponentProps<typeof experimental_ProviderModelPicker>['value'];
  return createElement(experimental_ProviderModelPicker,{value,allowProviderChange,...(environmentId ? {routing:{kind:"environment" as const,environmentId}} : {}),onChange: next=>{ if(onUnsupportedTier && next.serviceTier !== serviceTier) { onUnsupportedTier(); return; } onChange({providerId:next.providerId,model:next.model,effort:next.reasoningLevel}); }});
}
export function ProfilePermissionPicker({providerId,value,onChange}:{providerId:string;value:import('./types').PermissionMode;onChange:(value:import('./types').PermissionMode)=>void}) {
  return createElement(experimental_PermissionModePicker,{providerId,value,onChange});
}
/** Shell display recovery (roster, config). Signal-driven display reads use BACKSTOP_POLL_MS; state and count reads have no interval. */
const DISPLAY_POLL_MS = 30_000;
/** Reads of the same RPC and input made by several views within a poll period share one request. */
const sharedReads = createSharedRead<unknown>();
// SDK arguments stay here; the owner batches overlapping display-only reads.
// Host useRpc is pluginId-bound callPluginRpc(fetch, pluginId, method, input),
// without project/environment scope. WProjects consumers therefore share a
// transport; capture it once for this dispatch rather than rereading it per chunk.
let presentationRpc: Rpc;
type GateFamily={root:string;members:string[]};
type BoardGate=WProjectsRpc['taskGates']['output']['gates'][string] & {family?:GateFamily};
class TaskGateUnavailable extends Error {
  constructor(readonly family?:GateFamily){super('Presentation read unavailable');}
}
const presentationReads = createPresentationReads<unknown>(keys => {
  const rpc=presentationRpc;
  const out = new Map<string, Promise<unknown>>();
  for(const key of keys.filter(key=>key.startsWith('project:')))
    out.set(key,callRpc(rpc,'project',{projectId:key.slice(8)}));
  const ids=keys.filter(key=>key.startsWith('gate:')).map(key=>key.slice(5));
  for(let i=0;i<ids.length;i+=200) {
    const chunk=ids.slice(i,i+200);
    const request=callRpc(rpc,'taskGates',{threadIds:chunk}).then(batch=>{
      const byId=new Map<string,GateFamily>();
      for(const [root,members] of Object.entries(batch.families??{})){
        const family={root,members};
        for(const member of members)byId.set(member,family);
      }
      return {batch,byId};
    });
    for(const id of chunk) out.set(`gate:${id}`,request.then(({batch,byId})=>{
      const family=byId.get(id);
      if(batch.errors.includes(id))throw new TaskGateUnavailable(family);
      const gate=batch.gates[id];
      return gate && {...gate,family};
    }));
  }
  return out;
});
const POLL_REUSE_MS = 500;
const eventProject = (payload: unknown): string => typeof (payload as { projectId?: unknown } | null)?.projectId === 'string' ? (payload as { projectId: string }).projectId : '';
/**
 * Refresh on a state signal. While the page is hidden the signal is remembered and answered once on return; a signal
 * naming another project is skipped when `projectId` is known (an empty id means "everything").
 */
export function useStateEvents(handler: () => void, projectId?: string | null | readonly string[]) {
  const reads=useTasksReadPolicy();
  const latest = useRef(handler); latest.current = handler;
  const scope = useRef(projectId); scope.current = projectId;
  const stale = useRef(false);
  useRealtime(STATE_CHANNEL, (payload?: unknown) => {
    const from = eventProject(payload);
    if (from && scope.current && (typeof scope.current==='string' ? from!==scope.current : !scope.current.includes(from))) return;
    if (pageHidden() || !reads.allow()) stale.current = true; else latest.current();
  });
  useEffect(() => onVisible(() => { if (stale.current && reads.allow()) { stale.current = false; latest.current(); } }), [reads.allow]);
  useEffect(()=>{if(reads.active && stale.current && !pageHidden()){stale.current=false;if(reads.threadId===undefined)latest.current();}},[reads.active,reads.threadId]);
}


/** Project union of known targets; unknown identity deliberately retains global recovery. */
export function useEventProjects(ids:readonly string[],rows:readonly {id:string;projectId:string}[]=[]):readonly string[]|undefined {
 const reads=useTasksReadPolicy(),context=useBbContext();
 if(reads.projectId)return [reads.projectId];
 const projects=ids.map(id=>rows.find(row=>row.id===id)?.projectId ?? gateProjects.get(id) ?? (context.threadId===id?context.projectId:undefined));
 return projects.length&&projects.every(Boolean)?[...new Set(projects as string[])]:undefined;
}

// Documented subsets of the builtin bb--git and bb--github-pr-status contracts: only what the Task Board git icon reads.
// The host shares one keyed reader per plugin method among every consumer on the page, and the first consumer's contract supplies its
// invalidation tags; so `keyTags` here must equal the host's own (`gitStatusTag`, `environmentPullRequestTag`), or whichever of the
// Board and the host UI mounts first decides whether either refreshes. The host does not validate rows against a consumer's output
// schema, so `toGitFacts` parses each row itself: a row in an unexpected shape is unknown, never a crash.
const gitRow = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("available"), workspace: z.object({
    workingTree: z.object({ hasUncommittedChanges: z.boolean(), fileCount: z.number() }),
    mergeBase: z.object({ baseRef: z.string().nullable(), aheadCount: z.number(), hasCommittedUnmergedChanges: z.boolean() }).nullable(),
  }) }),
  z.object({ outcome: z.literal("not_applicable") }), z.object({ outcome: z.literal("unavailable") }), z.object({ outcome: z.literal("failed") }),
]);
const prRow = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("available"), pullRequest: z.object({ number: z.number(), url: z.string(), state: z.enum(["draft", "open", "merged", "closed"]),
    checks: z.object({ state: z.string(), failedCount: z.number().optional() }), mergeability: z.object({ state: z.string() }).optional() }) }),
  z.object({ outcome: z.literal("absent") }), z.object({ outcome: z.literal("unavailable") }),
]);
const environmentKeys = z.object({ keys: z.array(z.string()).min(1).max(200) });
export const gitStatus = defineRpcContract({ status: { input: environmentKeys, output: z.record(z.string(), gitRow), keyTags: key => [`status:${key}`] } });
export const githubPrStatus = defineRpcContract({ pullRequests: { input: environmentKeys, output: z.record(z.string(), prRow), keyTags: key => [`environment:${key}`] } });
/**
 * One environment's host rows as git facts. A row that is missing, unavailable, failed or not in the documented shape leaves the branch
 * state unknown; so does a working tree the host could not compare with a base (no merge base branch, or a base ref it could not
 * resolve: the host then reports zero commits ahead, which is no evidence that nothing is unmerged). A pull request is claimed only
 * when its row is available.
 */
export function toGitFacts(gitValue: unknown, prValue: unknown): GitFacts {
  const git = gitRow.safeParse(gitValue).data, pr = prRow.safeParse(prValue).data;
  const tree = git?.outcome === "available" && git.workspace.mergeBase?.baseRef != null ? { ...git.workspace, mergeBase: git.workspace.mergeBase } : undefined;
  const pull = pr?.outcome === "available" ? pr.pullRequest : undefined;
  const checks = pull?.checks.state;
  return {
    known: !!tree || git?.outcome === "not_applicable",
    ...(tree ? { branch: { uncommitted: tree.workingTree.hasUncommittedChanges, files: tree.workingTree.fileCount, ahead: tree.mergeBase.aheadCount, unmerged: tree.mergeBase.hasCommittedUnmergedChanges } } : {}),
    ...(pull ? { pr: { number: pull.number, url: pull.url, state: pull.state, checks: checks === "passing" || checks === "failing" || checks === "pending" ? checks : "none", failed: pull.checks.failedCount ?? 0, conflicts: pull.mergeability?.state === "conflicts" } } : {}),
  };
}
/**
 * Git facts by environment id for the Task Board: two keyed batch reads that their owning plugins invalidate, so nothing polls. At most
 * 200 environments; the rest stay unknown. The owning plugins invalidate only what is being watched, and the host's keyed reader keeps
 * a row after its last reader has gone; so a key is re-read once whenever it enters the admitted set (on admission, or when its root
 * comes back), and until that settles, or while the branch read is in error, its held row still draws its icon but its branch state is
 * not known.
 */
const NO_KEYS: ReadonlySet<string> = new Set();
function useGitFacts(environmentIds: readonly string[]): Readonly<Record<string, GitFacts>> {
  const reads = useTasksReadPolicy();
  const key = [...new Set(environmentIds)].sort().slice(0, 200).join("\n");
  const keys = useMemo(() => key ? key.split("\n") : [], [key]);
  const enabled = reads.active && keys.length > 0;
  const git = experimental_useRpcKeyedQuery({ pluginId: "bb--git", contract: gitStatus, method: "status", keys, enabled });
  const prs = experimental_useRpcKeyedQuery({ pluginId: "bb--github-pr-status", contract: githubPrStatus, method: "pullRequests", keys, enabled });
  const [reread, setReread] = useState(NO_KEYS);
  // Each admitted key and the re-read asked for it; a key that leaves and returns is asked again, and a late answer to the old ask is ignored.
  const asked = useRef(new Map<string, object>());
  const refetch = useRef({ git: git.refetchKeys, prs: prs.refetchKeys });
  refetch.current = { git: git.refetchKeys, prs: prs.refetchKeys };
  useEffect(() => enabled ? () => { asked.current.clear(); setReread(NO_KEYS); } : undefined, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    const held = new Set(keys), ask = {}, added = keys.filter(id => !asked.current.has(id));
    for (const id of [...asked.current.keys()]) if (!held.has(id)) asked.current.delete(id);
    setReread(done => [...done].every(id => held.has(id)) ? done : new Set([...done].filter(id => held.has(id))));
    if (!added.length) return;
    for (const id of added) asked.current.set(id, ask);
    void Promise.allSettled([refetch.current.git(added), refetch.current.prs(added)])
      .then(() => setReread(done => new Set([...done, ...added.filter(id => asked.current.get(id) === ask)])));
  }, [enabled, keys]);
  const gitFailed = git.error !== null;
  return useMemo(() => Object.fromEntries(keys.map(id => {
    const facts = toGitFacts(git.data?.[id], prs.data?.[id]);
    return [id, reread.has(id) && !gitFailed ? facts : { ...facts, known: false }];
  })), [keys, git.data, prs.data, reread, gitFailed]);
}

// ---------------------------------------------------------------------------
// Open chain
// ---------------------------------------------------------------------------

function useOpenThread(coordinatorId?: string, projectId?: string): (threadId: string, options?: OpenThreadOptions) => OpenOutcome {
  const reads=useTasksReadPolicy();
  const native = useNativeChatOpen();
  const current = useRef(native); current.current = native;
  return useCallback((threadId, options) => {
    if (!reads.allow() || !coordinatorId) { options?.onError?.(); return {opened:false,via:'none'}; }
    const split=options?.target==='split'||options?.target==='tab';
    const after = () => {
      if(!split)requestAgentsPanel(coordinatorId,threadId);
    };
    if (threadId===coordinatorId) current.current.project(projectId ?? '',coordinatorId,false,options?.onError,after);
    // A conversation ID already names the native destination, as in the sidebar.
    else current.current.plain(threadId,split,after,options?.onError,reads.allow);
    return {opened:true,via:'split'};
  }, [coordinatorId,projectId,reads.allow]);
}

// ---------------------------------------------------------------------------
// Threads, resolved marks
// ---------------------------------------------------------------------------

const backgroundActivity = new BackgroundActivityTracker();
/** `environmentId` is null for a host thread that has no environment (nothing to land) and absent only on rows that do not come from the host list. */
// bb keeps a row object while the row is unchanged; its projection is kept with it, so unchanged rows stay referentially equal.
const projectThreads = new WeakMap<PluginSidebarThread, ProjectThread>();
export function toProjectThread(t: PluginSidebarThread): ProjectThread {
  let thread = projectThreads.get(t);
  if (!thread) { thread = projectThread(t); projectThreads.set(t, thread); }
  return thread;
}
function projectThread(t: PluginSidebarThread): ProjectThread {
  return {
    id: t.id,
    href: t.href,
    archivedAt: t.archivedAt,
    pinnedAt: t.pinnedAt,
    environmentId: t.environment ? t.environment.id : null,
    branchName: t.environment?.branchName,
    title: t.displayTitle,
    parentId: t.parentThreadId,
    status: normalizeStatus(t.status === "error" && t.runtimeStatus === "idle" ? "idle" : t.status),
    hasCurrentFailure: t.status === "error",
    hasPendingInteraction: t.hasPendingInteraction,
    isUnread: t.isUnread,
    lastReadAt: t.lastReadAt,
    backgroundCommands: t.activity.backgroundCommands,
    backgroundAgents: t.activity.backgroundAgents,
    backgroundActivityAt: backgroundActivity.observe(t.id,t.activity.backgroundCommands,t.activity.backgroundAgents ?? 0,t.updatedAt),
    queuedWork: t.queuedWork,
    indicator: normalizeIndicator(t.indicator),
    indicatorLabel: t.indicatorLabel,
    providerId: t.providerId,
    updatedAt: t.updatedAt,
    latestAttentionAt: t.latestAttentionAt,
    statusChangedAt: t.experimental_statusChangedAt,
    createdAt: t.createdAt,
  };
}

type ProfilesDetails = Pick<ProjectThread, "model" | "effort" | "profileId" | "fallbackFrom" | "serviceTier">;
const detailCache = new Map<string, { at: number; value: ProfilesDetails }>();
const detailProbes = new Map<string, Promise<void>>();
let pendingDetails = new Map<string, { readers:Set<()=>boolean>; resolve: () => void; reject: (error: unknown) => void }>();
function requestDetails(rpc: Rpc, ids: string[], allowed:()=>boolean): Promise<void> {
  const probes = ids.map(id => {
    let probe = detailProbes.get(id);
    if (!probe) {
      probe = new Promise<void>((resolve, reject) => {
        const first = pendingDetails.size === 0;
        pendingDetails.set(id, { resolve, reject, readers:new Set([allowed]) });
        if (first) queueMicrotask(() => {
          const batch = pendingDetails; pendingDetails = new Map();
          const all = [...batch.keys()].filter(id=>{if([...batch.get(id)!.readers].some(allowed=>allowed()))return true;batch.get(id)!.resolve();return false;});
          for (let i = 0; i < all.length; i += 200) {
            const chunk = all.slice(i, i + 200);
            void callRpc(rpc, 'threadDetails', { threadIds: chunk }).then(result => {
              for (const [key, value] of Object.entries(result.details)) detailCache.set(key, { at: Date.now(), value });
              for (const key of chunk) batch.get(key)!.resolve();
            }).catch(error => { for (const key of chunk) batch.get(key)!.reject(error); });
          }
        });
      }).finally(() => detailProbes.delete(id));
      detailProbes.set(id, probe);
    }
    pendingDetails.get(id)?.readers.add(allowed);
    return probe;
  });
  return Promise.all(probes).then(() => {});
}
function useAgentActivity(ids: readonly string[]) {
  const reads=useTasksReadPolicy();
  const rpc=useRpc(); const rpcRef=useRef(rpc);rpcRef.current=rpc;
  const key=ids.slice(0,40).join('\n');
  const [value,setValue]=useState<Record<string,import('./server/agent-activity').AgentActivity>>({});
  useEffect(()=>{
    if(!reads.active)return;
    let current=true;
    const refresh=()=>{if(!reads.allow()||document.hidden||!key)return;void callRpc(rpcRef.current,'agentActivity',{threadIds:key.split('\n')}).then(r=>{if(current)setValue(prev=>({...prev,...r.activity}));}).catch(()=>{});};
    refresh();const stop=pollWhileVisible(refresh,15000);return()=>{current=false;stop();};
  },[key,reads.active,reads.allow]);
  return Object.fromEntries(ids.flatMap(id=>value[id]?[[id,value[id]]]:[]));
}
function useThreadDetails(threadIds: readonly string[],rows:readonly {id:string;projectId:string}[]=[]): Readonly<Record<string, ProfilesDetails>> {
  const reads=useTasksReadPolicy();
  const rpc = useRpc();
  const rpcRef = useRef(rpc); rpcRef.current = rpc;
  const key = threadIds.join("\n");
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(async (force = false) => {
    if(!reads.allow())return;
    const ids = (key ? key.split("\n") : []).filter(id => force || !detailCache.has(id) || Date.now() - detailCache.get(id)!.at >= BACKSTOP_POLL_MS);
    await requestDetails(rpcRef.current, ids,reads.allow);
    setRevision(n => n + 1);
  }, [key,reads.allow]);
  useEffect(() => {
    if (!key || !reads.active) return;
    const stop=afterPaint(() => void refresh().catch(() => {}));
    const poll=pollWhileVisible(() => void refresh(true).catch(() => {}), BACKSTOP_POLL_MS);
    return () => {stop();poll();};
  }, [key, refresh,reads.active]);
  useStateEvents(() => { if (key) void refresh(true).catch(() => {}); },useEventProjects(threadIds,rows));
  return useMemo(() => Object.fromEntries((key ? key.split("\n") : []).flatMap(id => {
    const value = detailCache.get(id)?.value; return value ? [[id,value]] : [];
  })), [key, revision]);
}
/** One adapter event owner inside each provider; consumers only retain demand. */
function ArchiveEvents(){
  const reads=useTasksReadPolicy(),connection=useRealtimeConnectionState();
  const pager=reads.archive!;
  useRealtime('board-archive',(payload?:unknown)=>{if(eventProject(payload)!==reads.projectId)return;pager.invalidate();if(reads.allow()&&!pageHidden())void pager.ensure();});
  const previousConnection=useRef(connection);
  useEffect(()=>{const previous=previousConnection.current;previousConnection.current=connection;if(connection!==previous){pager.invalidate();if(connection==='connected'&&reads.allow()&&!pageHidden())void pager.ensure();}},[connection,pager,reads.allow]);
  useEffect(()=>onVisible(()=>{pager.invalidate();if(reads.allow())void pager.ensure();}),[pager,reads.allow]);
  return null;
}
function useBoardArchive(_coordinatorId:string){
  const reads=useTasksReadPolicy(),pager=reads.archive;
  if(!pager||!reads.retainArchive)throw Error('Board archive requires its Tasks provider');
  const value=useSyncExternalStore(pager.subscribe,pager.get,pager.get);
  useEffect(()=>reads.retainArchive!(),[reads.retainArchive]);
  return {...value,morePage:async(target?:number)=>reads.allow()?!!(await pager.more(target)):false,reload:()=>{if(reads.allow())void pager.reload();}};
}
function useProjectThreads(coordinatorId: string, includeArchived = false, skipDetails = false, loadArchive = true): ProjectThreadsResult {
  const reads=useTasksReadPolicy();
  const [archiveReady,setArchiveReady]=useState(!skipDetails);
  useEffect(()=>reads.active ? afterPaint(()=>setArchiveReady(true)) : undefined,[reads.active]);
  const { status, threads, experimental_archived: archive } = experimental_useSidebarThreads(reads.active && includeArchived && loadArchive && archiveReady ? {experimental_lifecycles:['active','archived']} : undefined);
  const context=useBbContext();const projectId=reads.projectId===undefined ? context.projectId : reads.projectId;
  // Releasing native archive demand must not remove already rendered history.
  // This instance-local snapshot is presentation only; read/action admission stays live.
  const scope=JSON.stringify([projectId,coordinatorId]);
  const history=useRef<{scope:string;threads:typeof threads;status:'ready'|'loading'|'error'}>({scope,threads:[],status:'loading'});
  if(history.current.scope!==scope)history.current={scope,threads:[],status:'loading'};
  const nativeArchiveStatus = archive?.status === 'error' || archive?.isFetchNextPageError ? 'error' : !archive || archive.status === 'loading' || archive.hasNextPage ? 'loading' : 'ready';
  if(reads.active && includeArchived && loadArchive && archiveReady && archive){
    const archived=threads.filter(t=>t.archivedAt!=null);
    const retained=nativeArchiveStatus==='ready'?[]:history.current.threads;
    history.current={scope,threads:[...new Map([...retained,...archived].map(t=>[t.id,t])).values()],status:nativeArchiveStatus};
  }
  const activeIds=new Set(threads.filter(t=>t.archivedAt==null).map(t=>t.id));
  const displayedThreads=includeArchived&&loadArchive ? [...threads.filter(t=>t.archivedAt==null),...history.current.threads.filter(t=>!activeIds.has(t.id))] : threads;
  const fetching = useRef(false);
  const [pageError, setPageError] = useState(false);
  const fetchPage = useCallback(async () => {
    if (!reads.allow() || !loadArchive || !archive || fetching.current) return;
    fetching.current = true;
    try { await archive.fetchNextPage(); setPageError(false); }
    catch { setPageError(true); }
    finally { fetching.current = false; }
  }, [archive?.fetchNextPage,loadArchive,reads.allow]);
  useEffect(() => {
    if (reads.active && loadArchive && archive?.status === 'ready' && archive.hasNextPage && !archive.isFetchingNextPage && !archive.isFetchNextPageError && !pageError) void fetchPage();
  }, [archive?.status, archive?.hasNextPage, archive?.isFetchingNextPage, archive?.isFetchNextPageError, pageError, fetchPage,loadArchive,reads.active]);
  const hostIds=new Set(threads.map(t=>t.id));
  const activeComplete=status==='ready'&&threads.every(t=>t.projectId!==projectId||!t.parentThreadId||hostIds.has(t.parentThreadId));
  const hostDescendants = useMemo(() => descendantsOf(coordinatorId, displayedThreads.map(toProjectThread)), [displayedThreads, coordinatorId]);
  const cached=projectPresentation.getThreads(projectId ?? '',coordinatorId);
  const source=status==='ready' ? hostDescendants : cached ?? hostDescendants;
  const descendants=includeArchived&&!loadArchive?source.filter(t=>t.archivedAt==null):source;
  useEffect(() => {if(reads.active && projectId && includeArchived && loadArchive && archiveReady && status==='ready')projectPresentation.seedThreads(projectId,coordinatorId,hostDescendants);},[projectId,coordinatorId,status,hostDescendants,includeArchived,archiveReady,loadArchive,reads.active]);
  const details = useThreadDetails(skipDetails ? [] : descendants.map(t => t.id),displayedThreads);
  const archiveStatus = !loadArchive ? 'loading' : pageError ? 'error' : !reads.active || !archive ? history.current.status : nativeArchiveStatus;
  return useMemo(() => ({ activeComplete, status: cached && status==='loading' ? 'ready' as const : status, stale:status!=='ready' && !!cached, ...(includeArchived ? {archive:{status:archiveStatus,deferred:!loadArchive, retry:()=>{setPageError(false);void fetchPage();}}} : {}), threads: descendants.map(t => ({ ...t, ...details[t.id] })) }), [status, activeComplete, cached, archiveStatus, fetchPage, descendants, details, includeArchived,loadArchive]);
}

type Sdk = ReturnType<typeof useSdk>;

const gateNotices: Record<string, string> = {};
const gateProjects = new Map<string, string>();
const EMPTY_MARKS: Readonly<Record<string, boolean>> = {};
function marksBackend(rpc: Rpc): MarksBackend {
  return {
    async list(ids) {
      // Marks also serve strict consumers: always start after this refresh was requested.
      presentationRpc=rpc;
      presentationReads.invalidate(ids.map(id=>`gate:${id}`));
      const gates:Record<string,BoardGate>={};
      const families:Record<string,string[]>={};
      const errors:string[]=[],rowErrors:string[]=[];
      await Promise.all(ids.map(async id=>{
        try {
          const gate=await presentationReads.read(`gate:${id}`) as BoardGate|undefined;
          if(gate?.family)families[gate.family.root]=gate.family.members;
          if(gate)gates[id]=gate;else errors.push(id);
        } catch(error) {
          if(error instanceof TaskGateUnavailable){
            rowErrors.push(id);
            if(error.family)families[error.family.root]=error.family.members;
          }else errors.push(id);
        }
      }));
      const values:Record<string,boolean>={};
      for(const [id,gate] of Object.entries(gates)){values[id]=gate.resolved;gateProjects.set(id,gate.projectId);if(gate.notice)gateNotices[id]=gate.notice;else delete gateNotices[id];}
      return {marks:values,families,readErrors:errors,rowErrors};
    },
    async set(threadId, resolved, projectId) { const gate = await callRpc(rpc, 'setResolved', { threadId, resolved, ...(projectId ? {projectId} : {}) }); return gate.resolved; },
  };
}

const marksStore = createMarksStore();

/** Test isolation: the store is a module singleton, so one test's unsettled read must not leak into the next. */
export function resetMarksStore() { marksStore.reset(); presentationReads.reset(); }

function useResolved(threadIds: readonly string[], strict = false, background = false): ResolvedMarksExt {
  const reads=useTasksReadPolicy();
  const rpc = useRpc();
  const context=useBbContext();const projectId=reads.projectId===undefined ? context.projectId : reads.projectId;
  useMemo(() => marksStore.attach(marksBackend(rpc)), [rpc]);
  const key = threadIds.join("\n");
  const [backgroundRevision,setBackgroundRevision]=useState(0);
  const [validatedKey,setValidatedKey]=useState<string|null>(null);
  useEffect(() => {
    if(!reads.active)return;
    let live=true; let release=()=>{};
    const start=()=>{if(!reads.allow())return;release=marksStore.retain(key === "" ? [] : key.split("\n"));
    // A first read may already be serving another view's older union. A second coalesced
    // read verifies the current union before this mounted/restored view can expose input.
    void marksStore.refresh().then(()=>reads.allow() && (strict || background) ? marksStore.refresh() : undefined).then(()=>{if(live)setValidatedKey(key);}).finally(()=>{if(background)release();});};
    const stop=strict ? (start(),()=>{}) : background ? whenIdle(start) : afterPaint(start);
    return ()=>{live=false;stop();release();};
  },[key, strict, background, backgroundRevision,reads.active,reads.allow]);
  const snapshot = useSyncExternalStore(marksStore.subscribe, marksStore.getSnapshot);
  useStateEvents(() => {if(background)setBackgroundRevision(n=>n+1);else void marksStore.refresh();},useEventProjects(threadIds));
  const cached = strict ? EMPTY_MARKS : statusPresentation.get(projectId ?? '');
  useEffect(() => {
    if (strict || !projectId) return;
    statusPresentation.update(projectId, Object.fromEntries(threadIds.filter(id =>
      gateProjects.get(id) === projectId && id in snapshot.marks && !snapshot.errors?.includes(id) && !snapshot.rowErrors?.includes(id) && !snapshot.pending?.includes(id)
    ).map(id => [id, snapshot.marks[id]!])));
  }, [snapshot, key, projectId, strict]);
  const displayMarks = strict ? snapshot.marks : {...cached, ...snapshot.marks};
  const readFailed=threadIds.some(id=>snapshot.errors?.includes(id));
  const rowRefused=threadIds.some(id=>snapshot.rowErrors?.includes(id));
  const loading=(strict && validatedKey!==key)||threadIds.some(id=>snapshot.pending?.includes(id)||(!(id in displayMarks)&&!snapshot.rowErrors?.includes(id)));
  const boardStatus=!threadIds.length?'ready':readFailed?'error':loading?'loading':'ready';
  return useMemo(
    () => ({
      status: rowRefused?'error':boardStatus,
      boardStatus,
      unavailable: [...snapshot.errors??[],...snapshot.rowErrors??[]],
      rowErrors: snapshot.rowErrors,
      families: snapshot.families,
      pending: snapshot.pending,
      verified: Object.fromEntries((strict ? threadIds : [...new Set([...threadIds,...Object.keys(displayMarks)])]).map(id=>[id,strict ? validatedKey===key && id in snapshot.marks && !snapshot.errors?.includes(id) && !snapshot.rowErrors?.includes(id) && !snapshot.pending?.includes(id) : id in displayMarks])),
      marks: displayMarks,
      notices: { ...gateNotices },
      setResolved: (threadId, resolved, expectedProject) => reads.allow() ? marksStore.setResolved(threadId, resolved, expectedProject) : Promise.reject(new Error("Tasks unavailable")),
      refresh: () => reads.allow() ? marksStore.refresh() : Promise.resolve(),
    }),
    [snapshot,key,validatedKey,strict,cached,projectId,reads.allow,boardStatus,rowRefused],
  );
}

// ---------------------------------------------------------------------------
// Server state (RPC)
// ---------------------------------------------------------------------------

type Rpc = ReturnType<typeof useRpc>;

async function callRpc<M extends keyof WProjectsRpc>(rpc: Rpc, method: M, input: WProjectsRpc[M]["input"]): Promise<WProjectsRpc[M]["output"]> {
  const presentationRequest = projectPresentation.beginRequest();
  const result = (await rpc.call(method, input)) as WProjectsRpc[M]["output"];
  if(method==='appearanceSave') invalidateAppearances();
  if (method === 'roster') for (const project of (result as WProjectsRpc['roster']['output']).projects) projectPresentation.seed(project, presentationRequest);
  else if (['project','presentation','setup','coordinator','createProject'].includes(method) && result && typeof result === 'object' && 'presentation' in result)
    projectPresentation.seed(result as ShellProject, presentationRequest, method !== 'project');
  // Successful writes fence earlier display reads and refresh every mounted consumer.
  if (['setResolved','setPaused','restart','setup','coordinator','createProject','presentation','createDirection','cancelTransition','disable','enable'].includes(method))
    presentationReads.invalidate(undefined,true);
  return result;
}

/** One owner admission for thread and project RPCs; projectFacts is the sole presentation snapshot. */
function useOwnedState(key:string,read:(fresh:boolean,caller:StateReadCaller,recovery?:StateRecoveryCause,known?:KnownSections)=>Promise<ProjectStateAnswer|null>,projectId?:string,background=false,events=true,identity=key):ProjectStateResult {
  const reads=useTasksReadPolicy();
  const latest=useRef(read);latest.current=read;
  const shared=useSyncExternalStore(projectFacts.subscribe,()=>projectFacts.get(key));
  useEffect(()=>{
    if(!reads.active)return;
    return projectStateOwner.retain(key,{read:(fresh,caller,recovery,known)=>latest.current(fresh,caller,recovery,known),allow:reads.allow,background});
  },[key,reads.active,reads.allow,background]);
  const previousIdentity=useRef({key,identity});
  useEffect(()=>{
    if(previousIdentity.current.key===key&&previousIdentity.current.identity!==identity)projectStateOwner.replace(key);
    previousIdentity.current={key,identity};
  },[key,identity]);
  useEffect(()=>presentationReads.subscribe(()=>{if(reads.allow())projectStateOwner.invalidate(key,'mutation');}),[key,reads.allow]);
  const refresh=useCallback(()=>reads.allow()?projectStateOwner.refresh(key):Promise.resolve(),[key,reads.allow]);
  useStateEvents(()=>{if(events&&reads.allow())projectStateOwner.invalidate(key);},projectId??shared.state?.projectId);
  const connection=useRealtimeConnectionState(),previous=useRef(connection);
  const interrupted=useRef<{key:string;snapshot:typeof shared}|undefined>(undefined);
  if(connection!=='connected')interrupted.current={key,snapshot:shared};
  else if(interrupted.current&&(interrupted.current.key!==key||shared.status==='ready'&&shared!==interrupted.current.snapshot))interrupted.current=undefined;
  const displayFreshness:ProjectStateResult['displayFreshness']=connection!=='connected'?'disconnected':interrupted.current?'recovering':undefined;
  useEffect(()=>{
    if(previous.current!=='connected'&&connection==='connected'&&reads.allow())projectStateOwner.invalidate(key,'event','reconnect');
    previous.current=connection;
  },[connection,key,reads.allow]);
  return {...shared,refresh,displayFreshness};
}
function useStateProject(coordinatorId:string,projectId?:string){
 const reads=useTasksReadPolicy(),context=useBbContext();
 return projectId??reads.projectId??gateProjects.get(coordinatorId)??(context.threadId===coordinatorId?context.projectId:undefined)??undefined;
}
function useProjectState(coordinatorId:string,background=false,projectId?:string):ProjectStateResult {
 const rpc=useRpc();const rpcRef=useRef(rpc);rpcRef.current=rpc;
 const scope=useStateProject(coordinatorId,projectId);
 if(coordinatorId&&scope)gateProjects.set(coordinatorId,scope);
 const result=useOwnedState(coordinatorId?(scope??coordinatorId):'',(fresh,caller,recovery,known)=>callRpc(rpcRef.current,'state',{threadId:coordinatorId,fresh,caller,...(recovery?{recovery}:{}),...(known?{known}:{})}),scope,background,true,coordinatorId);
 // Shared project storage can still hold the previous coordinator while its replacement loads.
 // Mask only the display payload; preserve the actual request/error contract.
 const state=result.state;
 return state?.enabled&&((scope&&state.projectId!==scope)||(state.coordinatorThreadId!==undefined&&state.coordinatorThreadId!==coordinatorId))?{...result,state:null}:result;
}

function useCardTarget(coordinatorId: string, targetId: string): ReturnType<AppAdapterExt["useCardTarget"]> {
  const rpc = useRpc();
  const rpcRef = useRef(rpc); rpcRef.current = rpc;
  const [value, setValue] = useState<{ key: string; status: ReturnType<AppAdapterExt["useCardTarget"]>["status"] }>({ key: "", status: "loading" });
  const key = JSON.stringify([coordinatorId, targetId]);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++generation.current;
    setValue({ key, status: "loading" });
    try {
      const status = await callRpc(rpcRef.current, "cardTarget", { threadId: coordinatorId, targetId });
      if (mine === generation.current) setValue({ key, status });
    } catch { if (mine === generation.current) setValue({ key, status: "error" }); }
  }, [coordinatorId, targetId, key]);
  useEffect(() => { void refresh(); return () => { generation.current++; }; }, [refresh]);
  return { status: value.key === key ? value.status : "loading", refresh };
}

function useProjectActions(coordinatorId: string): ProjectActions {
  const reads=useTasksReadPolicy();
  const rpc = useRpc();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  return useMemo(
    () => ({
      async setPaused(paused) {
        if(!reads.allow())throw new Error("Tasks unavailable");
        await callRpc(rpcRef.current, "setPaused", { threadId: coordinatorId, paused });
      },
      async restart() {
        if(!reads.allow())throw new Error("Tasks unavailable");
        await callRpc(rpcRef.current, "restart", { threadId: coordinatorId });
      },
    }),
    [coordinatorId,reads.allow],
  );
}

// ---------------------------------------------------------------------------
// Coordinator controls follow the server's configured project identity.
// ---------------------------------------------------------------------------
/** Display read of one project's identity snapshot; `fresh` replaces an older settled answer. */
function readProject(projectId:string,rpc:Rpc,fresh=false){
  presentationRpc=rpc;
  if(fresh)presentationReads.invalidate([`project:${projectId}`]);
  void presentationReads.read(`project:${projectId}`).catch(()=>{});
}
// One backstop timer per project, however many consumers hold its snapshot.
const projectReadHolds=new Map<string,{count:number;cancel:()=>void}>();
function holdProjectRead(projectId:string,rpc:{current:Rpc}):()=>void {
  let hold=projectReadHolds.get(projectId);
  if(!hold){hold={count:0,cancel:pollWhileVisible(()=>readProject(projectId,rpc.current),BACKSTOP_POLL_MS)};projectReadHolds.set(projectId,hold);}
  const held=hold;held.count++;
  return ()=>{if(--held.count===0){held.cancel();projectReadHolds.delete(projectId);}};
}
/** Keeps a project's identity snapshot current: a fresh read on its state signal, the shared backstop otherwise. */
function useProjectRead(projectId:string,rpcRef:{current:Rpc}){
  useEffect(()=>projectId?holdProjectRead(projectId,rpcRef):undefined,[projectId]);
  useStateEvents(()=>{if(projectId)readProject(projectId,rpcRef.current,true);},projectId||undefined);
}
const identityCache = new Map<string, boolean>();
const identityRequests = new Map<string, Promise<void>>();
const identityUsers = new Map<string, { count: number; rpc: Rpc }>();
const identityListeners = new Set<() => void>();
let identityVersion = 0;
let stopIdentityPoll: (() => void) | undefined;
function refreshIdentity(threadId: string, rpc: Rpc): Promise<void> {
  const pending = identityRequests.get(threadId);
  if (pending) return pending;
  const request = callRpc(rpc, 'coordinatorIdentity', { threadId }).then(result => {
    identityCache.set(threadId, result.isCoordinator);
    identityVersion++;
    identityListeners.forEach(listener => listener());
  }).catch(() => { /* Keep the last verified identity on a transient failure. */ }).finally(() => identityRequests.delete(threadId));
  identityRequests.set(threadId, request);
  return request;
}
/**
 * A thread of a known project is classified by that project's snapshot, which this hook keeps current (mount, state
 * signal, shared backstop); identity RPCs run only while no snapshot is known.
 */
function useIsCoordinatorThread(threadId: string): boolean {
  const context=useBbContext();
  const row=experimental_useSidebarThreads().threads.find(t=>t.id===threadId);
  const projectId=row?.projectId ?? (context.threadId===threadId ? context.projectId ?? '' : '');
  const known=useProjectPresentation(projectId);
  const rpc = useRpc();
  const rpcRef = useRef(rpc); rpcRef.current = rpc;
  useEffect(()=>{if(projectId)readProject(projectId,rpcRef.current);},[projectId]);
  useProjectRead(projectId,rpcRef);
  useSyncExternalStore(listener => { identityListeners.add(listener); return () => { identityListeners.delete(listener); }; }, () => identityVersion);
  const needed=!known;
  useEffect(() => {
    if (!needed) return;
    const user = identityUsers.get(threadId) ?? { count: 0, rpc: rpcRef.current };
    user.count++; user.rpc = rpcRef.current; identityUsers.set(threadId, user);
    void refreshIdentity(threadId, user.rpc);
    if (!stopIdentityPoll) stopIdentityPoll = pollWhileVisible(() => {
      for (const [id, active] of identityUsers) void refreshIdentity(id, active.rpc);
    }, BACKSTOP_POLL_MS);
    return () => {
      if (--user.count === 0) identityUsers.delete(threadId);
      if (!identityUsers.size && stopIdentityPoll) { stopIdentityPoll(); stopIdentityPoll = undefined; }
    };
  }, [threadId, needed]);
  useStateEvents(() => { if (needed) void refreshIdentity(threadId, rpcRef.current); },useEventProjects([threadId],row?[row]:[]));
  return known ? known.enabled && !known.transition && known.coordinatorStatus==='ready' && known.coordinatorId===threadId : identityCache.get(threadId) === true;
}

/** Every conversation in an enabled project retains that project's board. */
function useOverviewIdentity(threadId:string,nativeProjectId?:string) {
  const context=useBbContext();
  const row=experimental_useSidebarThreads().threads.find(t=>t.id===threadId);
  const projectId=nativeProjectId ?? row?.projectId ?? (context.threadId===threadId ? context.projectId ?? '' : '');
  const known=useProjectPresentation(projectId);
  const rpc=useRpc();const rpcRef=useRef(rpc);rpcRef.current=rpc;
  useEffect(()=>{
    if(!projectId)return;
    const load=()=>readProject(projectId,rpcRef.current);
    load();
    return presentationReads.subscribe(load);
  },[projectId]);
  useProjectRead(projectId,rpcRef);
  return {projectId,known,row,context,rpcRef};
}
export function useOverviewCoordinator(threadId:string,nativeProjectId?:string):string|null {
  const {scope,ready,retryIdentity}=useTasksScope(threadId,nativeProjectId);
  return ready||retryIdentity?scope?.coordinatorId??null:null;
}
/** Same snapshot and classification for the native outer key and Board admission. */
function useTasksScope(threadId:string,nativeProjectId?:string){
  const {projectId,known,row,context,rpcRef}=useOverviewIdentity(threadId,nativeProjectId);
  const previous=useRef<{projectId:string;coordinatorId:string}|null>(null);
  const confirmed=known?.id===projectId?known:undefined;
  if(previous.current&&projectId&&previous.current.projectId!==projectId)previous.current=null;
  if(confirmed&&(!confirmed.enabled||confirmed.coordinatorStatus==='none'||confirmed.coordinatorStatus==='missing'||
    previous.current&&confirmed.coordinatorId&&confirmed.coordinatorId!==previous.current.coordinatorId))previous.current=null;
  const disagreement=nativeProjectId ? !!row&&row.projectId!==nativeProjectId : !row&&context.threadId!==threadId;
  const ready=!!confirmed?.enabled&&!confirmed.transition&&confirmed.coordinatorStatus==='ready'&&!!confirmed.coordinatorId&&!disagreement;
  if(ready)previous.current={projectId,coordinatorId:confirmed!.coordinatorId!};
  const retry=useCallback(()=>readProject(projectId,rpcRef.current,true),[projectId,rpcRef]);
  const retryIdentity=previous.current && !disagreement && confirmed?.enabled && !confirmed.transition && confirmed.coordinatorStatus==='unavailable' ? retry : undefined;
  return {scope:previous.current,ready,retryIdentity};
}

type ResolveEntry = {
  projectId: string;
  resolved: boolean | null;
  blocked: 'running' | 'pending' | null;
  saving: boolean;
  failed: boolean;
  failure?: string;
  run: () => void;
};

// These factories must stay outside the hook/effect lexical scope: a registered
// callback otherwise retains previous result entries and their sidebar snapshots.
type ResolveResult = {key:string; entries:Record<string,ResolveEntry>};
type ResolveRunContext = {
  writes: {current:Set<string>};
  rpcRef: {current:ReturnType<typeof useRpc>};
  setPending: React.Dispatch<React.SetStateAction<Record<string,boolean>>>;
  setFailed: React.Dispatch<React.SetStateAction<Record<string,string|boolean>>>;
  setResult: React.Dispatch<React.SetStateAction<ResolveResult>>;
  actionRuns: {current:Record<string,()=>void>};
  retry:()=>void;
};
function createResolveRun(id:string,projectId:string,key:string,resolved:boolean|null,blocked:'running'|'pending'|null,context:ResolveRunContext):()=>void {
  const {writes,rpcRef,setPending,setFailed,setResult,actionRuns,retry}=context;
  return ()=>{
    if (writes.current.has(id) || blocked && !resolved) return;
    if (resolved === null) { retry(); return; }
    writes.current.add(id);
    setPending(old=>({...old,[id]:true}));
    marksStore.attach(marksBackend(rpcRef.current));
    void marksStore.setResolved(id,!resolved,projectId).then(()=>{
      const next=marksStore.getSnapshot().marks[id] ?? null;
      // The entry now shows `next` while the gate re-read that rebuilds the runs is in flight; a host callback in
      // that window must toggle from the written mark, not re-send this run's captured target. Replace even a run
      // rebuilt meanwhile: that rebuild read the gate before this write confirmed, and reads started by the
      // retry below supersede this replacement.
      const target=JSON.stringify([projectId,id]);
      if (target in actionRuns.current) actionRuns.current = {...actionRuns.current,[target]:createResolveRun(id,projectId,key,next,blocked,context)};
      setResult(old=>{const entry=old.entries[id]; return old.key === key && entry ? {...old,entries:{...old.entries,[id]:{...entry,resolved:next}}} : old;});setFailed(old=>({...old,[id]:false}));retry();
    },(error)=>{setFailed(old=>({...old,[id]:error instanceof Error && error.message ? error.message : true}));}).finally(()=>{writes.current.delete(id);setPending(old=>({...old,[id]:false}));});
  };
}
function createResolveProxy(id:string,actionRuns:{current:Record<string,()=>void>}):()=>void {
  return ()=>actionRuns.current[id]?.();
}

function useResolveMenuData({threadIds}:{threadIds:readonly string[]}): Record<string, ResolveEntry> {
  const rpc = useRpc();
  const rpcRef = useRef(rpc); rpcRef.current = rpc;
  const native = experimental_useSidebarThreads();
  const threads = nativeMembership(useSdk())?.actionRows(native.threads)??native.threads;
  const key = threadIds.join('\n');
  const snapshot = JSON.stringify(threads.map(({id,parentThreadId,hasPendingInteraction,status,projectId}) => [id,parentThreadId,hasPendingInteraction,status,projectId]));
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<ResolveResult>({key:'',entries:{}});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState<Record<string, string | boolean>>({});
  const generation = useRef(0);
  const writes = useRef(new Set<string>());
  const actionRuns = useRef<Record<string,()=>void>>({});
  const retry = useCallback(() => {presentationReads.invalidate();setRevision(n => n + 1);}, []);
  useEffect(()=>presentationReads.subscribe(()=>setRevision(n=>n+1)),[]);
  useStateEvents(retry,useEventProjects(threadIds,threads));
  useEffect(() => {
    presentationRpc=rpcRef.current;
    presentationReads.shape(snapshot);
    const mine = ++generation.current;
    const ids = key ? key.split('\n') : [];
    const rows = threads;
    const stop=afterPaint(()=>{void (async () => {
      const coordinators: Record<string, string> = {};
      const projects = [...new Set(rows.filter(row => ids.includes(row.id)).map(row => row.projectId).filter((id): id is string => !!id))];
      await Promise.all(projects.map(async projectId => {
        try {
          const state = await presentationReads.read(`project:${projectId}`) as ShellProject;
          if (state.enabled && !state.transition && state.coordinatorStatus === 'ready' && state.coordinatorId) coordinators[projectId] = state.coordinatorId;
        } catch { /* Fail closed for this project. */ }
      }));
      const gates:Record<string, WProjectsRpc['taskGates']['output']['gates'][string]> = {};
      const errors = new Set<string>();
      await Promise.all(ids.map(async id=>{
        try {gates[id]=await presentationReads.read(`gate:${id}`) as WProjectsRpc['taskGates']['output']['gates'][string];}
        catch {errors.add(id);}
      }));
      if (mine !== generation.current) return;
      const entries:Record<string, ResolveEntry> = {};
      const projectThreads = rows.map(toProjectThread);
      for (const id of ids) {
        const row = rows.find(item=>item.id===id);
        if (!row) continue;
        if (row.projectId && coordinators[row.projectId] === id) continue;
        const root = rows.find(item=>row.projectId && item.id===coordinators[row.projectId] && item.projectId===row.projectId && descendantsOf(item.id,projectThreads).some(child=>child.id===id));
        const gate = gates[id];
        // A plain root Chat answers with an empty coordinator id (ResolutionService.readRoot).
        const chatGate = !row.parentThreadId && gate && gate.coordinatorId==='' && gate.threadId===id && gate.projectId===row.projectId ? gate : null;
        if (!chatGate && (!root || gate && (gate.projectId!==row.projectId || gate.coordinatorId!==root.id || gate.threadId!==id))) continue;
        if (!gate && !errors.has(id)) continue;
        // The server refuses Resolve while the thread or any descendant works or waits for an answer, so the reason is computed over the subtree.
        const subtree = [row, ...descendantsOf(id,projectThreads).map(child=>rows.find(item=>item.id===child.id)).filter((item): item is NonNullable<typeof item> => !!item && !item.archivedAt)];
        const blocked: 'running' | 'pending' | null = gate?.pending || subtree.some(item=>item.hasPendingInteraction) ? 'pending' : subtree.some(item=>['active','starting','stopping','pending'].includes(item.status)) ? 'running' : null;
        const resolved = gate && !gate.error && !errors.has(id) ? gate.resolved : null;
        if (!row.projectId) continue;
        entries[id] = {projectId:row.projectId,resolved,blocked,saving:false,failed:false,run:createResolveRun(id,row.projectId,key,resolved,blocked,{writes,rpcRef,setPending,setFailed,setResult,actionRuns,retry})};
      }
      const nextRuns:Record<string,()=>void>={};
      for(const [id,entry] of Object.entries(entries)) {
        const target=JSON.stringify([entry.projectId,id]);
        nextRuns[target]=entry.run;
        entry.run=createResolveProxy(target,actionRuns);
      }
      actionRuns.current=nextRuns;
      setResult(old=>old.key===key && JSON.stringify(old.entries)===JSON.stringify(entries) ? old : {key,entries});
    })().catch(()=>{if(mine===generation.current)setResult({key,entries:{}});});});
    return ()=>{stop();generation.current++;};
  }, [key,snapshot,revision,retry]);
  const entries = useMemo(() => result.key !== key ? {} : Object.fromEntries(Object.entries(result.entries).map(([id,entry]) => [id, {...entry, saving:!!pending[id], failed:!!failed[id],...(typeof failed[id]==='string'?{failure:failed[id] as string}:{})}])), [result,key,pending,failed]);
  const owner = useRef(Symbol('resolve-entries')).current;
  useEffect(() => { resolveEntries.set(owner, entries); return () => { resolveEntries.delete(owner); }; }, [owner, entries]);
  return entries;
}
/** The header slot is untyped in SDK 0.6.216, but stock 0.51 still collects and renders it. Absent when a host drops it. */
type LegacyThreadHeaderSlot = (def:{id:string;title:string;component:typeof ThreadsHeaderButton})=>void;
function legacyHeaderSlot(slots:PluginAppBuilder['slots']):LegacyThreadHeaderSlot|undefined {
  const slot=(slots as unknown as Record<string,unknown>)['experimental_threadHeaderAction'];
  return typeof slot==='function' ? def=>{slot.call(slots,def);} : undefined;
}
/** Latest entries from mounted Resolve menu hooks, read by the host command whose `run` has no hooks. */
const resolveEntries = new Map<symbol, Record<string, ResolveEntry>>();
function commandEntry(threadId: string | null): ResolveEntry | null {
  let entry: ResolveEntry | undefined;
  if (threadId) for (const entries of resolveEntries.values()) entry = entries[threadId] ?? entry;
  return entry && !entry.saving && entry.resolved !== null && !(entry.blocked && !entry.resolved) ? entry : null;
}
export const RESOLVE_COMMAND_ID = 'resolve-thread';
export function registerResolveCommand(app: PluginAppBuilder) {
  app.commands.register({ id: RESOLVE_COMMAND_ID, title: t('resolve.command'), defaultShortcut: { key: 'd', mod: true, shift: true },
    isAvailable: context => commandEntry(context.threadId) !== null,
    run: context => { commandEntry(context.threadId)?.run(); } });
}

/** Shared display snapshots; resolve actions above still require fresh task gates. */
export function useProjectPresentation(projectId:string) {
  return useSyncExternalStore(projectPresentation.subscribe, () => projectPresentation.get(projectId));
}
export function useThreadsHeader(threadId:string, projectId:string | null) {
  const known=useProjectPresentation(projectId ?? '');
  const sidebar=experimental_useSidebarThreads();
  const hostRows=sidebar.threads.filter(t=>t.projectId===projectId).map(toProjectThread);
  const rows=sidebar.status==='ready' ? hostRows : projectPresentation.getThreads(projectId ?? '',known?.coordinatorId ?? '') ?? hostRows;
  const accentVisible=!!known?.enabled && !known.transition && known.coordinatorStatus==='ready' && !!known.coordinatorId &&
    (known.coordinatorId===threadId || descendantsOf(known.coordinatorId,rows).some(t=>t.id===threadId));
  const rpc=useRpc();const rpcRef=useRef(rpc);rpcRef.current=rpc;
  const refresh=useCallback(()=>{presentationRpc=rpcRef.current;if(projectId)void presentationReads.read(`project:${projectId}`).catch(()=>{});},[projectId]);
  useEffect(()=>presentationReads.subscribe(refresh),[refresh]);
  useEffect(()=>afterPaint(refresh),[refresh]);
  useProjectRead(projectId ?? '',rpcRef);
  const panel=experimental_useAppPanel();
  const native=useNativeChatOpen();
  const coordinatorId=known?.coordinatorId;
  const tab=useCallback(()=>{
    const accepted=panel.openTab({tab:{id:OVERVIEW_TAB_ID,context:{kind:'thread'},availability:'fixed'}});
    if(accepted && coordinatorId) requestAgentsFocus(coordinatorId);
    return accepted;
  },[panel,coordinatorId]);
  useAgentsPanelOpen(accentVisible ? coordinatorId ?? undefined : undefined,tab,threadId);
  const open=()=>{
    if(accentVisible && known?.coordinatorId===threadId) tab();
    else if(accentVisible && projectId && known?.coordinatorId)
      native.project(projectId,known.coordinatorId,false,()=>experimental_showErrorToast({error:undefined,fallbackMessage:'Could not open Project chat. Try again.'}),()=>requestAgentsPanel(known.coordinatorId!,known.coordinatorId!));
  };
  return {accentVisible,visible:accentVisible,coordinatorId:accentVisible?coordinatorId:undefined,open};
}
/** Whether this surface's side panel shows this plugin's Task Board tab right now. */
export function useBoardTabVisible() {
  const tabs=experimental_usePanelTabs(),pluginId=experimental_usePluginId();
  const selected=tabs.open?tabs.tabs.find(tab=>tab.key===tabs.selectedKey):undefined;
  return selected?.detail.kind==='plugin'&&selected.detail.pluginId===pluginId&&selected.detail.tab.id===OVERVIEW_TAB_ID;
}

// ---------------------------------------------------------------------------
// Components wrapped from bb
// ---------------------------------------------------------------------------

function StatusGlyph({ indicator, size }: StatusGlyphProps) {
  if (indicator === "none" || !experimental_ThreadStatusGlyph) {
    return createElement("span", { "aria-hidden": true, className: "inline-block size-2 shrink-0 rounded-full bg-muted-foreground opacity-40" });
  }
  return createElement(experimental_ThreadStatusGlyph, { indicator, size });
}

// ---------------------------------------------------------------------------
// Registrations
// ---------------------------------------------------------------------------

function parseTabParams(params: unknown): ThreadTabParams | null {
  if (typeof params !== "object" || params === null) return null;
  const threadId = (params as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId !== "" ? { threadId } : null;
}

export const THREADS_ICON = "wprojects/threads-list";
export function registerThreadsIcon(app: PluginAppBuilder) {
  app.experimental_icons.register({ name: THREADS_ICON, component: ({ className }) => createElement(List, { className }) });
}

const RESOLVE_MENU_ID = (id: string) => `${id}-chat`;
const RESOLVE_MENU_KEY = `wprojects/${RESOLVE_MENU_ID('needs-you')}`;
const BLOCKED_REASON = { running: 'resolve.blockedRunning', pending: 'resolve.blockedPending' } as const;
/** The one definition of Resolve / Reopen. Blocked Resolve stays visible, disabled with its reason; Reopen is never blocked by activity. */
function resolveAction(entry: ResolveEntry) {
  const unverified = entry.failed || entry.resolved === null;
  const blocked = !entry.resolved && entry.blocked ? entry.blocked : null;
  return {label: unverified ? t('resolve.retry') : entry.resolved ? t('resolve.reopen') : t('resolve.verb'), icon: 'Check' as const,
    disabled: entry.saving || !!blocked, ...(blocked ? {detail: t(BLOCKED_REASON[blocked])} : entry.failure ? {detail: entry.failure} : {}), run: entry.run};
}

export function useViewSettings(){return parseViewSettings(useSettings().values);}

function useCardState(coordinatorId:string,thread:ProjectThread|undefined,marks:ResolvedMarksExt,threads:readonly ProjectThread[]): import('./app/card-state').CardStateResult {
  const tree=useMemo(()=>threadGraph(coordinatorId,threads),[coordinatorId,threads]);
  const ids=useMemo(()=>[coordinatorId,...tree.map(row=>row.id)],[coordinatorId,tree]);
  const plans=appAdapter.useThreadPlans?.(ids) ?? unavailablePlans;
  const stateKey=useStateProject(coordinatorId)??coordinatorId;
  const snapshot=useSyncExternalStore(projectFacts.subscribe,()=>projectFacts.get(stateKey));
  const verifiedMarks=Object.fromEntries(Object.entries(marks.marks).filter(([id])=>marks.verified?.[id] ?? marks.status==='ready'));
  const helperProgress=snapshot.status==='ready'&&snapshot.state?.enabled?snapshot.state.helperProgress:undefined;
  const known=useRef<{key:string;view?:import('./app/direction-panel').CardView}>({key:''});
  const key=JSON.stringify([coordinatorId,thread?.id]);
  if(known.current.key!==key)known.current={key};
  const member=!!thread&&tree.some(row=>row.id===thread.id);
  // A host status alone cannot rule out plan attention or an unresolved mark.
  // Keep the last covered projection through refresh; never promote a cold DTO.
  const covered=coveredPlans(ids,plans)&&tree.every(row=>row.id in verifiedMarks);
  if(member&&covered)known.current.view=boardCardView(coordinatorId,thread.id,tree,plans,verifiedMarks,helperProgress);
  if(thread&&!member)known.current.view=undefined;
  const status=thread&&!member?'unavailable':plans.status==='error'||marks.status==='error'?'error':plans.status==='unavailable'?'unavailable':covered&&known.current.view?'ready':'loading';
  return {status,view:known.current.view,refresh:async()=>{await Promise.all([marks.refresh(),plans.refresh()]);}};
}


const NUDGER='nudger';
const engineStatus=z.object({state:z.string(),sendAt:z.number().nullable(),totalMs:z.number().nullable(),checkIn:z.boolean(),updatedAt:z.number(),stoppedByOperator:z.literal(true).optional()}).passthrough();
/**
 * Countdowns of automatic continuation for idle board threads, from the Nudger plugin. `revision`
 * changes whenever a listed thread's status or clock does, which is when Nudger can start judging;
 * transient states re-read on their own short schedule (continuations.ts). A missing or failing
 * Nudger means no countdowns and no buttons, never an error on the board.
 */
function useContinuations(threadIds:readonly string[],revision:string):ContinuationsResult{
  const sdk=useSdk(),sdkRef=useRef(sdk);sdkRef.current=sdk;
  const reads=useTasksReadPolicy();
  const key=[...new Set(threadIds)].sort().join('\n');
  const [state,setState]=useState<{key:string;data:Record<string,Countdown>;ok:boolean}>({key:'',data:{},ok:false});
  const [tick,setTick]=useState(0);
  const generation=useRef(0);
  useEffect(()=>{
    if(!reads.active||!key||pageHidden())return;
    const mine=++generation.current;
    const controller=new AbortController();
    void sdkRef.current.plugins.callRpc({pluginId:NUDGER,method:'nudger_continuations_v1',input:{threadIds:key.split('\n')},signal:controller.signal,
      outputSchema:z.object({statuses:z.record(z.string(),engineStatus)})}).then(result=>{
      if(mine===generation.current)setState({key,data:toCountdowns(result.statuses,Date.now()),ok:true});
    },()=>{if(mine===generation.current&&!controller.signal.aborted)setState({key,data:{},ok:false});});
    return ()=>controller.abort();
  },[key,revision,tick,reads.active]);
  const data=state.key===key?state.data:{};
  const due=nextRead(data,Date.now());
  useEffect(()=>{
    if(due===null||!reads.active)return;
    const timer=window.setTimeout(()=>setTick(value=>value+1),due);
    return ()=>window.clearTimeout(timer);
  },[due===null?null:Math.round(due/250),state,reads.active]);
  const act=useCallback(async(threadId:string,action:CountdownAction)=>{
    const method=action==='now'?'nudger_continuation_send_now_v1':'nudger_continuation_cancel_v1';
    try{await sdkRef.current.plugins.callRpc({pluginId:NUDGER,method,input:{threadId},outputSchema:engineStatus});}
    finally{setTick(value=>value+1);}
  },[]);
  return state.ok&&state.key===key?{data,act}:{data};
}

export const appAdapter: AppAdapterExt = {
  useCardState,
  useCurrentThreadId: () => {const context=useBbContext();return useTasksReadPolicy().threadId ?? context.threadId;},
  useViewSettings,
  UrlLink,
  registerPaneTab(app: PluginAppBuilder, def) {
    const Component = def.component;
    const Board = ({threadId}:{threadId:string}) => {
      // Stock has no tab continuity key (L9): the tab follows the thread it opens in.
      const visible=experimental_useTabVisible();
      const {scope,ready,retryIdentity}=useTasksScope(threadId);
      const sdk=useSdk(),sdkRef=useRef(sdk);sdkRef.current=sdk;
      const admission=useRef(false);admission.current=visible&&ready;
      const read=useCallback(async(offset:number,limit:number,signal:AbortSignal)=>{
        if(!admission.current||!scope)throw new DOMException('Board parked','AbortError');
        let result:{rows:ProjectThread[]};
        try{
          result=await sdkRef.current.plugins.callRpc({pluginId:'wprojects',method:'boardArchive',input:{coordinatorId:scope.coordinatorId,offset,limit},signal,outputSchema:z.object({rows:z.array(z.custom<ProjectThread>())})});
        }catch(error){
          const status=typeof error==='object'&&error!==null&&'status' in error?error.status:undefined;
          const category=error instanceof z.ZodError?'schema':typeof status==='number'?(status===401||status===403?'authorization':status>=500&&status<600?'other':'refusal'):
            error instanceof TypeError&&error.name!=='AbortError'&&!signal.aborted&&admission.current?'transport':'other';
          throw new ArchiveFailure(category,error);
        }
        return result.rows;
      },[scope?.coordinatorId]);
      return scope ? createElement(TasksReadProvider,{key:JSON.stringify([scope.projectId,scope.coordinatorId]),active:visible&&ready,threadId,projectId:scope.projectId,retryIdentity,archiveRead:read,children:createElement(Fragment,null,createElement(ArchiveEvents),createElement(Component,{threadId:scope.coordinatorId}))}) : null;
    };
    const registration={
      context: { kind: "thread" as const },
      availability: "fixed" as const,
      id: def.id,
      title: def.title,
      icon: def.icon,
      layout: "flush" as const,
      useVisible: def.useVisible,
      component: Board,
    };
    app.slots.experimental_tab(registration);
  },
  registerThreadTab(app: PluginAppBuilder, def: ThreadTabDef) {
    const Component = def.component;
    app.slots.experimental_tab({
      context: { kind: "thread" },
      availability: "action",
      id: def.id,
      title: def.title,
      icon: def.icon,
      layout: "flush",
      useVisible: def.useVisible,
      component: ({ threadId, params }) => createElement(Component, { threadId, params: parseTabParams(params) }),
    });
  },
  registerThreadCard(app: PluginAppBuilder, component: ComponentType<ThreadCardComponentProps>) {
    app.slots.messageDirective({
      id: THREAD_DIRECTIVE,
      component: ({ attributes, message }) => createElement(component, { attributes, coordinatorId: message.threadId }),
    });
  },
  registerThreadAction(app: PluginAppBuilder, def) {
    // Owner-approved legacy exception: the retired slot keeps the live pulse, project chip and error popover, and is the
    // only Tasks entry point. A host without it shows no Tasks button; Resolve below never depends on it.
    legacyHeaderSlot(app.slots)?.({id:'threads',title:'Tasks',component:ThreadsHeaderButton});
    app.slots.experimental_threadAction({
      id: RESOLVE_MENU_ID(def.id), title: 'Resolve chat', icon: 'Check', group: experimental_THREAD_ACTION_GROUPS.state, order: 100, placement: 'menu', useData: useResolveMenuData,
      item: ({thread, data}) => {
        const entry = data?.[thread.id];
        return !entry || (thread.projectId && thread.projectId!==entry.projectId) || thread.archivedAt != null ? null : resolveAction(entry);
      },
    });
    app.slots.experimental_threadAction({id:'appearance',title:'Appearance',icon:'Palette',group:experimental_THREAD_ACTION_GROUPS.state,placement:'menu',useData:()=>Object.fromEntries(experimental_useSidebarThreads().threads.map(t=>[t.id,t.title])),
      item:({thread,data})=>({label:'Appearance',icon:'Palette',run:()=>{window.dispatchEvent(new CustomEvent('wprojects:appearance',{detail:{id:thread.id,name:data?.[thread.id]??thread.id,anchor:document.activeElement instanceof HTMLElement?document.activeElement:null}}));}}),
    });
  },
  useGitFacts,
  useOpenThread,
  useCardTarget,
  useBoardMembers(projectId){
    const list=useListThreads(false,projectId??'');
    const threads=list.rows.filter(row=>projectId && row.projectId===projectId && !row.archived).map(row=>row.thread);
    const status=list.authoritative||list.status!=='ready'?list.status:'error';
    return {threads,status,updating:list.updating,refresh:list.refresh};
  },
  useJudgedEndings(threads){
    const reads=useTasksReadPolicy();
    return useCurrentEndings(threads,reads.active);
  },
  useBoardArchive,
  useContinuations,
  useProjectThreads,
  useThreadPlans,
  useResolved,
  useThreadDetails,
  useAgentActivity,
  useProjectState,
  useProjectActions,
  useIsCoordinatorThread,
  StatusGlyph,
  ThreadRowMenu,
  ThreadAppearance: ProjectThreadAppearance,
};

// Projects section: all experimental calls and host arguments live here.
import { currentNavigationIntent, guardNavigation } from './app/navigation-guard';
import { projectAccentColor } from './app/project-accent';
import type { ShellRpc } from './shell-contract';
export const PROJECTS_PANEL = 'projects';
const SHELL_POLL_MS = DISPLAY_POLL_MS;
export function useShellRpc() {
  const rpc = useRpc();
  const current=useRef(rpc);current.current=rpc;
  return useCallback(<M extends keyof WProjectsRpc>(method: M, input: WProjectsRpc[M]['input']): Promise<WProjectsRpc[M]['output']> => callRpc(current.current, method, input), []);
}
/** `poll: false` and `events: false` are for reads that are costly to repeat (the Library walks thread storage and can return large previews). */
// Display-only roster survives sidebar remounts; native opening still verifies current identity.
let sidebarRoster: WProjectsRpc['roster']['output'] | undefined;
let sidebarClassificationSnapshot:{key:string;marks:Record<string,boolean>}={key:'',marks:{}};
export function resetSidebarPresentation() { sidebarRoster=undefined;sidebarClassificationSnapshot={key:'',marks:{}}; }
/** State reads come back merged by the owner (`versioned-project-state`): consumers see a full state, never a delta. */
type ShellData<M extends keyof WProjectsRpc>=M extends 'state'?ProjectState|null:M extends 'projectState'?ProjectState:WProjectsRpc[M]['output'];
export function useShellData<M extends keyof WProjectsRpc>(method: M, input: WProjectsRpc[M]['input'], options: { poll?: boolean; events?: boolean } = {}) {
  const rpc=useRpc();const rpcRef=useRef(rpc);rpcRef.current=rpc;
  const isState=method==='state'||method==='projectState';
  const threadId=(input as {threadId?:string}).threadId??'';
  const projectId=useStateProject(threadId,(input as {projectId?:string}).projectId);
  const owned=useOwnedState(isState?(projectId??threadId):'',(fresh,caller,recovery,known)=>callRpc(rpcRef.current,method,{...(input as object),fresh,caller,...(recovery?{recovery}:{}),...(known?{known}:{})} as WProjectsRpc[M]['input']) as Promise<ProjectStateAnswer|null>,projectId,false,options.events!==false);
  const emptyEndings=method==='judgedEndings'&&(input as {threadIds?:string[]}).threadIds?.length===0;
  const recurring=!emptyEndings&&!isState&&!(method==='roster'&&(input as {counts?:boolean}).counts!==false);
  const call = useShellRpc(); const key = JSON.stringify([method,input]); const generation = useRef(0); const explicit = useRef(0);
  const mounted=useMounted();const currentKey=useRef(key);currentKey.current=key;
  const [state,setState] = useState<{key:string;data?:WProjectsRpc[M]['output'];error?:string;reading?:boolean}>(()=>({key,data:method==='roster'&&(input as {counts?:boolean}).counts===false?sidebarRoster as WProjectsRpc[M]['output']|undefined:undefined}));
  const load = useCallback(async (poll: boolean,caller:StateReadCaller=poll?'poll':'explicit',recovery?:StateRecoveryCause) => { if(isState||emptyEndings||pageHidden()||!mounted.current||currentKey.current!==key||(poll&&explicit.current>0))return;const mine = poll ? generation.current : ++generation.current;if(!poll)explicit.current++;
    if(method==='judgedEndings')setState(old=>old.key===key?{...old,reading:true}:{key,reading:true});
    try { presentationRpc=rpcRef.current;
      const data = await (method==='project' ? presentationReads.read(`project:${(input as {projectId:string}).projectId}`) : sharedReads(key, () => call(method,method==='roster'&&recovery?{...(input as object),recovery} as WProjectsRpc[M]['input']:input), poll ? SHELL_POLL_MS - POLL_REUSE_MS : 0)) as WProjectsRpc[M]['output']; if(mounted.current&&currentKey.current===key&&mine===generation.current){if(method==='roster'&&(input as {counts?:boolean}).counts===false)sidebarRoster=data as WProjectsRpc['roster']['output'];setState(old=>old.key===key && !old.error && !old.reading && JSON.stringify(old.data)===JSON.stringify(data) ? old : {key,data});} }
    catch(e) { if(mounted.current&&currentKey.current===key&&mine===generation.current)setState(old=>({key,data:old.key===key?old.data:undefined,error:e instanceof Error?e.message:'Could not refresh. Try again.'})); }
    finally { if(!poll)explicit.current--; }
  },[call,key]);
  const refresh = useCallback((caller:StateReadCaller='explicit',recovery?:StateRecoveryCause) => {if(method==='project')presentationReads.invalidate([`project:${(input as {projectId:string}).projectId}`]);return load(false,caller,recovery);}, [load]);
  useEffect(()=>method==='project' ? presentationReads.subscribe(()=>void load(false,'mutation')) : undefined,[method,load]);
  useEffect(()=>{void load(false,'explicit','mount');const stop=options.poll===false||!recurring?()=>{}:pollWhileVisible(()=>void load(true),SHELL_POLL_MS);return()=>{generation.current++;stop();};},[load,options.poll,recurring]);
  const pendingRecovery=useRef<{recovery?:StateRecoveryCause}|null>(null);
  const notify=useCallback((recovery?:StateRecoveryCause)=>{
    if(pendingRecovery.current){if(recovery)pendingRecovery.current.recovery=recovery;return;}
    const pending=pendingRecovery.current={recovery};
    queueMicrotask(()=>{if(pendingRecovery.current===pending){pendingRecovery.current=null;void refresh('event',pending.recovery);}});
  },[refresh]);
  useStateEvents(()=>{if(!isState&&options.events!==false)notify();}, (input as { projectId?: string } | undefined)?.projectId);
  const connection=useRealtimeConnectionState(),previous=useRef(connection);
  useEffect(()=>{if(!isState&&previous.current!=='connected'&&connection==='connected')notify('reconnect');previous.current=connection;},[connection,notify,isState]);
  useEffect(()=>!isState?onVisible(()=>notify('visibility')):undefined,[notify,isState]);
  // Keep the public refresh callback argument-free (it is also used as Promise.then).
  const explicitRefresh=useCallback(()=>refresh('explicit','retry'),[refresh]);
  return isState?{data:owned.state as ShellData<M>|undefined,error:owned.status==='error'?owned.readError:undefined,refresh:owned.refresh}:{reading:state.key!==key||state.reading===true,data:state.key===key?state.data as ShellData<M>|undefined:undefined,error:state.key===key?state.error:undefined,refresh:explicitRefresh};
}
/** An omitted id in a complete response clears its old reason. A failed read cannot do that. */
export function useCurrentEndings(threads:readonly ProjectThread[],active=true) {
  const ids=eligibleJudgedThreadIds(threads);
  const byId=new Map(threads.map(thread=>[thread.id,thread]));
  const expectedClocks:NonNullable<WProjectsRpc['judgedEndings']['input']['expectedClocks']>={};
  for(const id of ids){
    const row=byId.get(id)!;
    if(row.latestAttentionAt!==undefined)expectedClocks[id]={attentionAt:row.latestAttentionAt,statusChangedAt:row.statusChangedAt};
  }
  const read=useShellData('judgedEndings',active ? {threadIds:ids,expectedClocks} : {threadIds:[]});
  const connection=useRealtimeConnectionState();
  const last=useRef<Record<string,JudgedEnding>>({});
  const unavailable=new Set(read.data?.unavailable);
  const data:Record<string,JudgedEnding>={};
  let waitingForClock=false;
  for(const id of ids){
    const fact=read.data?.facts[id];
    const clock=byId.get(id)?.latestAttentionAt;
    const differentClock=fact!==undefined&&clock!==undefined&&fact.attentionAt!==clock;
    waitingForClock ||= differentClock;
    if(!active || !read.data || read.error || read.reading || unavailable.has(id) || connection!=='connected' || differentClock){
      const held=last.current[id]??fact;
      if(held)data[id]={...held,lastKnown:true};
    }else if(fact)data[id]=fact;
  }
  if(active)last.current=data;
  // Equal facts keep one object, so memoized sidebar rows and project sources skip a re-render.
  const stable=useRef<{key:string;data:Record<string,JudgedEnding>}>({key:'',data});
  const key=JSON.stringify(data);
  if(stable.current.key!==key)stable.current={key,data};
  const status=ids.length===0?'ready':read.error||unavailable.size||connection!=='connected'?'error':
    !active||!read.data||read.reading||waitingForClock?'loading':'ready';
  return {data:stable.current.data,status,refresh:read.refresh} as const;
}
/** Sidebar aggregates reuse the Overview owner and project-scoped events. */
export function useProjectSignalState(coordinatorId:string, projectId:string) {
  return useProjectState(coordinatorId, false, projectId);
}
// Last known resolved marks of root Chats, kept across list re-orderings so a re-sorted row never falls back to idle.
// Immutable snapshots: marks (id -> resolvedAt, null for a legacy mark) and the ids read successfully at least once.
let chatMarkMemory: { marks: Readonly<Record<string, number | null>>; seen: ReadonlySet<string> } = { marks: {}, seen: new Set() };
const chatMarkListeners = new Set<() => void>();
const chatMarkSnapshot = () => chatMarkMemory;
const chatMarkSubscribe = (listener: () => void) => { chatMarkListeners.add(listener); return () => { chatMarkListeners.delete(listener); }; };
/** A successful read replaces the marks of exactly the ids it covered; other ids keep their last known mark. */
function applyChatMarks(asked: readonly string[], resolved: Record<string, number | null>) {
  const marks = { ...chatMarkMemory.marks }; const seen = new Set(chatMarkMemory.seen);
  for (const id of asked) { if (id in resolved) marks[id] = resolved[id] ?? null; else delete marks[id]; seen.add(id); }
  chatMarkMemory = { marks, seen };
  chatMarkListeners.forEach(listener => listener());
}
/** Test seam: forget every remembered mark. */
export function resetChatMarksMemory() { chatMarkMemory = { marks: {}, seen: new Set() }; chatMarkListeners.forEach(listener => listener()); }
// Every mounted chat-mark list asks in the same turn on a signal or the shared backstop tick; one request carries their union.
type ChatMarksCall=(ids:string[])=>Promise<{resolved:Record<string,number|null>}>;
let chatMarkBatch:{call:ChatMarksCall;ids:Set<string>;done:Promise<Map<string,Promise<Record<string,number|null>>>>}|null=null;
function readChatMarks(call:ChatMarksCall,ids:readonly string[]):Promise<Record<string,number|null>> {
  if(!chatMarkBatch){
    const batch={call,ids:new Set<string>(),done:Promise.resolve().then(()=>{
      chatMarkBatch=null;
      const all=[...batch.ids].sort(),chunks=new Map<string,Promise<Record<string,number|null>>>();
      for(let i=0;i<all.length;i+=200){const chunk=all.slice(i,i+200),read=batch.call(chunk).then(r=>r.resolved);for(const id of chunk)chunks.set(id,read);}
      return chunks;
    })};
    chatMarkBatch=batch;
  }
  const batch=chatMarkBatch;ids.forEach(id=>batch.ids.add(id));
  return batch.done.then(chunks=>Promise.all([...new Set(ids.map(id=>chunks.get(id)!))])).then(reads=>{
    const resolved:Record<string,number|null>={};
    for(const read of reads)for(const id of ids)if(id in read)resolved[id]=read[id]!;
    return resolved;
  });
}
/** `join`: a backstop tick joins a read in flight; a signal or an explicit refresh queues one re-read after it. */
type ChatMarkRead=(join?:boolean)=>Promise<void>;
const chatMarkReaders=new Set<{current:ChatMarkRead}>();
let stopChatMarkPoll:(()=>void)|undefined;
function retainChatMarkReader(reader:{current:ChatMarkRead}):()=>void {
  chatMarkReaders.add(reader);
  stopChatMarkPoll??=pollWhileVisible(()=>{for(const each of chatMarkReaders)void each.current(true);},BACKSTOP_POLL_MS);
  return ()=>{chatMarkReaders.delete(reader);if(!chatMarkReaders.size){stopChatMarkPoll?.();stopChatMarkPoll=undefined;}};
}
/** Resolved marks of root Chats (value: resolvedAt, null for a legacy mark). Skips the call for an empty list.
 * Keyed by the sorted id set of the first 200 ids (the list is newest first); known marks survive re-ordering and failed reads (stale-while-revalidate). */
export function useChatMarks(ids: readonly string[], projectId?: string) {
  const call = useShellRpc(); const mounted = useMounted();
  const key = [...new Set(ids)].slice(0, 200).sort().join('\n');
  const memory = useSyncExternalStore(chatMarkSubscribe, chatMarkSnapshot);
  const [failed, setFailed] = useState<{ key: string; error: boolean }>({ key: '', error: false });
  // One read at a time per id list: a poll or state event that arrives meanwhile is folded into a single re-read after it ends,
  // made by the latest refresh so it asks for the current ids. A new id list is never folded into a read of the old one.
  const flight = useRef<{ key: string; again: boolean } | null>(null);
  const latest = useRef<ChatMarkRead>(async () => {});
  const read = useCallback<ChatMarkRead>(async (join = false) => {
    if (!key) return;
    if (flight.current?.key === key) { if (!join) flight.current.again = true; return; }
    const mine = flight.current = { key, again: false };
    try { const resolved = await readChatMarks(threadIds => call('chatMarks', { threadIds }), key.split('\n')); applyChatMarks(key.split('\n'), resolved); if (mounted.current) setFailed({ key, error: false }); }
    catch { if (mounted.current) setFailed({ key, error: true }); }
    finally {
      const current = flight.current === mine;
      if (current) flight.current = null;
      if (current && mine.again && mounted.current) void latest.current();
    }
  }, [call, key]);
  latest.current = read;
  const refresh = useCallback(() => read(), [read]);
  useEffect(() => { void refresh(); if (!key) return; return retainChatMarkReader(latest); }, [refresh, key]);
  const knownProjects=useEventProjects(ids);
  useStateEvents(() => void refresh(), projectId??knownProjects);
  return { marks: memory.marks, ready: !key || key.split('\n').every(id => memory.seen.has(id)), error: failed.key === key && failed.error, refresh };
}
export function useShellNavigation() {
  const nav=useBbNavigate();
  const open=shellDialog.useOpen();
  return { route:(subPath:string,options?:{replace?:boolean})=>{
    const title=overlayTitle(subPath);
    if(title) shellDialog.open(title,subPath);
    else if(open && subPath==='')shellDialog.close();
    else{shellDialog.close();nav.toPluginPanel(PROJECTS_PANEL,{subPath,...options});}
  }, newChat:()=>nav.toCompose() };
}
/** Opens only a current coordinator or an ordinary native conversation after the draft guard. */
export function useNativeChatOpen() {
  const nav=useBbNavigate(); const panel=experimental_useAppPanel(); const sidebar=experimental_useSidebarThreads(); const {threads}=sidebar; const sidebarRef=useRef(sidebar); sidebarRef.current=sidebar; const call=useShellRpc(); const rpc=useRpc(); const mounted=useMounted();
  const warmReads=useMemo(()=>createNavigationWarmReads(),[]);
  const projectKey=(id:string,coordinator:string)=>`project:${id}:${coordinator}`;
  const warmProject=(projectId:string,coordinatorId:string)=>{
    if (!/^proj_[a-zA-Z0-9]+$/.test(projectId) || !/^thr_[a-zA-Z0-9]+$/.test(coordinatorId)) return;
    warmReads.warm(projectKey(projectId,coordinatorId),()=>call('project',{projectId}));
  };
  const project=(projectId:string, coordinatorId:string, split=false, onError?:()=>void, onNavigate?:()=>void, options?:{replaceLegacy:boolean})=>guardNavigation(()=>{
    const intent=currentNavigationIntent(); const location=window.location.href;
    if (!/^proj_[a-zA-Z0-9]+$/.test(projectId) || !/^thr_[a-zA-Z0-9]+$/.test(coordinatorId)) { onError?.(); return; }
    void readNavigationProject(id=>warmReads.read(projectKey(id,coordinatorId),()=>call('project',{projectId:id})),projectId).then(current=>{
      if (!mounted.current || intent!==currentNavigationIntent() || location!==window.location.href) return;
      if (current.id!==projectId || !current.enabled || current.transition || current.coordinatorStatus!=='ready' || current.coordinatorId!==coordinatorId) { onError?.(); return; }
      if (options?.replaceLegacy) nav.toPluginPanel(PROJECTS_PANEL,{subPath:'',replace:true});
      nav.toThread(coordinatorId,{split});
      onNavigate?.();
    }).catch(()=>{if(mounted.current && intent===currentNavigationIntent() && location===window.location.href)onError?.();});
  });
  const plain=(threadId:string,split=false,onNavigate?:()=>void,onError?:()=>void,allowed:()=>boolean=()=>true)=>guardNavigation(()=>{
    // Recheck at execution: the draft dialog can outlive the source Board/pane.
    if (!mounted.current || !allowed() || !/^thr_[a-zA-Z0-9]+$/.test(threadId)) {onError?.();return;}
    try { nav.toThread(threadId,{split}); onNavigate?.(); }
    catch {onError?.();}
  });
  const legacyRoot=(projectId:string,threadId:string,onError?:()=>void)=>guardNavigation(()=>{
    const intent=currentNavigationIntent(), location=window.location.href;
    const current=()=>mounted.current && intent===currentNavigationIntent() && location===window.location.href;
    if (!/^proj_[a-zA-Z0-9]+$/.test(projectId) || !/^thr_[a-zA-Z0-9]+$/.test(threadId)) {onError?.();return;}
    void readNavigationProject(id=>call('project',{projectId:id}),projectId).then(project=>{
      if (!current()) return;
      const source=sidebarRef.current;
      if (project.id!==projectId || !project.enabled || project.transition || project.coordinatorStatus==='unavailable' || project.coordinatorId===threadId || source.status!=='ready' || !source.threads.some(t=>t.id===threadId && t.projectId===projectId && !t.parentThreadId && !t.isHidden)) {onError?.();return;}
      nav.toPluginPanel(PROJECTS_PANEL,{subPath:'',replace:true});
      nav.toThread(threadId,{split:false});
    }).catch(()=>{if(current())onError?.();});
  });
  const task=(projectId:string,coordinatorId:string,threadId:string,split=false,onError?:()=>void,onNavigate?:()=>void,target?:{mode:"panel";turn?:number;title?:string;isCurrent?:()=>boolean})=>guardNavigation(()=>{
    const intent=currentNavigationIntent(), location=window.location.href;
    const current=()=>mounted.current && intent===currentNavigationIntent() && location===window.location.href && (target?.isCurrent?.() ?? true);
    if ((projectId && !/^proj_[a-zA-Z0-9]+$/.test(projectId)) || !/^thr_[a-zA-Z0-9]+$/.test(coordinatorId) || !/^thr_[a-zA-Z0-9]+$/.test(threadId)) {queueMicrotask(()=>{if(current())onError?.();});return;}
    void (async()=>{
      const {project,projectId:resolvedProjectId,member}=await readNavigationTask({
        project:id=>call('project',{projectId:id}),
        projectId:async()=>(await callRpc(rpc,'state',{threadId:coordinatorId}))?.projectId || '',
        member:()=>callRpc(rpc,'cardTarget',{threadId:coordinatorId,targetId:threadId}),
      },projectId);
      if (!current()) return;
      if(project.id!==resolvedProjectId || !project.enabled || project.transition || project.coordinatorStatus!=='ready' || project.coordinatorId!==coordinatorId || member!=='ready') {onError?.();return;}
      if(target?.mode==='panel') {
        const params:Record<string,string|number>=target.turn === undefined ? {threadId} : {threadId,turn:target.turn};
        if (!panel.openTab({tab:{id:CHILD_TAB_ID,context:{kind:'thread'},availability:'action'},params,title:target.title ?? threads.find(thread => thread.id === threadId)?.displayTitle ?? threadId})) onError?.();
      } else {nav.toThread(threadId,{split});onNavigate?.();}
    })().catch(()=>{if(current())onError?.();});
  });
  return {project,plain,legacyRoot,task,warmProject};
}
/** Pending shells are harmless; chat is mounted only after this fresh access read. */
export function useChildAccess(coordinatorId:string, threadId:string) {
  const rpc=useRpc(); const rpcRef=useRef(rpc); rpcRef.current=rpc;
  const [value,setValue]=useState<{key:string;status:string}>({key:'',status:'loading'});
  const key=JSON.stringify([coordinatorId,threadId]); const generation=useRef(0);
  const refresh=useCallback(async()=>{
    const mine=++generation.current; setValue(previous=>previous.key===key?previous:{key,status:'loading'});
    try { const status=await callRpc(rpcRef.current,'childAccess',{threadId:coordinatorId,targetId:threadId}); if(mine===generation.current)setValue({key,status}); }
    catch { if(mine===generation.current)setValue({key,status:'error'}); }
  },[key,coordinatorId,threadId]);
  useEffect(()=>{void refresh();return ()=>{generation.current++;};},[refresh]);
  useStateEvents(()=>void refresh(),useEventProjects([coordinatorId]));
  return {status:value.key===key?value.status:'loading',refresh};
}
export function useBackToThreads() {
  const panel=experimental_useAppPanel();
  return ()=>guardNavigation(()=>{panel.openTab({tab:{id:OVERVIEW_TAB_ID,context:{kind:'thread'},availability:'fixed'}});});
}
export function useRootChats(projectId:string) {
  const result=experimental_useSidebarThreads();
  return { status:result.status, threads:result.threads.filter(t=>t.projectId===projectId&&!t.parentThreadId&&!t.isHidden).map(toProjectThread) };
}
function createNativeMembership(sdk:ReturnType<typeof useSdk>) {
  const owner=createMembershipRead<PluginSidebarThread>(async threadIds=>(await sdk.threads.list({
    threadIds,limit:threadIds.length,includeHidden:true,
  })).map(row=>({id:row.id,projectId:row.projectId,parentThreadId:row.parentThreadId,archivedAt:row.archivedAt,isHidden:row.visibility==='hidden'})));
  let attached=0,started=false,stop:(()=>void)[]=[];
  return {...owner,subscribe(notify:()=>void,projectId?:string){
    const off=owner.subscribe(notify,projectId);
    if(++attached===1){
      stop=[
        sdk.subscribe({event:'project:changed',callback:event=>{
          if(event.changes.includes('threads-changed')||event.changes.includes('project-deleted'))owner.projectChanged(event.id);
        }}),
        sdk.subscribe({event:'thread:changed',callback:event=>{
          if(event.id)owner.threadChanged(event.id,event.metadata?.projectId,event.changes.some(kind=>
            kind==='thread-deleted'||kind==='archived-changed'||kind==='parent-changed'));
        }}),
        sdk.subscribe({event:'realtime:connection',callback:event=>{if(event.reconnected)owner.projectChanged();}}),
      ];
      // While no surface was subscribed, cached inventory could have missed a move.
      if(started)owner.projectChanged();
      started=true;
    }
    return ()=>{off();if(--attached===0){for(const dispose of stop)dispose();stop=[];}};
  }};
}
const nativeMemberships=new WeakMap<ReturnType<typeof useSdk>,ReturnType<typeof createNativeMembership>>();
const noMembershipChange=()=>0;
function nativeMembership(sdk:ReturnType<typeof useSdk>) {
  if(!sdk?.threads?.list||!sdk.subscribe)return undefined;
  let owner=nativeMemberships.get(sdk);
  if(!owner){owner=createNativeMembership(sdk);nativeMemberships.set(sdk,owner);}
  return owner;
}
export function useListThreads(includeArchived=false,projectId?:string) {
  const result=experimental_useSidebarThreads(includeArchived?{experimental_lifecycles:['active','archived']}:undefined);
  const owner=nativeMembership(useSdk());
  const subscribe=useCallback((notify:()=>void)=>owner?.subscribe(notify,projectId)??(()=>{}),[owner,projectId]);
  useSyncExternalStore(subscribe,owner?.snapshot??noMembershipChange);
  useLayoutEffect(()=>{if(result.status==='ready')owner?.sync(result.threads);},[owner,result.status,result.threads]);
  const confirmed=useRef<typeof result.threads|undefined>(undefined);
  if(result.status==='ready')confirmed.current=result.threads;
  const nativeRows=confirmed.current??[];
  const rows=owner ? owner.rows(includeArchived?nativeRows.filter(row=>row.isArchived):[],includeArchived) : nativeRows;
  const proof=owner?.status(projectId);
  const status=result.status==='ready' && proof ? proof : result.status;
  const updating=status==='loading' && confirmed.current!==undefined;
  const cause=(result as typeof result & {error?:unknown}).error;
  const refresh=useCallback(()=>{owner?.retry(projectId);},[owner,projectId]);
  return {personalProjectIds:result.projects.filter(project=>project.isPersonal).map(project=>project.id),status,updating,authoritative:!!owner,canUnarchive:(id:string,projectId:string)=>status==='ready' && !!owner?.canUnarchive(id,projectId),refresh:proof==='error'?refresh:undefined,
    error:proof==='error'?'Could not verify where the chats belong.':cause instanceof Error?cause.message:cause==null?undefined:String(cause),
    rows:rows.map(item=>({projectId:item.projectId,hidden:item.isHidden,archived:item.isArchived,unread:item.isUnread,pinned:!!item.pinnedAt,thread:toProjectThread(item)})),archived:result.experimental_archived};
}
export function useListRowAffordances(threadId:string) {
  const draft=useSidebarThreadDraft(threadId);
  const split=experimental_useSidebarThreadSplit(threadId);
  return {hasDraft:draft.hasUnsubmittedDraft,inSplit:!!split.layout?.panes.some(pane=>pane.isMe),splitProps:split.splitProps};
}
type KnownProject = Pick<ShellProject,'id'|'coordinatorId'|'coordinatorStatus'>;
/** Carry classification only while both the host row id and its project stay the same. */
function retainSidebarClassifications(previous:{key:string;marks:Record<string,boolean>},key:string):Record<string,boolean> {
  const before=new Map<string,string|null>(JSON.parse(previous.key||'[]'));
  return Object.fromEntries((JSON.parse(key) as [string,string|null][]).filter(([id,projectId])=>
    id in previous.marks && before.has(id) && before.get(id)===projectId).map(([id])=>[id,previous.marks[id]!]));
}
/** Root Chats split into plain chats and coordinators. Projects the roster already lists classify synchronously; only an unlisted project (just created, or unavailable) is asked for once. */
export function useSidebarChats(known?: readonly KnownProject[], enabled=true) {
  const source=useListThreads(); const rpc=useRpc(); const rpcRef=useRef(rpc); rpcRef.current=rpc;
  const roots=source.rows.filter(r=>!r.hidden&&!r.archived&&r.thread.parentId===null);
  const key=JSON.stringify(roots.map(r=>[r.thread.id,r.projectId]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
  const personalKey=JSON.stringify(source.personalProjectIds);
  const knownKey=JSON.stringify((known??[]).map(p=>[p.id,p.coordinatorId,p.coordinatorStatus]));
  const local=useMemo(()=>{
    const byId=new Map((JSON.parse(knownKey) as [string,string|null,KnownProject['coordinatorStatus']][]).map(([id,coordinatorId,status])=>[id,{coordinatorId,status}]));
    const personalIds=new Set<string>(JSON.parse(personalKey));
    const marks:Record<string,boolean>={};
    for(const [id,projectId] of JSON.parse(key) as [string,string|null][]) {
      if(!projectId||personalIds.has(projectId)) { marks[id]=false; continue; }
      const project=byId.get(projectId);
      if(project && project.status!=='unavailable') marks[id]=id===project.coordinatorId;
    }
    return marks;
  },[key,knownKey,personalKey]);
  const [result,setResult]=useState<{key:string;marks:Record<string,boolean>;error:boolean}>(()=>({...sidebarClassificationSnapshot,error:false}));
  const [revision,setRevision]=useState(0);
  useEffect(()=>{if(enabled&&source.status==='ready')sidebarClassificationSnapshot={key,marks:{...retainSidebarClassifications(result,key),...local}};},[enabled,source.status,key,result,local]);
  useEffect(()=>{
    let active=true; const rows=JSON.parse(key) as [string,string|null][];
    if(!enabled){setResult({key,marks:{},error:false});return ()=>{active=false;};}
    const missing=[...new Set(rows.filter(([id])=>!(id in local)).map(([,projectId])=>projectId).filter((id):id is string=>!!id))];
    if(!missing.length){setResult(previous=>previous.key===key&&!previous.error&&!Object.keys(previous.marks).length?previous:{key,marks:{},error:false});return ()=>{active=false;};}
    setResult(previous=>({key,marks:retainSidebarClassifications(previous,key),error:false}));
    void (async()=>{
      const marks:Record<string,boolean>={};
      await Promise.all(missing.map(async projectId=>{
        try {
          const project=await callRpc(rpcRef.current,'project',{projectId});
          if(project.coordinatorStatus==='unavailable') return;
          for(const [id,pid] of rows) if(pid===projectId) marks[id]=id===project.coordinatorId;
        } catch {/* Unknown project remains withheld. */}
      }));
      if(active)setResult(previous=>({key,marks:{...retainSidebarClassifications(previous,key),...marks},error:rows.some(([id])=>!(id in local)&&!(id in marks))}));
    })();
    return ()=>{active=false;};
  },[key,local,revision,enabled]);
  useStateEvents(()=>setRevision(n=>n+1));
  const settled=result.key===key;
  const marks=enabled?{...retainSidebarClassifications(result,key),...local}:{};
  const unresolved=roots.some(r=>!(r.thread.id in marks));
  return {status:source.status,rows:roots.filter(r=>marks[r.thread.id]===false),coordinatorIds:Object.keys(marks).filter(id=>marks[id]),checking:unresolved&&!(settled&&result.error),error:unresolved&&settled&&result.error,retry:()=>setRevision(n=>n+1)};
}
export function useShellHost() {
  const sdk=useSdk();
  return {
    hosts:async()=> (await sdk.hosts.list()).map(h=>({id:h.id,name:h.name})),
    pick:async(hostId:string)=> (await sdk.hosts.pickFolder({hostId,clientHostId:hostId})).path,
    rename:async(projectId:string,name:string)=>{await sdk.projects.update({projectId,name});},
  };
}
export function ProjectIcon({name,color}:{name:string;color:string}) {
  return createElement('span',{style:{color:projectAccentColor(color)},className:'wp-accent-chip shrink-0'},createElement(ShellIcon,{name}));
}
const shellIcons:Record<string,LucideIcon>={Briefcase, Calendar, Camera, ChartBar, CircleDollarSign, Cloud, Database, FileText, Flag, Globe, GraduationCap, Heart, Home, Laptop, Leaf, Map:MapIcon, Microscope, Music, Package, PenTool, Rocket, Search, Server, Shield, ShoppingBag, Sparkles, Star, Target, Terminal, Users, Wrench,Folder,Layers,BookOpen,FlaskConical,Code,Compass,Lightbulb,Box,Pin,PinOff,List,Plus,Ellipsis,Pencil,Settings,Palette,ArrowUp,ArrowDown,Archive,ExternalLink,Bell,Check,Undo2};
export function ShellIcon({name}:{name:string}) { return createElement(shellIcons[name]??Folder,{size:16,strokeWidth:1.75,'aria-hidden':true}); }
// Overlay routes open in the plugin's own dialog, mounted once as an app overlay (L9).
export function registerOverlayShell(app: PluginAppBuilder, Body:ComponentType<ShellDialogBodyProps>) {
  app.slots.experimental_appOverlay({id:'shell-dialog',component:()=>createElement(ShellDialogHost,{Body})});
}

export function registerShell(app: PluginAppBuilder, components: {Page:ComponentType<{subPath:string}>;List:ComponentType<{activeThreadId:string|null;activeProjectId:string|null;onNavigate:()=>void}>;Header:ComponentType<{subPath:string}>;Modal?:ComponentType<ShellDialogBodyProps>}) {
  if(components.Modal)registerOverlayShell(app,components.Modal);
  app.contentScripts.register({id:'tab-favicon',mount:mountTabFavicon});
  app.slots.experimental_appOverlay({id:'sidebar-feed',component:SidebarThreadsFeed});
  app.slots.experimental_appOverlay({id:'tab-favicon',component:TabFavicon});
  app.slots.navPanel({id:PROJECTS_PANEL,path:PROJECTS_PANEL,title:'Projects',icon:'Layers',component:components.Page,headerContent:components.Header});
  app.slots.experimental_appOverlay({id:'appearance-editor',component:ThreadAppearanceEditorHost});
  app.slots.experimental_threadList({id:'native-projects',title:'Projects and Chats',component:props=>createElement(components.List,{activeThreadId:props.activeThreadId,activeProjectId:props.activeProjectId,onNavigate:props.onNavigate})});
}

const sidebarFeed=createSidebarFeed<PluginSidebarThread>();
const useSidebarFeedVersion=()=>useSyncExternalStore(sidebarFeed.subscribe,sidebarFeed.version);
/** The only app-wide reader of bb's active sidebar threads for per-row surfaces (README § Render cost). */
function SidebarThreadsFeed() {
  const {status,threads}=experimental_useSidebarThreads();
  useLayoutEffect(()=>sidebarFeed.publish(status,threads),[status,threads]);
  return null;
}
function actionTarget(row:PluginSidebarThread) {
  return {id:row.id,projectId:row.projectId,parentThreadId:row.parentThreadId,parentNotifications:row.parentNotifications,archivedAt:row.archivedAt,pinnedAt:row.pinnedAt,sectionId:row.sectionId,isUnread:row.isUnread,status:row.status,environment:row.environment?.id?{id:row.environment.id,path:null}:null};
}
/** bb's own thread menu for one row: a "..." button plus right-click and long-press, and a hover Resolve/Reopen button that runs the same menu action. No menu while the row is not in the sidebar data. */
type ThreadRowMenuProps={threadId:string;projectId?:string;name:string;children:ReactNode;archived?:boolean;resolveLabel?:string;onOpen?:()=>void};
export function ThreadRowMenu(props:ThreadRowMenuProps) {
  // Active rows come from the app-wide feed (one host hook call for all rows); archived rows and a not yet fed app read the host hook.
  const fed=useSidebarFeedVersion()>0;
  return props.archived||!fed?createElement(HostThreadRowMenu,props):createElement(ThreadRowMenuFor,{...props,native:sidebarFeed.get(props.threadId)});
}
function HostThreadRowMenu(props:ThreadRowMenuProps) {
  const native=experimental_useSidebarThreads(props.archived?{experimental_lifecycles:['active','archived']}:undefined).threads.find(t=>t.id===props.threadId);
  return createElement(ThreadRowMenuFor,{...props,native});
}
function ThreadRowMenuFor({threadId,projectId,name,children,resolveLabel,onOpen,native}:ThreadRowMenuProps&{native:PluginSidebarThread|undefined}) {
  const owner=nativeMembership(useSdk());
  const subscribe=useCallback((notify:()=>void)=>owner?.subscribe(notify,projectId)??(()=>{}),[owner,projectId]);
  useSyncExternalStore(subscribe,owner?.snapshot??noMembershipChange);
  const row=owner?owner.actionRow(threadId,native):native;
  return row&&(!projectId||row.projectId===projectId)?createElement(RowMenu,{row,name,children,resolveLabel,onOpen}):createElement(Fragment,null,children);
}
const RowMenu=memo(function RowMenu({row,name,children,resolveLabel,onOpen}:{row:PluginSidebarThread;name:string;children:ReactNode;resolveLabel?:string;onOpen?:()=>void}) {
  const thread=actionTarget(row);
  const focusRoot=useRef<HTMLElement|null>(null);
  const zone=useRef<HTMLDivElement|null>(null);
  const onOpenChange=(open:boolean)=>{if(open&&onOpen)focusRoot.current=zone.current?.closest<HTMLElement>('[data-testid="overview"]')??null;};
  const onCloseAutoFocus=(event:Event)=>{
    const root=focusRoot.current;if(!onOpen||!root?.isConnected)return;
    event.preventDefault();requestAnimationFrame(()=>{
      const card=Array.from(root.querySelectorAll<HTMLElement>('[data-testid="thread-card"]')).find(el=>el.dataset.threadId===row.id);
      card?.querySelector<HTMLButtonElement>('.wp-row-actions')?.focus();
    });
  };
  const inline=onOpen?[{key:'wprojects:open-task',group:experimental_THREAD_ACTION_GROUPS.open,action:{label:t('plans.openThread'),icon:'MessageSquare' as const,run:onOpen}}]:undefined;
  const trigger=(props:ComponentPropsWithRef<'button'>)=>createElement('button',{...props,type:'button',className:[props.className,'wp-row-actions'].filter(Boolean).join(' '),'aria-label':t('navigation.actionsFor',{name}),'data-pin-no-drag':''},createElement(Ellipsis,{size:16,strokeWidth:1.75,'aria-hidden':true}));
  return createElement(experimental_ThreadActionsContextMenu,{thread,inline,onOpenChange,onCloseAutoFocus,children:createElement('div',{className:'wp-row-menu-zone',ref:zone},children,createElement(RowResolve,{thread,resolveLabel}),createElement(experimental_ThreadActionsMenu,{thread,inline,onOpenChange,onCloseAutoFocus,align:'end',trigger}))});
});
/** One icon button for the row's own Resolve/Reopen menu action; absent while the action is not verified for this row. */
function RowResolve({thread,resolveLabel}:{thread:ReturnType<typeof actionTarget>;resolveLabel?:string}) {
  const entry=experimental_useThreadActions(thread,{keys:[RESOLVE_MENU_KEY]})[0];
  if(!entry)return null;
  const {detail,disabled,run}=entry.action;
  const label=resolveLabel&&entry.action.label===t('resolve.verb')?resolveLabel:entry.action.label;
  const reopen=label===t('resolve.reopen');
  const text=detail?`${label}: ${detail}`:label;
  return createElement('button',{type:'button',className:'wp-row-resolve','aria-label':text,title:text,'aria-disabled':disabled||undefined,disabled,'data-testid':'row-resolve','data-pin-no-drag':'',
    onClick:(event:MouseEvent)=>{event.stopPropagation();void run();}},
    createElement(reopen?Undo2:Check,{size:16,strokeWidth:1.75,'aria-hidden':true}));
}

export function CoordinatorNotifications({threadId}:{threadId:string}) {
  const fed=useSidebarFeedVersion()>0;
  const row=fed?sidebarFeed.get(threadId):undefined;
  return !fed?createElement(HostCoordinatorNotifications,{threadId}):row?createElement(CoordinatorNotificationChoices,{row}):null;
}
function HostCoordinatorNotifications({threadId}:{threadId:string}) {
  const row=experimental_useSidebarThreads().threads.find(t=>t.id===threadId);
  return row?createElement(CoordinatorNotificationChoices,{row}):null;
}
function CoordinatorNotificationChoices({row}:{row:PluginSidebarThread}) {
  const [error,setError]=useState(false);
  const entries=experimental_useThreadActions(actionTarget(row));
  const entry=entries.find(item=>item.key==='push-notifications/notifications'&&item.action.choices);
  if(!entry?.action.choices)return null;
  return createElement('details',null,createElement('summary',null,createElement(ShellIcon,{name:'Bell'}),entry.action.label+' ›'),...entry.action.choices.items.map(choice=>createElement('button',{key:choice.id,type:'button',disabled:choice.disabled,'aria-pressed':!!choice.selected,'data-keep-menu-open':true,onClick:()=>{setError(false);void entry.action.run(choice.id).catch(()=>setError(true));}},choice.label)),error&&createElement('p',{role:'alert'},t('navigation.notificationError')));
}

/** The child tab context is its coordinator; childAccess verifies same-project membership. */
export function useChatProjectId() { return useBbContext().projectId; }

export function ChildChat({threadId,readOnly=false}:{threadId:string;readOnly?:boolean}) {
  return createElement(ThreadChat,{threadId,variant:readOnly?'timeline':'compact',layout:'contained',permissionPolicy:'inherit'});
}
export function registerChildTab(app:PluginAppBuilder, component:ComponentType<{coordinatorId:string;params:unknown}>) {
  app.slots.experimental_tab({id:CHILD_TAB_ID,context:{kind:'thread'},availability:'action',title:'Task',icon:'MessageSquare',layout:'flush',component:({threadId,params})=>createElement(component,{coordinatorId:threadId,params})});
}
export function registerReportAction(app:PluginAppBuilder) {
  app.slots.messageAction({id:'report',title:'Open report',icon:'FileText',run:({message,panel})=>{
    const reference=reportReference(message.text);
    if (!reference) { window.alert('This message does not contain a valid project child report reference.'); return; }
    panel.openTab({tab:{id:CHILD_TAB_ID,context:{kind:'thread'},availability:'action'},params:reference,title:'Report'});
  }});
}

export function registerPromoteConfirmation(app: PluginAppBuilder, component: ComponentType<import("@get-bb/plugin-sdk/app").PluginPendingInteractionProps>) {
  app.slots.pendingInteraction({ id: "promote-profile", component });
}

function ProjectThreadAppearance({threadId,size,projectId}:{threadId:string;size?:number;projectId?:string}) {
  const project=useProjectPresentation(projectId??'');
  return createElement(ThreadAppearance,{threadId,size,color:project?.presentation.color});
}

export function useFaviconContext() { return useBbContext(); }

/** Current native membership for thread appearance; moves update the inherited preview. */
export function useAppearanceProjectId(threadId:string) {
  const context=useBbContext();
  return experimental_useSidebarThreads().threads.find(thread=>thread.id===threadId)?.projectId ?? (context.threadId===threadId?context.projectId:null);
}

/** Plan views from the server (`threadPlans`): stock `pendingTodos` and pending interactions, read on mount, on
 * state signals and on refresh while Tasks is active. No polling, no plan history (L7). */
function useThreadPlans(threadIds: readonly string[]): ThreadPlansResult {
  const reads=useTasksReadPolicy(),call=useShellRpc(),mounted=useMounted();
  const key=reads.active?threadIds.join('\n'):'';
  const [state,setState]=useState<{key:string;status:'loading'|'ready'|'error';plans:ThreadPlansResult['plans'];errors:ThreadPlansResult['errors']}>({key:'',status:'loading',plans:{},errors:{}});
  const generation=useRef(0);
  const read=useCallback(async()=>{
    if(!key)return;
    const mine=++generation.current,ids=key.split('\n');
    setState(old=>old.key===key && old.status==='loading' ? old : {...old,key,status:'loading'});
    try{
      const parts=await Promise.all(Array.from({length:Math.ceil(ids.length/200)},(_,i)=>call('threadPlans',{threadIds:ids.slice(i*200,i*200+200)})));
      if(mounted.current&&mine===generation.current)setState({key,status:'ready',plans:Object.assign({},...parts.map(p=>p.plans)),errors:Object.assign({},...parts.map(p=>p.errors))});
    }catch{if(mounted.current&&mine===generation.current)setState(old=>({...old,key,status:'error'}));}
  },[call,key]);
  useEffect(()=>{void read();},[read]);
  useStateEvents(()=>void read());
  const refresh=useCallback(async()=>{if(reads.allow())await read();},[read,reads]);
  const ids=key?key.split('\n'):[];
  // A new id list keeps the last views for display (`displayPlans`) but is loading until its own read lands.
  return state.key===key&&key?{status:state.status,requestedThreadIds:ids,loadedThreadIds:state.status==='ready'?ids:[],plans:state.plans,errors:state.errors,refresh}
    :{status:'loading',requestedThreadIds:ids.length?ids:threadIds,loadedThreadIds:[],plans:state.plans,errors:{},refresh};
}

/** Native bb plugin settings route; BbNavigate has no cross-plugin settings target. */
export function ModelsLink({children,className}:{children:ReactNode;className?:string}) { return createElement("a",{href:"/settings/plugins/models",className},children); }
