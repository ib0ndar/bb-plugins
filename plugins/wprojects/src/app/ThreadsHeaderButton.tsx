import { useRef } from 'react';
import { useBoardTabVisible, useThreadsHeader } from '../bb-adapter-app';
import { ChatMark } from './ChatMark';
import { ProjectAccent } from './ProjectAccent';
import { useProjectTurnsFor } from './project-turns';

/** The thread top bar's one project control: "your turn N" from the Task Board's own turns (owner, 2026-12-05).
 * Nothing when N is 0, and nothing while the Task Board tab is showing: the board says it there. */
export function ThreadsHeaderButton({threadId,projectId,isCompactViewport}:{threadId:string;projectId:string|null;isCompactViewport:boolean}) {
  const state=useThreadsHeader(threadId,projectId);
  const boardVisible=useBoardTabVisible();
  return <>
    <ProjectAccent projectId={projectId} threadId={threadId} showChip={state.accentVisible}/>
    {state.visible&&projectId&&state.coordinatorId&&!boardVisible&&
      <YourTurn projectId={projectId} coordinatorId={state.coordinatorId} compact={isCompactViewport} open={state.open}/>}
  </>;
}

function YourTurn({projectId,coordinatorId,compact,open}:{projectId:string;coordinatorId:string;compact:boolean;open:()=>void}) {
  const {turns}=useProjectTurnsFor(projectId,coordinatorId);
  // Unknown turns (a read in flight) keep the last count: the bar never flickers.
  const last=useRef(0);
  if(turns)last.current=turns.filter(turn=>turn.group==='Your turn').length;
  const count=last.current;
  if(!count)return null;
  return <button type="button" className={`wp-threads-header wp-your-turn ${compact?'wp-threads-compact':''}`} aria-label={`Your turn: ${count}. Open Task Board`} onClick={open}>
    <ChatMark mark="needsYou"/><span className="wp-your-turn-count">{count}</span>
  </button>;
}
