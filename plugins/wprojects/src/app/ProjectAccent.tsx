import { useThreadAppearance } from './ThreadAppearance';
import { AppearanceVisual } from './AppearanceVisual';
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useShellData, useChatProjectId, useProjectPresentation } from '../bb-adapter-app';
import { ACCENT_TOKENS, projectAccentColor, markAccent, resolveChatAccent } from './project-accent';

/** Marks the pane of a project thread for muted project colour and a neutral unread divider, and shows a decorative
 *  project chip before the header title (a portal into a slot beside the title; the Threads button stays on the right). */
export function ProjectAccent({projectId,threadId='',showChip=true}:{projectId:string|null;threadId?:string;showChip?:boolean}) {
  // Fresh RPC responses update this ordered shared snapshot before resolving.
  const project=useProjectPresentation(projectId??'');

  const anchor=useRef<HTMLSpanElement>(null);
  const [slot,setSlot]=useState<HTMLElement|null>(null);
  const record=useThreadAppearance(threadId);
  const color=resolveChatAccent(record?.accent,showChip?project?.presentation.color:undefined);
  const tinted=!!color || (showChip&&!!project);
  useLayoutEffect(()=>{
    if(!tinted||!anchor.current) return;
    const mark=markAccent(anchor.current,color??'stone',showChip&&!!project);
    setSlot(mark.slot);
    return()=>{setSlot(null);mark.undo();};
  },[threadId,projectId,tinted,color,!!project,showChip]);
  return <>{projectId&&<ProjectRefresh projectId={projectId}/>}<span ref={anchor} hidden>{slot&&project&&createPortal(
    <span style={{display:'flex',alignItems:'center'}} role="img" aria-label={project.name} title={project.name}><AppearanceVisual visual={project.visual} fallback={project.presentation.icon} color={project.presentation.color}/></span>,slot)}</span></>;
}

/** Local scope for the compact chat, after ChildTab has verified project membership. */
export function ChildChatAccent({children,threadId=''}:{children:ReactNode;threadId?:string}) {
  const projectId=useChatProjectId();
  return <ChildProjectAccent projectId={projectId} threadId={threadId}>{children}</ChildProjectAccent>;
}

function ChildProjectAccent({projectId,children,threadId}:{projectId:string|null;children:ReactNode;threadId:string}) {
  const project=useProjectPresentation(projectId??'');
  const record=useThreadAppearance(threadId);
  const color=resolveChatAccent(record?.accent,project?.presentation.color);
  const token=color && color!=='stone' ? ACCENT_TOKENS[color] : undefined;
  return <div className="h-full min-h-0" data-wp-neutral-divider="" data-wp-accent={token ? '' : undefined}
    style={token ? {'--wp-accent':projectAccentColor(color!)} as CSSProperties : undefined}>{projectId&&<ProjectRefresh projectId={projectId}/>}{children}</div>;
}

function ProjectRefresh({projectId}:{projectId:string}) {useShellData('project',{projectId});return null;}
