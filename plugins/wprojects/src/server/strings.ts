// CLI strings. Owner: P2.
// Source of the copy: spec/m2/screens.md section 10 and spec/m4/screens.md. English only; add a locale by
// adding another table with the same keys. Placeholders are filled with `formatString` (src/format.ts).
import { formatString } from "../format";

export const cliStrings = {
  "cli.state.ready": "Open Project chat in bb and describe work.",
  "cli.state.noCoordinator": "No Project chat yet. Run: bb wprojects coordinator {projectId} --new",
  "cli.coordinator.missing": "Project chat {threadId} not found. Use explicit --replace --provider <id> --model <id> --yes.",
  "cli.profiles.repair": "Repair the model catalog in Models (bb models).",
  "cli.enable.done": "WProjects mode is on for {projectId}. Brain: {path}. Next: bb wprojects coordinator {projectId} --new",
  "cli.enable.already": "WProjects mode is already on for {projectId}. Next: bb wprojects state {projectId}",
  "cli.disable.done": "WProjects mode is off for {projectId}. Files kept at {path}.",
  "cli.coordinator.created": "Project chat started for {projectId}: {threadId} ({model}, {effort}). Open it in bb.",
  "cli.coordinator.set": "{threadId} is now Project chat for {projectId}.",
  "cli.coordinator.exists": "{projectId} already has Project chat: {threadId}. Next: bb wprojects state {projectId}",
  "cli.error.notEnabled": "WProjects mode is not on for {projectId}. Run: bb wprojects enable {projectId}",
  "cli.error.unknownProject": "No project {projectId}. List projects with: bb project list",
  "cli.error.unknownThread": "Could not find {threadId}.",
  "cli.error.otherProject": "{threadId} belongs to another project.",
  "cli.warn.brain": "Warning: Claude Code in Accept edits can't read {path}. Threads will say so and continue without it. See the Threads tab for details.",
} as const;

export type CliStringsKey = keyof typeof cliStrings;

export function cliText(key: CliStringsKey, vars?: Readonly<Record<string, string | number>>): string {
  return formatString(cliStrings[key], vars);
}

export const cliHelp = {
  summary: "Project chat and file brain",
  usage: "Usage: bb wprojects enable|disable|coordinator|state|profiles <projectId>",
  coordinatorUsage: "Usage: bb wprojects coordinator <projectId> [--thread <id>|--new|--replace --yes|--recover] [--provider <id> --model <id> --effort <id> --service-tier <id>]",
  invokeContext: "invoke requires a calling thread context",
  profilesCoordinatorOnly: "Only Project chat may change profiles; read them with list, show or validate",
  unknownTool: "Unknown WProjects tool",
  unknownCommand: "Unknown WProjects command",
  failed: "WProjects command failed",
  commandSummary: (name: string) => `WProjects ${name}`,
  commandUsage: (name: string) => name === "profiles" ? "bb wprojects profiles <projectId>|--global <op> [--json]" : `bb wprojects ${name}`,
} as const;
