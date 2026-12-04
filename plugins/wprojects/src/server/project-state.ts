import {collectStateBoundary} from './state-boundary';
import {taskActivity} from '../task-activity';
// One read model for CLI and Overview. No mutation or counter reservation.
import { DEFAULT_SPAWNS_PER_WINDOW, nextWindowSlot } from "./rate-window";
import type { ProjectConfig, ProjectCounters, EnabledProjectState, ThreadInfo } from "../types";
import { RUNNING_CHILD_STATUSES } from "../types";
import { cliText } from "./strings";

export function coordinatorState(config: ProjectConfig, coordinator: ThreadInfo | null, lookupUnavailable = false) {
  if (!config.coordinatorThreadId) return { coordinatorStatus: "none" as const,
    message: cliText("cli.state.noCoordinator", { projectId: config.projectId }),
    next: `bb wprojects coordinator ${config.projectId} --new` };
  if (lookupUnavailable) return { coordinatorStatus: "unavailable" as const, message: "Project chat lookup unavailable. Try again.", next: null };
  if (!coordinator) return { coordinatorStatus: "missing" as const,
    message: cliText("cli.coordinator.missing", { threadId: config.coordinatorThreadId }), next: null };
  return { coordinatorStatus: "ready" as const, message: cliText("cli.state.ready"), next: cliText("cli.state.ready") };
}

export function reachedCaps(config: ProjectConfig, counters: ProjectCounters, children: ThreadInfo[], marks:Readonly<Record<string,boolean>>={}): NonNullable<EnabledProjectState["reachedCaps"]> {
  const reached: NonNullable<EnabledProjectState["reachedCaps"]> = [];
  const add = (counter: string, used: number, cap: number | undefined, path: string) => {
    if (cap !== undefined && used >= cap) reached.push({ counter, used, cap, path });
  };
  const running = children.filter(t => RUNNING_CHILD_STATUSES.includes(t.status));
  add("running children", taskSlots(config,children,marks), config.caps.maxChildren, "caps.maxChildren");
  for (const [provider, cap] of Object.entries(config.limits?.perProvider ?? {}))
    add(`running ${provider}`, running.filter(t => t.providerId === provider).length, cap, `limits.perProvider.${provider}`);
  return reached;
}

export function rateWindows(config: ProjectConfig, counters: ProjectCounters, now = Date.now()): NonNullable<EnabledProjectState["rateWindows"]> {
  const duration = config.caps.windowMs ?? 3600000;
  const window = (timestamps: number[] | undefined, cap: number) => {
    const times = (timestamps ?? []).map(t => Math.min(now, t)).filter(t => t > now - duration);
    return { used: times.length, cap, nextAt: nextWindowSlot(times, cap, duration) };
  };
  const spawn=window(counters.spawnTimes, config.caps.spawnsPerWindow ?? DEFAULT_SPAWNS_PER_WINDOW);
  if(spawn.used>=spawn.cap&&spawn.nextAt!==null)collectStateBoundary('rate-cap',config.projectId,spawn.nextAt,now);
  return {spawn};
}

export function projectLimits(config: ProjectConfig, counters: ProjectCounters, children: ThreadInfo[], marks:Readonly<Record<string,boolean>>={}): import('../types').ProjectLimits {
  const running = children.filter(t => RUNNING_CHILD_STATUSES.includes(t.status));
  return {spawns:{used:counters.spawnsUsed},
    children:{used:taskSlots(config,children,marks),...(config.caps.maxChildren===undefined?{}:{cap:config.caps.maxChildren})},
    perProvider:Object.entries(config.limits?.perProvider ?? {}).map(([provider,cap])=>({provider,cap,used:running.filter(t=>t.providerId===provider).length}))};
}

function taskSlots(config:ProjectConfig,children:ThreadInfo[],marks:Readonly<Record<string,boolean>>){
 return taskActivity(config.coordinatorThreadId??'coord',children.map(t=>({...t,parentId:t.parentThreadId})),marks).filter(t=>t.occupied).length;
}
