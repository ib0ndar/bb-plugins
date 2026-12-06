// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProjectState } from "../types";
import { Overview } from "./Overview";
import { makeAdapter, makeState, makeThread, makeWorld, withAdapter } from "./test-utils";
import { uiStore } from "./store";
afterEach(() => { cleanup(); uiStore.reset(); });
function setup(state: ProjectState = makeState(), threads = [makeThread({status:"active"})]) {
  const world = makeWorld({ state, threads }); const { adapter } = makeAdapter(world);
  const content = () => withAdapter(adapter, <Overview coordinatorId="coord" />);
  const view = render(content()); return { world, redraw: () => view.rerender(content()) };
}
vi.mock('./navigation-guard', () => ({ useGuardedNavigation: () => ({ route: vi.fn() }) }));

describe("Job 2 Overview states", () => {
  it("disabled marked coordinator has only its enable banner, no list/controls, even with a selected child", () => {
    const thread = makeThread({status:"active", id: "child" });
    setup({ enabled: false, projectId: "proj", next: "bb wprojects enable proj" }, [thread]);
    expect(screen.getByTestId("banner-disabled").textContent).toBe("WProjects is off for this projectTasks can’t start here until WProjects is turned on for this project.");
    expect(screen.queryByTestId("row")).toBeNull(); expect(screen.queryByTestId("embedded")).toBeNull();
    expect(screen.queryByTestId("banner-paused")).toBeNull(); expect(screen.queryByTestId("banner-profiles")).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0); expect(screen.queryByTestId("overview-counts")).toBeNull();
  });
  it("enable readback restores the list and controls for the configured coordinator", () => {
    const { world, redraw } = setup({ enabled: false, projectId: "proj", next: "bb wprojects enable proj" });
    world.state = makeState({ enabled: true }); redraw();
    expect(screen.queryByTestId("banner-disabled")).toBeNull(); expect(screen.getByTestId("row")).toBeTruthy(); expect(screen.queryByRole("button", { name: "Pause task creation" })).toBeNull();
  });
  it("no children explains the next action, distinct from all resolved", () => {
    setup(makeState(), []); expect(screen.getByTestId("overview-empty").textContent).toContain("No tasks yet");
    expect(screen.queryByTestId("overview-resolved")).toBeNull();
  });
  it("all resolved keeps history accessible without obsolete mode guidance", () => {
    const { world, redraw } = setup(makeState(),[makeThread({status:"idle"})]); world.marks = { [world.threads[0]!.id]: true }; redraw();
    expect(screen.queryByTestId("overview-resolved")).toBeNull();
    expect(screen.queryByTestId("overview-empty")).toBeNull();
    const history=screen.getByRole("button",{name:/Resolved/});expect(history.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(history);
    expect(screen.getByTestId("row")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
  it("implicit profile explains setup is required while preserving existing children", () => {
    const { world, redraw } = setup(makeState({ implicitProfile: true }));
    expect(screen.getByRole("button", { name: "Set up profiles" })).toBeTruthy();
    expect(screen.getByTestId("banner-implicit").textContent).toBe("Profile setup requiredChoose a profile preset before starting tasks.Set up profiles"); expect(screen.getByTestId("row")).toBeTruthy();
    world.state = makeState({ implicitProfile: false }); redraw(); expect(screen.queryByRole("button", { name: "Set up profiles" })).toBeNull();
  });
  it.each([
    { counter: "running children", used: 6, cap: 6, path: "caps.maxChildren", text: "6 of 6 tasks are running. New ones start when one finishes." },
    { counter: "running codex", used: 2, cap: 2, path: "limits.perProvider.codex", text: "2 of 2 codex tasks are running. New ones start when one finishes." },
    { counter: "spawns", used: 20, cap: 20, path: "caps.maxSpawns", text: "20 of 20 spawns used." },
  ])("cap notice names the limit in plain words without blocking the list: $counter", cap => {
    const { world, redraw } = setup(makeState({ reachedCaps: [cap] }));
    expect(screen.getByTestId("banner-caps").textContent).toBe("Project limit reached" + cap.text);
    expect(screen.getByTestId("banner-caps").textContent).not.toContain(cap.path);
    expect(screen.queryByTestId("banner-limit")).toBeNull(); expect(screen.getByTestId("row")).toBeTruthy();
    world.state = makeState({ reachedCaps: [] }); redraw(); expect(screen.queryByTestId("banner-caps")).toBeNull();
  });
  it("shows the spawn rate window reset", () => {
    setup(makeState({ rateWindows: { spawn: { used: 30, cap: 30, nextAt: 1000 } } }));
    expect(screen.getByTestId("banner-rate").textContent).toContain("Task start limit reached. 30 of 30 started recently.");
  });
  it.each(["Coordinator label reconciliation unavailable","project.json: rhythm.timezone: Unknown IANA timezone; rhythm is off"])("keeps a nonblocking notice in the footnote in plain words: %s", notice => {
    setup(makeState({configurationNotices:[notice]}));
    expect(screen.queryByTestId("banner-config")).toBeNull();
    const foot=screen.getByTestId("banner-notices");
    expect(foot.closest("footer")?.compareDocumentPosition(screen.getByTestId("row"))).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    expect(foot.textContent).toBe("Some project settings need a look. Ask Project chat to check them.");
  });
  it("pause, partly invalid catalog and unreadable catalog are nonblocking and clear after repair", () => {
    const { world, redraw } = setup(makeState({ paused: true, profilesExcluded: 1, configurationErrors: ["profiles.json: profiles[0].model: Invalid input"] }));
    expect(screen.getByTestId("banner-paused")).toBeTruthy(); expect(screen.getAllByRole("button", { name: "Resume task creation" })).toHaveLength(1);
    expect(screen.getByTestId("banner-profiles").textContent).toBe("1 task profile can’t be used right nowOpen profiles");
    expect(screen.getByTestId("banner-config").textContent).toBe("Configuration needs attentionSome task profiles can’t be used, so tasks may not start.Open profiles"); expect(screen.getByTestId("row")).toBeTruthy();
    world.state = makeState({ configurationErrors: ["profiles.json: $: Invalid JSON"], profilesExcluded: 1 }); redraw();
    expect(screen.getByTestId("banner-config").textContent).not.toContain("profiles.json"); expect(screen.getByTestId("row")).toBeTruthy();
    world.state = makeState(); redraw(); expect(screen.queryByTestId("banner-config")).toBeNull(); expect(screen.queryByTestId("banner-profiles")).toBeNull();
  });
});
