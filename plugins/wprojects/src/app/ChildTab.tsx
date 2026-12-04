import {useCallback, useState} from 'react';
import {ArrowLeft} from 'lucide-react';
import {ChildChat, useShellRpc, useChildAccess, useBackToThreads} from '../bb-adapter-app';
import {useAdapter} from './adapter';
import {ReportView} from './ReportView';
import {StatusMark} from './StatusMark';
import {t} from './strings';
import {ChildChatAccent} from './ProjectAccent';

function ResolvedBanner({marks,threadId}:{marks:ReturnType<ReturnType<typeof useAdapter>['useResolved']>;threadId:string}) {
  const [pending,setPending]=useState(false);
  const [failed,setFailed]=useState(false);
  const reopen=()=>{setPending(true);setFailed(false);marks.setResolved(threadId,false).catch(()=>setFailed(true)).finally(()=>setPending(false));};
  return <div className="wp-resolved-banner" role="status"><StatusMark state="resolved"/><span>{t('banner.resolved.text')}</span><button type="button" disabled={pending} onClick={reopen}>{t('banner.resolved.reopen')}</button>{failed && <p role="alert" className="w-full">{t('banner.resolved.failed')}</p>}</div>;
}

export function ChildTab({coordinatorId,params}:{coordinatorId:string;params:unknown}) {
  const value = typeof params === 'object' && params !== null ? params as Record<string,unknown> : {};
  const threadId = typeof value.threadId === 'string' && /^thr_[a-zA-Z0-9]+$/.test(value.threadId) ? value.threadId : '';
  const turn = value.turn === undefined ? undefined : typeof value.turn === 'number' && Number.isSafeInteger(value.turn) && value.turn >= 0 ? value.turn : null;
  const [retry,setRetry]=useState<null | (()=>void)>(null);
  const adapter=useAdapter();
  const member=useChildAccess(coordinatorId,threadId);
  const back=useBackToThreads();
  const threads=adapter.useProjectThreads(coordinatorId,false,true);
  const title=threads.status === 'ready' ? threads.threads.find(thread=>thread.id===threadId)?.title?.trim() || 'Task' : 'Task';
  const marks=adapter.useResolved(threadId && member.status==='ready' ? [threadId] : [], true);
  const openThread=adapter.useOpenThread(coordinatorId);
  const call=useShellRpc();
  const load=useCallback((id:string,n:number)=>call('reportAt',{coordinatorId,threadId:id,turn:n}),[call,coordinatorId]);
  if (!threadId || turn === null) return <p className="p-4">Open this task from Tasks</p>;
  const backButton=<button type="button" aria-label="Back to tasks" title="Back to tasks" className="shrink-0 text-muted-foreground hover:text-foreground" onClick={back}><ArrowLeft size={16}/></button>;
  const resolved=marks.status==='ready' && marks.verified?.[threadId]===true && marks.marks[threadId]===true;
  const openChat=()=>{setRetry(null);openThread(threadId,{target:'panel',title,onError:()=>setRetry(()=>openChat)});};
  return <div data-testid="child-tab" data-thread-id={threadId} className="wp-child-tab flex h-full min-h-0 flex-col"><div className="wp-child-header border-b border-border p-2"><div className="flex min-w-0 items-center gap-2">{backButton}<span className="min-w-0 flex-1 truncate" title={title}>{title}</span></div>{retry && <p role="alert">Could not open the task. Try again. <button type="button" onClick={retry}>Retry</button></p>}</div><div className="wp-child-body min-h-0 flex-1">{member.status==='loading' ? <p role="status" className="p-4">Checking task…</p> : member.status!=='ready' ? <p role="alert" className="p-4">Could not open the task. Try again. <button type="button" onClick={()=>void member.refresh()}>Retry</button></p> : turn === undefined ? <ChildChatAccent threadId={threadId}><ChildChat threadId={threadId} readOnly={resolved}/></ChildChatAccent> : <ReportView threadId={threadId} turn={turn} load={load} onClose={openChat} onOpenThread={openChat}/>}</div><div className="wp-child-footer">{member.status==='ready' && resolved && <ResolvedBanner marks={marks} threadId={threadId}/>}</div></div>;
}
