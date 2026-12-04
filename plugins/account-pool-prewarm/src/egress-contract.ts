import { localAccountIdSchema } from "./local-account-id.js";
import { z } from "zod";

export const EGRESS_MODES = ["optional", "required"] as const;
export const egressModeSchema = z.enum(EGRESS_MODES);
export type EgressMode = z.infer<typeof egressModeSchema>;

const LANE_PATTERN =
  /^http:\/\/(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?):([0-9]{1,5})\/?$/iu;

export function parseEgressProxy(value: string): string {
  const match = LANE_PATTERN.exec(value.trim());
  const host = match?.[1];
  const port = Number(match?.[2]);
  if (
    host === undefined ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  )
    throw new Error(
      "An egress lane is http://host:port: http only, with a port, and no credentials, path or query.",
    );
  return `http://${host.toLowerCase()}:${port}`;
}

export const egressProxySchema = z.string().transform((value, context) => {
  try {
    return parseEgressProxy(value);
  } catch (error) {
    context.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : String(error),
    });
    return z.NEVER;
  }
});

export const sharedLaneSchema = z
  .object({
    egressProxy: z.string(),
    accountIds: z.array(z.string()).min(2),
  })
  .strict();

export const egressStatusSchema = z
  .object({
    mode: egressModeSchema,
    sharedLanes: z.array(sharedLaneSchema),
  })
  .strict();

export type EgressStatus = z.infer<typeof egressStatusSchema>;

export const DEFAULT_EGRESS_STATUS: EgressStatus = {
  mode: "optional",
  sharedLanes: [],
};

export const accountEgressInputSchema = z
  .object({
    id: localAccountIdSchema,
    egressProxy: egressProxySchema.nullable(),
  })
  .strict();

export const egressModeInputSchema = z
  .object({ mode: egressModeSchema })
  .strict();

export const loginStartInputSchema = z
  .object({ egressProxy: egressProxySchema.nullable().default(null) })
  .strict()
  .nullable();

export type LoginStartInput = z.infer<typeof loginStartInputSchema>;

export function sharedLanes(
  accounts: readonly { id: string; egressProxy: string | null }[],
): EgressStatus["sharedLanes"] {
  const byLane = new Map<string, string[]>();
  for (const account of accounts) {
    if (account.egressProxy === null) continue;
    byLane.set(account.egressProxy, [
      ...(byLane.get(account.egressProxy) ?? []),
      account.id,
    ]);
  }
  return [...byLane]
    .filter(([, accountIds]) => accountIds.length > 1)
    .map(([egressProxy, accountIds]) => ({ egressProxy, accountIds }));
}
