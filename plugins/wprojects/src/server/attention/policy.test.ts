import { describe, expect, it } from "vitest";
import { blockerFacts, isCheckIn, routeJudgeAnswers } from "./policy.js";

const choice = <K extends string, V extends K>(value: V, confidence: number, keys: readonly K[]) => ({
  type: "choice" as const,
  choice: value,
  confidence,
  probabilities: Object.fromEntries(keys.map((key) => [key, key === value ? confidence : 0])) as Record<K, number>,
});

const obstacleNone = choice("none", 0.95, ["none", "blocker", "permission", "uncertainty"] as const);
const boundaryContinue = choice("continue", 0.95, ["continue", "finished", "uncertainty"] as const);
const endingReport = choice("report", 1, ["request", "operator_chosen", "report"] as const);
const waitsAssistant = (confidence: number) => choice("assistant", confidence, ["assistant", "running", "operator", "nothing"] as const);

describe("routeJudgeAnswers", () => {
  it("lets a missing permission outrank a continuation-looking ending", () => {
    const result = routeJudgeAnswers({
      obstacle: choice("permission", 0.7, ["none", "blocker", "permission", "uncertainty"] as const),
      boundary: choice("continue", 0.2, ["continue", "finished", "uncertainty"] as const),
    });
    expect(result.classification).toBe("permission");
    expect(result.confidence).toBe(0.7);
  });

  it("does not continue when the absence of an obstacle is uncertain, however confident the boundary", () => {
    const result = routeJudgeAnswers({
      obstacle: choice("none", 0.4, ["none", "blocker", "permission", "uncertainty"] as const),
      boundary: choice("continue", 0.95, ["continue", "finished", "uncertainty"] as const),
    });
    expect(result).toEqual({ classification: "uncertainty", confidence: 0.4 });
  });

  it("requires the higher continuation threshold even when both judgments clear the general floor", () => {
    const result = routeJudgeAnswers({
      obstacle: choice("none", 0.95, ["none", "blocker", "permission", "uncertainty"] as const),
      boundary: choice("continue", 0.8, ["continue", "finished", "uncertainty"] as const),
    });
    expect(result.classification).toBe("uncertainty");
  });

  it("settles an ending that reports a state the operator chose", () => {
    const obstacle = choice("uncertainty", 0.9, ["none", "blocker", "permission", "uncertainty"] as const);
    const ending = (value: "request" | "operator_chosen" | "report", confidence: number) =>
      choice(value, confidence, ["request", "operator_chosen", "report"] as const);
    expect(routeJudgeAnswers({ obstacle, boundary: boundaryContinue, ending: ending("operator_chosen", 0.8) })).toEqual({ classification: "finished", confidence: 0.8 });
    expect(routeJudgeAnswers({ obstacle: obstacleNone, boundary: boundaryContinue, ending: ending("operator_chosen", 0.8) }).classification).toBe("finished");
    // Below the confidence floor, or a real request, the obstacle reading stands.
    expect(routeJudgeAnswers({ obstacle, boundary: boundaryContinue, ending: ending("operator_chosen", 0.5) }).classification).toBe("uncertainty");
    expect(routeJudgeAnswers({ obstacle, boundary: boundaryContinue, ending: ending("request", 0.9) }).classification).toBe("uncertainty");
  });

  it("nudges only when the judge names the assistant itself as next, never after a request", () => {
    const nudge = routeJudgeAnswers({ obstacle: choice("none", 1, ["none", "blocker", "permission", "uncertainty"] as const), boundary: boundaryContinue, ending: endingReport, waits_on: waitsAssistant(0.7) });
    expect(nudge).toEqual({ classification: "continue", confidence: 0.7 });
    expect(isCheckIn({ classification: nudge.classification, questions: { waits_on: waitsAssistant(0.7) } })).toBe(false);
    // Without waits_on, or when the judge cannot tell who is next, the ending is reported rather than nudged.
    expect(routeJudgeAnswers({ obstacle: obstacleNone, boundary: boundaryContinue, ending: endingReport }).classification).toBe("uncertainty");
    expect(routeJudgeAnswers({ obstacle: obstacleNone, boundary: boundaryContinue, ending: endingReport, waits_on: waitsAssistant(0.5) }).classification).toBe("uncertainty");
    expect(routeJudgeAnswers({ obstacle: obstacleNone, boundary: boundaryContinue, ending: endingReport, waits_on: choice("operator", 0.9, ["assistant", "running", "operator", "nothing"] as const) }).classification).toBe("uncertainty");
    const request = choice("request", 1, ["request", "operator_chosen", "report"] as const);
    expect(routeJudgeAnswers({ obstacle: obstacleNone, boundary: boundaryContinue, ending: request, waits_on: waitsAssistant(0.97) }).classification).toBe("uncertainty");
  });

  it("gives work running elsewhere a late check-in, and still reports a named obstacle or a request", () => {
    const none = choice("none", 0.8, ["none", "blocker", "permission", "uncertainty"] as const);
    const boundary = choice("continue", 0.7, ["continue", "finished", "uncertainty"] as const);
    const running = choice("running", 0.9, ["assistant", "running", "operator", "nothing"] as const);
    const checkIn = routeJudgeAnswers({ obstacle: none, boundary, ending: endingReport, waits_on: running });
    expect(checkIn).toEqual({ classification: "continue", confidence: 0.8 });
    expect(isCheckIn({ classification: checkIn.classification, questions: { waits_on: running } })).toBe(true);
    expect(routeJudgeAnswers({ obstacle: none, boundary, ending: endingReport, waits_on: { ...running, confidence: 0.5 } }).classification).toBe("uncertainty");
    const blocker = choice("blocker", 0.9, ["none", "blocker", "permission", "uncertainty"] as const);
    expect(routeJudgeAnswers({ obstacle: blocker, boundary, ending: endingReport, waits_on: running }).classification).toBe("blocker");
    const request = choice("request", 1, ["request", "operator_chosen", "report"] as const);
    expect(routeJudgeAnswers({ obstacle: none, boundary, ending: request, waits_on: running }).classification).toBe("uncertainty");
  });
});

describe("blockerFacts", () => {
  it("reads consequence and operator request from stored answers, and nothing from older ones", () => {
    const answers = {
      obstacle: { choice: "permission", confidence: 0.9, probabilities: {} },
      ending: { choice: "request", confidence: 0.9, probabilities: {} },
      consequence: { choice: "money", confidence: 0.8, probabilities: {} },
    };
    expect(blockerFacts(answers)).toEqual({ consequence: "money", operatorRequest: true });
    expect(blockerFacts(null)).toEqual({});
    const older = { obstacle: { choice: "blocker", confidence: 1, probabilities: {} } };
    expect(blockerFacts(older)).toEqual({});
  });
});
