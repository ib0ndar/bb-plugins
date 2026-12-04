import {DatabaseSync} from 'node:sqlite';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {requireLabEndpoints} from '../safety.ts';
import {assertZeroProviderTurns} from './harness.mjs';
requireLabEndpoints(process.env);
const db=new DatabaseSync(join(process.env.WPROJECTS_LAB_DATA,'bb.db'),{readOnly:true});
const allowedProviders=JSON.parse(process.argv[3]);
try{const unexpected=assertZeroProviderTurns(db,{allowedProviders});writeFileSync(process.argv[2],JSON.stringify({unexpected,allowedProviders,checkedAt:new Date().toISOString()},null,2));}finally{db.close();}
