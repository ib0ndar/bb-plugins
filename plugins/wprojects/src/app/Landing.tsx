import { ListSkeleton, ReadViewport } from './ListState';
import { Button } from "../components/ui/button";
import { Pulse } from './Pulse';
import { AppearanceVisual } from './AppearanceVisual';
import { useState } from 'react';
import { ProjectIcon, useNativeChatOpen, useShellData, useShellRpc } from '../bb-adapter-app';
import type { ShellProject } from '../shell-contract';
import { useGuardedNavigation as useShellNavigation } from './navigation-guard';
import { useMounted } from './hooks';
import { t } from './strings';
import { menuAction, menuKey, ordered, ShellNotice } from './shell-shared';

export function Welcome({ initialExisting = false }: { initialExisting?: boolean }) {
  const mounted = useMounted();
  const roster = useShellData('roster', {});
  const nav = useShellNavigation();
  const native = useNativeChatOpen();
  const [existing, setExisting] = useState(initialExisting);
  const [selected, setSelected] = useState<string | null>(null);
  const call = useShellRpc();
  const [error, setError] = useState('');
  const openProject = (p:ShellProject) => {
    if (p.enabled && !p.transition && p.coordinatorStatus==='ready' && p.coordinatorId)
      native.project(p.id,p.coordinatorId,false,()=>setError('Could not open the conversation.'));
    else nav.route(`p/${p.id}/chat`);
  };
  return (
    <main className="wp-shell wp-content wp-welcome">
      <h1>Your projects</h1>
      <p className="wp-muted">One Project chat to coordinate work. Tasks keep each result beside the conversation.</p>
      <div className="wp-actions">
        <Button variant="outline" size="default" onClick={() => nav.route('profiles')}>Profiles</Button>
        <Button variant="default" size="default" onClick={() => nav.route('new')}>
          {t('navigation.newProject')}
        </Button>
        {existing ? (
          <Button variant="outline" size="default" onClick={() => {
              setExisting(false);
              setSelected(null);
            }}>
            {t('common.cancel')}
          </Button>
        ) : (
          <details className="wp-menu" onKeyDown={menuKey}>
            <Button variant="outline" size="default" asChild><summary >{t('navigation.moreActions')}</summary></Button>
            <div className="wp-menu-content" onClick={menuAction}>
              <button onClick={()=>nav.newChat()}>{t('navigation.newChat')}</button>
              <button onClick={() => setExisting(true)}>{t('navigation.useExisting')}</button>
            </div>
          </details>
        )}
      </div>
      <ShellNotice error={error}/>
      <ReadViewport><ShellNotice error={roster.error} retry={() => void roster.refresh()} />{!roster.data ? (
        !roster.error&&<ListSkeleton label="Loading projects"/>
      ) : (
        <div className="wp-project-grid">
          {ordered(roster.data.projects, roster.data.preferences)
            .filter((p) => existing || p.enabled)
            .map((p) => (
              <div key={p.id} className="wp-landing-project">
                <button
                className={`wp-project-tile ${existing && selected === p.id ? 'wp-selected' : ''}`}
                onClick={() => {
                  if (existing) setSelected(p.id);
                  else openProject(p);
                }}
              >
                <AppearanceVisual visual={p.visual} fallback={p.presentation.icon} color={p.presentation.color}/>
                <span className="wp-project-meta">
                  <strong>{p.name}</strong>
                  {existing ? (
                    <span className="wp-muted">{selected === p.id ? 'Selected' : 'Select project'}</span>
                  ) : p.coordinatorStatus === 'ready' ? null : (
                    <span className="wp-muted">{p.enabled ? 'Ready to set up' : 'WProjects is off'}</span>
                  )}
                  {!existing && !roster.error && p.agents && <Pulse agents={p.agents} running={p.running}/>}
                  {p.notice && <span>{p.notice}</span>}
                </span>
              </button>
              {!existing && <button className="wp-landing-settings" aria-label={t('navigation.projectSettingsFor', { name: p.name })} onClick={() => nav.route(`p/${p.id}/context/instructions`)}>{t('navigation.projectSettings')}</button>}
              </div>
            ))}
        </div>
      )}
      </ReadViewport>
      {existing && (
        <Button variant="outline" size="default" disabled={!selected} onClick={() => {
            if (!selected) return;
            void call('setup', { projectId: selected })
              .then((project) => {
                if (mounted.current) openProject(project);
              })
              .catch((e) => {
                if (mounted.current) setError(e.message);
              });
          }}>
          {t('navigation.useThis')}
        </Button>
      )}
      {roster.data && !roster.data.projects.some((p) => p.enabled) && !existing && (
        <p>No projects yet. Create one or use an existing bb project.</p>
      )}
    </main>
  );
}
