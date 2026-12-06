import {useMemo} from 'react';
import type {EnabledProjectState,ProjectThread} from '../types';
import {eligibleJudgedThreadIds,projectTurns,type BoardTurn,type JudgedEnding} from '../thread-turn';
import type {ContinuationsResult,Countdown} from './continuations';

// One fact, one place: the Task Board and the sidebar project mark both derive a project's turns
// here, from the same members, gate marks, endings, countdowns and families. A second derivation
// with other inputs once lit "needs you" on projects whose board said nothing needs the owner.

const NO_COUNTDOWNS:Readonly<Record<string,Countdown>>={};

/** Nudger countdowns become the same `scheduled`/`sent`/`stopped` facts the S1 engine yields; a current S1 ending wins. */
export function withCountdowns(threads:readonly ProjectThread[],judged:Readonly<Record<string,JudgedEnding>>,countdowns:Readonly<Record<string,Countdown>>):Readonly<Record<string,JudgedEnding>>{
  const byId=new Map(threads.map(thread=>[thread.id,thread]));
  let merged:Record<string,JudgedEnding>|undefined;
  for(const [id,countdown] of Object.entries(countdowns)){
    const thread=byId.get(id);
    if(!thread||thread.status!=='idle'||countdown.state==='assessing')continue;
    const at=thread.latestAttentionAt;
    if(at===undefined||judged[id]?.attentionAt===at)continue;
    merged??={...judged};
    merged[id]={kind:countdown.state==='countdown'?'scheduled':countdown.state==='stopped'?'stopped':'sent',messageAt:at,attentionAt:at,
      ...(countdown.dueAt!==undefined?{dueAt:countdown.dueAt}:{})};
  }
  return merged??judged;
}

/** Engine endings plus the automatic-continuation countdowns of idle roots. The revision changes whenever
 * a root's status or attention clock does, which is when the engine may start or end one. */
export function useTurnEndings(threads:readonly ProjectThread[],engineEndings:Readonly<Record<string,JudgedEnding>>,
  useContinuations?:(threadIds:readonly string[],revision:string)=>ContinuationsResult){
  const rootIds=eligibleJudgedThreadIds(threads);
  const roots=new Set(rootIds);
  const revision=threads.filter(thread=>roots.has(thread.id)).map(thread=>thread.id+':'+thread.status+':'+thread.latestAttentionAt).sort().join('|');
  const continuations=useContinuations?.(rootIds,revision);
  const countdowns=continuations?.data??NO_COUNTDOWNS;
  const judged=useMemo(()=>withCountdowns(threads,engineEndings,countdowns),[threads,engineEndings,countdowns]);
  return {judged,rootIds,countdowns,continuations};
}

/** Server-named families: each member's root, and the members a refused gate read blocks. */
export function gateFamilies(families:Readonly<Record<string,readonly string[]>>|undefined,rowErrors:readonly string[]|undefined){
  const refusedIds=new Set(rowErrors);
  const familyRoots=families?new Map<string,string>():undefined;
  const blockedRows=new Set(rowErrors);
  for(const [id,family] of Object.entries(families??{})){
    const refused=family.some(member=>refusedIds.has(member));
    for(const member of family){
      familyRoots?.set(member,id);
      if(refused)blockedRows.add(member);
    }
  }
  return {familyRoots,blockedRows};
}

/** A project's board turns. Only a true gate mark closes a row. */
export function boardTurns(threads:readonly ProjectThread[],coordinatorId:string|null|undefined,state:EnabledProjectState|undefined,
  judged:Readonly<Record<string,JudgedEnding>>,marks:Readonly<Record<string,boolean>>,now:number,familyRoots?:ReadonlyMap<string,string>):BoardTurn[]{
  const resolved=Object.fromEntries(Object.entries(marks).filter(([,marked])=>marked));
  return projectTurns(threads,coordinatorId,state,judged,resolved,now,familyRoots);
}
