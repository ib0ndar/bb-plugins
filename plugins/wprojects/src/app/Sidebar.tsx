import {SidebarTitleHint} from './SidebarTitleHint';
import {SidebarSlider} from './SidebarSlider';
import {ChatMark,markLabels} from './ChatMark';
import {threadTurn, type BoardTurn, type JudgedEnding} from '../thread-turn';
import {TURN_RUNNING,askingIds,workingIds} from '../working';
import {useProjectTurns} from './project-turns';
import {requestAgentsPanel} from './agents-focus';
import {useInteractionPlacement} from './interaction-placement';
import { ListSkeleton, ReadError } from './ListState';
import { Button } from "../components/ui/button";
import { ThreadAppearance } from './ThreadAppearance';
import { AppearanceVisual } from './AppearanceVisual';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CoordinatorNotifications, ThreadRowMenu, ShellIcon, useCurrentEndings, useListRowAffordances, useChatMarks, useListThreads, useNativeChatOpen, useSidebarChats, useShellData, useShellHost, useShellRpc } from '../bb-adapter-app';
import type { ShellProject, ShellPreferences } from '../shell-contract';
import { useGuardedNavigation as useShellNavigation } from './navigation-guard';
import { IdentityEditor, StartChat } from './ShellForms';
import { guardNavigation } from './navigation-guard';
import { t } from './strings';
import { ShellNotice, ordered } from './shell-shared';
import { threadRowButton } from './open-thread';
import type { EnabledProjectState, ProjectThread } from '../types';
import { Pencil, PanelRight, ArchiveRestore, RotateCw } from 'lucide-react';
import { SectionHeader, GroupHeader, ToggleRow } from './SidebarHeaders';
import { FadeText, useClipFade } from './clip-fade';
import { PinnedList, mergePinOrder } from './PinnedList';
import { useLongPress } from './long-press';

// Memoized: every prop is a primitive or an object the list keeps while unchanged (README § Render cost).
const NativeThreadRow=memo(function NativeThreadRow({thread,projectId,selected,onOpen:openThread,unread,resolved=false,judged,state,color,family,subtree}:{subtree:{working:boolean;asking:boolean};family?:BoardTurn;color?:string;thread:ProjectThread;projectId?:string;selected:boolean;onOpen:(threadId:string,split:boolean)=>void;unread:boolean;resolved?:boolean;judged?:JudgedEnding;state?:EnabledProjectState}) {
  const onOpen=(split:boolean)=>openThread(thread.id,split);
  const {hasDraft,inSplit,splitProps}=useListRowAffordances(thread.id);
  const fact=threadTurn({...thread,isUnread:unread},state,judged,undefined,subtree);
  const descriptionId=useId();
  const followUp=resolved?undefined:fact.followUp??(fact.checkOnly?fact:undefined);
  const request=followUp&&family?.details.find(entry=>entry.thread.id!==thread.id&&entry.fact.mark==='needsYou'&&!entry.fact.checkOnly);
  const reasons=[request&&request.thread.title+' · '+request.fact.reason,followUp?.reason,followUp?.action,...(resolved?[]:fact.details??[])].filter(Boolean);
  const description=[!resolved && fact.mark && fact.mark!=='unread'?markLabels[fact.mark]:'',...reasons,unread?'Unread':'',hasDraft?'Unsent draft':'',inSplit?'Open in split':''].filter(Boolean).join(', ');
  return <div data-thread-id={thread.id} className={`wp-row wp-chat-link wp-row-host ${selected?'wp-selected':''} ${resolved?'wp-resolved':''}`}><ThreadRowMenu threadId={thread.id} projectId={projectId} name={thread.title}><button className="wp-root" aria-label={thread.title} aria-describedby={descriptionId} aria-current={selected?'page':undefined} {...splitProps} {...threadRowButton(target=>onOpen(target==='tab'),thread.href)}>
    <span className="wp-chat-status" aria-hidden="true"><ThreadAppearance threadId={thread.id} color={color} size={20}/></span>
    <SidebarTitle text={thread.title} unread={unread} chat/>
    {(hasDraft||inSplit)&&<span className="wp-chat-affordances">{hasDraft&&<Pencil size={12} aria-label="Unsent draft"/>}{inSplit&&<PanelRight size={12} aria-label="Open in split"/>}</span>}
    <span className="wp-signal-cell"><ChatMark mark={resolved?null:fact.mark}/></span>
    <span id={descriptionId} style={{display:'none'}}>{description}</span>
  </button></ThreadRowMenu></div>;
});

/** A compact display of existing activity; grouping and persisted clocks stay unchanged. */
export function chatTime(at:number,now=Date.now()):string {
  if(!at||!Number.isFinite(new Date(at).getTime()))return '—';
  const age=Math.max(0,now-at);
  if(age<60_000)return t('row.time.now');
  if(age<3_600_000)return t('row.time.minutes',{n:Math.floor(age/60_000)});
  if(age<DAY_MS)return t('row.time.hours',{n:Math.floor(age/3_600_000)});
  if(age<7*DAY_MS)return t('row.time.days',{n:Math.floor(age/DAY_MS)});
  if(age<365*DAY_MS)return t('row.time.weeks',{n:Math.floor(age/(7*DAY_MS))});
  if(age<100*365*DAY_MS)return t('row.time.years',{n:Math.floor(age/(365*DAY_MS))});
  return t('row.time.yearsOverflow');
}

