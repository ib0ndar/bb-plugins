import { defineRpcContract, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { accountSummarySchema } from "./contracts.js";
import {
  accountEgressInputSchema,
  egressModeInputSchema,
  egressStatusSchema,
} from "./egress-contract.js";
import type { PoolOperations } from "./operations.js";

export const egressRpcContract = defineRpcContract({
  "egress.get": {
    input: z.null(),
    output: egressStatusSchema,
  },
  "egress.setMode": {
    input: egressModeInputSchema,
    output: egressStatusSchema,
  },
  "account.setEgress": {
    input: accountEgressInputSchema,
    output: z.object({ account: accountSummarySchema.nullable() }).strict(),
  },
});

export function createEgressHandlers(
  operations: PoolOperations,
): PluginRpcHandlers<typeof egressRpcContract> {
  return {
    "egress.get": () => operations.egressStatus(),
    "egress.setMode": ({ mode }) => operations.setEgressMode(mode),
    "account.setEgress": async ({ id, egressProxy }) => ({
      account: await operations.setEgress(id, egressProxy),
    }),
  };
}
