/** Frozen November 11 P0 input. Promotions change assertions, never workload. */
export const config = {
 seed: 0x5eed, duration: 600_000, burstEvery: 30_000,
 thresholds: { queueErrors: 0, activeErrors: 0, nonProviderP95: 2000, readWaits: 0, readErrors: 0, prepareP95: 1000, sendFinalizeResponseGap: 0 },
 // A slice sets its entry true only together with a reviewed GREEN receipt.
 // S2b/S2d/S2c holder attribution was replaced by the R2 structural rule
 // (zero host calls inside commits); see r2-commit-discipline.md.
 // R3 thread index: send/spawn A1, all-holder A3, A4 prepare (S3e) and read errors (S3f); see r3-thread-index.md.
 // A1reads (report/sweep p95) stays RED: their display listings and turn journals remain host reads.
 // R4 journal recovery: terminal-event reconcile, KV-only journal-record commits, zero host calls in any commit;
 // see r4-event-background.md. A1reads stays RED: the R4 journal/turn reads were not their cost (report.derived
 // display listing, sweep readState outcomes/workOutcomes remain host reads).
 // A1r report reads: one row pass of named rows replaces the report's project listings (derived from the thread index,
 // the Tasks board over the indexed graph); report is asserted. A1reads (resolve and sweep) stays RED: sweep still lists
 // the project for idle signals and reads turn journals. H0 pricing became honest with A1r; see a1r-report-reads.md.
 promoted: { S3e: true, S3f: true, R3: true, A1reads: false, R4: true, A1r: true },
 // S2b2 adversarial response-vs-finalization schedule; same shared runtime/driver.
 sendFinalize: {hostLatencyMs: 6000, holderMs: 45000},
 latency: {
  // R3: the measured whole-prepare anchors (send 1795/6380/7697, spawn 1623/4474/7055) are gone with the reads they
  // timed. Send preparation reads nothing; spawn reads environment and providers, one 'read' each; the thread index
  // build costs one 'pages' listing plus one 'read' metadata batch. See r3-thread-index.md.
  pages: [1668,4392,6733], capacity: [1444,4134,4830],
  sendCommit: [15200,33128,44382], spawnCommit: [729,2775,3607],
  // Assumptions: no per-read or KV measurements supplied by P0.
  journalRead: [350,1000,7500], read: [35,150,250], kv: [2,10,20],
 },
} as const;
export type Slice = keyof typeof config.promoted;
export function stats(values: number[]) {
 const v=[...values].sort((a,b)=>a-b);
 return {count:v.length,p50:v[Math.max(0,Math.ceil(v.length*.5)-1)]??null,
  p95:v[Math.max(0,Math.ceil(v.length*.95)-1)]??null,max:v.at(-1)??null};
}
