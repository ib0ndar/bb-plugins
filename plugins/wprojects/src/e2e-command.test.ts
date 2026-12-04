import { describe, it, expect } from "vitest";
import { commandOutput, isAssertionEvent } from "../e2e/command";

it("runner projection retains original native replay events and existing assertion records, excluding streamed prose", () => {
  const events = [
    {seq:1,type:"turn/started",data:{turnId:"turn_fixture"}},
    {seq:2,type:"item/updated",data:{item:{type:"message",text:"streamed prose"}}},
    {seq:3,type:"client/turn/requested",data:{serviceTurn:{reason:"coordinator-background"}}},
    {seq:4,type:"item/completed",data:{item:{type:"toolCall",tool:"wprojects_report"}}},
    {seq:5,type:"item/completed",data:{item:{type:"message",text:"completed prose"}}},
    {seq:6,type:"turn/completed",data:{turnId:"turn_fixture"}},
    {seq:7,type:"item/started",data:{item:{type:"toolCall",tool:"bb_ask_question",status:"pending"}}},
  ];
  const projected = events.filter(isAssertionEvent);
  expect(projected.map(event=>event.seq)).toEqual([1,3,4,6,7]);
  expect(projected.some(event=>event.type==="turn/started")).toBe(true);
  for(const event of projected) expect(event).toBe(events.find(original=>original.seq===event.seq));
});

describe("e2e command diagnostics", () => {
  const failure = { status: 1, signal: null, stdout: '{"message":"model not listed by provider"}', stderr: "" };
  it("retains full argv and JSON refusal when stderr is empty", () => {
    expect(() => commandOutput(["wprojects", "profiles", "fixture", "show", "architect", "--json"], failure))
      .toThrow('"show" "architect" "--json" (exit 1, signal none)\nstderr: (empty)\nstdout: {"message":"model not listed by provider"}');
  });
  it("retains stderr alongside stdout", () => {
    expect(() => commandOutput(["probe"], { ...failure, stderr: "diagnostic" })).toThrow('stderr: diagnostic\nstdout:');
  });
  it("allows expected refusals but never hides transport errors", () => {
    expect(commandOutput([], failure, true)).toBe(failure.stdout);
    expect(() => commandOutput([], { ...failure, error: new Error("timeout") }, true)).toThrow("error: timeout");
  });
});
