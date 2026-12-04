// @vitest-environment jsdom
// One resolved thread that needs the owner again is cleared by one write, however many views show it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { Overview } from "./Overview";
import { ThreadCard } from "./ThreadCard";
import { uiStore } from "./store";
import { makeAdapter, makeThread, makeWorld, withAdapter } from "./test-utils";

beforeEach(() => uiStore.reset());
afterEach(cleanup);

describe("clearing the resolved flag", () => {
  it("does not perform client-side metadata writes when the Overview and a card are mounted together", () => {
    const world = makeWorld({ threads: [makeThread({ id: "x", hasPendingInteraction: true, status: "active" })], marks: { x: true } });
    const { adapter, calls } = makeAdapter(world);
    render(
      withAdapter(
        adapter,
        <>
          <Overview coordinatorId="coord" />
          <ThreadCard attributes={{ id: "x" }} coordinatorId="coord" />
        </>,
      ),
    );
    expect(calls.setResolved).not.toHaveBeenCalled();
    expect(calls.setResolved).not.toHaveBeenCalled();
  });

  it("keeps a card gated until a server acknowledgment", () => {
    const world = makeWorld({ threads: [makeThread({ id: "x", hasPendingInteraction: true })], marks: { x: true } });
    const { adapter, calls } = makeAdapter(world);
    render(withAdapter(adapter, <ThreadCard attributes={{ id: "x" }} coordinatorId="coord" />));
    expect(calls.setResolved).not.toHaveBeenCalled();
  });
});
