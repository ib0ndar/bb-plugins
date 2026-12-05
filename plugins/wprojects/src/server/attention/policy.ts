/**
 * Pure policy over stored judge answers: no I/O, no host access.
 *
 * Ported from bb-plugin-nudger v0.1.1 (`detectors.ts`, Apache-2.0, upstream
 * ComicBit/bb-plugin-nudger). The rules are kept verbatim so the ported engine replaces Nudger
 * without changing a single verdict.
 */
import { CONFIDENCE_FLOOR, CONTINUATION_CONFIDENCE, JUDGE_CONSEQUENCES, type JudgeAnswers, type JudgeConsequence, type JudgmentClassification } from "./contract.js";

type RoutedAnswers = Pick<JudgeAnswers, "obstacle" | "boundary" | "ending" | "waits_on">;

/**
 * An ending that reports a state the operator chose (paused, frozen, declined, stopped as
 * instructed, waiting on a named person) is settled: neither an obstacle to report nor work to
 * nudge. An ending that asks the operator for anything is never continued. Otherwise a
 * continuation comes in two kinds:
 * - the assistant itself is next (`waits_on: assistant`) on unfinished work with no obstacle:
 *   nudge now;
 * - remaining work runs in something the assistant started (`waits_on: running`: a delegated
 *   thread, a shell task, a build or deploy) with no obstacle: that work wakes the thread when
 *   it ends, so only a late check-in is due, for when nothing does (see {@link isCheckIn}).
 *
 * Answers stored before `ending` or `waits_on` existed route as they always did, except that
 * they never continue.
 */
export function routeJudgeAnswers(answers: RoutedAnswers): { classification: JudgmentClassification; confidence: number } {
  const { obstacle, boundary, ending, waits_on: waitsOn } = answers;
  if (ending?.choice === "operator_chosen" && ending.confidence >= CONFIDENCE_FLOOR) {
    return { classification: "finished", confidence: ending.confidence };
  }
  const next = waitsOn && waitsOn.confidence >= CONFIDENCE_FLOOR ? waitsOn.choice : null;
  const asksOperator = ending?.choice === "request" || next === "operator";
  if (obstacle.choice === "none" && obstacle.confidence >= CONFIDENCE_FLOOR && !asksOperator && next === "running") {
    return { classification: "continue", confidence: Math.min(obstacle.confidence, waitsOn?.confidence ?? 0) };
  }
  const candidate = obstacle.choice === "none" ? boundary.choice : obstacle.choice;
  const confidence = obstacle.choice === "none" ? Math.min(obstacle.confidence, boundary.confidence) : obstacle.confidence;
  if (candidate === "continue") {
    return confidence >= CONTINUATION_CONFIDENCE && next === "assistant" && !asksOperator
      ? { classification: "continue", confidence: Math.min(confidence, waitsOn?.confidence ?? 0) }
      : { classification: "uncertainty", confidence };
  }
  return { classification: confidence < CONFIDENCE_FLOOR ? "uncertainty" : candidate, confidence };
}

type JudgeJudgmentish = { classification: JudgmentClassification; questions: Record<string, { choice: string }> | null };

/** Whether a continuation judgment waits on running work (a late check-in) rather than on the assistant (a nudge now). */
export function isCheckIn(judgment: Pick<JudgeJudgmentish, "classification" | "questions">): boolean {
  return judgment.classification === "continue" && judgment.questions?.waits_on?.choice === "running";
}


/** Blocker facts read from a stored judgment's answers; absent for judgments made before these questions existed. */
export function blockerFacts(questions: Record<string, { choice: string }> | null | undefined): { consequence?: JudgeConsequence; operatorRequest?: boolean } {
  const facts: { consequence?: JudgeConsequence; operatorRequest?: boolean } = {};
  const consequence = questions?.consequence?.choice;
  if ((JUDGE_CONSEQUENCES as readonly string[]).includes(consequence ?? "")) facts.consequence = consequence as JudgeConsequence;
  const ending = questions?.ending?.choice;
  if (ending !== undefined) facts.operatorRequest = ending === "request";
  return facts;
}
