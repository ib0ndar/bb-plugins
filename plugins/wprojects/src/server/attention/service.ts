import { createAttention, type AttentionOptions } from "./watcher.js";

/** The SDK listener is registered once. Only the current background run may process its events. */
export function createAttentionService(options: AttentionOptions, logError: (error: unknown) => void) {
  const shutdown = new AbortController();
  let active: { watcher: ReturnType<typeof createAttention>; ready: Promise<number> } | undefined;
  let previous = Promise.resolve();

  async function serve(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const watcher = createAttention(options);
    const run = { watcher, ready: watcher.reconcile() };
    active = run;

    let wake!: () => void;
    const stopped = new Promise<void>(resolve => { wake = resolve; });
    let cleanup: Promise<void> | undefined;
    const stop = () => {
      if (active === run) active = undefined;
      // dispose revokes admission synchronously, before its first await.
      cleanup ??= watcher.dispose();
      wake();
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try {
      await Promise.race([run.ready, stopped]);
      await stopped;
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await cleanup;
    }
  }

  return {
    start(signal: AbortSignal): Promise<void> {
      const run = previous.then(() => serve(AbortSignal.any([signal, shutdown.signal])));
      // A host restart waits for the old run's cleanup, even when it follows a crash.
      previous = run.catch(() => undefined);
      return run;
    },

    settingsChanged(): void { active?.watcher.settingsChanged(); },

    async observeIdle(threadId: string) {
      const run = active;
      if (!run) return null;
      try {
        await run.ready;
        if (active !== run) return null;
        const observation = await options.host.observe(threadId);
        return observation && active === run ? await run.watcher.observe(observation) : null;
      } catch (error) {
        if (active === run) logError(error);
        return null;
      }
    },

    async dispose(): Promise<void> {
      shutdown.abort();
      await previous;
    },
  };
}
