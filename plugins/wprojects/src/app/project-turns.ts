import {useMemo} from 'react';
import {appAdapter,useCurrentEndings,useListThreads,useProjectSignalState} from '../bb-adapter-app';
import type {EnabledProjectState,ProjectThread} from '../types';
import type {BoardTurn,JudgedEnding} from '../thread-turn';
import {boardTurns,gateFamilies,useTurnEndings} from './board-turns';

export interface ProjectTurns {
  state: EnabledProjectState|undefined;
  /** Undefined until every member's gate mark is known: an unread mark must not light "needs you". */
  turns: readonly BoardTurn[]|undefined;
  stale: boolean;
  /** Changes exactly when the turns do; for effects that publish them. */
  signature: string;
}

/** A project's board turns outside the Task Board (sidebar mark, top-bar "your turn"): the same members,
 * gate marks, endings, countdowns and families the board reads, through `boardTurns`. */
export function useProjectTurns(projectId:string,coordinatorId:string|null|undefined,threads:readonly ProjectThread[],
  endings:Readonly<Record<string,JudgedEnding>>):ProjectTurns{
  const read=useProjectSignalState(coordinatorId??'',projectId);
  const state=read.state?.enabled?read.state:undefined;
  const markIds=threads.filter(thread=>thread.id!==coordinatorId&&thread.archivedAt==null).map(thread=>thread.id).sort();
  const marks=appAdapter.useResolved(markIds,false,true);
  const {judged}=useTurnEndings(threads,endings,appAdapter.useContinuations);
  const {familyRoots}=gateFamilies(marks.families,marks.rowErrors);
  const verified=Object.fromEntries(Object.entries(marks.marks).filter(([id])=>marks.verified?.[id] ?? marks.status==='ready'));
  const known=markIds.every(id=>marks.rowErrors?.includes(id)||id in verified);
  const turns=known?boardTurns(threads,coordinatorId,state,judged,verified,Date.now(),familyRoots):undefined;
  const signature=JSON.stringify(turns?.map(turn=>[turn.group,turn.members.map(member=>member.id),turn.details.map(entry=>[entry.thread.id,entry.fact])]));
  const stale=read.status!=='ready'||!!read.displayFreshness||!known||(marks.boardStatus??marks.status)!=='ready';
  return {state,turns,stale,signature};
}

/** The same turns for a component that has no member list of its own. */
export function useProjectTurnsFor(projectId:string,coordinatorId:string|null|undefined):ProjectTurns{
  const list=useListThreads(false,projectId);
  const threads=useMemo(()=>list.rows.filter(row=>row.projectId===projectId&&!row.archived).map(row=>({...row.thread,isUnread:row.unread})),[list.rows,projectId]);
  const endings=useCurrentEndings(threads).data;
  return useProjectTurns(projectId,coordinatorId,threads,endings);
}
