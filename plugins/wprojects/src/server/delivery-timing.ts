// Content-free delivery spans: wall timestamps correlate native queue rows;
// monotonic durations separate plugin preparation from the SDK call itself.
export interface DeliveryTrace { projectId?: string; target: string; batchId?: string; flushId?: string; log?: (message: string) => void }
type Stage = 'flush' | 'target-holds' | 'helper-holds' | 'riders' | 'riders-config' | 'riders-children' | 'riders-state' | 'riders-memory' | 'freeze' | 'dispatch' |
  'once-ready' | 'once-sequence' | 'once-accepted' | 'send-order' | 'send-ready' | 'board-prepare' | 'sdk-send' | 'board-accepted';
export function deliverySpan(stage: Stage, trace: DeliveryTrace, began = { at: Date.now(), mono: performance.now() }) {
  const startedAt = began.at, start = began.mono;
  const {log,...identity}=trace;
  const emit = (row: object) => { try {
    const line='wprojects-delivery-stage '+JSON.stringify({ ...identity, stage, startedAt, ...row });
    if(log)log(line);else console.info(line);
  } catch { /* Diagnostics never change delivery custody. */ } };
  emit({ phase: 'start', at: Date.now() });
  return (status: 'ok' | 'error', receipt?: { queuedId?: string; enqueuedAt?: number }) =>
    emit({ phase: 'end', at: Date.now(), ms: performance.now() - start, status, ...receipt });
}
export async function deliveryStep<T>(stage: Stage, trace: DeliveryTrace, run: () => Promise<T>): Promise<T> {
  const end = deliverySpan(stage, trace);
  try { const result = await run(); end('ok'); return result; }
  catch (error) { end('error'); throw error; }
}
