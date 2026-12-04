import { StatusMark } from './StatusMark';
import { ReadError } from './ListState';
import { Button } from '../components/ui/button';
import { List } from 'lucide-react';
import { useId, useRef } from 'react';
import { useThreadsHeader } from '../bb-adapter-app';
import { Pulse } from './Pulse';
import { pulseLabel } from './pulse-model';
import { ProjectAccent } from './ProjectAccent';

export function ThreadsHeaderButton({threadId,projectId,isCompactViewport}:{threadId:string;projectId:string|null;isCompactViewport:boolean}) {
  const state=useThreadsHeader(threadId,projectId);
  const errorId=useId();
  const errorTrigger=useRef<HTMLButtonElement>(null);
  const errorPopover=useRef<HTMLDivElement>(null);
  const label=pulseLabel(state.agents,undefined,true);
  if(!state.visible) return <ProjectAccent projectId={projectId} threadId={threadId} showChip={state.accentVisible}/>;
  return <span className="wp-threads-action" data-wp-counts-stale={!!state.agents&&!!state.countsStatus||undefined}>
    <ProjectAccent projectId={projectId} threadId={threadId} showChip={state.accentVisible}/>
    <button type="button" className={`wp-threads-header wp-threads-pulse ${isCompactViewport?'wp-threads-compact':''}`} aria-label={[label,state.countsStatus].filter(Boolean).join('. ')} title={state.countsStatus||undefined} onClick={state.open}><List size={16}/><Pulse markSize={16} agents={state.agents} countsOnly/>{state.countsBadge&&<span className="text-xs text-muted-foreground">{state.countsBadge}</span>}</button>
    {state.error && <>
      <Button ref={errorTrigger} asChild variant="ghost" size="icon" className="wp-threads-error-trigger"><button type="button" aria-label="Task status unavailable" title="Task status unavailable" popoverTarget={errorId}><StatusMark state="failed"/></button></Button>
      <div id={errorId} ref={errorPopover} popover="auto" className="wp-shell wp-threads-error-popover" onToggle={event=>{
        if(event.newState!=='open')return;
        const panel=errorPopover.current,trigger=errorTrigger.current;
        if(!panel||!trigger)return;
        const rect=trigger.getBoundingClientRect();
        panel.style.left=`${Math.max(8,Math.min(rect.right-panel.offsetWidth,window.innerWidth-panel.offsetWidth-8))}px`;
        panel.style.top=`${Math.max(8,Math.min(rect.bottom+4,window.innerHeight-panel.offsetHeight-8))}px`;
      }}><ReadError what="Could not refresh task status." details={state.error} retry={state.retry}/></div>
    </>}
  </span>;
}
