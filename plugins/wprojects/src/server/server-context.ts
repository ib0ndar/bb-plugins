import type {StateReadCaller,StateRecoveryCause} from '../state-read-caller';
// What the server-side registration modules share: the adapter, runtime, brain, protocol and the project reads.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { createServerAdapter, serverRuntime } from "../bb-adapter-server";
import type { ProjectState, ToolContext, WProjectsRpc } from "../types";
import type { BrainStore } from "./brain";
import type { Protocol } from "./protocol";
import type { ShellService } from "./shell";
import type { SourceFiles } from "./context-files";
import type { Library } from "./library";

export type RpcHandlers = { [M in keyof WProjectsRpc]: (input: WProjectsRpc[M]["input"]) => Promise<WProjectsRpc[M]["output"]> };

export interface ProjectReads {
  projectState(projectId: string, mode?: 'explicit' | 'display', caller?: StateReadCaller, recovery?:StateRecoveryCause): Promise<ProjectState>;
  state(threadId: string, mode?: 'explicit' | 'display', caller?: StateReadCaller, recovery?:StateRecoveryCause): Promise<ProjectState | null>;
  context(threadId: string): Promise<ToolContext>;
  /** Kept display state: background builds of these projects shortly after activation. */
  prewarm?(projectIds: () => readonly string[]): void;
  /** Stops background builds (dispose). */
  close?(): void;
}

export interface ServerCtx extends ProjectReads {
  attentionHost?: import("./attention/host").SdkAttentionHost;
  bb: BbPluginApi;
  adapter: ReturnType<typeof createServerAdapter>;
  runtime: ReturnType<typeof serverRuntime>;
  brain: BrainStore;
  protocol: Protocol;
  shell: ShellService;
  sourceFiles: SourceFiles;
  library: Library;
}
