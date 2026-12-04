import { describe, expect, it } from 'vitest';
import { reportAtTurn, type ReportEvent } from './report-history';

async function* events(rows: ReportEvent[]) { yield* rows; }
const start = (seq: number, turn: string): ReportEvent => ({seq, kind:'start', turn});
const message = (seq: number, turn: string, text: string): ReportEvent => ({seq, kind:'message', turn, text});
const end = (seq: number, turn: string, status: string): ReportEvent => ({seq, kind:'end', turn, status});

describe('historical report identity', () => {
  it('returns the matching completion rather than a newer or interleaved turn', async () => {
    const history = [start(1,'a'), start(2,'b'), message(3,'a','first'), message(4,'b','second'), end(5,'a','completed'), end(6,'b','completed')];
    expect(await reportAtTurn(events(history), 5, 4000)).toEqual({text:'first', truncated:false});
  });
  it('does not substitute another turn when history is missing or the turn failed', async () => {
    const history = [message(2,'a','orphan'), end(3,'a','completed'), start(4,'b'), message(5,'b','failed'), end(6,'b','failed')];
    expect(await reportAtTurn(events(history), 3, 4000)).toBeNull();
    expect(await reportAtTurn(events(history), 6, 4000)).toBeNull();
  });
  it('distinguishes a completed empty turn and bounded long output', async () => {
    expect(await reportAtTurn(events([start(1,'a'), end(2,'a','completed')]), 2, 4)).toEqual({text:null,truncated:false});
    expect(await reportAtTurn(events([start(1,'a'), message(2,'a','12345'), end(3,'a','completed')]), 3, 4)).toEqual({text:'1234',truncated:true});
  });
});
