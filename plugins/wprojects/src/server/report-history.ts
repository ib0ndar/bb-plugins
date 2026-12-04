/** Normalized top-level events in ascending sequence order. */
export type ReportEvent =
  | { seq: number; kind: 'start'; turn: string }
  | { seq: number; kind: 'message'; turn: string; text: string }
  | { seq: number; kind: 'end'; turn: string; status: string };

/** Return only the requested completed turn; a pruned start is unavailable. */
export async function reportAtTurn(events: AsyncIterable<ReportEvent>, sequence: number, limit: number): Promise<{text: string | null; truncated: boolean} | null> {
  const turns = new Map<string, string | null>();
  for await (const event of events) {
    if (event.seq > sequence) break;
    if (event.kind === 'start') turns.set(event.turn, null);
    if (event.kind === 'message' && turns.has(event.turn)) turns.set(event.turn, event.text.slice(0, limit + 1));
    if (event.kind === 'end') {
      const seen = turns.has(event.turn);
      const text = turns.get(event.turn) ?? null;
      turns.delete(event.turn);
      if (event.seq === sequence && event.status === 'completed' && seen)
        return { text: text === null ? null : text.slice(0, limit), truncated: text !== null && text.length > limit };
    }
  }
  return null;
}
