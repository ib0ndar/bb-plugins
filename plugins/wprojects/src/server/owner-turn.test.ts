import { describe, expect, it } from 'vitest';
import { OwnerTurnLatch, PENDING_TTL_MS } from './owner-turn';

const T = 'coordinator';
const make = () => { let now = 1000; const latch = new OwnerTurnLatch(() => now); return { latch, at: (value: number) => { now = value; }, tick: (ms: number) => { now += ms; } }; };
const owner = (turn: 'join' | 'start' | 'wait', texts = ['Resolve it']) => ({ threadId: T, ownerInput: true, turn, texts });
const work = (turn: 'join' | 'start' | 'wait') => ({ threadId: T, ownerInput: false, turn });
const active = { kind: 'active' as const, threadId: T };

describe('owner-turn latch', () => {
  it('starts empty, and a fresh instance (plugin reload) is not active', () => {
    const { latch } = make(); expect(latch.active(T)).toBe(false);
    latch.input(owner('join')); expect(latch.active(T)).toBe(true);
    expect(new OwnerTurnLatch().active(T)).toBe(false);
  });
  it('an owner start is only an admission: the latch is set when the thread becomes active', () => {
    const { latch } = make(); latch.input(owner('start'));
    expect(latch.active(T)).toBe(false);
    latch.signal(active); expect(latch.active(T)).toBe(true);
  });
  it('an owner message that joins a running turn sets it at once', () => {
    const { latch } = make(); latch.input(owner('join')); expect(latch.active(T)).toBe(true);
  });
  it('owner input that waits behind an active turn leaves it unchanged, set or not', () => {
    const a = make(); a.latch.input(owner('wait')); a.latch.signal(active); expect(a.latch.active(T)).toBe(false);
    const b = make(); b.latch.input(owner('start')); b.latch.signal(active); b.latch.input(owner('wait')); expect(b.latch.active(T)).toBe(true);
  });
  it('non-owner input that starts a turn clears it and withdraws an admission', () => {
    const a = make(); a.latch.input(owner('start')); a.latch.signal(active); a.latch.input(work('start')); expect(a.latch.active(T)).toBe(false);
    const b = make(); b.latch.input(owner('start')); b.latch.input(work('start')); b.latch.signal(active); expect(b.latch.active(T)).toBe(false);
  });
  it.each(['join', 'wait'] as const)('non-owner input that %ss a turn leaves it unchanged', turn => {
    const { latch } = make(); latch.input(owner('start')); latch.signal(active); latch.input(work(turn)); expect(latch.active(T)).toBe(true);
    const idle = make(); idle.latch.input(work(turn)); idle.latch.signal(active); expect(idle.latch.active(T)).toBe(false);
  });
  it('a thread that becomes active without an owner admission (a provider wake) has no latch', () => {
    const { latch } = make(); latch.input(owner('start')); latch.signal(active); latch.signal(active);
    expect(latch.active(T)).toBe(false);
  });

  describe('F2: the admission is bound to the turn that really starts', () => {
    it('an owner message core queues after the hook (sendAt, stopping, host offline) never becomes the latch', () => {
      const { latch } = make(); latch.input(owner('start', ['Later']));
      latch.signal({ kind: 'queued', threadId: T, text: 'Later' });
      latch.signal(active); expect(latch.active(T)).toBe(false);
      // The drain pass re-runs the hook; this time the turn starts.
      latch.input(owner('start', ['Later'])); latch.signal(active); expect(latch.active(T)).toBe(true);
    });
    it('reattempt race, queued before the other turn becomes active: the background turn holds no latch', () => {
      const { latch } = make();
      latch.input(work('start')); latch.input(owner('start', ['Resolve it']));
      latch.signal({ kind: 'queued', threadId: T, text: 'Resolve  it' });
      latch.signal(active); expect(latch.active(T)).toBe(false);
    });
    it('reattempt race, queued after the other turn became active: the queued event withdraws the latch', () => {
      const { latch } = make();
      latch.input(work('start')); latch.input(owner('start', ['Resolve it']));
      latch.signal(active); expect(latch.active(T)).toBe(true);
      latch.signal({ kind: 'queued', threadId: T, text: 'Resolve it' }); expect(latch.active(T)).toBe(false);
    });
    it('a queued row with other text leaves a legitimate latch alone', () => {
      const { latch } = make(); latch.input(owner('start', ['Resolve it'])); latch.signal(active);
      latch.signal({ kind: 'queued', threadId: T, text: 'Second message' }); expect(latch.active(T)).toBe(true);
    });
    it('an admission that never became a turn expires', () => {
      const { latch, tick } = make(); latch.input(owner('start'));
      tick(PENDING_TTL_MS + 1); latch.signal(active); expect(latch.active(T)).toBe(false);
    });
  });

  describe('end of the turn', () => {
    it('an idle at or after the mark clears it', () => {
      const { latch, at } = make(); latch.input(owner('start')); latch.signal(active); at(1200); latch.idle(T, 1200); expect(latch.active(T)).toBe(false);
      latch.input(owner('start')); latch.signal(active); latch.idle(T, 5000); expect(latch.active(T)).toBe(false);
    });
    it('a late idle of the previous turn is ignored, for the latch and for an admission', () => {
      const { latch, at } = make(); at(2000); latch.input(owner('start'));
      latch.idle(T, 1500); at(2100); latch.signal(active); expect(latch.active(T)).toBe(true);
      latch.idle(T, 2050); expect(latch.active(T)).toBe(true);
      latch.idle(T, 2500); expect(latch.active(T)).toBe(false);
    });
    it('F1: a failed turn clears it, a late failure of the previous turn does not', () => {
      const { latch, at } = make(); latch.input(owner('start')); latch.signal(active); at(3000);
      latch.signal({ kind: 'failed', threadId: T, updatedAt: 500 }); expect(latch.active(T)).toBe(true);
      latch.signal({ kind: 'failed', threadId: T, updatedAt: 3500 }); expect(latch.active(T)).toBe(false);
    });
    it('an idle or failure without a timestamp fails closed and clears', () => {
      const { latch } = make(); latch.input(owner('join')); latch.idle(T, undefined); expect(latch.active(T)).toBe(false);
      latch.input(owner('join')); latch.signal({ kind: 'failed', threadId: T }); expect(latch.active(T)).toBe(false);
    });
  });
  it('latches are per thread', () => {
    const { latch } = make(); latch.input(owner('join')); latch.input({ threadId: 'child', ownerInput: false, turn: 'start' });
    expect(latch.active(T)).toBe(true); expect(latch.active('child')).toBe(false);
    latch.idle('child', 9999); expect(latch.active(T)).toBe(true);
  });
});
