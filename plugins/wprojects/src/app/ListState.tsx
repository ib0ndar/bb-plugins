import type { ReactNode } from 'react';
import { Button } from '../components/ui/button';
import './list-state.css';

/** Shared list/page anatomy, UI rules §4.6. Technical details stay collapsed. */
export function ListState({what,next,action,children}:{what:string;next:string;action?:{label:string;run:()=>void};children?:ReactNode}) {
  return <div className="wp-list-state"><p>{what}</p><p className="wp-muted">{next}</p>{action&&<Button variant="outline" onClick={action.run}>{action.label}</Button>}{children}</div>;
}
export function ReadError({details,retry,what='Could not load this view.'}:{details:string;retry:()=>void;what?:string}) {
  return <div role="alert"><ListState what={what} next="Try again to refresh this view." action={{label:'Try again',run:retry}}><details><summary>Show details</summary><pre className="wp-error-details">{String(details)}</pre></details></ListState></div>;
}
/** Action failures preserve the actionable message and never invent a retry. */
export function ActionError({message}:{message:string}) {
  return <p role="alert" className="wp-notice">{message}</p>;
}
export function ListSkeleton({label='Loading',rows=3}:{label?:string;rows?:number}) {
  return <div role="status" aria-label={label} className="wp-list-skeleton">{Array.from({length:rows},(_,i)=><div className="wp-skeleton-row" key={i} aria-hidden="true"><span/><span/></div>)}</div>;
}

/** Unknown-cardinality reads keep one scroll viewport in every read state. */
export function ReadViewport({children,preview=false}:{children:ReactNode;preview?:boolean}) {
  return <div className={'wp-read-viewport'+(preview?' wp-read-preview':'')}>{children}</div>;
}
