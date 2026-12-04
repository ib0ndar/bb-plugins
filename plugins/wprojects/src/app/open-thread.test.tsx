// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { ThreadCard } from "./ThreadCard";
import { Overview } from "./Overview";
import { makeAdapter, makeThread, makeWorld, withAdapter } from "./test-utils";
import { uiStore } from "./store";
afterEach(() => { cleanup(); uiStore.reset(); vi.restoreAllMocks(); });

it.each(["card", "row"])("%s keeps plain activation in the center and modified activation in its intended surface", surface => {
  const browser=vi.spyOn(window,'open').mockReturnValue(null);
  const world = makeWorld({ openOutcome: { opened: true, via: "tab" }, threads: [makeThread({status:"active", id: "child", title: "Child", href: "/host-child" })] });
  const { adapter, calls } = makeAdapter(world);
  render(withAdapter(adapter, surface === "card" ? <ThreadCard attributes={{ id: "child" }} coordinatorId="coord" /> : <Overview coordinatorId="coord" />));
  const button = screen.getByTestId(surface === "card" ? "card-open" : "row");
  for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
    const modified = Object.keys(modifiers).length > 0;
    const target = modified ? "tab" : "auto";
    const check=()=>{
      if(surface==='row'&&modified)expect(browser).toHaveBeenLastCalledWith('/host-child','_blank','noopener,noreferrer');
      else expect(calls.open).toHaveBeenLastCalledWith("child", expect.objectContaining({title:"Child",target,onError:expect.any(Function)}));
    };
    fireEvent.click(button,modifiers);check();
    fireEvent.keyDown(button,{key:'Enter',...modifiers});check();
  }
  expect(calls.open).toHaveBeenCalledTimes(surface==='row'?2:6);
  expect(browser).toHaveBeenCalledTimes(surface==='row'?4:0);
});


it("shows a row open failure and clears it after a later success", () => {
  const world = makeWorld({ openOutcome: { opened: false, via: "none" }, threads: [makeThread({status:"active", id: "child" })] });
  const { adapter } = makeAdapter(world);
  const content = () => withAdapter(adapter, <Overview coordinatorId="coord" />);
  const view = render(content()); fireEvent.click(screen.getByTestId("row"));
  expect(screen.getByRole("alert").textContent).toContain("Could not open the task. Try again.");
  world.openOutcome = { opened: true, via: "tab" }; view.rerender(content());
  fireEvent.click(screen.getByTestId("row")); expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["card", "row"])("%s prevents the native Enter default and calls the opener once", surface => {
  const world = makeWorld({ openOutcome: { opened: true, via: "tab" }, threads: [makeThread({status:"active", id: "child" })] });
  const { adapter, calls } = makeAdapter(world);
  render(withAdapter(adapter, surface === "card" ? <ThreadCard attributes={{ id: "child" }} coordinatorId="coord" /> : <Overview coordinatorId="coord" />));
  const button = screen.getByTestId(surface === "card" ? "card-open" : "row");
  const enter = createEvent.keyDown(button, { key: "Enter", cancelable: true }); fireEvent(button, enter);
  expect(enter.defaultPrevented).toBe(true); expect(calls.open).toHaveBeenCalledTimes(1);
});

it.each(['card','row'])('%s keeps historical pointer activation stable when host focus scrolls',surface=>{
  const {adapter}=makeAdapter(makeWorld({threads:[makeThread({status:"active",id:'child',title:'Child'})]}));
  render(withAdapter(adapter,surface==='card'?<ThreadCard attributes={{id:'child'}} coordinatorId="coord"/>:<Overview coordinatorId="coord"/>));
  const button=screen.getByTestId(surface==='card'?'card-open':'row');
  const event=new Event('pointerdown',{bubbles:true,cancelable:true});fireEvent(button,event);
  expect(event.defaultPrevented).toBe(true);
});
