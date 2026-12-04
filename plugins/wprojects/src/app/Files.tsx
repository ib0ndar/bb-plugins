import {ReadViewport} from './ListState';
import { useState } from 'react';
import { HostFileLink, hostFileLinkAvailable, useShellData } from '../bb-adapter-app';
import './files.css';
const middle=(path:string)=>path.length>64?`${path.slice(0,30)}…${path.slice(-30)}`:path;
function Preview({projectId,sourceIndex,path}:{projectId:string;sourceIndex:number;path:string}) {
 const read=useShellData('projectFile',{projectId,sourceIndex,path});
 if(read.error)return <ReadViewport preview><p role="alert">Could not read {path}. <button onClick={()=>void read.refresh()}>Retry</button></p></ReadViewport>;
 if(!read.data)return <ReadViewport preview><p role="status">Loading…</p></ReadViewport>;
 return <ReadViewport preview><article className="wp-files-preview"><h3>{path}</h3><pre>{read.data.text}</pre>{hostFileLinkAvailable?<HostFileLink hostId={read.data.hostId} path={read.data.path}>Open file</HostFileLink>:<p>Open is unavailable here.</p>}</article></ReadViewport>;
}
function Browser({projectId,sourceIndex,root}:{projectId:string;sourceIndex:number;root:string}) {
 const list=useShellData('projectFiles',{projectId,sourceIndex}); const [path,setPath]=useState<string>();
 if(list.error)return <ReadViewport><p role="alert">Could not read {root}. <button onClick={()=>void list.refresh()}>Retry</button></p></ReadViewport>;
 if(!list.data)return <ReadViewport><p role="status">Loading…</p></ReadViewport>;
 return <ReadViewport><div className="wp-files-browser">{list.data.files.length?<div className="wp-files-list"><ul>{list.data.files.map(file=><li key={file}><button onClick={()=>setPath(file)}>{file}</button></li>)}</ul></div>:<p>This folder has no readable files.</p>}{list.data.truncated&&<p>Showing the first {list.data.files.length} files.</p>}{path&&<Preview key={path} projectId={projectId} sourceIndex={sourceIndex} path={path}/>}</div></ReadViewport>;
}
export function Files({projectId}:{projectId:string}) {
 const sources=useShellData('projectSources',{projectId}); const [open,setOpen]=useState<number>();
 return <section className="wp-files"><h2>Files</h2><p className="wp-muted">Folders Project chat can read. Read-only.</p><ReadViewport>{sources.error?<p role="alert">Could not load sources. <button onClick={()=>void sources.refresh()}>Retry</button></p>:!sources.data?<p role="status">Loading…</p>:sources.data.length===0?<p>No folders connected.</p>:[true,false].map(git=>{const items=sources.data!.filter(item=>item.isGit===git);return items.length?<div className="wp-files-group" key={String(git)}><h3>{git?'Git repos':'Other'} · {items.length}</h3>{items.map(item=><div key={item.index}><button className="wp-files-source" aria-expanded={open===item.index} onClick={()=>setOpen(open===item.index?undefined:item.index)}><span aria-hidden="true">{open===item.index?'▾':'▸'}</span><span className="wp-files-label"><span>{item.path.replace(/\/+$/,'').split('/').pop()||item.path}</span><small title={item.path}>{middle(item.path)}{item.branch?` · ${item.branch}`:''}</small></span><span className="wp-files-badge">{item.hostId}</span></button>{open===item.index&&<Browser key={item.index} projectId={projectId} sourceIndex={item.index} root={item.path}/>}</div>)}</div>:null;})}</ReadViewport></section>;
}
