// Task Board v1.2 git icon, its line-2 readout and the landing track. Presentation only: every stage, badge and
// track decision comes from git-state.ts.
import {Fragment,type FocusEvent,type MouseEvent} from 'react';
import {GIT_BADGES,GIT_SHAPES,landingTrack,type GitStage} from './git-state';
import {OCTICONS,type OcticonName} from './octicons';
import {useAdapter} from './adapter';
import {t} from './strings';

export const gitText=(stage:GitStage)=>`${stage.lead} · ${stage.detail}`;
const readTone=(stage:GitStage)=>stage.badge?GIT_BADGES[stage.badge].tone:GIT_SHAPES[stage.shape].tone;
function Octicon({name,size=16}:{name:OcticonName;size?:number}){return <svg className="wp-octicon" viewBox="0 0 16 16" width={size} height={size} fill="currentColor" aria-hidden="true" focusable="false"><path d={OCTICONS[name]}/></svg>;}

/** One Octicon in the shape's tone plus an optional corner badge; no text at rest. A link to the PR when there is one,
 * otherwise focusable without being a link. A click never reaches the row (plan toggle, chat). */
export function GitIcon({stage,active,onRead,title}:{stage:GitStage;active:boolean;onRead:(on:boolean)=>void;title?:boolean}){
 const {UrlLink}=useAdapter(),shape=GIT_SHAPES[stage.shape],badge=stage.badge&&GIT_BADGES[stage.badge],label=gitText(stage);
 const props={className:'wp-git-icon','data-testid':'git-icon','data-tone':shape.tone,'data-shape':stage.shape,'data-badge':stage.badge,'data-scrub':active||undefined,'aria-label':label,title:title?label:undefined,
  onPointerEnter:()=>onRead(true),onPointerLeave:()=>onRead(false),onFocus:(_:FocusEvent)=>onRead(true),onBlur:(_:FocusEvent)=>onRead(false),onClick:(event:MouseEvent)=>event.stopPropagation()};
 const body=<><Octicon name={shape.icon}/>{badge&&<span className="wp-git-badge" data-tone={badge.tone} data-badge={stage.badge}>{badge.icon?<Octicon name={badge.icon} size={10}/>:<i/>}</span>}</>;
 return stage.url?<UrlLink href={stage.url} {...props}>{body}</UrlLink>:<span role="img" tabIndex={0} {...props}>{body}</span>;
}

/** `<lead> · <detail>` in the scrub slot; only the detail shrinks. */
export function GitReadout({stage}:{stage:GitStage}){
 return <span className="wp-scrub" data-testid="scrub-readout"><span className="wp-scrub-mark" data-tone={readTone(stage)}>{stage.lead}</span><span className="wp-scrub-text">· {stage.detail}</span></span>;
}

/** Edits · Commit · PR · CI · Merge, joined by short lines, then the readout text: the last line of the open plan. */
export function LandingTrack({stage,highlight}:{stage:GitStage;highlight:boolean}){
 return <div className="wp-landing" data-testid="landing-track" role="group" aria-label={t('git.landing')} data-scrub={highlight||undefined}>
  {landingTrack(stage).map((node,i)=><Fragment key={i}>{i>0&&<span className="wp-landing-line" data-reached={node.reached||undefined}/>}<span className="wp-landing-node" data-tone={node.tone}><Octicon name={node.icon} size={13}/></span></Fragment>)}
  <span className="wp-landing-text"><span data-tone={readTone(stage)}>{stage.lead}</span> · {stage.detail}</span>
 </div>;
}
