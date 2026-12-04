import type { SpawnSyncReturns } from "node:child_process";

/** Keep native records needed by runner assertions, excluding large streamed items. */
export function isAssertionEvent(event: { type: string; data?: { item?: { type?: string } } }): boolean {
  return event.type === "turn/started" || event.type === "turn/completed" || event.type === "client/turn/requested" ||
    (event.type === "item/started" || event.type === "item/completed") && event.data?.item?.type === "toolCall";
}

// Keep both streams: CLI --json refusals are written to stdout, not stderr.
export function commandOutput(args: string[], result: Pick<SpawnSyncReturns<string>, "stdout" | "stderr" | "status" | "signal" | "error">, allowFailure = false): string {
  if (result.error || result.status !== 0 && !allowFailure) {
    throw new Error([
      `bbl ${args.map(arg => JSON.stringify(arg)).join(" ")} (exit ${result.status}, signal ${result.signal ?? "none"})`,
      ...(result.error ? [`error: ${result.error.message}`] : []),
      `stderr: ${result.stderr?.trim() || "(empty)"}`,
      `stdout: ${result.stdout?.trim() || "(empty)"}`,
    ].join("\n"));
  }
  return result.stdout?.trim() ?? "";
}
