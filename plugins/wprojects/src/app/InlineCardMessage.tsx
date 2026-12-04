import type {ReactNode} from 'react';
import './thread-card.css';
/** Recovery and loading retain the same slots as a loaded inline card. */
export function InlineCardMessage({message,action,role='status',testId,children}:{message:ReactNode;action?:ReactNode;role?:'status'|'alert';testId?:string;children?:ReactNode}) {
 return <div className="wp-inline-card relative my-1 min-w-0 rounded-md border border-border bg-card text-sm" data-testid={testId}>
  <div className="wp-card-main"><span className="wp-card-glyph"/><span className="wp-card-unread"/>
   <span className="wp-card-content"><span className="block truncate" role={role}>{message}</span><span className="wp-card-meta"/></span>
  </div><div className="wp-card-side wp-card-recovery">{action}</div>{children}
 </div>;
}
