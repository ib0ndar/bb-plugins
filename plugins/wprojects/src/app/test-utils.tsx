import {cardView} from "./direction-panel";
// Test helpers for the app components: a fake adapter whose hook results are plain mutable data,
// and thread fixtures. Not a test file (no `.test.`), not bundled (nothing imports it from src/app).
import type { ReactNode } from "react";
import { vi } from "vitest";
import { uiStore } from "./store";
import { AdapterProvider } from "./adapter";
import type { AppAdapterExt, ResolvedMarksExt } from "./adapter";
import type { GitFacts } from "./git-state";
import { FINISHED_NOT_CLOSED_REASON, type OpenThreadOptions, type OpenOutcome, type EnabledProjectState, type ProjectState, type ProjectThread, type RemoteStatus, type TaskStatusView } from "../types";

/** Fixture default for a managed row, independent of the server read model (`Router.taskView`): an idle thread with no result reads "finished, not closed". */
const fixtureTaskStatus = (input: {resolved:boolean;status:string;pending:boolean}): TaskStatusView => {
  const result = (taskStatus:TaskStatusView['taskStatus'],nextActor:string|null,taskReason?:string):TaskStatusView => ({taskStatus,nextActor,...(taskReason ? {taskReason} : {})});
  if (input.resolved) return result('done',null);
  if (input.pending) return result('needs-you','owner');
  if (['active','starting','stopping'].includes(input.status)) return result('working','agent');
  if (input.status === 'pending') return result('queued','agent');
  if (input.status === 'error') return result('error','coordinator','Error');
  return result('needs-attention','coordinator',FINISHED_NOT_CLOSED_REASON);
};

let counter = 0;

export function makeThread(overrides: Partial<ProjectThread> = {}): ProjectThread {
  counter += 1;
  return {
    id: `thr_${counter}`,
    title: `Thread ${counter}`,
    parentId: "coord",
    status: "idle",
    hasPendingInteraction: false,
    isUnread: false,
    backgroundCommands: 0,
    indicator: "none",
    indicatorLabel: null,
    providerId: "claude-code",
    updatedAt: 1_000_000 + counter,
    createdAt: 1_000_000 + counter,
    ...overrides,
  };
}

export function makeState(overrides: Partial<EnabledProjectState> = {}): EnabledProjectState {
  return { enabled: true, next: null, projectId: "proj", coordinatorThreadId: "coord", paused: false, spawnsUsed: 0, brainPath: "/brain", claudeAcceptEditsInPlay: false, ...overrides };
}

/** Mutable data the fake adapter's hooks return. Change it, then re-render. */
export interface FakeWorld {
  threadsStatus: RemoteStatus;
  threads: ProjectThread[];
  marksStatus: RemoteStatus;
  marks: Record<string, boolean>;
  stateStatus: RemoteStatus;
  stateError?: string;
  state: ProjectState | null;
  isCoordinator: boolean;
  openOutcome: OpenOutcome;
  /** Git facts by environment id; by default only MERGED_ENV is known, with a clean branch whose change reached its base. */
  git: Record<string, GitFacts>;
}

/** An environment whose branch is known to be fully merged: a finished row in it qualifies for Close merged. */
export const MERGED_ENV = "env-merged";

export function makeWorld(overrides: Partial<FakeWorld> = {}): FakeWorld {
  return {
    threadsStatus: "ready",
    threads: [],
    marksStatus: "ready",
    marks: {},
    stateStatus: "ready",
    state: makeState(),
    isCoordinator: true,
    openOutcome: { opened: true, via: "tab" },
    git: { [MERGED_ENV]: { known: true, branch: { uncommitted: false, files: 0, ahead: 0, unmerged: false } } },
    ...overrides,
  };
}

export function makeAdapter(world: FakeWorld) {
  const calls = {
    setResolved: vi.fn(async (_id: string, _resolved: boolean) => undefined),
    refreshMarks: vi.fn(async () => undefined),
    refreshState: vi.fn(async () => undefined),
    setPaused: vi.fn(async (_paused: boolean) => undefined),
    restart: vi.fn(async () => undefined),
    open: vi.fn((id: string, _options?: OpenThreadOptions) => {
      return world.openOutcome;
    }),
    focusOverview: vi.fn(() => true),
  };
  const adapter: AppAdapterExt = {
    useCardState: (coordinatorId,thread) => ({status:'ready',view:cardView(thread?.id ?? "",coordinatorId,world.threads,world.marks,Object.fromEntries(world.threads.map(t=>[t.id,{since:0,taskManaged:true}])),{},Date.now(),world.state?.enabled?world.state.directionCutover:undefined),refresh:async()=>{}}),
    UrlLink: props => <a {...props} />,
    useCardTarget: () => ({ status: "missing", refresh: async () => {} }),
    useGitFacts: () => world.git,
    registerPaneTab: () => {},
    registerThreadTab: () => {},
    registerThreadCard: () => {},
    registerThreadAction: () => {},
    useOpenThread: () => calls.open,
    useProjectThreads: () => ({ activeComplete:true, status: world.threadsStatus, threads: world.threads }),
    useThreadDetails: () => ({}),
    useResolved: (): ResolvedMarksExt => ({ status: world.marksStatus, marks: { ...Object.fromEntries(world.threads.map(t=>[t.id,false])), ...world.marks }, setResolved: calls.setResolved, refresh: calls.refreshMarks }),
    useProjectState: () => ({ status: world.stateStatus, state: world.state?.enabled && world.state.outcomes === undefined ? {...world.state,outcomes:Object.fromEntries(world.threads.map(thread=>[thread.id,{since:0,taskManaged:true,...fixtureTaskStatus({resolved:thread.archivedAt!=null || world.marks[thread.id]===true,status:thread.status,pending:thread.hasPendingInteraction})}]))} : world.state, error: world.stateError, refresh: calls.refreshState }),
    useProjectActions: () => ({ setPaused: calls.setPaused, restart: calls.restart }),
    useIsCoordinatorThread: () => world.isCoordinator,
    StatusGlyph: ({ indicator }) => <span data-testid="glyph" data-indicator={indicator} />,
  };
  return { adapter, calls };
}

export function withAdapter(adapter: AppAdapterExt, children: ReactNode) {
  return <AdapterProvider value={adapter}>{children}</AdapterProvider>;
}
