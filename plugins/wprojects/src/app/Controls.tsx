import { Button } from "../components/ui/button";
// Coordinator controls: pause/resume and restart state (spec/m2/screens.md section 8). `useCoordinatorControls` holds the
// in-flight state so every Resume/Pause button acts as one.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectActions, ProjectStateResult } from "../types";
import { t } from "./strings";

const DONE_MS = 6000;
type ErrorKind = "pause" | "restart" | null;

export interface CoordinatorControls {
  paused: boolean;
  /** "pause" covers both pausing and resuming; "restart" is a restart in flight. */
  busy: "pause" | "restart" | null;
  confirming: boolean;
  restartDone: boolean;
  error: ErrorKind;
  togglePause(): void;
  askRestart(): void;
  cancelRestart(): void;
  confirmRestart(): void;
}

export function useCoordinatorControls(state: ProjectStateResult, actions: ProjectActions): CoordinatorControls {
  const [busy, setBusy] = useState<CoordinatorControls["busy"]>(null);
  const [confirming, setConfirming] = useState(false);
  const [restartDone, setRestartDone] = useState(false);
  const [error, setError] = useState<ErrorKind>(null);
  const alive = useRef(true);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const paused = state.state?.enabled !== false && state.state?.paused === true;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  useEffect(() => {
    if (!restartDone) return;
    const timer = setTimeout(() => setRestartDone(false), DONE_MS);
    return () => clearTimeout(timer);
  }, [restartDone]);

  const run = useCallback(
    async (kind: "pause" | "restart", work: () => Promise<void>) => {
      if (busyRef.current) return;
      setBusy(kind);
      setError(null);
      try {
        await work();
        await state.refresh();
        if (alive.current && kind === "restart") setRestartDone(true);
      } catch {
        if (alive.current) setError(kind);
      } finally {
        if (alive.current) setBusy(null);
      }
    },
    [state],
  );

  return {
    paused,
    busy,
    confirming,
    restartDone,
    error,
    togglePause: () => void run("pause", () => actions.setPaused(!pausedRef.current)),
    askRestart: () => {
      setError(null);
      setRestartDone(false);
      setConfirming(true);
    },
    cancelRestart: () => setConfirming(false),
    confirmRestart: () => {
      setConfirming(false);
      void run("restart", () => actions.restart());
    },
  };
}


export function PauseButton({ controls }: { controls: CoordinatorControls }) {
  const label = controls.paused ? t("controls.resume") : t("controls.pause");
  return (
    <Button variant="outline" size="sm" type="button" loading={controls.busy === "pause"} disabled={controls.busy !== null} onClick={controls.togglePause} data-testid="pause-button">
      {label}
    </Button>
  );
}
