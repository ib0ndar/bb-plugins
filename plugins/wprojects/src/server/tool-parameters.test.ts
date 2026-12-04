import { describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../types";
import { registerTools } from "./tools";
import { toolParameters } from "./protocol";
import { queueToolParameters, queueToolSchema } from "./direction-queue";

// The host converts each registered zod schema the way the SDK does (`toJSONSchema({io:"input"})`) and hands it to the
// provider as an MCP tool. Strict MCP clients (Hermes / the Python MCP SDK) reject the whole tools/list when any one
// inputSchema lacks root `type: "object"`, so one bad tool silently removes every bb session tool from that session.
function registered(): Map<string, { toJSONSchema(opts: { io: "input" }): Record<string, unknown> }> {
  const seen = new Map<string, { toJSONSchema(opts: { io: "input" }): Record<string, unknown> }>();
  const adapter = { registerTool: (def: { name: string; parameters: never }) => { seen.set(def.name, def.parameters); } };
  registerTools(adapter as never, {} as never, {} as never);
  return seen;
}

describe("registered tool parameters", () => {
  it("every tool registers an MCP-valid input schema with root type object", () => {
    const seen = registered();
    expect([...seen.keys()].sort()).toEqual(Object.values(TOOL_NAMES).sort());
    for (const [name, schema] of seen) {
      const json = schema.toJSONSchema({ io: "input" });
      expect({ name, type: json.type }).toEqual({ name, type: "object" });
      for (const key of ["oneOf", "anyOf", "allOf"]) expect({ name, [key]: json[key] }).toEqual({ name, [key]: undefined });
    }
    expect(seen.get(TOOL_NAMES.queue)).toBe(toolParameters.wprojects_queue);
  });

  it("the flat queue schema admits every valid action and the handler schema keeps the per-action rules", () => {
    const item = { title: "T", role: "builder", profile: "general", prompt: "P" };
    const valid = [
      { action: "create", name: "Q" }, { action: "create", name: "Q", goal: "G" },
      { action: "add", queueId: "q", items: [item] }, { action: "add", queueId: "q", items: [item], before: "i" },
      { action: "cancel", queueId: "q", itemId: "i" }, { action: "release", queueId: "q", itemId: "i" },
      { action: "concurrency", value: 3 }, { action: "list" }, { action: "list", queueId: "q" },
    ];
    for (const args of valid) {
      expect(queueToolSchema.safeParse(args).success).toBe(true);
      expect(queueToolParameters.safeParse(args).success).toBe(true);
    }
    // Wider on the wire, never in the handler.
    for (const args of [{ action: "create" }, { action: "list", value: 3 }, { action: "cancel", queueId: "q" }]) {
      expect(queueToolParameters.safeParse(args).success).toBe(true);
      expect(queueToolSchema.safeParse(args).success).toBe(false);
    }
    for (const args of [{ action: "drop" }, { action: "list", extra: true }, { action: "concurrency", value: 0 }])
      expect(queueToolParameters.safeParse(args).success).toBe(false);
  });
});
