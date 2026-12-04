import type { ProjectConfig, ServerAdapter } from "../types";

import { usableIds } from "./profiles";

/** Read compatibility only. Models owns every edit. */
export async function profilesCli(config: ProjectConfig, argv: string[], store: import("./catalog-contract").ModelsCatalog, adapter: ServerAdapter): Promise<{exitCode:number;stdout:string;stderr?:string}> {
  const json = argv.includes("--json");
  const args = argv.filter(a => a !== "--json");
  const [op, id] = args;
  const output = (value: unknown, exitCode = 0) => ({ exitCode, stdout: json ? JSON.stringify(value) : JSON.stringify(value, null, 2) });
  try {
    if (!["list","validate","show","providers"].includes(op??"")) return {exitCode:2,stdout:"",stderr:`Profiles are managed in Models. Use: bb models ${op} --project ${config.projectId}`};
    const view = await store.read(config, op === "validate" || op === "providers" ? "all" : undefined);
    if (op === "list" || op === "validate") {
      if (args.length !== 1) throw new Error(`Usage: profiles <projectId> ${op} [--json]`);
      const profiles = view.implicit ? [{ id: "default", name: "Default", ...config.threads, recommendedUse: "Project task defaults (M2 compatibility)", autoFallback: false, explicitOnly: false }] : view.profiles.map(row => {
        const exclusions = view.excluded.filter(e => e.id === row.id), first = exclusions[0];
        // Every row with its status; an excluded row keeps its reason code and suggestion (task-profiles § Visible profile mismatch).
        return { ...row, ...(view.states?.[row.id] ?? {}), valid: !first, status: first ? "excluded" : row.enabled ? "usable" : "disabled",
          ...(first ? { reason: exclusions.map(e => e.reason).join("; "), ...(first.code ? { code: first.code } : {}), ...(first.suggestion ? { suggestion: first.suggestion } : {}) } : {}) };
      });
      return output({ version: view.version, implicit: view.implicit, default: view.default, profiles, excluded: view.excluded, usable: view.implicit ? ["default"] : usableIds(view) }, view.catalogError || op === "validate" && view.excluded.length ? 1 : 0);
    }
    if (op === "providers") {
      if (args.length !== 1) throw new Error("Usage: profiles <projectId> providers [--json]");
      // Every provider bb lists, read fresh, with its state: what a spawn can be delegated to (D7).
      const providers = view.providers;
      if (view.catalogReadFailed||view.excluded.some(e=>e.code?.startsWith("models-failed:"))) return output({ ok: false, message: "Provider catalog read failed" }, 1);
      return output({ providers: providers.map(p => ({ id: p.id, state: p.state, ...(p.loadError ? { loadError: p.loadError } : {}), ...(p.scope ? { scope: p.scope } : {}),
        permissionModes: p.permissionModes, ...(p.permissionEnforcement ? { permissionEnforcement: p.permissionEnforcement } : {}), models: p.models.map(m => m.model) })) });
    }
    if (op === "show") {
      if (!id || args.length !== 2) throw new Error("Usage: profiles <projectId> show <id> [--json]");
      if (view.implicit && id === "default") return output({ version: view.version, implicit: true, id, ...config.threads });
      const excluded = view.excluded.filter(e => e.id === id);
      if (excluded.length) return output({ ok: false, message: excluded.map(e => e.reason).join("\n"), excluded }, 1);
      const row = view.profiles.find(r => r.id === id);
      if (!row) throw new Error("Profile not found");
      return output({ version: view.version, row, excluded });
    }
    throw new Error("Profiles reads: list, show, validate, providers");
  } catch (error) {
    return output({ok:false,message:error instanceof Error?error.message:"Models read failed"},1);
  }
}
