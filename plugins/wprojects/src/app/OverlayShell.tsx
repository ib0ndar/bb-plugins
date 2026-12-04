import {ReadViewport} from './ListState';
import { NewDirectionForm } from './NewDirection';
import { StartChatForm } from './ShellForms';
import { useShellData, useShellNavigation } from '../bb-adapter-app';

import { overlayTitle } from './overlay-routes';
export { overlayTitle } from './overlay-routes';
export function CreationPage({subPath,close}:{subPath:string;close?:()=>void}) {
  const nav=useShellNavigation();const [kind,id,projectId]=subPath.split('/');
  const parentProject=kind==='direction'?projectId:id;
  const done=close??(()=>nav.route(parentProject?`p/${parentProject}/chat`:''));
  return kind==='direction'?<NewDirectionForm coordinatorId={id!} projectId={projectId} onClose={done}/>:<StartPage projectId={id!} replace={kind==='replace'} close={done}/>;
}
function StartPage({projectId,replace,close}:{projectId:string;replace:boolean;close:()=>void}) {
  const read=useShellData('project',{projectId});
  return <div className="wp-shell wp-content wp-start-slot" data-testid="start-slot"><ReadViewport>{read.error?<p role="alert">Could not read project. <button onClick={()=>void read.refresh()}>Retry</button></p>:!read.data?<p role="status">Loading project…</p>:<StartChatForm project={read.data} replace={replace} onClose={close} onSaved={read.refresh}/>}</ReadViewport></div>;
}
