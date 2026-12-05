import type {ChatMark as Mark} from '../thread-turn';

export const markLabels: Record<Mark,string> = {needsYou:'Needs you', failed:'Failed', working:'Working', finished:'Finished · Unread', unread:'Unread'};
export function ChatMark({mark}:{mark:Mark|null}) {
  return mark ? <span role="img" aria-label={markLabels[mark]} className="wp-chat-mark" data-mark={mark}/> : null;
}
