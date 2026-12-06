import { ListSkeleton } from './ListState';
import { Button } from "../components/ui/button";
import { useEffect, useRef, useState } from 'react';
import { useNativeChatOpen, useRootChats, useShellData, useShellRpc } from '../bb-adapter-app';
import { useGuardedNavigation as useShellNavigation } from './navigation-guard';
import { StartChat } from './ShellForms';
import { ProjectContext } from './ProjectContext';
import { ProfilesSummary } from './ProfilesSummary';
import { ShellNotice } from './shell-shared';
import { t } from './strings';

export function ProjectPage({ projectId, view, rootId }: { projectId: string; view?: string; rootId?: string }) {
  const state = useShellData('project', { projectId });
  const roots = useRootChats(projectId);
  const nav = useShellNavigation();
  const call = useShellRpc();
  const [error, setError] = useState('');
  const [start, setStart] = useState<'start' | 'replace' | null>(null);
  const [openingError, setOpeningError] = useState(false);
  const p = state.data;
  const native = useNativeChatOpen();
  const latest = useRef(native); latest.current = native;
  const opened = useRef(false);
  const root = roots.threads.find((t) => t.id === rootId && t.id !== p?.coordinatorId);
  useEffect(() => {
    if (opened.current || !p || state.error || !p.enabled || p.transition || p.coordinatorStatus === 'unavailable' || (view && view !== 'chat')) return;
    if (rootId) {
      if (roots.status !== 'ready' || !root) return;
      opened.current = true;
      latest.current.legacyRoot(projectId, root.id, () => setOpeningError(true));
    } else if (p.coordinatorStatus === 'ready' && p.coordinatorId) {
      opened.current = true;
      latest.current.project(projectId, p.coordinatorId, false, () => setOpeningError(true), undefined, {replaceLegacy:true});
    }
  }, [p, state.error, view, rootId, root, roots.status, projectId]);
  if (!p)
    return (
      <div className="wp-shell wp-content">
        <ShellNotice error={state.error} retry={() => void state.refresh()} />
        {!state.error && <ListSkeleton label="Loading project"/>}
      </div>
    );
  if (!p.enabled)
    return (
      <div className="wp-shell wp-content">
        <h1>{p.name}</h1>
        {/* The board's own words; the button below turns WProjects on, so no command is shown. */}
        <h2>{t('banner.disabled.title')}</h2>
        <p>{t('banner.disabled.body')}</p>
        <ShellNotice error={error} />
        <Button variant="outline" size="default" onClick={() =>
            void call('setup', { projectId })
              .then(() => state.refresh())
              .catch((e) => setError(e.message))
          }>
          Use this project
        </Button>
      </div>
    );
  if (view === 'context')
    return (
      <ProjectContext
        projectId={projectId}
        name={p.name}
        initialTab={rootId}
        profiles={(onDirty) => <ProfilesSummary projectId={projectId} onDirty={onDirty} />}
      />
    );
  if (view && view !== 'chat')
    return (
      <div className="wp-shell wp-content">
        <h1>Page unavailable</h1>
        <Button variant="outline" size="default" onClick={() => nav.route(`p/${projectId}/chat`)}>
          Project chat
        </Button>
      </div>
    );
  return (
      <main className="wp-shell wp-chat-page">
        <ShellNotice error={error} />
        <ShellNotice error={state.error || p.notice} retry={() => void state.refresh()} />
        <ShellNotice error={p.presentationNotice} />
        {state.error ? null : p.transition ? (
          <div className="wp-content">
            <h2>Replacement in progress</h2>
            <p>Continue the existing transaction; no new candidate will be created.</p>
            <Button variant="outline" size="default" onClick={() =>
                void call('coordinator', { projectId, recover: true })
                  .then(() => state.refresh())
                  .catch((e) => setError(e.message))
              }>
              Recover replacement
            </Button>
            {p.canCancelTransition && (
              <Button variant="outline" size="default" onClick={() =>
                  void call('coordinator', { projectId, recover: true, cancel: true })
                    .then(() => state.refresh())
                    .catch((e) => setError(e.message))
                }>
                Cancel recovery
              </Button>
            )}
            <ShellNotice error={error} />
          </div>
        ) : p.coordinatorStatus === 'unavailable' ? (
          <div className="wp-content"><h2>Project chat lookup unavailable</h2><Button variant="outline" size="default" onClick={() => void state.refresh()}>Try again</Button></div>
        ) : rootId && roots.status === 'error' ? (
          <div className="wp-content"><h2>Chat lookup unavailable</h2><Button variant="outline" size="default" onClick={() => window.location.reload()}>Try again</Button></div>
        ) : rootId && roots.status === 'loading' ? (
          <div className="wp-content"><ListSkeleton label="Loading chat"/></div>
        ) : rootId && !root ? (
          <div className="wp-content">
            <h2>Chat unavailable</h2>
            <p>This link does not name a root Chat in this project.</p><Button variant="outline" size="default" onClick={() => nav.route(`p/${projectId}/chat`)}>Project chat</Button>
          </div>
        ) : openingError ? (
          <div className="wp-content"><p role="alert">Could not open the conversation.</p><Button variant="outline" size="default" onClick={() => nav.route('')}>Projects</Button></div>
        ) : (rootId && root || !rootId && p.coordinatorStatus === 'ready' && p.coordinatorId) && !state.error ? (
          <div className="wp-content"><p role="status">Opening Project chat…</p><Button variant="outline" size="default" onClick={() => nav.route('')}>Projects</Button></div>
        ) : (
          <div className="wp-content wp-list-state" data-testid="project-setup">
            <h1>{p.name}</h1>
            <h2>
              {p.coordinatorStatus === 'missing'
                ? 'Project chat unavailable'
                : 'Ready to start Project chat'}
            </h2>
            <p>
              {p.coordinatorStatus === 'missing'
                ? 'The configured Project chat could not be found. Its history and project files are retained.'
                : 'Choose live execution options before starting.'}
            </p>
            {p.coordinatorStatus === 'none' && (
              <Button variant="default" size="lg" onClick={() => setStart('start')}>
                Start Project chat
              </Button>
            )}
            {p.coordinatorStatus === 'missing' && (
              <Button variant="outline" size="default" onClick={() => setStart('replace')}>
                Replace Project chat…
              </Button>
            )}
          </div>
        )}
        {start && (
          <StartChat project={p} replace={start === 'replace'} onClose={() => setStart(null)} onSaved={state.refresh} />
        )}
      </main>
  );
}
