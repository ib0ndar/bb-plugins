import {createContext, useContext, useLayoutEffect, useMemo, useRef, useState} from 'react';
import type {ReactNode} from 'react';
import {ResolvedPages} from './resolved-pages';
import type {ArchiveRead} from './resolved-pages';

type TasksReadPolicy={active:boolean;allow():boolean;retryIdentity?:()=>void;threadId?:string;projectId?:string|null;archive?:ResolvedPages;retainArchive?():()=>void};
const TasksReads=createContext<TasksReadPolicy|null>(null);
const unrestricted:TasksReadPolicy={active:true,allow:()=>true};
export const useTasksReadPolicy=()=>useContext(TasksReads) ?? unrestricted;
export function TasksReadProvider({active,threadId,projectId,retryIdentity,archiveRead,children}:{active:boolean;threadId:string;projectId:string|null;retryIdentity?:()=>void;archiveRead?:ArchiveRead;children:ReactNode}) {
  const latest=useRef(active);latest.current=active;
  const mounted=useRef(false),demand=useRef(0),reader=useRef(archiveRead);reader.current=archiveRead;
  const [archive]=useState(()=>new ResolvedPages((offset,limit,signal)=>{
    if(!reader.current)throw Error('Archive reader unavailable');
    return reader.current(offset,limit,signal);
  },false,()=>mounted.current&&latest.current&&demand.current>0));
  const allow=useMemo(()=>()=>mounted.current&&latest.current,[]);
  // PaneTab Retry replaces Overview in one commit. Revoke demand immediately,
  // but allow its replacement to join the same flight before aborting it.
  const retainArchive=useMemo(()=>()=>{demand.current++;archive.setActive(allow());return()=>{if(--demand.current===0)queueMicrotask(()=>{if(demand.current===0)archive.setActive(false);});};},[archive,allow]);
  useLayoutEffect(()=>{mounted.current=true;archive.setActive(active&&demand.current>0);return()=>{mounted.current=false;archive.setActive(false);};},[active,archive]);
  useLayoutEffect(()=>()=>archive.dispose(),[archive]);
  const value=useMemo(()=>({active,allow,threadId,projectId,retryIdentity,archive,retainArchive}),[active,allow,threadId,projectId,retryIdentity,archive,retainArchive]);
  return <TasksReads.Provider value={value}>{children}</TasksReads.Provider>;
}
