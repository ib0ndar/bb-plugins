import { useSyncExternalStore, type ComponentType } from 'react';
import { ContextDialog } from './ContextDialog';
import { t } from './strings';
import './context.css';

/** Body of a Projects route drawn in the plugin's own dialog (stock bb has no host modal slot). */
export type ShellDialogBodyProps = {params: unknown; compact: boolean; close: () => void};
type Open = {title: string; subPath: string};

let current: Open | null = null;
const listeners = new Set<() => void>();
const publish = (next: Open | null) => { current = next; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const shellDialog = {
  open: (title: string, subPath: string) => publish({title, subPath}),
  close: () => publish(null),
  useOpen: () => useSyncExternalStore(subscribe, () => current, () => null),
};

/** Mounted once as an app overlay; renders nothing until a route opens it. */
export function ShellDialogHost({Body}: {Body: ComponentType<ShellDialogBodyProps>}) {
  const open = shellDialog.useOpen();
  if (!open) return null;
  const compact = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 600px)').matches === true;
  return <ContextDialog key={open.subPath} label={open.title} onClose={shellDialog.close}>
    <div className="wp-shell wp-shell-dialog">
      <div className="wp-header"><h2 style={{flex: 1}}>{open.title}</h2><button type="button" aria-label={t('common.close')} onClick={shellDialog.close}>×</button></div>
      <Body params={{subPath: open.subPath}} compact={compact} close={shellDialog.close}/>
    </div>
  </ContextDialog>;
}
