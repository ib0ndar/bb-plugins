// Synthetic large-project pressure probe, only after a retained isolated gate.
// Never clone real histories or provider sessions. Purge this lab after the probe.
import { upgradeLab } from './upgrade-lab.ts';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const { data, cli, json, project } = upgradeLab();
const digestMode = process.env.WPROJECTS_PRESSURE_DIGEST === '1';
const id = project(process.env.WPROJECTS_E2E_PROJECT!);
const config = json(['wprojects', 'state', id, '--json']).config;
const coordinator = config.coordinatorThreadId;
assert(coordinator, 'An existing fixture coordinator is required');
assert.equal(json(['thread', 'show', coordinator, '--json']).thread.status, 'idle');
const db = new DatabaseSync(`${data}/bb.db`);
db.exec('PRAGMA busy_timeout=5000');
const root = db.prepare('SELECT provider_id FROM threads WHERE id=?').get(coordinator) as { provider_id: string };
const insert = db.prepare(`INSERT INTO threads
  (id,project_id,provider_id,title,status,parent_thread_id,parent_notifications,latest_attention_at,created_at,updated_at)
  VALUES (?,?,?,?,'idle',?,'off',?,?,?)`);
const meta = db.prepare('INSERT INTO thread_plugin_metadata(thread_id,plugin_id,metadata_json) VALUES (?,\'wprojects\',?)');
const event = db.prepare('INSERT INTO events (id,thread_id,scope_kind,turn_id,sequence,type,data,created_at) VALUES (?,?,?,?,?,?,?,?)');
const cutover = db.prepare('INSERT INTO plugin_kv (plugin_id,key,value,updated_at) VALUES (\'wprojects\',?,?,?)');
const now = Date.now(), count = 1_000, history = 100;
const existing = Number((db.prepare("SELECT count(*) AS n FROM threads WHERE project_id=? AND title LIKE 'Synthetic journal pressure %'").get(id) as { n: number }).n);
assert(existing === 0 || existing === count, 'Reuse only a complete identical synthetic fixture');
let direction = (db.prepare("SELECT id FROM threads WHERE project_id=? AND title='Synthetic journal pressure 0'").get(id) as { id: string } | undefined)?.id;
if (existing && digestMode) assert.equal(Number((db.prepare('SELECT count(*) AS n FROM threads WHERE parent_thread_id=?').get(direction!) as { n: number }).n),300,'Digest probe requires its own 300-helper fixture');
db.exec('BEGIN IMMEDIATE');
try {
  for (let i = existing; i < count; i++) {
    const child = 'thr_' + randomUUID().replaceAll('-', '').slice(0, 10);
    if(i===0)direction=child;
    insert.run(child, id, root.provider_id, `Synthetic journal pressure ${i}`, digestMode&&i>0&&i<=300?direction:coordinator, now, now, now);
    meta.run(child, JSON.stringify({ projectChild: true, coordinatorThreadId: coordinator, ...((digestMode?i>300:i<950) ? { resolved: true } : {}) }));
    let requestId = '';
    for (let seq = 1; seq <= history; seq++) {
      const turn = `synthetic-${child}-${Math.floor((seq - 1) / 4)}`;
      const kind = (seq - 1) % 4;
      if (kind === 0) requestId = 'creq_' + Array.from(randomBytes(10), b => '23456789abcdefghijkmnpqrstuvwxyz'[b & 31]).join('');
      const type = ['client/turn/requested', 'turn/started', 'turn/input/accepted', 'turn/completed'][kind]!;
      // Complete stored-event shapes, including execution and native request ids.
      // These are synthetic facts only; no provider session is copied or started.
      const payload = kind === 0 ? {
        direction: 'outbound', source: 'tell', requestId, initiator: 'agent', senderThreadId: coordinator,
        input: [{ type: 'text', text: 'Synthetic completed pressure turn.', mentions: [] }],
        target: { kind: 'new-turn' }, request: { method: 'turn/start', params: {} },
        execution: { model: 'synthetic-pressure', serviceTier: 'default', reasoningLevel: 'low', permissionMode: 'full', source: 'client/turn/requested' },
      } : { providerThreadId: `synthetic-${child}`, ...(kind === 2 ? { clientRequestId: requestId } : kind === 3 ? { status: 'completed' } : {}) };
      event.run(`${child}-pressure-${seq}`, child, kind === 0 ? 'thread' : 'turn', kind === 0 ? null : turn, seq, type, JSON.stringify(payload), now - 172_800_000 + seq);
    }
    // Synthetic ended turns must never start real reminder/provider work.
    cutover.run('route-outcome-migration:cutover/' + child, JSON.stringify({ seq: history, runningTurn: null }), now);
  }
  db.exec('COMMIT');
} catch (error) { db.exec('ROLLBACK'); throw error; }
const after = Number((db.prepare('SELECT coalesce(max(sequence),0) AS n FROM events WHERE thread_id=?').get(coordinator) as { n: number }).n);
const sample = (db.prepare("SELECT id FROM threads WHERE project_id=? AND title='Synthetic journal pressure 0'").get(id) as { id: string }).id;
db.close();
// Exercise the host's stored-event parser and aggregate execution reader before
// starting provider work. A malformed or stale reused fixture must fail here.
assert.equal(json(['thread', 'log', sample, '--all', '--json']).length, history);
json(['thread', 'show', sample, '--json']);
json(['wprojects', 'state', id, '--json']);
const prompt='Synthetic performance probe. Call native wprojects_profiles now. Then write 100 numbered one-sentence facts about imaginary trees (roughly 1500 words total). Then call native wprojects_profiles again and reply PRESSURE_DONE. No other tools, edits, spawning, or messages.';
let probe=coordinator,digestKey:string|undefined;
const digestSubmittedAt=Date.now();
if(digestMode){
  // One trusted synthetic typed record, already due, forces helperWork and the
  // full delivery path while the coordinator remains idle. Never production KV.
  digestKey=`route-outcome:${id}/${direction}/pressure/due`;
  const record={version:1,outcomeId:digestKey,projectId:id,threadId:direction,parentId:coordinator,turnId:`synthetic-${direction}-24`,kind:'result',summary:'Synthetic pressure record. No action required; reply PRESSURE_RECEIVED without tools, edits or spawning.',evidence:[],implications:[],createdAt:Date.now()-120_000};
  const seed=new DatabaseSync(`${data}/bb.db`);seed.exec('PRAGMA busy_timeout=5000');
  try{
    seed.prepare("INSERT INTO plugin_kv(plugin_id,key,value,updated_at) VALUES ('wprojects',?,?,?)").run(digestKey,JSON.stringify(record),Date.now());
    seed.prepare("INSERT INTO plugin_kv(plugin_id,key,value,updated_at) VALUES ('wprojects',?,?,?)").run(`route-outcome-pending:${id}/${encodeURIComponent(digestKey)}`,JSON.stringify({outcomeId:digestKey,threadId:direction,parentId:coordinator,createdAt:record.createdAt}),Date.now());
  }finally{seed.close();}
  const spawned=json(['wprojects','invoke','wprojects_spawn',JSON.stringify({providerId:'claude-code',model:'claude-haiku-5-5',effort:'low',permissionMode:'full',role:'echo',title:'Synthetic due-digest probe',prompt})],id,coordinator);
  assert(spawned.ok&&spawned.threadId,JSON.stringify(spawned));probe=spawned.threadId;
}else cli(['thread','tell',coordinator,prompt]);
cli(['thread', 'wait', probe, '--status', 'idle', '--timeout', '180s']);
const events: any[] = []; let cursor = digestMode?0:after;
for (;;) {
  const page = json(['thread', 'log', probe, '--after-seq', String(cursor), '--limit', '100', '--json']);
  if (!page.length) break;
  events.push(...page); cursor = page.at(-1).seq;
  if (page.length < 100) break;
}
const calls = events.filter(e => e.type === 'item/completed' && e.data.item?.type === 'toolCall' && /wprojects_profiles/.test(e.data.item.tool))
  .map(e => {
    const start = events.find(s => s.type === 'item/started' && s.data.item?.id === e.data.item.id);
    assert(start, 'Tool start event is required for latency');
    const item = e.data.item;
    let ok = false, error = item.error;
    const values: unknown[] = [item.result];
    for (let n = 0; n < values.length && n < 1_000; n++) {
      const value = values[n];
      if (typeof value === 'string') { try { values.push(JSON.parse(value)); } catch {} }
      else if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        if (obj.ok === true) ok = true;
        if (obj.isError === true || obj.ok === false) error = 'Tool returned an error/refusal';
        values.push(...Object.values(obj));
      }
    }
    return { tool: item.tool, ms: e.createdAt - start.createdAt, item: item.id, status: item.status, ok, ...(error ? { error } : {}) };
  });
let digestReceipt:any;
if(digestKey){
  for(let attempt=0;attempt<20;attempt++){
    const read=new DatabaseSync(`${data}/bb.db`,{readOnly:true});
    try{const row=read.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key=?").get('route-outcome-delivery:'+digestKey) as {value:string}|undefined;digestReceipt=row&&JSON.parse(row.value);}finally{read.close();}
    if(digestReceipt)break;
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
}
const result = { syntheticChildren: count, syntheticEvents: count * history, events: events.length, calls, ...(digestMode?{idleHelpers:300,digestReceipt,digestWallMs:digestReceipt?digestReceipt.at-digestSubmittedAt:null}:{}) };
writeFileSync(`${data}/journal-pressure-result.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
assert(calls.length >= 2, 'Two real native profile calls are required');
assert(calls.every(c => c.ok && !c.error), 'Every native call must succeed, rather than merely complete with a timeout error');
assert(calls.every(c => c.ms < 10_000), 'Every native call must settle within ten seconds, allowing event-loop/transport overhead');
if(digestMode)assert.equal(digestReceipt?.state,'accepted','The due digest must actually traverse helper holds, riders and dispatch');
