import { localAccountIdSchema } from "./local-account-id.js";
import { z } from "zod";
import {
  DEFAULT_EGRESS_STATUS,
  egressProxySchema,
  egressStatusSchema,
} from "./egress-contract.js";

export const DEFAULT_ACCOUNT_POOL_CONFIG = {
  switchThreshold: 0.98,
  parentMode: "proxy" as const,
};

const switchThresholdSchema = z
  .number()
  .positive("Must be greater than 0.")
  .max(1, "Must be at most 1.");

export const parentModeSchema = z.enum(["proxy", "isolate"]);

export const accountPoolConfigSchema = z
  .object({
    switchThreshold: switchThresholdSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.switchThreshold,
    ),
    parentMode: parentModeSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.parentMode,
    ),
  })
  .strict();

export type AccountPoolConfig = z.infer<typeof accountPoolConfigSchema>;

// Keys earlier builds stored. A stored config that still has them loads, and
// the keys are dropped: provider upstreams are fixed in code (src/upstreams.ts).
export const REMOVED_CONFIG_KEYS = [
  "anthropicUpstreamBaseUrl",
  "codexUpstreamBaseUrl",
  "cacheMissDebug",
  "cacheMissMinTokens",
] as const;

export const accountPoolConfigSetInputSchema = z
  .object({
    switchThreshold: switchThresholdSchema.optional(),
    parentMode: parentModeSchema.optional(),
  })
  .strict();

export const poolAvailabilitySchema = z
  .object({ claude: z.boolean(), codex: z.boolean() })
  .strict();

export type PoolAvailability = z.infer<typeof poolAvailabilitySchema>;

export const UNAVAILABLE_POOL: PoolAvailability = {
  claude: false,
  codex: false,
};

export type AccountPoolConfigSetInput = z.infer<
  typeof accountPoolConfigSetInputSchema
>;

export interface AccountPoolConfigController {
  get: () => AccountPoolConfig;
  set: (input: AccountPoolConfigSetInput) => Promise<AccountPoolConfig>;
}

export const providerSchema = z.enum(["claude", "codex"]);
export type PoolProvider = z.infer<typeof providerSchema>;

/** The pool provider of a bb provider id; null when the pool does not route it. */
export function pooledProvider(providerId: string): PoolProvider | null {
  return providerId === "claude-code"
    ? "claude"
    : providerId === "codex"
      ? "codex"
      : null;
}
export const ON_LIMIT_RULES = ["fallback-auto", "stop"] as const;
export type OnLimit = (typeof ON_LIMIT_RULES)[number];

/**
 * A new thread's account choice, carried as this plugin's submission from the
 * composer to the first dispatch (src/dispatch-account.ts). Here so the app
 * can parse the draft data core hands back without importing server code.
 */
export const dispatchAccountSchema = z
  .object({
    policy: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("auto") }).strict(),
      z
        .object({
          mode: z.literal("named"),
          accountId: z.string().min(1).max(128),
          onLimit: z.enum(ON_LIMIT_RULES).optional(),
        })
        .strict(),
    ]),
  })
  .strict();
export type DispatchAccount = z.infer<typeof dispatchAccountSchema>;

export const accountKindSchema = z.enum(["oauth", "api-key"]);
export const modelFamilySchema = z.enum([
  "fable",
  "sonnet",
  "opus",
  "haiku",
  "other",
]);

export type ModelFamily = z.infer<typeof modelFamilySchema>;

export const familyQuotaSchema = z
  .object({
    utilization: z.number().nullable(),
    resetAt: z.number().int().nullable(),
    status: z.string().nullable(),
    observedAt: z.number().int(),
    source: z.enum(["header", "usage"]),
  })
  .strict();

export type FamilyQuota = z.infer<typeof familyQuotaSchema>;

export const familyWeeklySchema = z
  .object({
    fable: familyQuotaSchema.nullable(),
    sonnet: familyQuotaSchema.nullable(),
    opus: familyQuotaSchema.nullable(),
    haiku: familyQuotaSchema.nullable(),
    other: familyQuotaSchema.nullable(),
  })
  .strict();

export type FamilyWeekly = z.infer<typeof familyWeeklySchema>;

export const EMPTY_FAMILY_WEEKLY: FamilyWeekly = {
  fable: null,
  sonnet: null,
  opus: null,
  haiku: null,
  other: null,
};

export const limitWindowSlotSchema = z.enum(["primary", "secondary"]);

export type LimitWindowSlot = z.infer<typeof limitWindowSlotSchema>;

export const limitWindowSchema = z
  .object({
    slot: limitWindowSlotSchema,
    windowMinutes: z.number().int().positive().nullable(),
    ...familyQuotaSchema.shape,
  })
  .strict();

