// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MissingThread } from "./MissingThread";
import { makeAdapter, makeThread, makeWorld, withAdapter } from "./test-utils";
afterEach(cleanup);
it("finds only supplied descendants, focuses Search and restores focus on Escape without guessing an id", () => {
  const { adapter, calls } = makeAdapter(makeWorld());
  const threads = [makeThread({ id: "thr_nested", title: "Nested task" })];
  render(withAdapter(adapter, <MissingThread coordinatorId="coord" id="thr_missing" threads={threads} />));
  expect(calls.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Find task" }));
  const search = screen.getByRole("textbox", { name: "Search by title or ID" }); expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "foreign" } }); expect(screen.getByText("No matching tasks or subtasks.")).toBeTruthy();
  fireEvent.change(search, { target: { value: "nested" } }); fireEvent.click(screen.getByText("Nested task"));
  expect(calls.open).toHaveBeenCalledWith("thr_nested", expect.objectContaining({ title: "Nested task", target:"panel", onError: expect.any(Function) }));
  expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(false); expect(document.activeElement?.textContent).toBe("Find task");
});
it.each(["malformed", "foreign", "loading", "error"] as const)("never offers native navigation for %s", status => {
  const { adapter, calls } = makeAdapter(makeWorld()); const retry = vi.fn(async () => {});
  adapter.useCardTarget = () => ({ status, refresh: retry });
  render(withAdapter(adapter, <MissingThread coordinatorId="coord" id="thr_missing" threads={[]} />));
  expect(screen.queryByText("Find task")).toBeNull(); expect(calls.open).not.toHaveBeenCalled();
  if (status === "error") { fireEvent.click(screen.getByText("Try again")); expect(retry).toHaveBeenCalledOnce(); }
});

it('prevents pointer focus from scrolling the recovery trigger before click',()=>{
  const {adapter}=makeAdapter(makeWorld());
  render(withAdapter(adapter,<MissingThread coordinatorId="coord" id="thr_missing" threads={[]}/>));
  const button=screen.getByRole('button',{name:'Find task'});
  const down=new Event('pointerdown',{bubbles:true,cancelable:true});
  fireEvent(button,down);
  expect(down.defaultPrevented).toBe(true);
  fireEvent.click(button);
  expect(screen.getByRole('textbox',{name:'Search by title or ID'})).toBeTruthy();
});

it('restores focus to the trigger when closing recovery by pointer',()=>{
  const {adapter}=makeAdapter(makeWorld());
  render(withAdapter(adapter,<MissingThread coordinatorId="coord" id="thr_missing" threads={[]}/>));
  const button=screen.getByRole('button',{name:'Find task'});
  fireEvent.click(button);
  expect(document.activeElement).toBe(screen.getByRole('textbox',{name:'Search by title or ID'}));
  fireEvent.click(button);
  expect(document.activeElement).toBe(button);
});

it('keeps recovery open on the activated card when an earlier duplicate is inserted', () => {
  const { adapter, calls } = makeAdapter(makeWorld());
  const threads = [makeThread({ id: 'thr_nested', title: 'Nested task' })];
  const card = (key: string) => <MissingThread key={key} coordinatorId="coord" id="thr_missing" threads={threads} />;
  const { rerender } = render(withAdapter(adapter, <>{card('activated')}</>));
  const activated = screen.getByTestId('card-missing');
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Find task' }), { pointerType: 'touch' });
  fireEvent.click(screen.getByRole('button', { name: 'Find task' }));
  rerender(withAdapter(adapter, <>{card('older')}{card('activated')}</>));
  expect(screen.getAllByTestId('card-missing')[1]).toBe(activated);
  const search = activated.querySelector('input')!;
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: 'nested' } });
  fireEvent.click(within(activated).getByRole('button', { name: /Nested task/ }));
  expect(calls.open).toHaveBeenCalledWith('thr_nested', expect.objectContaining({ title: 'Nested task' }));
});
