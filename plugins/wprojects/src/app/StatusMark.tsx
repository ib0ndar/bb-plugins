import type { OwnerState } from '../server/disposition';
import { t } from './strings';
import './status.css';
export const STATE_WORD = { needsYou: 'panel.group.needsYou', failed: 'panel.group.failed', working: 'panel.group.working', ready: 'panel.group.ready', waiting: 'panel.group.waiting', resolved: 'panel.group.resolved' } as const;
export function StatusMark({state, size = 14}: {state: OwnerState | 'unread' | 'unknown'; size?: number}) {
  if (state === 'unknown') return null;
  return <svg role="img" aria-label={t(state==='unread'?'rows.unread':STATE_WORD[state])} className="wp-status-mark" data-state={state} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
    <circle cx="8" cy="8" fill={state==='unread'?'currentColor':'none'} r="6.5" opacity={state === 'working' ? .25 : state === 'ready' ? .7 : state === 'resolved' ? .5 : undefined} strokeDasharray={state === 'waiting' ? '2 2.2' : undefined}/>
    {state === 'needsYou' ? <circle cx="8" cy="8" r="3" fill="currentColor" stroke="none"/> :
      state === 'failed' ? <path d="m5.5 5.5 5 5m0-5-5 5"/> :
      state === 'working' ? <path d="M8 1.5a6.5 6.5 0 0 1 6.5 6.5" strokeLinecap="round"/> :
      state === 'resolved' ? <path d="m5 8.2 2.2 2.2L11 5.8" strokeLinecap="round" strokeLinejoin="round"/> : null}
  </svg>;
}
