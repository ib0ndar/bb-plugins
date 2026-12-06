import {ChatMark} from './ChatMark';
import { ChevronDown } from 'lucide-react';
import { ShellIcon } from '../bb-adapter-app';

const chevron = { size:12, strokeWidth:1.75, 'aria-hidden':true } as const;

/** Tier 1: a section label. The line runs from the label to the action and breaks into a
 * dash when the section is closed, so closing never adds a second control to the row. No count (owner, 2026-12-06). */
export function SectionHeader({label,open,onToggle,action,needsOwner}:{needsOwner?:boolean;label:string;open?:boolean;onToggle?:()=>void;action?:{label:string;onClick:()=>void}}) {
  const closed=open===false;
  const inner=<>
    <span className="wp-hd-label">{label}</span>
    {needsOwner&&<ChatMark mark="needsYou"/>}
    <span className="wp-hd-rule" aria-hidden="true"/>
  </>;
  return <div className={`wp-hd wp-hd-1${closed?' wp-hd-closed':''}`}>
    {onToggle
      ? <button className="wp-hd-main" aria-expanded={!closed} onClick={onToggle}>{inner}</button>
      : <h2 className="wp-hd-main">{inner}</h2>}
    {action&&<button className="wp-slot wp-slot-always" aria-label={action.label} onClick={action.onClick}><ShellIcon name="Plus"/></button>}
  </div>;
}

/** Tier 2: a group that holds a list, such as "Today". No count (owner, 2026-12-06). */
export function GroupHeader({label,open,onToggle}:{label:string;open:boolean;onToggle:()=>void}) {
  return <div className="wp-row wp-hd wp-hd-2">
    <button className="wp-hd-main" aria-expanded={open} onClick={onToggle}><span className="wp-hd-label">{label}</span></button>
  </div>;
}

/** One row for every "there is more here" control: Show more, Show less and Archived.
 * Same height, font and colour everywhere; no hidden count (owner, 2026-12-05). */
export function ToggleRow({label,expanded,ariaLabel,onClick,needsOwner}:{needsOwner?:boolean;label:string;expanded:boolean;ariaLabel:string;onClick:()=>void}) {
  return <button className="wp-toggle-row" aria-label={ariaLabel} aria-expanded={expanded} onClick={onClick}>
    <ChevronDown {...chevron} className={expanded?'wp-toggle-open':undefined}/>
    <span className="wp-toggle-label">{label}</span>{needsOwner&&<ChatMark mark="needsYou"/>}
  </button>;
}