export function chatTimeTitle(at:number):string {
  const date=new Date(at);
  if(!at||!Number.isFinite(date.getTime()))return t('row.time.unavailable');
  const pad=(n:number)=>String(n).padStart(2,'0');
  return `${String(date.getFullYear()).padStart(4,'0')}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const SHOW_MORE = 'Show more';
const CHAT_PAGE_SIZE = 15;
export const hasNextChatPage=(total:number,page:number)=>total>CHAT_PAGE_SIZE*(Math.max(0,page)+1);
/** Keep the first page and replace, rather than accumulate, the additional page. */
export function boundedChatRows<T extends {thread:{id:string}}>(rows:T[],page:number,activeId:string|null):T[] {
  const lastPage=Math.max(0,Math.ceil(rows.length/CHAT_PAGE_SIZE)-1);
  const current=Math.min(Math.max(0,page),lastPage);
  const shown=current===0?rows.slice(0,CHAT_PAGE_SIZE):[...rows.slice(0,CHAT_PAGE_SIZE),...rows.slice(current*CHAT_PAGE_SIZE,(current+1)*CHAT_PAGE_SIZE)];
  const active=rows.find(row=>row.thread.id===activeId);
  return active&&!shown.includes(active)?[...shown,active]:shown;
}
const DAY_MS = 24*60*60*1000;
const CHAT_GROUPS = [['today','navigation.chatGroup.today'],['yesterday','navigation.chatGroup.yesterday'],['week','navigation.chatGroup.week'],['older','navigation.chatGroup.older']] as const;
type ChatGroup = typeof CHAT_GROUPS[number][0];
const GROUP_STORAGE_KEY = 'wprojects.sidebar.chatgroups.v1';
const SECTION_STORAGE_KEY = 'wprojects.sidebar.sections.v1';
const PIN_ORDER_KEY = 'wprojects.sidebar.pinorder.v1';
type SidebarSection = 'pinned' | 'projects' | 'chats';
const SIDEBAR_SECTIONS: readonly SidebarSection[] = ['pinned','projects','chats'];
const RESOLVED_STORAGE_KEY = 'wprojects.sidebar.resolvedgroup.v1';
const DEFAULT_ARCHIVE_DAYS = 3;
/** Running, starting, stopping or waiting for the owner: such a chat is current work. */
export function isLiveThread(thread:Pick<ProjectThread,'status'|'hasPendingInteraction'>):boolean {
  return !!thread.hasPendingInteraction||TURN_RUNNING.includes(thread.status);
}
// One object per combination, so a row's subtree prop is equal while its flags are.
const SUBTREE=[{working:false,asking:false},{working:false,asking:true},{working:true,asking:false},{working:true,asking:true}] as const;
/** A root row stands for its subtree (shared rule, src/working.ts): it reads working or asking when the thread or any open
 * descendant does. The live list holds children too; a resolved thread is closed unless it runs or asks again, as its own row treats it. */
export function sidebarSubtree(threads:readonly ProjectThread[],resolved:Readonly<Record<string,unknown>>,now=Date.now()):(id:string)=>{working:boolean;asking:boolean} {
  const closed=(thread:ProjectThread)=>thread.archivedAt!=null||(thread.id in resolved&&!isLiveThread(thread));
  const working=workingIds(threads,closed,now), asking=askingIds(threads,closed);
  return id=>SUBTREE[Number(working.has(id))*2+Number(asking.has(id))]!;
}
/** Last real activity. The host also moves `updatedAt` when the owner reads a chat, so it is only the fallback.
 * A live chat takes the later of the two: `latestAttentionAt` moves only when a turn ends, so a chat just written to would stay in an old group. */
export function activityAt(thread:Pick<ProjectThread,'updatedAt'|'latestAttentionAt'|'status'|'hasPendingInteraction'>):number {
  const attention=thread.latestAttentionAt?thread.latestAttentionAt:thread.updatedAt??0;
  return isLiveThread(thread)?Math.max(attention,thread.updatedAt??0):attention;
}
/** Calendar groups by last activity: today, yesterday, the 7 days before those, older. */
export function chatGroupOf(activity:number|undefined, now=Date.now()):ChatGroup {
  const start=new Date(now); start.setHours(0,0,0,0);
  const at=activity??0, today=start.getTime();
  return at>=today?'today':at>=today-DAY_MS?'yesterday':at>=today-7*DAY_MS?'week':'older';
}
function readResolvedOpen():boolean {
  try { return window.localStorage.getItem(RESOLVED_STORAGE_KEY)==='open'; } catch { return false; }
}
function readCollapsed():ChatGroup[] {
  try { const value=JSON.parse(window.localStorage.getItem(GROUP_STORAGE_KEY) ?? '[]'); return Array.isArray(value)?value.filter((v):v is ChatGroup=>CHAT_GROUPS.some(([key])=>key===v)):[]; }
  catch { return []; }
}
function readPinOrder():string[] {
  try { const value=JSON.parse(window.localStorage.getItem(PIN_ORDER_KEY) ?? '[]'); return Array.isArray(value)?value.filter((v):v is string=>typeof v==='string'):[]; }
  catch { return []; }
}
function readClosedSections():SidebarSection[] {
  try { const value=JSON.parse(window.localStorage.getItem(SECTION_STORAGE_KEY) ?? '[]'); return Array.isArray(value)?value.filter((v):v is SidebarSection=>SIDEBAR_SECTIONS.includes(v)):[]; }
  catch { return []; }
}
function ArchivedChats({rows,onOpen,refresh,activeThreadId,canUnarchive}:{rows:{thread:ProjectThread;projectId:string|null}[];canUnarchive:(id:string,projectId:string)=>boolean;onOpen:(id:string)=>void;refresh:()=>void;activeThreadId:string|null}) {
  const call=useShellRpc();
  const marks=useChatMarks(rows.map(row=>row.thread.id));
  const [page,setPage]=useState(0);
  const [failed,setFailed]=useState('');
  if(rows.length===0)return <p className="wp-note">{t('navigation.archivedChatsEmpty')}</p>;
  if(marks.error)return <button className="wp-row wp-show-more" onClick={()=>void marks.refresh()}><span className="wp-ico" aria-hidden="true"><RotateCw size={14} strokeWidth={1.75}/></span><span>{t('navigation.archivedChatsError')}</span></button>;
  if(!marks.ready)return null;
  const sorted=[...rows].sort((a,b)=>{
    const ra=a.thread.id in marks.marks, rb=b.thread.id in marks.marks;
    return ra!==rb?(ra?-1:1):(b.thread.updatedAt??0)-(a.thread.updatedAt??0);
  });
  const unarchive=(id:string,projectId:string|null)=>{if(!projectId||!canUnarchive(id,projectId))return;setFailed('');void call('setResolved',{threadId:id,resolved:false,projectId}).then(()=>{refresh();void marks.refresh();},()=>setFailed(id));};
  return <div className="wp-archived-chats">
    {boundedChatRows(sorted,page,activeThreadId).map(row=>{return <div key={row.thread.id} className="wp-row wp-archived-chat">
      <button className="wp-root" aria-label={row.thread.title} {...threadRowButton(()=>onOpen(row.thread.id),row.thread.href)}><span className="wp-chat-status" aria-hidden="true"/><FadeText className="wp-chat-title" text={row.thread.title}/></button>
      <button className="wp-slot" title={t('navigation.unarchiveChat')} aria-label={`${t('navigation.unarchiveChat')} ${row.thread.title}`} disabled={!row.projectId||!canUnarchive(row.thread.id,row.projectId)} onClick={()=>unarchive(row.thread.id,row.projectId)}><ArchiveRestore size={14} strokeWidth={1.75} aria-hidden="true"/></button>
    </div>;})}
    {failed&&<p className="wp-note" role="alert">{t('navigation.unarchiveChatError')}</p>}
    {sorted.length>CHAT_PAGE_SIZE&&<ToggleRow label={hasNextChatPage(sorted.length,page)?SHOW_MORE:t('navigation.showLess')} expanded={page>0} ariaLabel={`${hasNextChatPage(sorted.length,page)?SHOW_MORE:t('navigation.showLess')} archived chats`} onClick={()=>setPage(hasNextChatPage(sorted.length,page)?page+1:0)}/>}
  </div>;
}
/** The title retains unread emphasis even when a higher-priority mark occupies the cell. */
function SidebarTitle({text,unread,chat=false}:{text:string;unread:boolean;chat?:boolean}) {
  return <span ref={useClipFade<HTMLSpanElement>(`${text}\u0000${unread}`)} className={`wp-sidebar-title ${chat?'wp-chat-title':''} ${unread?'wp-title-unread':''}`}><span className="wp-sidebar-name">{text}</span></span>;
}
export type ProjectSignal={state:EnabledProjectState|undefined;turns:readonly BoardTurn[]|undefined};
/** Publishes one project's board turns (`useProjectTurns`) to the sidebar. */
const ProjectSignalSource=memo(function ProjectSignalSource({project,threads,endings,report}:{project:ShellProject;threads:readonly ProjectThread[];endings:Readonly<Record<string,JudgedEnding>>;report:(id:string,signal:ProjectSignal,stale:boolean)=>void}) {
  const {state,turns,stale,signature}=useProjectTurns(project.id,project.coordinatorId,threads,endings);
  const latest=useRef(turns);latest.current=turns;
  useLayoutEffect(()=>report(project.id,{state,turns:latest.current},stale),[project.id,state,signature,stale,report]);
  return null;
});
type NativeOpen=ReturnType<typeof useNativeChatOpen>;
const ProjectRow=memo(function ProjectRow({
  native,
  project,
  prefs,
  refresh,
  selected,
  chatActive,
  threads,
  needsOwner,
  onSelectedAgain,
  onNavigate,
}: {
  native: Pick<NativeOpen,'project'|'warmProject'>;
  project: ShellProject;
  prefs: ShellPreferences;
  refresh: () => Promise<void>;
  selected: boolean;
  chatActive: boolean;
  threads: ProjectThread[];
  needsOwner:boolean;
  onSelectedAgain: () => void;
  onNavigate?: () => void;
}) {
  const nav = useShellNavigation();
  const call = useShellRpc();
  const host = useShellHost();
  const [editing, setEditing] = useState(false);
  const [replace, setReplace] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const renameDialog = useRef<HTMLDialogElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // Touch has no hover to reveal the menu button: a long-press (or a right-click) opens the same menu.
  const press = useLongPress(() => setMenuOpen(true));
  useLayoutEffect(() => {
    const panel=menu.current, trigger=menuTrigger.current;
    if (!panel || !trigger) return;
    if (!menuOpen) return;
    panel.showPopover();
    const position=()=>{
      const anchor=trigger.getBoundingClientRect(), box=panel.getBoundingClientRect();
      panel.style.left=`${Math.max(8, Math.min(anchor.right-box.width, window.innerWidth-box.width-8))}px`;
      panel.style.top=`${Math.max(8, Math.min(anchor.bottom+4, window.innerHeight-box.height-8))}px`;
    };
    position();
    const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(position);
    observer?.observe(panel);window.addEventListener('resize',position);
    const onToggle=(event:Event)=>{if ((event as ToggleEvent).newState==='closed') setMenuOpen(false);};
    const onScroll=(event:Event)=>{if (!(event.target instanceof Node) || !panel.contains(event.target)) setMenuOpen(false);};
    panel.addEventListener('toggle',onToggle); window.addEventListener('scroll',onScroll,true);
    return ()=>{observer?.disconnect();window.removeEventListener('resize',position);panel.removeEventListener('toggle',onToggle);window.removeEventListener('scroll',onScroll,true);try { panel.hidePopover(); } catch { /* Already light-dismissed. */ }};
  }, [menuOpen]);
  useEffect(() => { if (renaming) renameDialog.current?.showModal(); }, [renaming]);
  const closeRename = () => { renameDialog.current?.close(); setRenaming(false); menuTrigger.current?.focus(); };
  const [name, setName] = useState(project.name);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [boardUnavailable,setBoardUnavailable]=useState(false);
  const openBoard=()=>{
    setBoardUnavailable(false);
    const unavailable=()=>setBoardUnavailable(true);
    const coordinator=project.coordinatorId;
    if(!coordinator){unavailable();void refresh();return;}
    native.project(project.id,coordinator,false,unavailable,()=>{requestAgentsPanel(coordinator,coordinator,unavailable);onNavigate?.();});
  };
  const pinned = prefs.pinned.includes(project.id);
  const change = async (kind: 'pin' | 'archive') => {
    setBusy(true);
    setError('');
    try {
      const order = [...new Set([...prefs.order, project.id])];
      await call('preferences', {
        ...prefs,
        order,
        pinned:
          kind === 'pin'
            ? pinned
              ? prefs.pinned.filter((id) => id !== project.id)
              : [...prefs.pinned, project.id]
            : prefs.pinned,
        archived: kind === 'archive' ? [...new Set([...(prefs.archived??[]),project.id])] : (prefs.archived??[]),
      });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save project order');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="wp-project-row">
      <div className={`wp-row wp-project-link ${selected ? 'wp-selected' : ''}`}>
        <button
          className="wp-row-main"
          onPointerEnter={()=>{if(project.coordinatorId)native.warmProject?.(project.id,project.coordinatorId);}}
          aria-current={chatActive ? 'page' : undefined}
          {...threadRowButton(target=>{
            if (project.enabled && project.coordinatorStatus==='ready' && project.coordinatorId) {
              native.project(project.id,project.coordinatorId,target==='tab',()=>setError(t('card.error.open')),()=>{onSelectedAgain();onNavigate?.();});
            } else nav.route(`p/${project.id}/chat`,()=>{if(selected)onSelectedAgain();onNavigate?.();});
          },threads.find(thread=>thread.id===project.coordinatorId)?.href,()=>setError('Could not open a browser tab: Project chat is unavailable.'))}
          {...press}
          onPointerDown={event=>{press.onPointerDown(event);if(event.button===0 && project.coordinatorId)native.warmProject?.(project.id,project.coordinatorId);}}
        >
          <span className="wp-project-status" aria-hidden="true"><AppearanceVisual visual={project.visual} fallback={project.presentation.icon} color={project.presentation.color} size={20}/></span>
          <SidebarTitle text={project.name} unread={false}/>
        </button>
        {needsOwner&&<button data-pin-no-drag className="wp-project-action wp-signal-cell" aria-label={`Open Task Board for ${project.name}`} onClick={openBoard}><ChatMark mark="needsYou"/></button>}
        <div className="wp-menu wp-project-menu" data-pin-no-drag>
          <button ref={menuTrigger} aria-label={t('navigation.actionsFor',{name:project.name})} aria-expanded={menuOpen} onKeyDown={e=>{if(e.key==='Escape'&&menuOpen){e.preventDefault();e.stopPropagation();setMenuOpen(false);menuTrigger.current?.focus();}}} onClick={()=>setMenuOpen(!menuOpen)}><ShellIcon name="Ellipsis"/></button>
          <div ref={menu} popover="auto" className="wp-menu-content" style={{display:menuOpen?'block':'none'}} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setMenuOpen(false);menuTrigger.current?.focus();}}} onClick={e=>{const item=(e.target as HTMLElement).closest('button');if(item&&!item.hasAttribute('data-keep-menu-open'))setMenuOpen(false);}}>
            {menuOpen&&<div className="wp-sheet-title" aria-hidden="true">{project.name}</div>}
            {project.coordinatorStatus==='ready'&&project.coordinatorId&&<details><summary><ShellIcon name="ExternalLink"/>{t('navigation.openIn')} ›</summary><button onClick={()=>native.project(project.id,project.coordinatorId!,false,()=>setError(t('card.error.open')),onNavigate)}>{t('navigation.nativeChat')}</button><button onClick={()=>native.project(project.id,project.coordinatorId!,true,()=>setError(t('card.error.open')),onNavigate)}>{t('navigation.split')}</button></details>}
            {/* Touch has no hover: the needs-you mark's action also lives in this menu. */}
            {needsOwner&&<button onClick={openBoard}><ShellIcon name="List"/>Open Task Board</button>}
            {project.coordinatorStatus==='ready'&&project.coordinatorId&&<hr className="wp-menu-sep"/>}
            <button disabled={busy} onClick={() => void change('pin')}>
              <ShellIcon name={pinned?'PinOff':'Pin'}/>{t(pinned ? 'navigation.unpin' : 'navigation.pin')}
            </button>
            <button disabled={busy} onClick={()=>{setName(project.name);setRenaming(true);}}><ShellIcon name="Pencil"/>{t('navigation.rename')}</button>
            {project.coordinatorStatus==='ready'&&project.coordinatorId&&<CoordinatorNotifications threadId={project.coordinatorId}/>}
            <hr className="wp-menu-sep"/>
            <button disabled={!project.enabled} onClick={() => nav.route(`p/${project.id}/context/instructions`,onNavigate)}><ShellIcon name="Settings"/>{t('navigation.projectSettings')}</button>
            <button onClick={() => setEditing(true)}><ShellIcon name="Palette"/>{t('navigation.colourIcon')}</button>
            {project.enabled && !project.transition && project.coordinatorStatus==='ready' && project.coordinatorId && <button onClick={()=>guardNavigation(()=>setReplace(true))}>Replace Project chat…</button>}
            <hr className="wp-menu-sep"/>
            <button className="wp-menu-danger" disabled={busy} onClick={() => void change('archive')}><ShellIcon name="Archive"/>{t('navigation.archiveProject')}</button>
          </div>
        </div>
      </div>
      <div data-pin-no-drag>
        {boardUnavailable&&<div role="alert">Task Board unavailable · <button type="button" onClick={openBoard}>Try again</button></div>}
        <ShellNotice error={error} />
        {renaming && <dialog ref={renameDialog} className="wp-shell wp-dialog" aria-label={t('navigation.rename')} onKeyDown={e=>{if(e.key==='Escape')e.stopPropagation();}} onCancel={e=>{e.preventDefault();if(!busy)closeRename();}}><form onSubmit={e=>{e.preventDefault();const trimmed=name.trim();if(!trimmed)return;setBusy(true);setError('');void host.rename(project.id,trimmed).then(async()=>{await refresh();closeRename();}).catch(e=>setError(e instanceof Error?e.message:t('navigation.renameError'))).finally(()=>setBusy(false));}}><label>{t('navigation.projectName')}<input autoFocus maxLength={200} value={name} onChange={e=>setName(e.target.value)}/></label><ShellNotice error={error}/><div className="wp-actions"><Button variant="default" size="default" disabled={busy||!name.trim()} type="submit">{t('navigation.save')}</Button><Button variant="outline" size="default" disabled={busy} type="button" onClick={closeRename}>{t('common.cancel')}</Button></div></form></dialog>}
        {replace && <StartChat project={project} replace onClose={()=>setReplace(false)} onSaved={refresh} />}
        {editing && <IdentityEditor anchor={menuTrigger.current} project={project} onClose={() => setEditing(false)} onSaved={refresh} />}
      </div>
    </div>
  );
});
export function ProjectsSidebar({ activeThreadId,activeProjectId,onNavigate }: { activeThreadId:string|null;activeProjectId:string|null;onNavigate:()=>void }) {
  const roster = useShellData('roster', {counts:false});
  const chats = useSidebarChats(roster.data?.projects,!!roster.data||!!roster.error);
  const [showArchived,setShowArchived]=useState(false);
  const list=useListThreads(showArchived);
  const endingRead=useCurrentEndings(list.rows.filter(row=>!row.archived).map(row=>row.thread));
  const judged=endingRead.data;
  useEffect(()=>{if(showArchived&&list.archived?.status==='ready'&&list.archived?.hasNextPage&&!list.archived.isFetchingNextPage&&!list.archived.isFetchNextPageError) void list.archived.fetchNextPage();},[showArchived,list.archived?.status,list.archived?.hasNextPage,list.archived?.isFetchingNextPage,list.archived?.isFetchNextPageError,list.archived?.fetchNextPage]);
  const nav = useShellNavigation();
  const native = useNativeChatOpen();
  // Rows get stable handles that call the latest navigation, so a memoized row never holds an old one.
  const nativeRef=useRef(native);nativeRef.current=native;
  const navigateRef=useRef(onNavigate);navigateRef.current=onNavigate;
  const openChat=useCallback((id:string,split:boolean)=>nativeRef.current.plain(id,split,navigateRef.current),[]);
  const stableNative=useMemo<Pick<NativeOpen,'project'|'warmProject'>>(()=>({
    project:(...args)=>nativeRef.current.project(...args),
    warmProject:(...args)=>nativeRef.current.warmProject?.(...args),
  }),[]);
  const stableNavigate=useCallback(()=>navigateRef.current(),[]);
  const collapseProjects=useCallback(()=>setExpanded(false),[]);
  const memberLists=useRef(new Map<string,ProjectThread[]>());
  const call = useShellRpc();
  const [archiveError,setArchiveError] = useState('');
  const projectId=activeProjectId, rootId=activeThreadId;
  const [expanded, setExpanded] = useState(false);
  const [chatPages,setChatPages]=useState<Record<string,number>>({});
  const pageControl=(key:string,total:number)=>total>15?<ToggleRow label={hasNextChatPage(total,chatPages[key]??0)?SHOW_MORE:t('navigation.showLess')} expanded={(chatPages[key]??0)>0} ariaLabel={`${hasNextChatPage(total,chatPages[key]??0)?SHOW_MORE:t('navigation.showLess')} chats`} onClick={()=>setChatPages(previous=>({...previous,[key]:hasNextChatPage(total,previous[key]??0)?(previous[key]??0)+1:0}))}/>:null;
  const [collapsed,setCollapsed]=useState<ChatGroup[]>(readCollapsed);
  const [closedSections,setClosedSections]=useState<SidebarSection[]>(readClosedSections);
  const [pinOrder,setPinOrder]=useState<string[]>(readPinOrder);
  const toggleSection=(section:SidebarSection)=>setClosedSections(previous=>{
    const next=previous.includes(section)?previous.filter(s=>s!==section):[...previous,section];
    try { window.localStorage.setItem(SECTION_STORAGE_KEY,JSON.stringify(next)); } catch { /* Keep the current session usable. */ }
    return next;
  });
  const sectionOpen=(section:SidebarSection)=>!closedSections.includes(section);
  const [showArchivedProjects,setShowArchivedProjects]=useState(false);
  const [resolvedOpen,setResolvedOpen]=useState(readResolvedOpen);
  const toggleResolved=()=>setResolvedOpen(previous=>{
    try { window.localStorage.setItem(RESOLVED_STORAGE_KEY,previous?'closed':'open'); } catch { /* Keep the current session usable. */ }
    return !previous;
  });
  const toggleGroup=(group:ChatGroup)=>setCollapsed(previous=>{
    const next=previous.includes(group)?previous.filter(g=>g!==group):[...previous,group];
    try { window.localStorage.setItem(GROUP_STORAGE_KEY,JSON.stringify(next)); } catch { /* Keep the current session usable. */ }
    return next;
  });
  useEffect(() => setExpanded(false), [projectId]);
  const allProjects = roster.data ? ordered(roster.data.projects,roster.data.preferences) : [];
  const orderKey=JSON.stringify(allProjects.map(p=>p.id));
  const prefs=useMemo(()=>roster.data?{...roster.data.preferences,order:JSON.parse(orderKey) as string[]}:undefined,[roster.data?.preferences,orderKey]);
  const activeProjects = allProjects.filter(p=>p.enabled && !roster.data!.preferences.archived?.includes(p.id));
  const pinnedProjects = activeProjects.filter(p=>roster.data!.preferences.pinned.includes(p.id));
  const projects = activeProjects.filter(p=>!roster.data!.preferences.pinned.includes(p.id));
  const archived = allProjects.filter(p=>roster.data!.preferences.archived?.includes(p.id));
  const visible = new Set<string>();
  for(const project of projects) { if(visible.size>=Math.max(0,5-pinnedProjects.length))break; visible.add(project.id); }
  if (projectId && projects.some(p=>p.id===projectId) && !visible.has(projectId)) {
    const removable=[...visible].reverse().find(id=>!roster.data!.preferences.pinned.includes(id));
    if(removable)visible.delete(removable);
    visible.add(projectId);
  }
  const shown = expanded ? projects : projects.filter((p) => visible.has(p.id));
  const classified=new Set(chats.rows.map(row=>row.thread.id));
  const sortedCandidates=(!roster.data&&!roster.error?[]:list.rows.filter(row=>classified.has(row.thread.id))).filter(row=>!row.hidden&&!row.archived&&!row.thread.parentId&&!chats.coordinatorIds.includes(row.thread.id)&&!roster.data?.projects.some(p=>p.coordinatorId===row.thread.id)).sort((a,b)=>activityAt(b.thread)-activityAt(a.thread));
  const placement=useInteractionPlacement(sortedCandidates,row=>chatGroupOf(activityAt(row.thread)));
  const candidates=placement.rows;
  const pinnedChats=candidates.filter(row=>row.pinned);
  const chatRows=candidates.filter(row=>!row.pinned);
  const chatMarks=useChatMarks(list.rows.filter(row=>!row.archived).map(row=>row.thread.id));
  const [signals,setSignals]=useState<Record<string,ProjectSignal|undefined>>({});
  const [staleStates,setStaleStates]=useState<Record<string,boolean>>({});
  const report=useCallback((id:string,signal:ProjectSignal,stale:boolean)=>{
    setStaleStates(old=>!!old[id]===stale?old:{...old,[id]:stale});
    // A stale read keeps the last known facts; until a first complete read there are none.
    setSignals(old=>{
      const last=old[id];
      const visible=stale&&last ? {state:last.state??signal.state,turns:last.turns??signal.turns} : signal;
      return last&&last.state===visible.state&&last.turns===visible.turns?old:{...old,[id]:visible};
    });
  },[]);
  const states:Record<string,EnabledProjectState|undefined>=Object.fromEntries(Object.entries(signals).map(([id,signal])=>[id,signal?.state]));
  // A project's member list keeps its array while every member row is unchanged (rows carry `isUnread` already).
  const members=(id:string)=>{
    const next=list.rows.filter(row=>row.projectId===id&&!row.archived).map(row=>row.thread), last=memberLists.current.get(id);
    if(last&&last.length===next.length&&last.every((thread,i)=>thread===next[i]))return last;
    memberLists.current.set(id,next);
    return next;
  };
  const families=new Map<string,BoardTurn>();
  const ownerProjects=new Set<string>();
  for(const project of activeProjects){
    for(const turn of signals[project.id]?.turns??[]){
      families.set(turn.thread.id,turn);
      if(turn.group==='Your turn')ownerProjects.add(project.id);
    }
  }
  // Unknown list cardinality owns the final host viewport, not a guessed row count.
  // Reveal the cold list atomically after classification and marks settle; refreshes
  // retain the already painted list and its native scrolling boundary.
  const painted=useRef(false);
  if((roster.data||roster.error)&&list.status!=='loading'&&(!chats.checking||roster.error)&&(chatMarks.ready||chatMarks.error))painted.current=true;
  const loading=!painted.current;
  const stale=!!roster.error || list.status!=='ready' || endingRead.status!=='ready' ||
    !!chatMarks.error || activeProjects.some(project=>staleStates[project.id]);
  // A resolved chat that needs the owner or runs again is shown by its live state in its date group; the server clears the mark next.
  const isResolvedRow=(row:typeof candidates[number])=>row.thread.id in chatMarks.marks&&!isLiveThread(row.thread);
  const subtreeOf=sidebarSubtree(list.rows.filter(row=>!row.archived).map(row=>row.thread),chatMarks.marks);
  const resolvedAtOf=(row:typeof candidates[number])=>chatMarks.marks[row.thread.id]??activityAt(row.thread);
  const resolvedRows=chatRows.filter(isResolvedRow).sort((a,b)=>resolvedAtOf(b)-resolvedAtOf(a));
  const dateRows=chatRows.filter(row=>!isResolvedRow(row));
  const archiveDays=roster.data?.preferences.resolvedArchiveDays??DEFAULT_ARCHIVE_DAYS;
  const grouped=Object.fromEntries(CHAT_GROUPS.map(([key])=>[key,dateRows.filter(row=>placement.groupOf(row)===key)])) as Record<ChatGroup,typeof chatRows>;
  const activeChat=dateRows.find(row=>row.thread.id===rootId);
  const nativeRow=(row:typeof candidates[number])=><NativeThreadRow subtree={subtreeOf(row.thread.id)} family={families.get(row.thread.id)} state={states[row.projectId??'']} key={row.thread.id} projectId={row.projectId??undefined} judged={judged[row.thread.id]} color={roster.data?.projects.find(p=>p.id===row.projectId)?.presentation.color} unread={row.unread} thread={row.thread} resolved={isResolvedRow(row)} selected={rootId===row.thread.id} onOpen={openChat}/>;
  const resolvedGroup=resolvedRows.length===0?null:<div key="resolved" className="wp-chat-group" data-group="resolved"><GroupHeader label={t('navigation.chatGroup.resolved')} open={resolvedOpen} onToggle={toggleResolved}/>
    {resolvedOpen&&archiveDays!=='never'&&<p className="wp-cap">{t(archiveDays===1?'navigation.resolvedCaptionOne':'navigation.resolvedCaption',{count:archiveDays})}</p>}
    {(resolvedOpen?boundedChatRows(resolvedRows,chatPages.resolved??0,rootId):[]).map(row=>nativeRow(row))}
    {resolvedOpen&&pageControl('resolved',resolvedRows.length)}
  </div>;
  const archivedChats=list.rows.filter(row=>!row.hidden&&row.archived&&!chats.coordinatorIds.includes(row.thread.id)&&!roster.data?.projects.some(p=>p.coordinatorId===row.thread.id));
  const projectProps=(project:ShellProject)=>({native:stableNative,project,needsOwner:ownerProjects.has(project.id),threads:members(project.id),prefs:prefs!,selected:projectId===project.id,chatActive:projectId===project.id && !!rootId && rootId===project.coordinatorId,onSelectedAgain:collapseProjects,onNavigate:stableNavigate,refresh:roster.refresh});
  // Pinned rows can be dragged by their handle or moved with Alt+Arrow (PinnedList); the order
  // lives next to the collapsed-section state, so it survives reloads without touching the roster.
  const pinnedEntries=[
    ...pinnedProjects.map(project=>({key:`project:${project.id}`,label:project.name,node:<ProjectRow key={project.id} {...projectProps(project)}/>})),
    ...boundedChatRows(pinnedChats,chatPages.pinned??0,rootId).map(row=>({key:`thread:${row.thread.id}`,label:row.thread.title,node:nativeRow(row)})),
  ];
  const pinnedRank=(key:string)=>{const at=pinOrder.indexOf(key);return at<0?Number.MAX_SAFE_INTEGER:at;};
  const orderedPins=pinnedEntries
    .map((entry,index)=>({entry,index}))
    .sort((a,b)=>pinnedRank(a.entry.key)-pinnedRank(b.entry.key)||a.index-b.index)
    .map(item=>item.entry);
  const pinnedKeys=orderedPins.map(entry=>entry.key);
  const savePinOrder=(next:string[])=>{setPinOrder(next);try { window.localStorage.setItem(PIN_ORDER_KEY,JSON.stringify(next)); } catch { /* Keep the current session usable. */ }};
  const archivedProjectRows=archived.length>0&&<div className="wp-chat-group" data-group="archived-projects"><ToggleRow label={t('navigation.archived')} expanded={showArchivedProjects} ariaLabel={`${t('navigation.archived')} projects`} onClick={()=>setShowArchivedProjects(!showArchivedProjects)}/>
    {showArchivedProjects&&archived.map(project=><div className="wp-row wp-archive-row" key={project.id}><span className="wp-ico" aria-hidden="true"><AppearanceVisual visual={project.visual} fallback={project.presentation.icon} color={project.presentation.color} size={20}/></span><FadeText className="wp-chat-title" text={project.name}/><button className="wp-slot" title={t('navigation.unarchiveChat')} aria-label={t('navigation.unarchive',{name:project.name})} onClick={()=>{setArchiveError('');void call('preferences',{...roster.data!.preferences,archived:(roster.data!.preferences.archived??[]).filter(id=>id!==project.id)}).then(()=>roster.refresh()).catch(e=>setArchiveError(e instanceof Error?e.message:t('navigation.unarchiveError')));}}><ArchiveRestore size={14} strokeWidth={1.75} aria-hidden="true"/></button></div>)}
  </div>;
  return (
    <aside className="wp-shell wp-sidebar wp-host-list" aria-busy={loading} data-loading={loading} data-stale={stale} {...placement.handlers}>
      <SidebarSlider/><SidebarTitleHint/>
      {activeProjects.map(project=><ProjectSignalSource key={project.id} project={project} threads={members(project.id)} endings={judged} report={report}/>)}
      {loading&&<span className="sr-only" role="status">Loading projects and chats…</span>}
      <div className="wp-sidebar-content">
          {/* No loading, stale or updating text: last data stays put. A read error shows only when there is nothing to keep. */}
          {list.refresh&&list.rows.length===0&&<ShellNotice error={list.error} retry={list.refresh}/>}
          {!roster.data&&<ShellNotice error={roster.error} retry={() => void roster.refresh()} />}
              {(pinnedProjects.length>0||pinnedChats.length>0) && <section className="wp-sec wp-pinned"><SectionHeader needsOwner={!sectionOpen('pinned')&&(pinnedProjects.some(project=>ownerProjects.has(project.id))||pinnedChats.some(row=>threadTurn(row.thread,states[row.projectId??''],judged[row.thread.id],undefined,subtreeOf(row.thread.id)).group==='Your turn'))} label={t('navigation.pinned')} open={sectionOpen('pinned')} onToggle={()=>toggleSection('pinned')}/>
                {sectionOpen('pinned')&&<><PinnedList entries={orderedPins} onReorder={next=>savePinOrder(mergePinOrder(pinOrder,pinnedKeys,next))}/>{pageControl('pinned',pinnedChats.length)}</>}</section>}
              <section className="wp-sec wp-projects"><SectionHeader needsOwner={!sectionOpen('projects')&&projects.some(project=>ownerProjects.has(project.id))} label={t('navigation.projects')} open={sectionOpen('projects')} onToggle={()=>toggleSection('projects')} action={{label:t('navigation.newProject'),onClick:()=>nav.route('new',onNavigate)}}/>
              {sectionOpen('projects')&&<>
              {!roster.data?(!roster.error&&<ListSkeleton label="Loading projects"/>):projects.length === 0 && <p className="wp-note">{t('navigation.noProjects')}</p>}
              {shown.map((project) => <ProjectRow key={project.id} {...projectProps(project)}/>)}
              {shown.length < projects.length || (expanded && visible.size < projects.length) ? (
                <ToggleRow needsOwner={!expanded&&projects.some(project=>!visible.has(project.id)&&ownerProjects.has(project.id))} label={expanded?t('navigation.showLess'):'Show more projects'} expanded={expanded} ariaLabel={`${expanded?t('navigation.showLess'):SHOW_MORE} projects`} onClick={() => setExpanded(!expanded)}/>
              ) : null}
              <ShellNotice error={archiveError}/>
              {archivedProjectRows}
              </>}
              </section>
              <section className="wp-sec wp-roots"><SectionHeader label={t('navigation.chats')} open={sectionOpen('chats')} onToggle={()=>toggleSection('chats')}/>
                {sectionOpen('chats')&&<>
                {list.status==='error'&&!list.refresh&&<ReadError details={list.error ?? 'The host sidebar returned status=error without an error cause.'} retry={()=>window.location.reload()}/>}
                {(!roster.data&&!roster.error)||((chats.checking&&!roster.error)||list.status==='loading')&&candidates.length===0?<ListSkeleton label="Loading chats"/>:CHAT_GROUPS.flatMap(([key,label])=>{
                  const group=(()=>{
                  const rows=boundedChatRows(grouped[key],chatPages[key]??0,rootId);
                  if(grouped[key].length===0)return null;
                  const open=!collapsed.includes(key);
                  return <div key={key} className="wp-chat-group" data-group={key}><GroupHeader label={t(label)} open={open} onToggle={()=>toggleGroup(key)}/>
                    {(open?rows:activeChat&&grouped[key].includes(activeChat)?[activeChat]:[]).map(row=>nativeRow(row))}
                    {open&&pageControl(key,grouped[key].length)}
                  </div>;
                  })();
                  return key==='week'?[resolvedGroup,group]:[group];
                })}
                {<div className="wp-chat-group" data-group="archived"><ToggleRow label={t('navigation.archived')} expanded={showArchived} ariaLabel={`${t('navigation.archived')} chats`} onClick={()=>setShowArchived(!showArchived)}/>
                  {showArchived&&(list.archived?.status==='loading'?null:list.archived?.status==='error'||list.archived?.isFetchNextPageError?<button className="wp-row wp-show-more" onClick={()=>void list.archived?.fetchNextPage()}>{t('navigation.archivedChatsError')}</button>:<ArchivedChats canUnarchive={list.canUnarchive} activeThreadId={rootId} rows={archivedChats} onOpen={id=>native.plain(id,false,onNavigate)} refresh={()=>void roster.refresh()}/> )}</div>}
                </>}
                </section>
      </div>
    </aside>
  );
}
