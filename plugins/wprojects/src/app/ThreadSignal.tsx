import type { OutcomeView, ProjectThread } from '../types';
import { rowIndicator, type RowIndicator } from './thread-signal';
import { StatusMark } from './StatusMark';
import { UnreadMarker } from './UnreadMarker';
export function ThreadIndicator({thread,outcome,resolved=false}:{thread:ProjectThread;outcome?:OutcomeView;resolved?:boolean}) {
 return <><StatusIndicator signal={rowIndicator(thread,outcome,resolved)}/>{thread.isUnread && <UnreadMarker/>}</>;
}
export function StatusIndicator({signal}:{signal:RowIndicator}) { return signal ? <StatusMark state={signal}/> : null; }
