import { ProjectsPage, ProjectsThreadList, ProjectsHeader, ProjectsModal } from "./Shell";
import { registerShell, registerChildTab, registerReportAction, registerThreadsIcon, useOverviewCoordinator, registerResolveCommand, THREADS_ICON } from "../bb-adapter-app";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { OVERVIEW_TAB_ID } from "../types";
import { THREAD_TAB_ID, appAdapter } from "../bb-adapter-app";
import { ThreadCard } from "./ThreadCard";
import { PaneTab, ThreadTab } from "./tabs";
import { t } from "./strings";
import { registerPromoteConfirmation } from "../bb-adapter-app";
import { PromoteConfirmation } from "./PromoteConfirmation";
import { ChildTab } from "./ChildTab";


/** Registers the Threads tab, the per-thread tab, the thread card and thread header actions, all through `appAdapter`. */
export function registerApp(app: PluginAppBuilder): void {
  registerPromoteConfirmation(app, PromoteConfirmation);
  registerThreadsIcon(app);
  registerChildTab(app, ChildTab);
  registerReportAction(app);
  registerResolveCommand(app);
  registerShell(app, { Page: ProjectsPage, List: ProjectsThreadList, Header: ProjectsHeader, Modal: ProjectsModal });
  const useVisible = ({ threadId }: { threadId: string }) => appAdapter.useIsCoordinatorThread(threadId);
  appAdapter.registerPaneTab(app, { id: OVERVIEW_TAB_ID, title: t("tab.title"), icon: THREADS_ICON, component: PaneTab, useVisible: ({threadId})=>!!useOverviewCoordinator(threadId) });
  appAdapter.registerThreadTab(app, { id: THREAD_TAB_ID, title: t("tab.title"), icon: THREADS_ICON, component: ThreadTab, useVisible });
  appAdapter.registerThreadCard(app, ThreadCard);
  appAdapter.registerThreadAction(app, { id: "needs-you", title: t("tab.title") });
}
