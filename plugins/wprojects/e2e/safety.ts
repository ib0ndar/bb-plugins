// This old throwaway testbed is out of bounds; never enable it or run acceptance against it.
const DENIED_PROJECT = "proj_p5a7c58bf3";

export function requiredProject(id: string | undefined): string {
  if (!id || !/^proj_[a-zA-Z0-9]+$/.test(id)) throw new Error("WPROJECTS_E2E_PROJECT is required and must be a project id");
  if (id === DENIED_PROJECT) throw new Error("WPROJECTS_E2E_PROJECT names the forbidden legacy testbed");
  return id;
}

/** Mark before disabling: a failing CLI response may still have changed the enabled state. */
export class EnabledProjectGuard {
  private needsEnable = false;
  private disableProject: () => void;
  private enableProject: () => void;
  constructor(disableProject: () => void, enableProject: () => void) {
    this.disableProject = disableProject;
    this.enableProject = enableProject;
  }
  disable(): void { this.needsEnable = true; this.disableProject(); }
  restore(): void {
    if (!this.needsEnable) return;
    this.enableProject();
    this.needsEnable = false;
  }
}

type LabEnv = {
  BB_SERVER_URL?: string; BB_HOST_DAEMON_PORT?: string;
  WPROJECTS_LAB_THREAD?: string; WPROJECTS_LAB_ROOT?: string; WPROJECTS_LAB_DATA?: string;
  WPROJECTS_LAB_UNIT?: string; WPROJECTS_LAB_CLI?: string;
};

/** Refuse protected endpoints independently of every caller-supplied declaration. */
export function requireLabEndpoints(env: LabEnv): void {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(env.BB_SERVER_URL ?? "");
  const port = Number(match?.[1]); const daemon = Number(env.BB_HOST_DAEMON_PORT);
  const protectedPorts = new Set([38900, 38901, 38910, 38911]);
  const thread = env.WPROJECTS_LAB_THREAD ?? ""; const root = env.WPROJECTS_LAB_ROOT ?? "";
  if (!match || !Number.isInteger(port) || port < 1024 || port > 65534 || daemon !== port + 1 ||
      protectedPorts.has(port) || protectedPorts.has(daemon) || !/^thr_[a-zA-Z0-9]+$/.test(thread) ||
      !root.startsWith("/") || root.includes("/../") || root.endsWith("/") || !root.endsWith("/" + thread) ||
      env.WPROJECTS_LAB_DATA !== root + "/data" || env.WPROJECTS_LAB_UNIT !== `bb-lab-${thread}.service` ||
      env.WPROJECTS_LAB_CLI !== root + "/data/bin/bbl") {
    throw new Error("E2e requires explicit isolated lab endpoints and identity");
  }
}

/** Validate the service's actual command before granting restart authority. */
export function requireLabService(unit: string, execStart: string, labPath: string, env: LabEnv): void {
  requireLabEndpoints(env);
  const argv = execStart.match(/argv\[\]=([^;]+);/)?.[1]?.trim().split(/\s+/) ?? [];
  const option = (key: string, value: string) => !argv.some(arg => arg.startsWith(key + "=")) && argv.filter(arg => arg === key).length === 1 && argv[argv.indexOf(key) + 1] === value;
  const serverPort = env.BB_SERVER_URL!.split(":").at(-1)!;
  if (unit !== env.WPROJECTS_LAB_UNIT || labPath !== env.WPROJECTS_LAB_DATA || !option("--data-dir", labPath) ||
      !option("--server-port", serverPort) || !option("--host-daemon-port", env.BB_HOST_DAEMON_PORT!)) {
    throw new Error("Refusing restart: lab service command does not match the lab boundary");
  }
}

/** The project must exist in this server and use only disposable sources within the data root. */
export function requireFixtureProject(project: unknown, id: string, labPath: string): void {
  const p = project as { id?: unknown; sources?: Array<{ type?: unknown; path?: unknown }> } | null;
  if (p?.id !== id || !Array.isArray(p.sources) || p.sources.length === 0 || p.sources.some(source =>
      source.type !== "local_path" || typeof source.path !== "string" || !source.path.startsWith(labPath + "/") ||
      source.path.includes("/../") || source.path.includes("/./"))) {
    throw new Error("Fixture project does not belong to this isolated lab");
  }
}

/** A launcher in another bb instance must never become the lab command's sender. */
export function labCommandEnv(env: NodeJS.ProcessEnv, project: string, caller?: string): NodeJS.ProcessEnv {
  requireLabEndpoints(env);
  const result: NodeJS.ProcessEnv = { ...env, BB_PROJECT_ID: project };
  delete result.BB_ENVIRONMENT_ID;
  if (caller) result.BB_THREAD_ID = caller;
  else delete result.BB_THREAD_ID;
  return result;
}

/** Server health precedes plugin registration; both are needed to inspect durable state. */
export function labReady(status: string, pluginState: string, labPath: string, projectId: string): boolean {
  if (!status.split("\n").some(line => line.trim() === `Data dir: ${labPath}`)) return false;
  try {
    const state = JSON.parse(pluginState);
    return state?.enabled === true && state.config?.projectId === projectId;
  } catch { return false; }
}
