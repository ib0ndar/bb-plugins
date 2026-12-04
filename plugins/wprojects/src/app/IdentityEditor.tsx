import { Button } from "../components/ui/button";
import { ThreadAccentControls } from './ThreadAccentControls';
import { useEffect, useRef, useState } from 'react';
import { COLORS, ICONS, isEmoji, type Entity, type AppearanceRecord, type AppearanceValue, type Visual } from '../appearance-contract';
import type { ShellProject } from '../shell-contract';
import { ProjectIcon, useShellRpc } from '../bb-adapter-app';
import { AppearanceVisual } from './AppearanceVisual';
import { normalizeImage } from './appearance-image';
import { EMOJI } from '../appearance-emoji';
import { ShellNotice } from './shell-shared';
import { useMounted } from './hooks';

type Mode = 'image' | 'emoji' | 'icon';
const COLOUR_NAME: Record<string, string> = {stone:'Stone',teal:'Teal',indigo:'Indigo',rose:'Rose',sand:'Sand',plum:'Plum',red:'Red',green:'Green',blue:'Blue',yellow:'Yellow',orange:'Orange',cyan:'Cyan'};
const modeOf = (visual: Visual): Mode => visual.kind === 'emoji' ? 'emoji' : visual.kind === 'icon' ? 'icon' : 'image';
const signature = (value: AppearanceValue) => {
  const v = value.visual;
  const visual = v.kind === 'icon' ? `icon:${v.icon}` : v.kind === 'emoji' ? `emoji:${v.emoji}` : v.kind === 'image' ? `image:${v.data}` : 'default';
  return `${visual}|${value.color ?? ''}|${value.accent ?? ''}`;
};