export type LimitWindow = z.infer<typeof limitWindowSchema>;

export const accountSchema = z
  .object({
    id: z.string().uuid(),
    provider: providerSchema,
    kind: accountKindSchema,
    label: z.string().min(1),
    email: z.string().email().nullable(),
    accountUuid: z.string().uuid().nullable().default(null),
    codexAccountId: z.string().min(1).optional(),
    subscriptionType: z.string().nullable(),
    rateLimitTier: z.string().nullable(),
    enabled: z.boolean(),
    priority: z.number().int(),
    createdAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable().default(null),
    lastUsedHostId: z.string().min(1).nullable().default(null),
  })
  .strict();

export type Account = z.infer<typeof accountSchema>;

export const oauthSecretSchema = z
  .object({
    kind: z.literal("oauth"),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().int().positive().nullable(),
    idToken: z.string().min(1).optional(),
  })
  .strict();

export const apiKeySecretSchema = z
  .object({
    kind: z.literal("api-key"),
    apiKey: z.string().min(1),
  })
  .strict();

export const accountSecretSchema = z.discriminatedUnion("kind", [
  oauthSecretSchema,
  apiKeySecretSchema,
]);

export type AccountSecret = z.infer<typeof accountSecretSchema>;

export const extraUsageSchema = z
  .object({
    status: z.enum(["allowed", "rejected"]),
    observedAt: z.number().int(),
    source: z.enum(["header", "usage"]),
  })
  .strict();

export const accessBlockSchema = z
  .object({
    status: z.union([z.literal(403), z.literal(400)]),
    type: z.string().max(512).nullable(),
    message: z.string().max(512).nullable(),
    observedAt: z.number().int(),
  })
  .strict();

const quotaFieldsShape = {
  accessBlocked: accessBlockSchema.nullable().default(null),
  usageRestriction: z
    .object({ reason: z.string().min(1), resetAt: z.number().int().nullable() })
    .strict()
    .nullable(),
  extraUsage: extraUsageSchema.nullable(),
  fiveHourUtilization: z.number().nullable(),
  fiveHourResetAt: z.number().int().nullable(),
  fiveHourStatus: z.string().nullable(),
  sevenDayUtilization: z.number().nullable(),
  sevenDayResetAt: z.number().int().nullable(),
  sevenDayStatus: z.string().nullable(),
  representativeClaim: z.string().nullable(),
  familyWeekly: familyWeeklySchema,
  limitWindows: z.array(limitWindowSchema),
  observedAt: z.number().int().nullable(),
  heldUntil: z.number().int().nullable(),
  error: z.string().nullable(),
};

export const quotaSchema = z
  .object({
    accountId: z.string().uuid(),
    ...quotaFieldsShape,
  })
  .strict();

export type AccountQuota = z.infer<typeof quotaSchema>;

