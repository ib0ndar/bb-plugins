// Small React hooks shared by the app components. No bb imports: everything bb-specific is in the adapter.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { pollWhileVisible } from "./poll";
import { uiStore } from "./store";
import type { UiState } from "./store";

/** Guards UI continuations after an authorized request outlives its screen. */
export function useMounted() {
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return mounted;
}

export function useUi(store = uiStore): UiState {
  return useSyncExternalStore(store.subscribe, store.get);
}

/** Current time, refreshed every `everyMs`, so relative times stay fresh. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    return pollWhileVisible(() => setNow(Date.now()), everyMs);
  }, [everyMs]);
  return now;
}
