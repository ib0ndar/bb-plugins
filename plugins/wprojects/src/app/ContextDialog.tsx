import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

export function ContextDialog({label,onClose,children}:{label:string;onClose:()=>void;children:ReactNode}) {
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const dialog=ref.current;
    if (dialog) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open','');
      dialog.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
    }
    return ()=>{if(dialog?.open && typeof dialog.close === 'function')dialog.close();if(previous?.isConnected)previous.focus();};
  },[]);
  const key=(event:KeyboardEvent<HTMLDialogElement>)=>{
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();onClose();return;}
    if(event.key!=='Tab')return;
    const items=Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]')??[]);
    if(!items.length){event.preventDefault();return;}
    const index=items.indexOf(document.activeElement as HTMLElement);
    if(event.shiftKey&&index<=0){event.preventDefault();items.at(-1)?.focus();}
    else if(!event.shiftKey&&index===items.length-1){event.preventDefault();items[0]?.focus();}
  };
  return <dialog ref={ref} aria-modal="true" aria-label={label} className="wp-context-overlay" onKeyDown={key} onCancel={event=>{event.preventDefault();onClose();}}><div className="wp-context-modal">{children}</div></dialog>;
}
