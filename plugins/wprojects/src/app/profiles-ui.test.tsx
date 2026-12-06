// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Overview } from "./Overview";
import { ThreadCard } from "./ThreadCard";
import { makeAdapter, makeState, makeThread, makeWorld, withAdapter } from "./test-utils";
import { uiStore } from "./store";

afterEach(() => { cleanup(); uiStore.reset(); });
vi.mock("./navigation-guard", () => ({ useGuardedNavigation: () => ({ route: vi.fn() }) }));
it("row and card label model/effort and fallback, banner is non-blocking and follows state edits", () => {
  const thread = makeThread({ status:"active", id: "child", model: "current-model", effort: "current-effort", profileId: "quick-alt", fallbackFrom: "quick" });
  const world = makeWorld({ threads: [thread], state: makeState({ profilesExcluded: 1 }) });
  const { adapter } = makeAdapter(world);
  const content = () => withAdapter(adapter, <><Overview coordinatorId="coord" /><ThreadCard attributes={{ id: "child" }} coordinatorId="coord" /></>);
  const view = render(content());
  expect(screen.getByTestId("card-meta").textContent).toBe("current-model • current-effort");
  expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
  expect(screen.getByTestId("banner-profiles").textContent).toBe("1 task profile can’t be used right nowOpen profiles");
  expect(screen.getByTestId("row")).toBeTruthy();
  world.state = makeState({ profilesExcluded: 0 }); view.rerender(content());
  expect(screen.queryByTestId("banner-profiles")).toBeNull();
});
it("M2 child with live execution labels but no profiles metadata has no row or card chip", () => {
  const thread = makeThread({ id: "legacy-m2", providerId: "codex", model: "gpt-5.6-luna", effort: "low" });
  const world = makeWorld({ threads: [thread] }); const { adapter } = makeAdapter(world);
  render(withAdapter(adapter, <><Overview coordinatorId="coord" /><ThreadCard attributes={{ id: thread.id }} coordinatorId="coord" /></>));
  expect(screen.queryByTestId("model-chip")).toBeNull(); expect(screen.queryByTestId("banner-profiles")).toBeNull();
});

it("excluded-profile footnote uses singular and plural copy and no command", () => {
  const world = makeWorld({ state: makeState({ profilesExcluded: 1 }) }); const { adapter } = makeAdapter(world);
  const content = () => withAdapter(adapter, <Overview coordinatorId="coord" />);
  const view = render(content());
  expect(screen.getByTestId("banner-profiles").textContent).toBe("1 task profile can’t be used right nowOpen profiles");
  world.state = makeState({ profilesExcluded: 2 }); view.rerender(content());
  expect(screen.getByTestId("banner-profiles").textContent).toBe("2 task profiles can’t be used right nowOpen profiles");
});

it.each(["project.json: caps.maxSpawns: Invalid input: expected number, received string", "profiles.json: profiles[0].maxConcurrent: Too small: expected number to be >=0"])("shows a plain configuration notice, never the raw file error, while keeping existing rows: %s", message => {
  const projectError = message.startsWith("project.json");
  const world = makeWorld({ threads: [makeThread({status:"active"})], stateStatus: projectError ? "error" : "ready",
    stateError: projectError ? message : undefined,
    state: projectError ? null : makeState({ configurationErrors: [message], profilesExcluded: 1 }) });
  const { adapter } = makeAdapter(world);
  const content = () => withAdapter(adapter, <Overview coordinatorId="coord" />);
  const view = render(content());
  expect(screen.getByTestId("banner-config").textContent).toContain("Configuration needs attention");
  expect(screen.getByTestId("banner-config").textContent).not.toContain(message.split(":")[0]!);
  expect(screen.getByTestId("banner-config").textContent).toContain(projectError ? "Ask Project chat to fix them." : "Some task profiles can’t be used");
  expect(screen.getByTestId("row")).toBeTruthy();
  world.stateError = undefined; world.state = makeState(); world.stateStatus = "ready";
  view.rerender(content());
  expect(screen.queryByTestId("banner-config")).toBeNull();
});


it("renders no stray count when the RPC returns an empty configuration error list", () => {
  const world = makeWorld({ state: makeState({ configurationErrors: [] }) });
  const { adapter } = makeAdapter(world);
  render(withAdapter(adapter, <Overview coordinatorId="coord" />));
  expect(screen.queryByTestId("banner-config")).toBeNull();
  expect(screen.queryByTestId("overview-counts")).toBeNull();
});

it("card omits unknown metadata and shows fast tier when known", () => {
  const world = makeWorld({ threads: [makeThread({ id: "child", model: undefined, effort: undefined })] });
  const { adapter } = makeAdapter(world);
  const content = () => withAdapter(adapter, <ThreadCard attributes={{ id: "child" }} coordinatorId="coord" />);
  const view = render(content());
  expect(screen.queryByTestId("card-meta")).toBeNull();
  world.threads = [makeThread({ id: "child", model: "model", effort: "high", serviceTier: "fast" })];
  view.rerender(content());
  expect(screen.getByTestId("card-meta").textContent).toBe("model • high");
  expect(screen.getByTestId("fast-tier")).toBeTruthy();
});

it("loads execution details for a resolved card while its group is collapsed", () => {
  const world = makeWorld({ threads: [makeThread({ id: "resolved" })], marks:{resolved:true} });
  const { adapter } = makeAdapter(world);
  const useResolved = adapter.useResolved;
  adapter.useResolved = ids => ({ ...useResolved(ids), status: "ready", marks: { resolved: true } });
  const requests: string[][] = [];
  adapter.useThreadDetails = ids => {
    requests.push([...ids]);
    return { resolved: { model: "gpt-model", effort: "high", serviceTier: "fast" } };
  };
  render(withAdapter(adapter, <><Overview coordinatorId="coord" /><ThreadCard attributes={{ id: "resolved" }} coordinatorId="coord" /></>));
  expect(screen.queryByTestId("row-meta")).toBeNull();
  expect(screen.getByTestId("card-meta").textContent).toContain("gpt-model • high");
  expect(requests.some(ids => ids.includes("resolved"))).toBe(true);
});