export function IdentityEditor({project,entity:target,name,onClose,onSaved,anchor}:{project?:ShellProject;entity?:Entity;name?:string;onClose:()=>void;onSaved:()=>Promise<void>;anchor?:HTMLElement|null}) {
  const entity: Entity = target ?? {kind:'project',id:project!.id};
  const call = useShellRpc(); const mounted = useMounted(); const ref = useRef<HTMLDivElement>(null);
  const [saved,setSaved] = useState<AppearanceRecord>();
  const [value,setValue] = useState<AppearanceValue>({visual:{kind:'default'},...(project?{color:project.presentation.color}:{})});
  const [mode,setMode] = useState<Mode>('image');
  const [query,setQuery] = useState(''); const [emojiQuery,setEmojiQuery] = useState('');
  const [error,setError] = useState(''); const [conflict,setConflict] = useState(false); const [deleted,setDeleted] = useState(false);
  const [broken,setBroken] = useState<string>(); const [undo,setUndo] = useState<AppearanceValue|null>(null);
  const [decoding,setDecoding] = useState(false);
  const invoker = useRef<HTMLElement|null>(anchor ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const savedRef = useRef<AppearanceRecord|undefined>(undefined); const valueRef = useRef(value); const saving = useRef(false);
  const conflictRef = useRef(false);
  valueRef.current = value; conflictRef.current = conflict;

  const load = async () => {
    setError('');
    try {
      const result = await call('appearanceRead',{entities:[entity]});
      const record = result.records[`${entity.kind}:${entity.id}`];
      if (!record) throw Error('Could not load appearance.');
      if (!mounted.current) return;
      savedRef.current = record; setSaved(record); setValue(record); setMode(modeOf(record.visual));
      setConflict(false); setDeleted(false); setUndo(null);
    } catch (e) { if (mounted.current) setError((e as Error).message); }
  };

  const persist = async () => {
    if (saving.current || conflictRef.current) return;
    saving.current = true;
    try {
      while (mounted.current && savedRef.current) {
        const next = valueRef.current;
        if (signature(next) === signature(savedRef.current)) break;
        const payload: AppearanceValue = {visual:next.visual,...(entity.kind === 'project' ? {color:next.color} : {accent:next.accent})};
        const record = await call('appearanceSave',{entity,baseVersion:savedRef.current.revision,value:payload});
        if (!mounted.current) return;
        savedRef.current = record; setSaved(record); await onSaved();
      }
    } catch (e) {
      if (!mounted.current) return;
      const message = (e as Error).message;
      setConflict(message.includes('changed')); setDeleted(message.includes('no longer'));
      setError(message.includes('changed') ? 'Appearance changed. Reload to continue.' : message.includes('no longer') ? message : 'Could not save appearance. Try again.');
    } finally { saving.current = false; }
  };

  const apply = (next: AppearanceValue) => { setUndo(valueRef.current); setValue(next); setError(''); };
  const revert = () => { if (!undo) return; const back = undo; setUndo(null); setValue(back); setError(''); };

  useEffect(() => { void load(); },[entity.kind,entity.id]);
  useEffect(() => {
    if (!saved || conflict || deleted) return;
    if (signature(value) === signature(saved)) return;
    const id = setTimeout(() => void persist(),260);
    return () => clearTimeout(id);
  },[value,saved?.revision,conflict,deleted]);

  const close = () => { invoker.current?.focus(); onClose(); };
  // Place once at open: the anchor may be re-rendered away by a sidebar refresh, and a taller panel must not drag itself up.
  useEffect(() => { const el = ref.current; el?.showPopover(); const place = () => { if (!el) return; const node = invoker.current; const rect = node?.isConnected ? node.getBoundingClientRect() : null; if (!rect || (rect.width === 0 && rect.height === 0)) { if (!el.style.top) { el.style.left = '8px'; el.style.top = '8px'; } return; } const top = Math.max(8,Math.min(rect.top,innerHeight - el.offsetHeight - 8)); el.style.left = `${Math.max(8,Math.min(rect.right + 6,innerWidth - el.offsetWidth - 8))}px`; el.style.top = `${top}px`; el.style.maxHeight = `${Math.min(560,Math.max(240,innerHeight - top - 16))}px`; }; place(); window.addEventListener('resize',place); return () => { window.removeEventListener('resize',place); el?.hidePopover(); }; },[]);
  useEffect(() => { const el = ref.current; if (!el) return; const onToggle = () => { if (!el.matches(':popover-open')) onClose(); }; el.addEventListener('toggle',onToggle); return () => el.removeEventListener('toggle',onToggle); },[]);

  const icons = ICONS.filter(icon => !query || icon.toLowerCase().includes(query.toLowerCase()));
  const emojis = EMOJI.filter(item => !emojiQuery || item.n.includes(emojiQuery.toLowerCase()));

  return <div ref={ref} className="wp-shell wp-identity" popover="auto" role="dialog" aria-label="Appearance" onKeyDown={e=>{ if(e.key==='Escape'){ e.preventDefault(); e.stopPropagation(); close(); } }}>
    <header className="wp-id-head">
      <span className="wp-id-av"><AppearanceVisual visual={value.visual} color={value.color} size={24} onImageError={()=>{ if(value.visual.kind==='image') setBroken(value.visual.data); }}/></span>
      <span className="wp-id-tt"><b title={name??project?.name}>{name??project?.name}</b>{entity.kind==='project'&&<small><span className={`wp-id-dot wp-colour-${value.color??'stone'}`} aria-hidden="true"/>{COLOUR_NAME[value.color??'stone']??'Stone'}</small>}</span>
      <button type="button" className="wp-id-x" aria-label="Close" onClick={close}>×</button>
    </header>

    <div className="wp-id-seg" role="tablist" aria-label="Visual">
      {(['image','emoji','icon'] as Mode[]).map(kind=><button key={kind} type="button" role="tab" aria-selected={mode===kind} className="wp-id-tab" onClick={()=>setMode(kind)}>{kind==='image'?'Image':kind==='emoji'?'Emoji':'Icon'}</button>)}
    </div>

    <div className="wp-id-body">
      {mode==='image'&&<label className="wp-id-drop" data-filled={value.visual.kind==='image'||undefined}>
        <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={e=>{ const file = e.target.files?.[0]; e.target.value = ''; if (!file) return; setDecoding(true); setError(''); void normalizeImage(file).then(data=>{ if (mounted.current) apply({...valueRef.current,visual:{kind:'image',data}}); }).catch(e=>{ if (mounted.current) setError((e as Error).message); }).finally(()=>{ if (mounted.current) setDecoding(false); }); }}/>
        {value.visual.kind==='image'
          ? <><img src={value.visual.data} alt=""/><span className="wp-id-drop-hint">Replace</span></>
          : <><b>Drop an image</b><span>or browse · PNG, JPEG, WebP</span></>}
        {decoding&&<span className="wp-id-drop-hint">Reading…</span>}
      </label>}

      {mode==='emoji'&&<>
        <input className="wp-id-search" aria-label="Search emoji" placeholder="Search emoji or paste one" value={emojiQuery} onChange={e=>{ setEmojiQuery(e.target.value); const raw = e.target.value.trim(); if (isEmoji(raw)) { apply({...valueRef.current,visual:{kind:'emoji',emoji:raw}}); setEmojiQuery(''); } }}/>
        <div className="wp-id-emojis">{emojis.map(item=><button key={item.e} type="button" className="wp-id-emoji" aria-label={item.n} aria-pressed={value.visual.kind==='emoji'&&value.visual.emoji===item.e} onClick={()=>apply({...valueRef.current,visual:{kind:'emoji',emoji:item.e}})}>{item.e}</button>)}</div>
      </>}

      {mode==='icon'&&<>
        <input className="wp-id-search" aria-label="Search icons" placeholder="Search icons" value={query} onChange={e=>setQuery(e.target.value)}/>
        <div className="wp-id-icons">{icons.map(icon=><button key={icon} type="button" className="wp-id-icon" aria-label={icon} aria-pressed={value.visual.kind==='icon'&&value.visual.icon===icon} onClick={()=>apply({...valueRef.current,visual:{kind:'icon',icon}})}><ProjectIcon name={icon} color={value.color??'stone'}/></button>)}</div>
      </>}

      {entity.kind==='project'&&<div className="wp-id-cols" role="group" aria-label="Colour">{COLORS.map(color=><button key={color} type="button" className="wp-id-col" aria-label={color} aria-pressed={value.color===color} onClick={()=>apply({...valueRef.current,color})}><span className={`wp-id-dot wp-colour-${color}`} aria-hidden="true"/><span>{COLOUR_NAME[color]}</span></button>)}</div>}
      {entity.kind==='thread'&&<ThreadAccentControls threadId={entity.id} accent={value.accent} onChange={accent=>apply({...valueRef.current,accent})}/>}
    </div>

    {value.visual.kind==='image'&&broken===value.visual.data&&<p role="status" className="wp-id-note">Image unavailable. Pick another one.</p>}
    <ShellNotice error={error}/>
    {(!saved&&error)&&<div className="wp-id-body"><Button variant="outline" size="default" onClick={()=>void load()}>Retry</Button></div>}
    {conflict&&<div className="wp-id-body"><Button variant="outline" size="default" onClick={()=>void load()}>Reload</Button></div>}

    <footer className="wp-id-foot">
      <button type="button" className="wp-id-link" disabled={value.visual.kind==='default'} onClick={()=>{ setUndo(valueRef.current); setValue({...valueRef.current,visual:{kind:'default'}}); }}>Reset visual</button>
      <span className="wp-id-live">Applies instantly</span>
      <button type="button" className="wp-id-link" disabled={!undo} onClick={revert}>Undo</button>
    </footer>
  </div>;
}
