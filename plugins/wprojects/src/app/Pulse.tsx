import {t} from "./strings";
import { StatusMark } from './StatusMark';
import { pulseItems, taskCountItems, type AgentCounts, type RunningSlots } from './pulse-model';
import './pulse.css';
export function Pulse({agents,running,compact=false,markSize=12,countsOnly=false}:{agents?:AgentCounts;running?:RunningSlots;compact?:boolean;markSize?:number;countsOnly?:boolean}) {
 const items=countsOnly?taskCountItems(agents):pulseItems(agents,running);
 return <span role={!items.length&&agents?undefined:"img"} aria-hidden={!items.length&&agents?true:undefined} aria-label={[!agents?t("pulse.unavailable"):undefined,...items.map(item=>item.text)].filter(Boolean).join(", ")} className={`wp-pulse ${countsOnly?'wp-pulse-counts':''} ${compact?'wp-pulse-compact':''}`}>
  {!agents&&<span className="text-muted-foreground">{t("pulse.unknown")}</span>}
  {items.map((item,i)=><span key={item.state} aria-hidden="true" className="wp-pulse-item" data-pulse-state={item.state} title={countsOnly?item.text:undefined} data-muted={"muted" in item&&item.muted || undefined}>
   {!countsOnly&&i>0 && <span aria-hidden="true" className="wp-pulse-separator">·</span>}
   {item.state!=='waiting' && <StatusMark state={item.state} size={markSize}/>}{countsOnly?<span>{item.count}</span>:<><span className="wp-pulse-full">{item.text}</span><span aria-hidden="true" className="wp-pulse-short">{"short" in item?item.short ?? item.count:item.count}</span></>}
  </span>)}
 </span>;
}
