// @vitest-environment jsdom
// The app entry registers what the spec lists, and bb's own registration rules accept it.
import { describe, expect, it } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { OVERVIEW_TAB_ID, THREAD_DIRECTIVE } from "../types";

describe("app registration", () => {
  it("registers the fixed Overview tab, the per-thread tab, the card directive and the header chip", async () => {
    const app = await loadPluginApp(() => import("./index"));
    const tabs = app.tabs.map((tab) => ({ id: tab.id, availability: tab.availability, kind: tab.context.kind, title: tab.title }));
    expect(app.navPanels.map(p=>p.id)).toEqual(['projects']);
    expect(app.threadLists.map(p=>p.id)).toEqual(['native-projects']);
    expect(app.appOverlays.map(p=>p.id)).toContain('appearance-editor');
    expect(app.navPanels[0]?.experimental_sidebar).toBeUndefined();
    expect(tabs).toEqual([
      { id: "child", availability: "action", kind: "thread", title: "Task" },
      { id: OVERVIEW_TAB_ID, availability: "fixed", kind: "thread", title: "Task Board" },
      { id: "thread", availability: "action", kind: "thread", title: "Task Board" },
    ]);
    expect(app.tabs.filter(tab => tab.title === "Task Board").map(tab => tab.icon)).toEqual(["wprojects/threads-list", "wprojects/threads-list"]);
    expect(app.icons.map(icon => icon.name)).toContain("wprojects/threads-list");
    expect(app.messageDirectives.map((d) => d.id)).toEqual([THREAD_DIRECTIVE]);
    expect(app.messageActions.map((a) => [a.id,a.title])).toEqual([["report","Open report"]]);
    expect(app.threadActions.map((a) => [a.id,a.placement])).toEqual([["needs-you","header"],["needs-you-chat","menu"],["appearance","menu"]]);
  });
});
