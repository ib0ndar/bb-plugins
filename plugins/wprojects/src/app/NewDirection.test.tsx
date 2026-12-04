// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NewDirectionForm as NewDirection } from "./NewDirection";

const state = vi.hoisted(() => ({ rpc: undefined as unknown as ReturnType<typeof vi.fn>, rows: [] as { id: string; name: string; enabled: boolean; explicitOnly: boolean }[] }));
vi.mock("../bb-adapter-app", () => ({ useShellRpc: () => state.rpc, useShellData: () => ({ data: { rows: state.rows } }) }));

afterEach(() => { cleanup(); sessionStorage.clear(); state.rows = []; });

function open(rpc = vi.fn(async () => ({ ok: true as const, threadId: "thr_new" }))) {
  state.rpc = rpc;
  const onClose = vi.fn(), onStarted = vi.fn();
  render(<NewDirection coordinatorId="coord" projectId="proj" onClose={onClose} onStarted={onStarted} />);
  return { rpc, onClose, onStarted };
}
const fill = (result: string, task: string) => {
  fireEvent.change(screen.getByLabelText("Result"), { target: { value: result } });
  fireEvent.change(screen.getByLabelText("Task"), { target: { value: task } });
};

describe("NewDirection", () => {
  it("validates both fields before calling the server", () => {
    const { rpc } = open();
    fireEvent.click(screen.getByTestId("new-start"));
    expect(screen.getByText("Name the result")).toBeTruthy();
    expect(screen.getByText("Describe the task")).toBeTruthy();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("starts a direction with trimmed input and closes", async () => {
    const { rpc, onClose, onStarted } = open();
    fill("  Fast search  ", " Make it fast ");
    fireEvent.click(screen.getByTestId("new-start"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(rpc).toHaveBeenCalledWith("createDirection", { coordinatorId: "coord", result: "Fast search", task: "Make it fast" });
    expect(onStarted).toHaveBeenCalledWith("thr_new");
  });

  it("keeps the dialog and the input open with the refusal text when the server refuses", async () => {
    const { onClose } = open(vi.fn(async () => { throw new Error("Spawn cap reached"); }));
    fill("Result", "Task");
    fireEvent.click(screen.getByTestId("new-start"));
    expect((await screen.findByTestId("new-refusal")).textContent).toBe("Spawn cap reached");
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Task") as HTMLTextAreaElement).value).toBe("Task");
    expect((screen.getByTestId("new-start") as HTMLButtonElement).disabled).toBe(false);
  });

  it("offers a Profile choice only when more than one is available, and sends it", async () => {
    state.rows = [{ id: "a", name: "A", enabled: true, explicitOnly: false }, { id: "b", name: "B", enabled: true, explicitOnly: false }, { id: "c", name: "C", enabled: true, explicitOnly: true }];
    const { rpc, onClose } = open();
    const select = screen.getByLabelText("Profile") as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).not.toContain("c");
    fireEvent.change(select, { target: { value: "b" } });
    fill("R", "T");
    fireEvent.click(screen.getByTestId("new-start"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(rpc).toHaveBeenCalledWith("createDirection", expect.objectContaining({ profile: "b" }));
  });
});

it('recovers text after host dismissal and clears it after successful creation',async()=>{
  const rpc=vi.fn(async()=>({ok:true as const,threadId:'thr_new'}));const first=open(rpc);fill('Kept result','Kept task');cleanup();
  open(rpc);expect((screen.getByTestId('new-result') as HTMLInputElement).value).toBe('Kept result');
  expect((screen.getByTestId('new-task') as HTMLTextAreaElement).value).toBe('Kept task');
  fireEvent.click(screen.getByTestId('new-start'));await waitFor(()=>expect(rpc).toHaveBeenCalled());cleanup();open(rpc);
  expect((screen.getByTestId('new-result') as HTMLInputElement).value).toBe('');
});
it.each(['resolve','reject'])('ignores a late %s after host dismissal',async outcome=>{
  let resolve!:(value:any)=>void,reject!:(error:Error)=>void;
  const rpc=vi.fn(()=>new Promise<{ok:true;threadId:string}>((yes,no)=>{resolve=yes;reject=no;}));const {onClose,onStarted}=open(rpc);fill('Result','Task');fireEvent.click(screen.getByTestId('new-start'));cleanup();
  if(outcome==='resolve')resolve({ok:true,threadId:'thr_new'});else reject(new Error('Late refusal'));
  await new Promise(done=>setTimeout(done,0));expect(onClose).not.toHaveBeenCalled();expect(onStarted).not.toHaveBeenCalled();
});
