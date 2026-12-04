import type {CSSProperties} from 'react';
import {COLORS,type AppearanceValue} from '../appearance-contract';
import {useAppearanceProjectId,useProjectPresentation,useShellData} from '../bb-adapter-app';
import {ACCENT_TOKENS,projectAccentColor,resolveChatAccent} from './project-accent';
export function ThreadAccentControls({threadId,accent,onChange}:{threadId:string;accent:AppearanceValue['accent'];onChange:(accent:AppearanceValue['accent'])=>void}) {
  const projectId=useAppearanceProjectId(threadId);
  const project=useProjectPresentation(projectId??'');
  const color=resolveChatAccent(accent,project?.presentation.color);
  const tinted=!!color&&color!=='stone'&&!!ACCENT_TOKENS[color];
  return <fieldset><legend>Accent colour</legend>
    <select aria-label="Accent colour" value={accent==='neutral'?'neutral':accent?'custom':'inherit'} onChange={e=>onChange(e.target.value==='inherit'?undefined:e.target.value==='neutral'?'neutral':'plum')}>
      <option value="inherit">{projectId?'Use project colour':'Default'}</option><option value="neutral">Neutral</option><option value="custom">Custom colour</option>
    </select>
    {accent&&accent!=='neutral'&&<div className="wp-colours">{COLORS.map(color=><label className="wp-choice wp-colour-choice" key={color}><input type="radio" name="appearance-accent" aria-label={color} checked={accent===color} onChange={()=>onChange(color)}/><span className={`wp-colour-dot wp-colour-${color}`} aria-hidden="true"/></label>)}</div>}
    {projectId&&<ProjectRefresh projectId={projectId}/>}<p className="wp-muted">Images and emoji keep their own colours.</p>
    <div className="wp-accent-preview" data-wp-accent={tinted?'':undefined} style={tinted?{'--wp-accent':projectAccentColor(color!)} as CSSProperties:undefined}>
      <div data-message-column><div className="ml-auto"><div className="border-border-seam wp-accent-preview-message">Your message</div></div></div>
      <div data-composer-box><form className="rounded-xl" onSubmit={e=>e.preventDefault()}><input aria-label="Accent preview" placeholder="Ask a follow-up…" readOnly/></form></div>
    </div>
  </fieldset>;
}

function ProjectRefresh({projectId}:{projectId:string}) {useShellData('project',{projectId});return null;}
