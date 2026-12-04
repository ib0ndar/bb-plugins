/** Startup recovery (README § Startup recovery): one pass per start, which a project-state read joins. For each project it
 * sends the restart seeds a process left behind, then runs the router's activation work. */
export interface StartupRecoveryDeps {
  enabledIds(): readonly string[];
  coordinator(projectId: string): string | null;
  /** Each project as its own recovery workflow; false when unload stopped the pass. */
  eachProject(key: string, ids: readonly string[], job: (projectId: string) => Promise<void>): Promise<boolean>;
  /** Unload check and yield between units (Maintenance.checkpoint). */
  checkpoint(): Promise<void>;
  /** Restart seeds left between clearing a context and sending the seed, for one project. */
  seeds(projectId: string): Promise<void>;
  /** The router's activation work for one project. */
  maintain(projectId: string): Promise<void>;
  phase<T>(name: string, job: () => Promise<T>): Promise<T>;
}
export interface StartupRecovery {
  /** The factory-start pass over the projects enabled now. Call once. */
  start(): Promise<void>;
  /** A coordinator's recovery: the start pass when it saw this coordinator, else a pass over this project only. */
  forCoordinator(projectId: string, coordinatorId: string): Promise<void>;
}

export function createStartupRecovery(d: StartupRecoveryDeps): StartupRecovery {
  let started: { coordinators: ReadonlyMap<string, string | null>; done: Promise<void> } | undefined;
  const run = (ids: readonly string[]) => d.eachProject('activation:', ids, async id => {
    await d.checkpoint();
    await d.phase('outcomes-seeds', () => d.seeds(id));
    await d.checkpoint();
    await d.phase('outcomes-recovery', () => d.maintain(id));
  });
  return {
    start() {
      const ids = d.enabledIds();
      const coordinators = new Map(ids.map(id => [id, d.coordinator(id)]));
      started = { coordinators, done: d.phase('outcomes', async () => { await run(ids); }) };
      return started.done;
    },
    forCoordinator(projectId, coordinatorId) {
      if (started?.coordinators.has(projectId) && started.coordinators.get(projectId) === coordinatorId) return started.done;
      return run([projectId]).then(() => {});
    },
  };
}
