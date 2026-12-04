import { Button } from "../components/ui/button";
import {ReadViewport} from './ListState';
import { useEffect, useState } from 'react';

type Report = {text: string | null; truncated: boolean};
type State = {kind:'loading'} | {kind:'error'} | {kind:'ready'; report:Report | null};

export function ReportView({threadId, turn, load, onClose, onOpenThread}: {
  threadId:string; turn:number;
  load:(threadId:string, turn:number) => Promise<Report | null>;
  onClose:() => void; onOpenThread:(threadId:string) => void;
}) {
  const [state, setState] = useState<State>({kind:'loading'});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setState({kind:'loading'});
    void load(threadId, turn).then(report => { if (current) setState({kind:'ready',report}); }, () => { if (current) setState({kind:'error'}); });
    return () => { current = false; };
  }, [threadId,turn,load,attempt]);
  return <section aria-label="Report" className="min-w-0 rounded border border-border bg-background p-4 text-foreground" onKeyDown={event => { if (event.key === 'Escape') {event.stopPropagation();onClose();} }}>
    <div className="flex items-center justify-between gap-2"><h2 className="min-w-0 break-all">Report · {threadId} · turn {turn}</h2><Button variant="outline" size="sm" onClick={onClose}>Close</Button></div>
    <ReadViewport preview>{state.kind === 'loading' && <p role="status">Loading report…</p>}
    {state.kind === 'error' && <div role="alert"><p>Could not load report. Try again.</p><Button variant="outline" size="sm" onClick={() => setAttempt(n => n+1)}>Retry</Button></div>}
    {state.kind === 'ready' && (state.report ? <><pre className="whitespace-pre-wrap break-words">{state.report.text ?? 'No assistant text'}</pre>{state.report.truncated && <p>Report truncated</p>}</> : <p>Report unavailable</p>)}
    </ReadViewport><Button variant="outline" size="sm" onClick={() => onOpenThread(threadId)}>Open thread</Button>
  </section>;
}
