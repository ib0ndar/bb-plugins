import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {scriptedQuestions} from './scripted-questions.ts';
export interface QuestionProbePorts {
  data:string;
  json(args:string[],caller?:string,project?:string,allowFailure?:boolean):any;
  logEvents(id:string):any[];
  questionFixture():Promise<Awaited<ReturnType<typeof scriptedQuestions>>>;
}
/** Exact assertion path shared by full acceptance and the three-question entry. */
export function scriptedQuestionProbes({data:LAB,json,logEvents,questionFixture}:QuestionProbePorts) {
  const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function assertOriginalRetirement(fixture:Awaited<ReturnType<typeof scriptedQuestions>>,id:string,question:string,total=1) {
  const page=fixture.open(id);assert.equal(page.total,total);
  const cards=[...page.questions];let cursor=page.nextCursor;
  while(cursor) {
    const next=json(["thread","questions","list",id,"--open","--limit","200","--cursor",cursor,"--json"],undefined,fixture.project);
    assert.equal(next.readRevision,page.readRevision);cards.push(...next.questions);cursor=next.nextCursor;
  }
  assert.equal(cards.length,total);
  const card=cards.find(q=>q.publication.questions[0]?.prompt===question);
  assert(card,"the task must retain its original open owner card");assert.equal(card.threadId,id);assert.equal(card.status,"open");
  assert(card.sourceTurnId && card.sourceCallId,"publication must retain real native turn/call identity");
  assert.deepEqual(fixture.get(id,card.id).publication,card.publication);
  const calls=logEvents(id).filter((e:any)=>e.type==='item/completed' && e.data.item?.type==='toolCall');
  assert(calls.some((e:any)=>e.data.item.tool?.includes('wprojects_outcome')));
  assert.equal(calls.filter((e:any)=>e.data.item.tool?.includes('bb_ask_question')).length,total);
  const db=new DatabaseSync(join(LAB,"bb.db"),{readOnly:true});
  try {
    let receipt:any;
    for(const deadline=Date.now()+180000;Date.now()<deadline;await sleep(1500)) {
      const row=db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='wprojects' AND key LIKE ?").get(`route-outcome-delivery:route-outcome:${fixture.project}/${id}/%`) as {value:string}|undefined;
      if(row)receipt=JSON.parse(row.value);
      if(receipt?.state==='terminal-obsolete')break;
    }
    assert.equal(receipt?.reason,'native-owner-question',JSON.stringify({id,cardId:card.id,receipt}));assert.equal(receipt.state,'terminal-obsolete');
    assert.equal(db.prepare("SELECT count(*) AS n FROM plugin_kv WHERE plugin_id='wprojects' AND key LIKE ?").get(`route-outcome-open-q:${fixture.project}/%/${encodeURIComponent(`route-outcome:${fixture.project}/${id}/`)}%`)?.n,0);
    console.log(`OBSERVED ${id}: original ${card.id}, open coverage=${cards.length}, native identity retained, duplicate retired without parent consultation`);
  } finally {db.close();}
}

  const checks:{name:string;run:()=>Promise<void>}[]=[];
  const probe=(name:string,run:()=>Promise<void>)=>{checks.push({name,run});};
    probe("native owner question is not mirrored as a parent consultation", async () => {
    const fixture=await questionFixture(),question="OWNER_ROUTE_E2E: Approve the local fixture?";
    const id=await fixture.child('duplicate',question);
    await assertOriginalRetirement(fixture,id,question);
  });
    probe("old open owner card beyond 200 historical cards retires its duplicate", async () => {
    const fixture=await questionFixture(),question="OWNER_OLD_E2E: Approve the original fixture?";
    const id=await fixture.child('history',question);
    const history=json(["thread","questions","list",id,"--json"],undefined,fixture.project);
    assert.equal(history.length,200,"legacy historical read remains capped");
    assert(!history.some((q:any)=>q.publication.questions[0]?.prompt===question),"old original must be beyond the historical cap");
    await assertOriginalRetirement(fixture,id,question,201);
  });
    probe("pending question in a silent Project chat keeps its input", async () => {
    const fixture=await questionFixture();
    const card=await fixture.silent("Approve this layout?");
    console.log(`OBSERVED ${fixture.coordinator}: original ${card.id} retained its options and accepted an owner answer`);
  });
  return checks;
}
