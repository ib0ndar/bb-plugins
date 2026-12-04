import { ListSkeleton, ListState, ReadError, ReadViewport } from './ListState';
import { useState } from 'react';
import { useShellData, useNativeChatOpen } from '../bb-adapter-app';
import { useAdapter } from './adapter';
import { relativeTime } from './classify';
import { useNow } from './hooks';
import { t } from './strings';
import './memory.css';

export function memoryTopics(text: string) {
  return text.split('\n').flatMap(line => {
    const match = line.match(/\[([^\]]+)\]\(([^)]+)\)\s*(?:[—–-]\s*(.*))?/);
    return match ? [{ title: match[1]!, path: match[2]!, hook: match[3] ?? '' }] : [];
  });
}
const selections = new Map<string, string>();
function Note({projectId, path, title}: {projectId:string; path:string; title:string}) {
  const read = useShellData('brainContext', {projectId, kind:'memory', topic:path});
  if (read.error) return <ReadViewport preview><ReadError what="Could not read note." details={read.error} retry={()=>void read.refresh()}/></ReadViewport>;
  if (!read.data) return <ReadViewport preview><ListSkeleton label="Loading note"/></ReadViewport>;
  return <ReadViewport preview><h2>{title}</h2><div className="wp-memory-filename">{path}</div><pre className="wp-memory-body">{read.data.text}</pre></ReadViewport>;
}
function ago(now:number, then:number) {
  const rel = relativeTime(now, then);
  return rel.key === 'row.time.now' ? t(rel.key) : t(rel.key, {n: rel.n});
}
const firstLine = (text:string) => text.split('\n').find(line => line.trim())?.trim() ?? '';
export function Memory({projectId, coordinatorId}:{projectId:string; coordinatorId?:string}) {
  const native = useNativeChatOpen();
  const openThread = useAdapter().useOpenThread(coordinatorId, projectId);
  const now = useNow();
  const inbox = useShellData('memoryInbox', {projectId});
  const [proposal, setProposal] = useState<string>();
  const index = useShellData('brainContext', {projectId, kind:'memory'});
  const [selected, setSelected] = useState(() => selections.get(projectId));
  const [showNote, setShowNote] = useState(false);
  const topics = memoryTopics(index.data?.text ?? '');
  const entries = inbox.data?.entries ?? [];
  const proposed = entries.find(item => `${item.threadId}/${item.file}` === proposal);
  const active = proposed ? undefined : topics.find(item => item.path === selected) ?? topics[0];
  const sender = (item:{threadId:string; title:string|null}) => <button className="wp-memory-thread" title={item.threadId} onClick={event => { event.stopPropagation(); openThread(item.threadId); }}>{item.title ?? item.threadId}</button>;
  return <section className="wp-memory"><h1>Memory</h1><p className="wp-muted">Notes Project chat keeps for this project. Read-only.</p>
    <ReadViewport>{index.error ? <ReadError what="Could not read memory." details={index.error} retry={()=>void index.refresh()}/> : !index.data || !inbox.data&&!inbox.error ? <ListSkeleton label="Loading memory"/> : topics.length===0&&entries.length===0&&!inbox.error ? <ListState what="No notes yet." next="Ask Project chat to remember something for this project." action={coordinatorId?{label:"Project chat",run:()=>native.project(projectId,coordinatorId)}:undefined}/> :
      <div className={`wp-memory-panes${showNote ? ' wp-memory-show-note' : ''}`}>
        <div className="wp-memory-list" aria-label="Memory notes">
          {inbox.error ? <ReadError what="Could not read the inbox." details={inbox.error} retry={()=>void inbox.refresh()}/> : entries.length > 0 && <div className="wp-memory-inbox" aria-label="Memory inbox">
            <h2>Inbox · {inbox.data!.total}</h2><p className="wp-muted">Proposed by tasks. Project chat accepts or drops them.</p>
            {entries.map(item => { const key = `${item.threadId}/${item.file}`; return <div key={key} className="wp-memory-row wp-memory-proposal" role="button" tabIndex={0} aria-pressed={proposal === key}
              onClick={() => { setProposal(key); setShowNote(true); }} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setProposal(key); setShowNote(true); } }}>
              <span className="wp-memory-clamp">{firstLine(item.text) || item.file}</span><small>{sender(item)} · {ago(now, item.at)}</small></div>; })}
          </div>}
          {!index.data ? <p className="wp-muted">Loading…</p> : topics.length === 0 ? <p className="wp-muted">No notes yet.</p> : topics.map((item, i) => <button key={`${item.path}-${i}`} className="wp-memory-row" aria-pressed={active === item} onClick={() => { selections.set(projectId,item.path); setSelected(item.path); setProposal(undefined); setShowNote(true); }}><span>{item.title}</span>{item.hook && <small>{item.hook}</small>}</button>)}
        </div>
        <div className="wp-memory-content"><button className="wp-memory-back" onClick={() => setShowNote(false)}>‹ Memory</button>
          {proposed ? <><h2>Proposed memory</h2><div className="wp-memory-filename">from {sender(proposed)} · {proposed.file}</div><pre className="wp-memory-body">{proposed.text}</pre></> :
          !index.data ? <p className="wp-muted">Loading…</p> : active ? <Note key={active.path} projectId={projectId} path={active.path} title={active.title}/> : <p className="wp-muted">Project chat saves notes here when you ask it to remember something.</p>}
        </div>
      </div>}</ReadViewport>
  </section>;
}
