import {ReadViewport} from './ListState';
import { useEffect, useState } from 'react';
import { useShellData } from '../bb-adapter-app';
import { useAdapter } from './adapter';
import { relativeTime } from './classify';
import { useNow } from './hooks';
import { t } from './strings';
import type { ShellRpc } from '../shell-contract';
import './library.css';

type Group = ShellRpc['libraryList']['output']['groups'][number];
type File = Group['files'][number];

const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`;
const ago = (now: number, then: number) => { const rel = relativeTime(now, then); return rel.key === 'row.time.now' ? t(rel.key) : t(rel.key, { n: rel.n }); };
const keyOf = (file: File) => `${file.threadId ?? file.folder}/${file.path}`;
const subline = (file: File) => file.role === 'brain' ? `${file.folder}/` : `${t(`library.role.${file.role}`)} · ${file.threadTitle ?? file.threadId}`;

function Preview({ projectId, file, coordinatorId }: { projectId: string; file: File; coordinatorId?: string }) {
  const openThread = useAdapter().useOpenThread(coordinatorId, projectId);
  const read = useShellData('libraryFile', file.threadId ? { projectId, threadId: file.threadId, path: file.path } : { projectId, folder: file.folder!, path: file.path }, { poll: false, events: false });
  const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
  useEffect(() => { if (copy !== 'done') return; const timer = setTimeout(() => setCopy('idle'), 2000); return () => clearTimeout(timer); }, [copy]);
  const copyPath = () => { void (navigator.clipboard?.writeText(file.absolutePath).then(() => setCopy('done'), () => setCopy('failed')) ?? Promise.resolve().then(() => setCopy('failed'))); };
  const body = read.error ? <p role="alert">{t('library.readError', { name: file.name })} <button onClick={() => void read.refresh()}>{t('library.retry')}</button></p>
    : !read.data ? <p role="status">{t('library.loading')}</p>
    : read.data.kind === 'text' ? <pre>{read.data.text}</pre>
    : read.data.kind === 'image' ? <img src={read.data.dataUrl} alt={file.name}/>
    : <p>{read.data.reason === 'too-large' ? t('library.tooLarge', { size: size(read.data.size) }) : t('library.unsupported')}</p>;
  return <article className="wp-library-preview" aria-label={file.name}>
    <header><h4 title={file.path}>{file.name}</h4>
      {file.threadId && coordinatorId && <button onClick={() => openThread(file.threadId!)}>{t('library.openThread')}</button>}
      <button onClick={copyPath}>{copy === 'done' ? t('library.copied') : t('library.copyPath')}</button></header>
    {copy === 'failed' && <p role="alert">{t('library.copyFailed')}</p>}
    <ReadViewport preview>{body}</ReadViewport>
  </article>;
}

function GroupView({ projectId, group, open, onToggle, coordinatorId, now, selected, onSelect }: { projectId: string; group: Group; open: boolean; onToggle: () => void; coordinatorId?: string; now: number; selected?: string; onSelect: (key: string | undefined) => void }) {
  const label = group.kind === 'chat' ? t('library.role.chat') : group.kind === 'brain' ? t('library.brain') : group.title;
  return <div className="wp-library-group">
    <h3><button className="wp-library-toggle" aria-expanded={open} onClick={onToggle}><span aria-hidden="true">{open ? '▾' : '▸'}</span><span className="wp-library-title" title={label}>{label}</span><span className="wp-library-count">{group.files.length === 1 && !group.hidden ? t('library.filesOne') : t('library.files', { n: group.files.length })}</span></button></h3>
    {open && <>
      {group.files.map(file => { const key = keyOf(file); const active = selected === key; return <div key={key} onKeyDown={event => { if (event.key === 'Escape' && active) { event.currentTarget.querySelector<HTMLElement>('.wp-library-row')?.focus(); onSelect(undefined); } }}>
        <button className="wp-library-row" aria-expanded={active} onClick={() => onSelect(active ? undefined : key)}>
          <span className="wp-library-label"><span title={file.path}>{file.name}</span><small title={file.threadTitle ?? undefined}>{subline(file)}</small></span>
          <span className="wp-library-meta">{size(file.size)} · {ago(now, file.modifiedAt)}</span></button>
        {active && <Preview key={key} projectId={projectId} file={file} coordinatorId={coordinatorId}/>}</div>; })}
      {group.hidden > 0 && <p className="wp-muted">{group.moreExact ? t('library.moreNotShown', { n: group.hidden }) : t('library.moreNotShownUnknown')}</p>}
    </>}
  </div>;
}

export function Library({ projectId, coordinatorId }: { projectId: string; coordinatorId?: string }) {
  const list = useShellData('libraryList', { projectId }, { poll: false, events: false });
  const now = useNow();
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string>();
  const groups = list.data?.groups ?? [];
  return <section className="wp-library"><h2>{t('context.library')}</h2><p className="wp-muted">{t('library.subtitle')}</p>
    <ReadViewport>{list.error ? <p role="alert">{t('library.listError')} <button onClick={() => void list.refresh()}>{t('library.retry')}</button></p>
      : !list.data ? <p role="status">{t('library.loading')}</p>
      : <>
        {list.data.threadFiles === 'unavailable' && <div className="wp-library-notice" role="status">{t('library.unavailable')}</div>}
        {groups.length === 0 ? list.data.threadFiles === 'available' && <p>{t('library.empty')}</p>
          : groups.map((group, index) => <GroupView key={group.id} projectId={projectId} group={group} open={toggled[group.id] ?? index === 0} onToggle={() => setToggled(state => ({ ...state, [group.id]: !(state[group.id] ?? index === 0) }))} coordinatorId={coordinatorId} now={now} selected={selected} onSelect={setSelected}/>)}
      </>}</ReadViewport>
  </section>;
}
