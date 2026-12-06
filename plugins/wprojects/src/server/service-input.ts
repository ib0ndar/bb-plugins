// A service delivery (task results to a coordinator, rhythm digests) carries a machine payload. The owner sees
// the message in the thread as "Message from <task>"; raw JSON there is noise (owner, 2026-12-05). The recipient
// agent reads the exact payload in an agent-only part; the owner sees one human line. Delivery proofs match the
// payload part as before (`matchesPayload` checks every part).

const LABELS: Record<string, string> = { result: 'Result', failure: 'Failed', question: 'Question', 'scope-change': 'Scope change' };
const MAX = 160;
const clip = (text: string) => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > MAX ? line.slice(0, MAX - 1) + '…' : line; };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** One human line for a result batch or a rhythm digest; undefined for anything else (sent as it is). */
export function serviceSummary(payload: string): string | undefined {
  let body: unknown;
  try { body = JSON.parse(payload); } catch { return undefined; }
  if (!record(body)) return undefined;
  const list = Array.isArray(body.records) ? body.records : Array.isArray(body.items) ? body.items : undefined;
  const first = list?.find(record);
  if (first) {
    const kind = typeof first.kind === 'string' ? LABELS[first.kind] ?? 'Update' : 'Update';
    const text = typeof first.question === 'string' && first.kind === 'question' ? first.question : typeof first.summary === 'string' ? first.summary : '';
    const more = list!.length > 1 ? ` (+${list!.length - 1} more)` : '';
    const label = typeof body.label === 'string' ? `${body.label}: ` : '';
    return clip(`${label}${kind}${text ? ': ' + text : ''}`) + more;
  }
  if (list) return typeof body.label === 'string' ? clip(`${body.label}: nothing new`) : 'Update: nothing new';
  // Other envelopes (a task's own completion, a wake) are self-sends the owner never sees.
  return undefined;
}

/** The send input for a service payload: a visible summary line, then the exact payload for the agent only. */
export function serviceInput(payload: string) {
  const summary = serviceSummary(payload);
  const exact = { type: 'text' as const, text: payload, mentions: [] as [] };
  return summary === undefined ? [exact] : [{ type: 'text' as const, text: summary, mentions: [] as [] }, { ...exact, visibility: 'agent-only' as const }];
}
