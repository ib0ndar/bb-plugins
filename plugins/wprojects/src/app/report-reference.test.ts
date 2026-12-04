import { describe, expect, it } from 'vitest';
import { reportReference } from './report-reference';

describe('report message reference', () => {
  it('extracts only a complete report identity', () => {
    expect(reportReference('[Project child report: thr_abc123; turn 42] Report truncated. Use wprojects_report.')).toEqual({threadId:'thr_abc123', turn:42});
    expect(reportReference('message [Project child report: thr_abc123; turn 42]')).toBeNull();
  });
  it('rejects malformed identifiers and unsafe sequence numbers', () => {
    for (const input of ['[Project child report: ../bad; turn 42]', '[Project child report: thr_a; turn 0]', '[Project child report: thr_a; turn 99999999999999999]']) expect(reportReference(input)).toBeNull();
  });
});
