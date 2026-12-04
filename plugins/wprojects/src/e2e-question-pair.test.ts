import {expect,it} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {QUESTION_PAIR,requireQuestionPair} from '../e2e/question-pair';

const env=()=>({WPROJECTS_LAB_THREAD:QUESTION_PAIR.labThread,WPROJECTS_LAB_RUNTIME_VERSION:QUESTION_PAIR.runtime,
  WPROJECTS_LAB_RUNTIME_SHA256:QUESTION_PAIR.runtimeEntryHash,WPROJECTS_LAB_RUNTIME_ENTRY:'/not-a-runtime'});
it('refuses a historical kept fixture before reading its entry',()=>{
  expect(()=>requireQuestionPair({...env(),WPROJECTS_LAB_RUNTIME_VERSION:'0.48.1+werserk.137'})).toThrow('frozen runtime version');
  expect(()=>requireQuestionPair({...env(),WPROJECTS_LAB_THREAD:'thr_other'})).toThrow('shared lab');
  expect(()=>requireQuestionPair({...env(),WPROJECTS_LAB_RUNTIME_SHA256:'historical'})).toThrow('frozen runtime hash');
});
it('does not trust a matching manifest label when actual runtime bytes differ',()=>{
  const dir=mkdtempSync(join(tmpdir(),'question-pair-')),entry=join(dir,'bb-app.js');
  try{
    writeFileSync(entry,'different runtime');
    expect(()=>requireQuestionPair({...env(),WPROJECTS_LAB_RUNTIME_ENTRY:entry})).toThrow('Actual runtime entry');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
