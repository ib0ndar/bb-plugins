// Release-1 rollback, phase 1: run in this plugin before the previous build is reinstalled.
// The reinstall itself is an external, owner-approved step; nothing here survives the unload.
import { KV_KEYS as K } from '../types';
import { OUTCOME_PREFIXES as P, outcomeKey, type OutcomeStore } from './outcomes';
import { legacyAdoptedKey } from './legacy-outcomes';

interface Backup { key: string; value: unknown }
export interface RollbackReceipt { version: 1; operationId: string; state: 'backed-up' | 'neutralised'; at: number; backup: Backup[]; limitations: string[] }
export interface RollbackPorts extends Pick<OutcomeStore, 'kvGet' | 'kvSet' | 'kvDelete'> {
    /** Direction ids under the project's coordinator, archived and resolved included. */
    directions(projectId: string): Promise<string[]>;
}

export const ROLLBACK_LIMITATIONS = [
    'Old routing cannot read typed outcome records and may digest again results they already delivered.',
    'Legacy hold and returned flags were frozen during release 1; they are neutralised here and backed up in this receipt.',
    'Native parent notifications remain off for managed threads.',
    'Legacy adoption re-runs on the next upgrade; an entry the old build rewrites under an already adopted key keeps its first adopted content.',
    'If this build cannot load, skip this step: reinstall the previous build and clear stale holds with its Hand back.',
];

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Backs up and neutralises the legacy route-hold/route-returned flags and re-arms legacy adoption; idempotent per operation id. */
export async function prepareOutcomeRollback(a: RollbackPorts, projectId: string, operationId: string, now = Date.now()): Promise<RollbackReceipt> {
    const key = outcomeKey(P.migration, 'rollback', projectId, operationId);
    const prior = await a.kvGet<RollbackReceipt>(key);
    const backup = prior?.backup ?? [];
    if (!prior) {
        for (const id of [...new Set(await a.directions(projectId))].sort())
            for (const prefix of [K.routeHoldPrefix, K.routeReturnedPrefix]) {
                const value = await a.kvGet(prefix + id);
                if (value !== undefined && value !== null && value !== false) backup.push({ key: prefix + id, value });
            }
    }
    const receipt: RollbackReceipt = prior ?? { version: 1, operationId, state: 'backed-up', at: now, backup, limitations: ROLLBACK_LIMITATIONS };
    // The backup is durable and verified before any flag changes.
    if (!prior) {
        await a.kvSet(key, receipt);
        if (!same(await a.kvGet(key), receipt)) throw Error('Rollback backup readback failed');
    }
    for (const item of backup) {
        await a.kvSet(item.key, false);
        if (await a.kvGet(item.key) !== false) throw Error('Legacy flag neutralisation readback failed: ' + item.key);
    }
    // The old build may queue legacy entries again; the next upgrade adopts them (adoption is idempotent per entry).
    await a.kvDelete(legacyAdoptedKey(projectId));
    if (await a.kvGet(legacyAdoptedKey(projectId)) != null) throw Error('Legacy adoption marker readback failed');
    const done: RollbackReceipt = { ...receipt, state: 'neutralised' };
    await a.kvSet(key, done);
    if (!same(await a.kvGet(key), done)) throw Error('Rollback receipt readback failed');
    return done;
}
