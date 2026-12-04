import { Button } from "../components/ui/button";
import { AppearanceVisual } from './AppearanceVisual';
import { useState } from 'react';
import { ProjectIcon, ShellIcon, useShellData } from '../bb-adapter-app';
import { useGuardedNavigation as useShellNavigation } from './navigation-guard';
import { IdentityEditor } from './ShellForms';
import { t } from './strings';
import { menuAction, menuKey, routeParts } from './shell-shared';

export function ProjectsHeader({ subPath }: { subPath: string }) {
  const { projectId } = routeParts(subPath);
  return projectId ? <ProjectHeader key={projectId} projectId={projectId} /> : null;
}
function ProjectHeader({ projectId }: { projectId: string }) {
  const state = useShellData('project', { projectId });
  const p = state.data;
  const nav = useShellNavigation();
  const [editing, setEditing] = useState(false);
  if (!p) return null;
  return (
    <div className="wp-shell wp-header">
      <details className="wp-menu wp-header-project" onKeyDown={menuKey}>
        <summary
          className="wp-header-name"
          aria-label={t('navigation.projectActions', { name: p.name })}
        >
          <AppearanceVisual visual={p.visual} fallback={p.presentation.icon} color={p.presentation.color}/>
          <span>{p.name}</span>
        </summary>
        <div className="wp-menu-content" onClick={menuAction}>
          <button onClick={() => nav.route(`p/${projectId}/context/profiles`)}>Task profiles</button>
          <button onClick={() => setEditing(true)}>
            Appearance
          </button>
          <button onClick={() => nav.route('')}>Projects</button>
        </div>
      </details>
      {p.enabled&&<Button variant="ghost" size="icon" asChild><button type="button" aria-label={t('navigation.projectSettings')} title={t('navigation.projectSettings')} onClick={()=>nav.route(`p/${projectId}/context/instructions`)}><ShellIcon name="Settings"/></button></Button>}
      {editing && <IdentityEditor project={p} onClose={() => setEditing(false)} onSaved={state.refresh} />}{' '}
    </div>
  );
}