export const accountSummarySchema = accountSchema.extend({
  lastUsedHostName: z.string().min(1).nullable(),
  ...quotaFieldsShape,
  inFlight: z.number().int().nonnegative(),
  egressProxy: z.string().nullable().default(null),
  status: z.enum([
    "ready",
    "held",
    "exhausted",
    "error",
    "access-blocked",
    "verification-required",
    "no-egress-lane",
  ]),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;

// Explicit wire allowlist. Never serialize the local account summary directly.
export const parentAccountSchema = accountSummarySchema
  .pick({
    id: true,
    provider: true,
    kind: true,
    label: true,
    email: true,
    enabled: true,
    status: true,
    observedAt: true,
    limitWindows: true,
    fiveHourUtilization: true,
    fiveHourResetAt: true,
    sevenDayUtilization: true,
    sevenDayResetAt: true,
    familyWeekly: true,
    subscriptionType: true,
    rateLimitTier: true,
    heldUntil: true,
    inFlight: true,
  })
  .strip()
  .extend({
    accessBlocked: z
      .object({ status: z.union([z.literal(400), z.literal(403)]) })
      .strip()
      .nullable(),
    error: z.boolean(),
  });
export type ParentAccount = z.infer<typeof parentAccountSchema>;
export const parentAccountsSnapshotSchema = z
  .object({
    version: z.literal(1),
    accounts: z.array(parentAccountSchema),
  })
  .strip();
export const parentAccountsStatusSchema = z
  .object({
    host: z.string(),
    readOnly: z.literal(true),
    available: z.boolean(),
    stale: z.boolean(),
    fetchedAt: z.number().int().nonnegative().nullable(),
    accounts: z.array(
      parentAccountSchema.extend({ id: z.string().startsWith("parent:") }),
    ),
  })
  .strict();
export type ParentAccountsStatus = z.infer<typeof parentAccountsStatusSchema>;

export const hubTokenSummarySchema = z
  .object({
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type HubTokenSummary = z.infer<typeof hubTokenSummarySchema>;

export const routedThreadStatusSchema = z
  .object({
    threadId: z.string().min(1),
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    routedAt: z.number().int().nonnegative(),
    localClaudeStatus: z.enum(["unauthenticated", "expired", "proxied"]),
  })
  .strict();

export type RoutedThreadStatus = z.infer<typeof routedThreadStatusSchema>;

export const statusSchema = z
  .object({
    route: z.string(),
    enabledAccountCount: z.number().int().nonnegative(),
    inFlight: z.number().int().nonnegative(),
    accepting: z.boolean(),
    hosts: z.array(hubTokenSummarySchema),
    accounts: z.array(accountSummarySchema),
    routing: z.object({ claude: z.boolean(), codex: z.boolean() }).strict(),
    parent: z
      .object({
        baseUrl: z.string(),
        mode: parentModeSchema,
        availability: poolAvailabilitySchema,
      })
      .strict()
      .nullable(),
    parentAccounts: parentAccountsStatusSchema.nullable().optional(),
    egress: egressStatusSchema.default(DEFAULT_EGRESS_STATUS),
  })
  .strict();

export type PoolStatus = z.infer<typeof statusSchema>;

export const routedThreadStatusListSchema = z.array(routedThreadStatusSchema);

// Threads per serving account over the last 24 h (block P3).
export const threadStatusSummarySchema = z
  .object({
    namedPolicies: z.number().int().nonnegative(),
    servingByAccount: z.array(
      z
        .object({
          accountId: z.string().min(1),
          accountLabel: z.string().nullable(),
          threads: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    machineTokenSelections: z.number().int().nonnegative(),
  })
  .strict();
export type ThreadStatusSummary = z.infer<typeof threadStatusSummarySchema>;

export const statusReportSchema = statusSchema
  .extend({
    routedThreadsWithoutLocalLogin: routedThreadStatusListSchema,
    threads: threadStatusSummarySchema.optional(),
  })
  .strict();

export type PoolStatusReport = z.infer<typeof statusReportSchema>;

export const accountAddInputSchema = z
  .object({
    provider: providerSchema,
    // API keys only: OAuth accounts are added by the hub's own login.
    source: z
      .object({ kind: z.literal("api-key"), apiKey: z.string().min(1) })
      .strict(),
    label: z.string().min(1).nullable(),
    priority: z.number().int(),
    egressProxy: egressProxySchema.nullable().default(null),
  })
  .strict();

export type AccountAddInput = z.infer<typeof accountAddInputSchema>;

export const loginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    authorizeUrl: z.string().url(),
  })
  .strict();

export const loginCompleteInputSchema = z
  .object({
    sessionId: z.string().uuid(),
    pasted: z.string().trim().min(1),
  })
  .strict();

export const codexLoginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    verificationUri: z.string().url(),
    userCode: z.string().min(1),
    expiresAt: z.number().int().positive(),
    intervalMs: z.number().int().positive(),
  })
  .strict();

export const codexLoginPollInputSchema = z
  .object({ sessionId: z.string().uuid() })
  .strict();

export const codexLoginCancelSchema = z
  .object({ cancelled: z.boolean() })
  .strict();

export const codexLoginPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).strict(),
  z
    .object({ status: z.literal("complete"), account: accountSummarySchema })
    .strict(),
  z.object({ status: z.literal("error"), message: z.string().min(1) }).strict(),
]);

export const accountIdInputSchema = z
  .object({ id: localAccountIdSchema })
  .strict();

export const accountPingInputSchema = accountIdInputSchema
  .extend({ diagnostic: z.boolean().default(false) })
  .strict();

export const accountPingResultSchema = z
  .object({
    accountId: z.string().uuid(),
    model: z.string(),
    status: z.number().int(),
    ok: z.boolean(),
    error: z
      .object({ type: z.string(), message: z.string() })
      .strict()
      .optional(),
  })
  .strict();
export type AccountPingResult = z.infer<typeof accountPingResultSchema>;

export const accountPriorityInputSchema = z
  .object({ accountId: localAccountIdSchema, priority: z.number().int() })
  .strict();

export const accountReorderInputSchema = z
  .object({
    provider: providerSchema,
    accountIds: z.array(localAccountIdSchema).min(1),
  })
  .strict();

export const routingSetInputSchema = z
  .object({ provider: providerSchema, enabled: z.boolean() })
  .strict();

export const tokenRotateInputSchema = z
  .object({ machine: z.string().min(1) })
  .strict();

export const bypassInputSchema = z
  .object({ threadId: z.string().min(1), bypassed: z.boolean() })
  .strict();
