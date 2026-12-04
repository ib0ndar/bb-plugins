import { expect, it, vi } from 'vitest';
import { CoalescedTrigger } from './coalesced-trigger';

it('bounds 10,000 streaming notifications to a running read and one latest replay', async () => {
  let release!: () => void;
  const run = vi.fn<(value: number) => Promise<void>>()
    .mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }))
    .mockResolvedValue(undefined);
  const trigger = new CoalescedTrigger(run), first = trigger.notify('t', 0);
  await Promise.resolve();
  for (let n = 1; n <= 10_000; n++) expect(trigger.notify('t', n)).toBe(first);
  await trigger.notify('other', 7); // Independent threads do not wait for t.
  expect(run.mock.calls).toEqual([[0], [7]]);
  release(); await first;
  expect(run.mock.calls).toEqual([[0], [7], [10_000]]);
  await trigger.notify('t', 10_001);
  expect(run).toHaveBeenLastCalledWith(10_001);
});

it('cleans up a failed read so a later notification can recover', async () => {
  const run = vi.fn().mockRejectedValueOnce(new Error('host failed')).mockResolvedValue(undefined);
  const trigger = new CoalescedTrigger(run);
  await expect(trigger.notify('t', 1)).rejects.toThrow('host failed');
  await trigger.notify('t', 2);
  expect(run).toHaveBeenCalledTimes(2);
});
