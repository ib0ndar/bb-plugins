import {ChatMark} from './ChatMark';
import { ChevronDown } from 'lucide-react';
import { ShellIcon } from '../bb-adapter-app';
import { t } from './strings';

const chevron = { size:12, strokeWidth:1.75, 'aria-hidden':true } as const;

function Count({value}:{value:number|string}) {
  return <><span className="wp-hd-dot" aria-hidden="true"/><span className="wp-hd-count">{value}</span></>;
}

/** Tier 1: a section label. The line runs from the label to the action and breaks into a
 * dash when the section is closed, so closing never adds a second control to the row. */
export function SectionHeader({label,count,open,onToggle,action,needsOwner}:{needsOwner?:boolean;label:string;count?:number;open?:boolean;onToggle?:()=>void;action?:{label:string;onClick:()=>void}}) {
  const closed=open===false;
  const inner=<>
    <span className="wp-hd-label">{label}</span>
    {needsOwner&&<ChatMark mark="needsYou"/>}
    {closed&&count!==undefined&&<Count value={count}/>}
    <span className="wp-hd-rule" aria-hidden="true"/>
  </>;
  return <div className={`wp-hd wp-hd-1${closed?' wp-hd-closed':''}`}>
    {onToggle
      ? <button className="wp-hd-main" aria-expanded={!closed} aria-label={closed&&count!==undefined?`${label}, ${count}`:label} onClick={onToggle}>{inner}</button>
      : <h2 className="wp-hd-main">{inner}</h2>}
    {action&&<button className="wp-slot wp-slot-always" aria-label={action.label} onClick={action.onClick}><ShellIcon name="Plus"/></button>}
  </div>;
}

/** Tier 2: a group that holds a list. The count always sits in the label — "Today · 18" —
 * so the right column stays free for row metadata. */
export function GroupHeader({label,count,open,onToggle}:{label:string;count:number|string;open:boolean;onToggle:()=>void}) {
  return <div className="wp-row wp-hd wp-hd-2">
    <button className="wp-hd-main" aria-expanded={open} aria-label={t('navigation.groupCount',{label,count})} onClick={onToggle}><span className="wp-hd-label">{label}</span><Count value={count}/></button>
  </div>;
}

/** One row for every "there is more here" control: Show more, Show less and Archived.
 * Same height, font and colour everywhere; the hidden count sits in the right column. */
export function ToggleRow({label,count,expanded,ariaLabel,onClick,needsOwner}:{needsOwner?:boolean;label:string;count?:number|string;expanded:boolean;ariaLabel:string;onClick:()=>void}) {
  return <button className="wp-toggle-row" aria-label={ariaLabel} aria-expanded={expanded} onClick={onClick}>
    <ChevronDown {...chevron} className={expanded?'wp-toggle-open':undefined}/>
    <span className="wp-toggle-label">{label}</span>{needsOwner&&<ChatMark mark="needsYou"/>}
    {count!==undefined&&<><span className="wp-toggle-dot" aria-hidden="true"/><span className="wp-toggle-count">{count}</span></>}
  </button>;
}
