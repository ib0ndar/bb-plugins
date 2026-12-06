// What the app components know about bb: the frozen `AppAdapter` contract (src/types.ts) plus the few
// helpers P1 needs on top of it. Components read the adapter from context, so tests pass a fake one;
// the default is the real adapter (src/bb-adapter-app.ts).
import { createContext, useContext } from "react";
import type { ComponentType, ComponentPropsWithoutRef } from "react";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import type { AppAdapter, ResolvedMarks, ThreadCardProps } from "../types";
import { appAdapter } from "../bb-adapter-app";

export type ResolvedMarksExt = ResolvedMarks & {
  /** Reads the marks again now (the "Try again" of the marks banner). */
  verified?: Readonly<Record<string,boolean>>;
  unavailable?: readonly string[];
  /** Individual refusals returned by a successful taskGates response. */
  boardStatus?: ResolvedMarks["status"];
  rowErrors?: readonly string[];
  families?: import("./marks-store").GateFamilies;
  pending?: readonly string[];
  notices?: Readonly<Record<string, string>>;
  refresh(): Promise<void>;
};

export interface ThreadTabParams {
  threadId?: string;
}
export interface ThreadTabDef {
  id: string;
  title: string;
  icon: string;
  /** `params` is null when the launcher was used without a thread. */
  component: ComponentType<{ threadId: string; params: ThreadTabParams | null }>;
  useVisible(props: { threadId: string }): boolean;
}

/** The card also gets the coordinator thread whose message holds it (the directive's `message.threadId`). */
export type ThreadCardComponentProps = ThreadCardProps & { coordinatorId?: string };

export interface AppAdapterExt extends AppAdapter {
  useBoardMembers?(projectId:string|undefined): {threads:readonly import('../types').ProjectThread[];status:'loading'|'error'|'ready';updating?:boolean;refresh?():void};
  useJudgedEndings?(threads:readonly import('../types').ProjectThread[]): {data:Readonly<Record<string,import('../thread-turn').JudgedEnding>>;status:'loading'|'error'|'ready';refresh?():Promise<void>};
  /** Automatic-continuation countdowns of the listed threads, with Continue now / Stop while the engine answers. */
  useContinuations?(threadIds:readonly string[],revision:string):import('./continuations').ContinuationsResult;
  useBoardArchive?(coordinatorId:string):Pick<ReturnType<import('./resolved-pages').ResolvedPages['get']>,'rows'|'more'|'busy'|'error'>&Partial<Pick<ReturnType<import('./resolved-pages').ResolvedPages['get']>,'target'|'category'>>&{morePage(target?:number):void|boolean|Promise<boolean>;reload():void};
  useCardState(coordinatorId:string,thread:import("../types").ProjectThread|undefined,marks:ResolvedMarksExt,threads:readonly import("../types").ProjectThread[]): import("./card-state").CardStateResult;
  /** Native route state, never the last requested target. */
  useCurrentThreadId?(): string | null;
  /** Focus the existing native overlay; false retains guarded Open recovery. */
  useThreadPlans?(threadIds: readonly string[]): import('./thread-plans').ThreadPlansResult;
  useViewSettings?(): import("./views").ViewSettings;
  useCardTarget(coordinatorId: string, targetId: string): { status: "loading" | "error" | "ready" | "missing" | "foreign" | "malformed"; refresh(): Promise<void> };
  /** bb owns normal URL activation; href remains available to the browser. */
  UrlLink: ComponentType<ComponentPropsWithoutRef<"a"> & { href: string }>;
  /** bb's own thread menu around one row; optional so a fake adapter may omit it. */
  ThreadAppearance?: ComponentType<{threadId:string;size?:number;projectId?:string}>;
  /** `resolveLabel` rewords the row's own Resolve action (never Reopen or Retry); the action itself is unchanged. */
  ThreadRowMenu?: ComponentType<{ threadId: string; projectId?:string; name: string; archived?: boolean; resolveLabel?: string; onOpen?: () => void; children: import("react").ReactNode }>;
  /** Git facts by environment id for the Task Board git icon; an id without an entry is unknown. */
  useGitFacts(environmentIds: readonly string[]): Readonly<Record<string, import("./git-state").GitFacts>>;
  useAgentActivity?(ids: readonly string[]): Readonly<Record<string, import('../server/agent-activity').AgentActivity>>;
  useThreadDetails(threadIds: readonly string[]): Readonly<Record<string, Partial<import("../types").ProjectThread>>>;
  useResolved(threadIds: readonly string[], strict?: boolean, background?: boolean): ResolvedMarksExt;
  registerThreadCard(app: PluginAppBuilder, component: ComponentType<ThreadCardComponentProps>): void;
  /** The closable per-thread tab, the first step of the open chain. */
  registerThreadTab(app: PluginAppBuilder, def: ThreadTabDef): void;
}

const AdapterContext = createContext<AppAdapterExt>(appAdapter);

export const AdapterProvider = AdapterContext.Provider;

export function useAdapter(): AppAdapterExt {
  return useContext(AdapterContext);
}
