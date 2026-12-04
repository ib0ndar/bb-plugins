import { ActionError, ReadError } from './ListState';
import { Button } from "../components/ui/button";
import type { KeyboardEvent, MouseEvent } from 'react';
import type { ShellProject, ShellPreferences } from '../shell-contract';

function closeMenu(menu: HTMLDetailsElement | null) {
  if (menu) {
    menu.open = false;
    menu.querySelector('summary')?.focus();
  }
}
export function menuKey(event: KeyboardEvent<HTMLDetailsElement>) {
  if (event.key === 'Escape' && event.currentTarget.open) {
    event.preventDefault();
    event.stopPropagation();
    closeMenu(event.currentTarget);
  }
}
export function menuAction(event: MouseEvent<HTMLDivElement>) {
  const button=(event.target as HTMLElement).closest('button');
  if (button && !button.hasAttribute('data-keep-menu-open')) closeMenu(event.currentTarget.closest('details'));
}
export function ShellNotice({ error, retry }: { error?: string; retry?: () => void }) {
  if (!error) return null;
  return retry ? <ReadError details={error} retry={retry}/> : <ActionError message={error}/>;
}

export function routeParts(subPath: string) {
  const parts = subPath.split('/');
  return {
    projectId: parts[0] === 'p' && /^proj_[a-zA-Z0-9]+$/.test(parts[1] ?? '') ? parts[1] : null,
    view: parts[2],
    rootId: parts[3],
  };
}
export function ordered(projects: ShellProject[], prefs: ShellPreferences) {
  return [...projects].sort(
    (a, b) =>
      Number(prefs.pinned.includes(b.id)) - Number(prefs.pinned.includes(a.id)) ||
      (prefs.order.indexOf(a.id) < 0 ? 1e6 : prefs.order.indexOf(a.id)) -
        (prefs.order.indexOf(b.id) < 0 ? 1e6 : prefs.order.indexOf(b.id)) ||
      a.name.localeCompare(b.name),
  );
}
