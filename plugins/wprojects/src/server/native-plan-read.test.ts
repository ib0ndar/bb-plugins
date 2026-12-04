// Stock plans: each thread's `pendingTodos` from its head state, read on demand (L7); no tokens, no history.
import { describe, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createServerAdapter } from '../bb-adapter-server';
import { readNativePlans } from './native-plan-read';
import type { NativePlanResponse, ServerAdapter } from '../types';

const adapterWith = (read: (ids: string[]) => Promise<NativePlanResponse>) => {
    const readThreadPlans = vi.fn(read);
    return { a: { readThreadPlans } as unknown as ServerAdapter, readThreadPlans };
};

describe('readNativePlans', () => {
    it('reads each live thread once and gives settled threads an empty plan without a read', async () => {
        const { a, readThreadPlans } = adapterWith(async ids => ({ plans: Object.fromEntries(ids.map(id => [id, { threadId: id }])), errors: {} }));
        const read = await readNativePlans(a, ['d', 'e', 'd', 's'], new Map([['s', 'resolved']]));
        expect(readThreadPlans.mock.calls).toEqual([[['d', 'e']]]);
        expect(Object.keys(read.plans).sort()).toEqual(['d', 'e', 's']);
        expect(read.plans.s).toMatchObject({ threadId: 's', current: null, ownAttention: 'none' });
    });
    it('a failed read marks every live thread unavailable, never an empty success', async () => {
        const { a } = adapterWith(async () => { throw new Error('down'); });
        expect(await readNativePlans(a, ['d', 'e'])).toEqual({ plans: {}, errors: { d: 'plan-unavailable', e: 'plan-unavailable' } });
    });
    it('reads nothing when every thread is settled', async () => {
        const { a, readThreadPlans } = adapterWith(async () => ({ plans: {}, errors: {} }));
        await readNativePlans(a, ['s'], new Map([['s', 'archived']]));
        expect(readThreadPlans).not.toHaveBeenCalled();
    });
});

describe('adapter plan read', () => {
    it('maps pendingTodos and pending interactions, and isolates a failing thread', async () => {
        const experimental_headState = vi.fn(async ({ threadId }: { threadId: string }) => {
            if (threadId === 'bad') throw new Error('gone');
            return { pendingTodos: threadId === 'd' ? { items: [{ id: '1', status: 'in_progress', text: 'Build' }], sourceSeq: 9, updatedAt: 5 } : null };
        });
        const interactions = { list: vi.fn(async ({ threadId }: { threadId: string }) => threadId === 'e' ? [{ id: 'q1' }] : []) };
        const h = createFakePluginHost({ pluginId: 'wprojects', sdk: { threads: { experimental_headState, interactions } as never } });
        const read = await createServerAdapter(h.bb).readThreadPlans!(['d', 'e', 'bad']);
        expect(read.errors).toEqual({ bad: 'plan-unavailable' });
        expect(read.plans.d).toMatchObject({ revision: 9, current: { items: [{ id: '1', status: 'in_progress', text: 'Build' }] }, ownAttention: 'none' });
        expect(read.plans.e).toMatchObject({ revision: 0, current: null, ownAttention: 'needs_input', attentionInteractionIds: ['q1'] });
    });
});
