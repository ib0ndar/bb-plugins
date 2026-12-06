// Overview session state for collapsed groups and pagination.
import type { ThreadGroup } from "../types";

type Listener = () => void;
type DisplayGroup = import('../thread-turn').TurnGroup | ThreadGroup | 'pinned' | 'unread' | 'stoppedEarly' | 'finished';

export interface UiState {
  /** Explicit collapse choices; Resolved, Quiet and the board's On hold start collapsed. */
  legendOpen?: boolean;
  expanded?: readonly string[];
  collapsed: Readonly<Partial<Record<DisplayGroup, boolean>>>;
  pages: Readonly<Partial<Record<DisplayGroup, number>>>;
}

export const initialUiState: UiState = { collapsed: {}, pages: {} };

export function isCollapsed(state: UiState, group: DisplayGroup): boolean {
  return state.collapsed[group] ?? (group === "resolved" || group === "quiet" || group === "On hold");
}

export function createUiStore(initial: UiState = initialUiState) {
  let state = initial;
  const listeners = new Set<Listener>();
  const set = (next: UiState) => {
    state = next;
    listeners.forEach((fn) => fn());
  };
  return {
    get: () => state,
    subscribe(fn: Listener) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    toggleNode(id: string) {
      const expanded=new Set(state.expanded ?? []); if(expanded.has(id))expanded.delete(id);else expanded.add(id);
      set({...state,expanded:[...expanded]});
    },
    toggleGroup(group: DisplayGroup) {
      set({ ...state, collapsed: { ...state.collapsed, [group]: !isCollapsed(state, group) } });
    },
    toggleLegend() { set({...state, legendOpen: !state.legendOpen}); },
    showMore(group: ThreadGroup) {
      set({ ...state, pages: { ...state.pages, [group]: (state.pages[group] ?? 0) + 1 } });
    },
    reset() {
      set(initial);
    },
  };
}

const scoped = new Map<string, ReturnType<typeof createUiStore>>();
const globalStore = createUiStore();
export const uiStore = {...globalStore, reset() {globalStore.reset();scoped.clear();}};
/** Disclosures and pages belong to a coordinator and survive panel remounts. */
export function overviewStore(coordinatorId: string) {
  let store=scoped.get(coordinatorId);
  if(!store){store=createUiStore();scoped.set(coordinatorId,store);}
  return store;
}
