import { CreationPage, overlayTitle } from './OverlayShell';
import { NewProject } from './ShellForms';
import { ProfileCatalog } from './ProfileCatalog';
import { Welcome } from './Landing';
import { ProjectPage } from './ProjectPage';
import { routeParts } from './shell-shared';
import { ProjectsSidebar } from './Sidebar';
import { usePublishedProject, usePublishedProjectId } from './shell-selection';
import './shell.css';

export { ShellNotice, routeParts } from './shell-shared';
export { ProjectsHeader } from './ShellHeader';

export function ProjectsThreadList({activeThreadId,activeProjectId,onNavigate}:{activeThreadId:string|null;activeProjectId:string|null;onNavigate:()=>void}) {
  const pageProjectId=usePublishedProjectId();
  return <ProjectsSidebar activeThreadId={activeThreadId} activeProjectId={activeProjectId??pageProjectId} onNavigate={onNavigate}/>;
}

export function ProjectsPage({ subPath }: { subPath: string }) {
  const { projectId, view, rootId } = routeParts(subPath);
  usePublishedProject(projectId??null);
  if (/^(direction|start|replace)\//.test(subPath)&&overlayTitle(subPath))return <CreationPage subPath={subPath}/>;
  if (subPath === 'profiles') return <ProfileCatalog />;
  if (subPath === 'new') return <NewProject />;
  if (subPath === 'existing') return <Welcome key="existing" initialExisting />;
  if (projectId)
    return (
      <ProjectPage
        key={`${projectId}/${view ?? 'chat'}/${view==='context'?'':rootId ?? ''}`}
        projectId={projectId}
        view={view}
        rootId={rootId}
      />
    );
  if (subPath)
    return (
      <div className="wp-shell wp-content">
        <h1>Project unavailable</h1>
        <p>Invalid Projects link.</p>
      </div>
    );
  return <Welcome />;
}

export function ProjectsModal({params,close}:{params:unknown;compact:boolean;close:()=>void}) {
  const path=params && typeof params==='object' && 'subPath' in params ? params.subPath : null;
  if(typeof path!=='string'||!overlayTitle(path))return <p role="alert">Page unavailable</p>;
  return /^(direction|start|replace)\//.test(path)?<CreationPage subPath={path} close={close}/>:<ProjectsPage subPath={path}/>;
}
