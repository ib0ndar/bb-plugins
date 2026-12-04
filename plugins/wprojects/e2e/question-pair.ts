import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

// Frozen lifecycle-owner handoff: bundle-runtime-143.json. Both entries must
// reject historical fixture environments before any scenario can mutate a lab.
export const QUESTION_PAIR={
  labThread:'thr_hqnyxru96v',
  coreSha:'7ea7e8ea841a62b6c947a6a2dbe5d440863937b7',
  runtime:'0.48.1+werserk.143',
  runtimeEntryHash:'c88ef716f5b214e56f3b660bd237bc09b345eea113d830a7a55817475146469e',
} as const;

export function requireQuestionPair(env:NodeJS.ProcessEnv=process.env){
  assert.equal(env.WPROJECTS_LAB_THREAD,QUESTION_PAIR.labThread,'Only the agreed lifecycle-owned shared lab');
  assert.equal(env.WPROJECTS_LAB_RUNTIME_VERSION,QUESTION_PAIR.runtime,'Require the frozen runtime version');
  assert.equal(env.WPROJECTS_LAB_RUNTIME_SHA256,QUESTION_PAIR.runtimeEntryHash,'Require the frozen runtime hash');
  assert(env.WPROJECTS_LAB_RUNTIME_ENTRY,'Require the actual runtime entry');
  assert.equal(createHash('sha256').update(readFileSync(env.WPROJECTS_LAB_RUNTIME_ENTRY)).digest('hex'),
    QUESTION_PAIR.runtimeEntryHash,'Actual runtime entry must match the frozen manifest');
  return QUESTION_PAIR;
}
