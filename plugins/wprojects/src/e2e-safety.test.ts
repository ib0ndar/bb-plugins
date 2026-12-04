import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { EnabledProjectGuard, requiredProject, requireLabEndpoints, requireLabService, requireFixtureProject, labCommandEnv, labReady } from "../e2e/safety";

describe("e2e safety boundaries (no runner import or CLI execution)", () => {
  // All local imports of run.ts: safety is a runtime dependency; types is erased.
  // Do not import run.ts here: the two invalid-project CLI probes cover its entry point.
  // P4's actual runner/upgrade dependency path includes its fixture safety import.
  it.each(["../e2e/safety.ts", "./types.ts", "../e2e/p4-archive-upgrade.ts"])("loads %s with Node's strip-only loader", (module) => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e",
      "await import(process.argv[1])", new URL(module, import.meta.url).href], { encoding: "utf8", timeout: 10000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).not.toContain("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX");
    expect(result.status, result.stderr).toBe(0);
  });
  it("rejects a missing or invalid project and the forbidden old testbed", () => {
    for (const id of [undefined, "", "invalid", "proj_p5a7c58bf3"]) expect(() => requiredProject(id)).toThrow();
    expect(requiredProject("proj_unitFixture")).toBe("proj_unitFixture");
  });
  const lab = { BB_SERVER_URL: "http://127.0.0.1:38920", BB_HOST_DAEMON_PORT: "38921",
    WPROJECTS_LAB_THREAD: "thr_test", WPROJECTS_LAB_ROOT: "/fixture/labs/thr_test",
    WPROJECTS_LAB_DATA: "/fixture/labs/thr_test/data", WPROJECTS_LAB_UNIT: "bb-lab-thr_test.service",
    WPROJECTS_LAB_CLI: "/fixture/labs/thr_test/data/bin/bbl" };
  it("accepts a consistent isolated lab and unconditionally refuses daily and legacy ports", () => {
    expect(() => requireLabEndpoints(lab)).not.toThrow();
    for (const [server, daemon] of [["38900", "38901"], ["38910", "38911"], ["38920", "38901"], ["38920", "38911"]]) {
      expect(() => requireLabEndpoints({ ...lab, BB_SERVER_URL: `http://127.0.0.1:${server}`, BB_HOST_DAEMON_PORT: daemon })).toThrow();
    }
    for (const env of [{}, { ...lab, WPROJECTS_LAB_UNIT: "bb.service" }, { ...lab, WPROJECTS_LAB_DATA: "/fixture/.bb" },
      { ...lab, WPROJECTS_LAB_CLI: "/usr/bin/bb" }, { ...lab, BB_SERVER_URL: "https://example.invalid" }]) {
      expect(() => requireLabEndpoints(env)).toThrow();
    }
  });
  it("refuses restart unless the selected unit command names its own data and ports", () => {
    const start = "{ path=/usr/bin/node ; argv[]=/usr/bin/node /app/bb.js start --data-dir /fixture/labs/thr_test/data --server-port 38920 --host-daemon-port 38921 ; ignore_errors=no ; }";
    expect(() => requireLabService(lab.WPROJECTS_LAB_UNIT, start, lab.WPROJECTS_LAB_DATA, lab)).not.toThrow();
    for (const [unit, command] of [["bb.service", start], [lab.WPROJECTS_LAB_UNIT, start.replace("/data", "/other")],
      [lab.WPROJECTS_LAB_UNIT, start.replace("38920", "38900")], [lab.WPROJECTS_LAB_UNIT, ""]]) {
      expect(() => requireLabService(unit!, command!, lab.WPROJECTS_LAB_DATA, lab)).toThrow();
    }
  });
  it("refuses a fixture with a wrong project or a source outside the isolated data root", () => {
    const project = { id: "proj_fixture", sources: [{ type: "local_path", path: lab.WPROJECTS_LAB_DATA + "/repo" }] };
    expect(() => requireFixtureProject(project, "proj_fixture", lab.WPROJECTS_LAB_DATA)).not.toThrow();
    for (const bad of [{ ...project, id: "proj_other" }, { ...project, sources: [] },
      { ...project, sources: [{ type: "local_path", path: "/home/user/project" }] },
      { ...project, sources: [{ type: "local_path", path: lab.WPROJECTS_LAB_DATA + "/../other" }] }]) {
      expect(() => requireFixtureProject(bad, "proj_fixture", lab.WPROJECTS_LAB_DATA)).toThrow();
    }
  });
  it("isolates lab commands from the launching daily thread and environment", () => {
    const env = { ...lab, BB_THREAD_ID: "daily-thread", BB_PROJECT_ID: "daily-project", BB_ENVIRONMENT_ID: "daily-env", PATH: "/fixture/bin" };
    const result = labCommandEnv(env, "proj_fixture");
    expect(result.BB_THREAD_ID).toBeUndefined(); expect(result.BB_ENVIRONMENT_ID).toBeUndefined();
    expect(result.BB_PROJECT_ID).toBe("proj_fixture");
    expect(labCommandEnv(env, "proj_fixture", "lab-coordinator").BB_THREAD_ID).toBe("lab-coordinator");
    expect(env.BB_THREAD_ID).toBe("daily-thread");
  });
  it("waits for WProjects registration after the restarted server itself answers", () => {
    const status = "Data dir: /fixture/.bb-lab";
    const state = JSON.stringify({ enabled: true, config: { projectId: "proj_fixture" } });
    expect(labReady(status, "", "/fixture/.bb-lab", "proj_fixture")).toBe(false);
    expect(labReady(status, "unknown command wprojects", "/fixture/.bb-lab", "proj_fixture")).toBe(false);
    expect(labReady(status, state, "/fixture/.bb-lab", "proj_fixture")).toBe(true);
    expect(labReady("Data dir: /fixture/.bb", state, "/fixture/.bb-lab", "proj_fixture")).toBe(false);
    expect(labReady(status, state, "/fixture/.bb-lab", "proj_other")).toBe(false);
    expect(labReady(status, JSON.stringify({ enabled: false }), "/fixture/.bb-lab", "proj_fixture")).toBe(false);
  });
  it("reenables in finally when the check between disable and enable throws", () => {
    const disable = vi.fn(), enable = vi.fn(); const guard = new EnabledProjectGuard(disable, enable);
    expect(() => { try { guard.disable(); throw new Error("assertion failed"); } finally { guard.restore(); } }).toThrow("assertion failed");
    expect(disable).toHaveBeenCalledTimes(1); expect(enable).toHaveBeenCalledTimes(1);
  });
  it("marks restoration before a failing disable call and keeps it pending if enable fails", () => {
    const enable = vi.fn().mockImplementationOnce(() => { throw new Error("enable failed"); });
    const guard = new EnabledProjectGuard(() => { throw new Error("disable response lost"); }, enable);
    expect(() => guard.disable()).toThrow("disable response lost");
    expect(() => guard.restore()).toThrow("enable failed"); guard.restore(); guard.restore();
    expect(enable).toHaveBeenCalledTimes(2);
  });
  it("does not enable if never disabled and does not enable twice after success", () => {
    const enable = vi.fn(); const guard = new EnabledProjectGuard(vi.fn(), enable);
    guard.restore(); expect(enable).not.toHaveBeenCalled(); guard.disable(); guard.restore(); guard.restore();
    expect(enable).toHaveBeenCalledTimes(1);
  });
});

describe('targeted plan runner preflight (no lab or browser)',()=>{
 it.each([undefined,'38900','38910'])('refuses missing/protected endpoint %s before installed operations',port=>{
  const result=spawnSync(process.execPath,['--experimental-strip-types',new URL('../e2e/thread-plan-needs-input.mjs',import.meta.url).pathname],{
   encoding:'utf8',timeout:10000,env:{...process.env,BB_SERVER_URL:port?`http://127.0.0.1:${port}`:'',BB_HOST_DAEMON_PORT:port?String(Number(port)+1):'',WPROJECTS_LAB_THREAD:'thr_guardunit',WPROJECTS_LAB_ROOT:'/nonexistent/isolated/thr_guardunit',WPROJECTS_LAB_DATA:'/nonexistent/isolated/thr_guardunit/data',WPROJECTS_LAB_UNIT:'bb-lab-thr_guardunit.service',WPROJECTS_LAB_CLI:'/nonexistent/isolated/thr_guardunit/data/bin/bbl'}
  });
  expect(result.error).toBeUndefined();expect(result.status).toBe(1);expect(result.stderr).toContain('E2e requires explicit isolated lab endpoints and identity');
 });
});
