import { describe, expect, it } from 'vitest';
import { serviceInput, serviceSummary } from './service-input';

describe('service delivery input', () => {
  const envelope = (records: unknown[]) => JSON.stringify({ version: 1, batchId: 'b1', ownerVisibility: 'x', records });

  it('shows the owner one line and gives the agent the exact payload', () => {
    const payload = envelope([{ outcomeId: 'o1', threadId: 'thr_a', kind: 'result', createdAt: 1, summary: 'Landed the sidebar fix' }]);
    expect(serviceInput(payload)).toEqual([
      { type: 'text', text: 'Result: Landed the sidebar fix', mentions: [] },
      { type: 'text', text: payload, mentions: [], visibility: 'agent-only' },
    ]);
  });

  it('names a question, a failure, and further records', () => {
    expect(serviceSummary(envelope([{ kind: 'question', summary: 's', question: 'Which port?' }]))).toBe('Question: Which port?');
    expect(serviceSummary(envelope([{ kind: 'failure', summary: 'Build broke' }, { kind: 'result', summary: 'x' }]))).toBe('Failed: Build broke (+1 more)');
    expect(serviceSummary(JSON.stringify({ schema: 'wprojects.slot/1', label: 'Morning', items: [] }))).toBe('Morning: nothing new');
    expect(serviceSummary(envelope([{ kind: 'result', summary: 'y'.repeat(400) }]))!.length).toBe(160);
  });

  it('leaves other payloads as they are', () => {
    expect(serviceInput('{"schema":"wprojects.completion/1"}')).toEqual([{ type: 'text', text: '{"schema":"wprojects.completion/1"}', mentions: [] }]);
    expect(serviceInput('Please continue')).toEqual([{ type: 'text', text: 'Please continue', mentions: [] }]);
    expect(serviceInput('[1,2]')).toEqual([{ type: 'text', text: '[1,2]', mentions: [] }]);
  });
});
