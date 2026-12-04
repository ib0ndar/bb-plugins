import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { UsageReader } from "./core";
import {
  usageFetchMethod,
  usageListMethod,
  usageSourceRpcContract,
} from "./usage-contract";

const RESOURCE_ID = "key";
const SETUP_HINT =
  "not configured: run bb plugin config sub2api-usage set <key> <value> for baseUrl, providerId and keyCommand, then bb plugin reload sub2api-usage";

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path;
}

function runKeyCommand(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, [], { timeout: 30_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
      // Never surface the command's output: it is the credential.
      if (error) reject(new Error(`key command failed (${error.code ?? "error"})`));
      else resolve(stdout);
    });
  });
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    label: { type: "string", label: "Display name", default: "Sub2API" },
    baseUrl: { type: "string", label: "Sub2API base URL, without /v1 (e.g. https://api.example.com)", default: "" },
    providerId: { type: "string", label: "bb provider id the usage belongs to (e.g. acp-myreseller)", default: "" },
    keyCommand: {
      type: "string",
      label: "Key command: an executable that prints the API key (no arguments; ~/ allowed)",
      default: "",
    },
  });
  const config = await settings.get();
  const configured = Boolean(config.baseUrl.trim() && config.providerId.trim() && config.keyCommand.trim());
  const reader = configured
    ? new UsageReader({
        baseUrl: config.baseUrl.trim(),
        key: () => runKeyCommand(expandHome(config.keyCommand.trim())),
      })
    : null;

  bb.rpc.register(
    usageSourceRpcContract,
    {
      async [usageListMethod]() {
        if (!reader) return { label: config.label, resources: [] };
        return {
          label: config.label,
          resources: [
            {
              id: RESOURCE_ID,
              accountKey: null,
              providerId: config.providerId.trim(),
              label: config.label,
              scope: { kind: "shared" as const },
            },
          ],
        };
      },
      async [usageFetchMethod]({ resourceId, refresh }) {
        if (!reader) throw new Error(SETUP_HINT);
        if (resourceId !== RESOURCE_ID) throw new Error(`unknown resource ${resourceId}`);
        return reader.read(refresh);
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: `${config.label} (Sub2API) key spend windows from GET /v1/usage; cached for 60 s.`,
    },
  );

  bb.cli.register({
    name: "sub2api-usage",
    summary: `${config.label} key usage (Sub2API)`,
    commands: [{ name: "status", summary: "Fresh usage windows", usage: "bb sub2api-usage status [--json]" }],
    async run(argv) {
      if (argv[0] !== "status") {
        return { exitCode: 2, stderr: "usage: bb sub2api-usage status [--json]\n" };
      }
      if (!reader) return { exitCode: 2, stderr: `sub2api-usage: ${SETUP_HINT}\n` };
      const measurement = await reader.read(true);
      if (argv.includes("--json")) {
        return { exitCode: reader.failed ? 1 : 0, stdout: `${JSON.stringify(measurement, null, 2)}\n` };
      }
      const usage = measurement.usage;
      const lines = [`${config.label}: ${usage.status}${usage.planLabel ? ` (${usage.planLabel})` : ""}`];
      if (usage.status === "ok") {
        for (const w of usage.windows) {
          const cost = w.cost ? ` $${(w.cost.usedUsdCents / 100).toFixed(2)} / $${(w.cost.limitUsdCents / 100).toFixed(2)}` : "";
          lines.push(`  ${w.label}: ${w.usedPercent.toFixed(1)}%${cost}${w.resetsAt ? `, resets ${w.resetsAt}` : ""}`);
        }
      } else if (usage.status === "error") {
        lines.push(`  ${usage.message}`);
      }
      if (reader.failed && usage.status === "ok") lines.push("  fresh read failed; showing last known values");
      return { exitCode: reader.failed ? 1 : 0, stdout: `${lines.join("\n")}\n` };
    },
  });
}
