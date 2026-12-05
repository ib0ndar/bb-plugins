import type { Ending, ThreadRecord } from "./server/attention/store";

export function sameEnding(previous: Ending | null, current: Ending | null): boolean {
  return previous !== null && current !== null && current.runId === previous.runId &&
    current.messageId === previous.messageId && current.messageRevision === previous.messageRevision;
}

/** Project only a verdict about the currently observed message revision. */
export function endingFact(record: ThreadRecord, current: Ending | null): "onHold" | "finished" | null {
  const { lastEnding, lastVerdict } = record;
  if (!sameEnding(lastEnding,current) || record.lastGate !== "finished" ||
      lastVerdict?.gate !== record.lastGate || lastVerdict.classification !== "finished") return null;

  if (lastVerdict.ending === "operator_chosen") return "onHold";
  return lastVerdict.ending === "report" && lastVerdict.boundary === "finished" && lastVerdict.waitsOn !== "operator"
    ? "finished" : null;
}
