// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StartChatForm } from "./ShellForms";

const state = vi.hoisted(() => ({ rpc: undefined as unknown as ReturnType<typeof vi.fn> }));
const catalog = [
  { id: "codex", available: true, state: "ready", permissionModes: ["accept-edits", "auto", "full"], models: [{ model: "gpt", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }] },
  { id: "acp-assistant", available: true, state: "ready", permissionModes: ["accept-edits", "full"], permissionEnforcement: "agent-enforced", reasoningLevels: ["low", "medium", "high"],
    models: [{ model: "opus", reasoningDiscovery: "unknown", defaultReasoningEffort: "medium", supportedReasoningEfforts: [] }, { model: "plain", defaultReasoningEffort: "", supportedReasoningEfforts: [] },
      { model: "flash", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] }] },
  { id: "acp-open", available: true, state: "ready", permissionModes: ["accept-edits", "full"], permissionEnforcement: "agent-enforced",
    models: [{ model: "later", reasoningDiscovery: "unknown", defaultReasoningEffort: "", supportedReasoningEfforts: [] }] },
];
vi.mock("../bb-adapter-app", () => ({ useShellRpc: () => state.rpc, useShellData: () => ({ data: catalog, refresh: vi.fn() }),
  ProjectIcon: () => null, useNativeChatOpen: () => vi.fn(), useShellHost: () => ({}), useShellNavigation: () => ({}) }));

afterEach(() => cleanup());

function open() {
  state.rpc = vi.fn(async () => ({ threadId: "thr_new" }));
  render(<StartChatForm project={{ id: "proj" } as never} replace={false} onClose={vi.fn()} onSaved={vi.fn(async () => {})} />);
  const pick = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const options = (label: string) => Array.from((screen.getByLabelText(label) as HTMLSelectElement).options, o => o.value).filter(Boolean);
  return { pick, options, submit: screen.getByRole("button", { name: "Start Project chat" }) as HTMLButtonElement };
}

describe("Start Project chat on any provider (any-harness-coordinator D4)", () => {
  it("offers the ladder for an undiscovered ACP model and requires an explicit permission mode", async () => {
    const { pick, options, submit } = open();
    pick("Provider", "acp-assistant"); pick("Model", "opus");
    expect(options("Effort")).toEqual(["low", "medium", "high"]);
    expect(options("Permission")).toEqual(["accept-edits", "full"]);
    expect((screen.getByLabelText("Permission") as HTMLSelectElement).value).toBe("");
    expect(screen.getByRole("note").textContent).toMatch(/Agent-enforced/);
    pick("Effort", "medium");
    expect(submit.disabled).toBe(true);
    pick("Permission", "full");
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(state.rpc).toHaveBeenCalledWith("coordinator", { projectId: "proj", replace: false,
      choice: { providerId: "acp-assistant", model: "opus", effort: "medium", permissionMode: "full" } }));
  });

  it("says why a model without effort control cannot host a Project chat", () => {
    const { pick, options, submit } = open();
    pick("Provider", "acp-assistant"); pick("Model", "plain");
    expect(options("Effort")).toEqual([]);
    expect(screen.getByRole("status").textContent).toMatch(/no effort control/);
    expect(submit.disabled).toBe(true);
  });

  it("offers only levels the server accepts: none off the ladder, any standard level with no ladder", () => {
    const { pick, options } = open();
    pick("Provider", "acp-assistant"); pick("Model", "flash");
    expect(options("Effort")).toEqual(["low"]);
    pick("Provider", "acp-open"); pick("Model", "later");
    expect(options("Effort")).toEqual(["none", "low", "medium", "high", "xhigh", "ultracode", "max", "ultra"]);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps codex as before: listed efforts and accept-edits preselected", () => {
    const { pick, options } = open();
    pick("Provider", "codex"); pick("Model", "gpt");
    expect(options("Effort")).toEqual(["low", "high"]);
    expect((screen.getByLabelText("Permission") as HTMLSelectElement).value).toBe("accept-edits");
    expect(screen.queryByRole("note")).toBeNull();
  });
});
