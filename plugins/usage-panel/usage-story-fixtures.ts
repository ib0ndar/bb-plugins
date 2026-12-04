import type {
  ProviderUsage,
  UsageMachine,
  UsageProvider,
  UsageSnapshot,
  UsageWindow,
} from "./usage-schema.js";

export const STORY_NOW = Date.parse("2026-11-29T18:10:00.000Z");

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export const codexLogoUrl = svgDataUrl(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.8956zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>',
);
export const claudeCodeLogoUrl = svgDataUrl(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 149 149" fill="currentColor"><path d="M29.05 98.54L58.19 82.19L58.68 80.77L58.19 79.98H56.77L51.9 79.68L35.25 79.23L20.81 78.63L6.82 77.88L3.3 77.13L0 72.78L0.340004 70.61L3.3 68.62L7.54 68.99L16.91 69.63L30.97 70.6L41.17 71.2L56.28 72.77H58.68L59.02 71.8L58.2 71.2L57.56 70.6L43.01 60.74L27.26 50.32L19.01 44.32L14.55 41.28L12.3 38.43L11.33 32.21L15.38 27.75L20.82 28.12L22.21 28.49L27.72 32.73L39.49 41.84L54.86 53.16L57.11 55.03L58.01 54.39L58.12 53.94L57.11 52.25L48.75 37.14L39.83 21.77L35.86 15.4L34.81 11.58C34.44 10.01 34.17 8.69 34.17 7.08L38.78 0.820007L41.33 0L47.48 0.820007L50.07 3.07001L53.89 11.81L60.08 25.57L69.68 44.28L72.49 49.83L73.99 54.97L74.55 56.54H75.52V55.64L76.31 45.1L77.77 32.16L79.19 15.51L79.68 10.82L82 5.2L86.61 2.16L90.21 3.88L93.17 8.12L92.76 10.86L91 22.3L87.55 40.22L85.3 52.22H86.61L88.11 50.72L94.18 42.66L104.38 29.91L108.88 24.85L114.13 19.26L117.5 16.6H123.87L128.56 23.57L126.46 30.77L119.9 39.09L114.46 46.14L106.66 56.64L101.79 65.04L102.24 65.71L103.4 65.6L121.02 61.85L130.54 60.13L141.9 58.18L147.04 60.58L147.6 63.02L145.58 68.01L133.43 71.01L119.18 73.86L97.96 78.88L97.7 79.07L98 79.44L107.56 80.34L111.65 80.56H121.66L140.3 81.95L145.17 85.17L148.09 89.11L147.6 92.11L140.1 95.93L129.98 93.53L106.36 87.91L98.26 85.89H97.14V86.56L103.89 93.16L116.26 104.33L131.75 118.73L132.54 122.29L130.55 125.1L128.45 124.8L114.84 114.56L109.59 109.95L97.7 99.94H96.91V100.99L99.65 105L114.12 126.75L114.87 133.42L113.82 135.59L110.07 136.9L105.95 136.15L97.48 124.26L88.74 110.87L81.69 98.87L80.83 99.36L76.67 144.17L74.72 146.46L70.22 148.18L66.47 145.33L64.48 140.72L66.47 131.61L68.87 119.72L70.82 110.27L72.58 98.53L73.63 94.63L73.56 94.37L72.7 94.48L63.85 106.63L50.39 124.82L39.74 136.22L37.19 137.23L32.77 134.94L33.18 130.85L35.65 127.21L50.39 108.46L59.28 96.84L65.02 90.13L64.98 89.16H64.64L25.49 114.58L18.52 115.48L15.52 112.67L15.89 108.06L17.31 106.56L29.08 98.46L29.04 98.5L29.05 98.54Z"/></svg>',
);

export const cursorLogoUrl = svgDataUrl(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23" /></svg>',
);
export const opencodeLogoUrl = svgDataUrl(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-72 -42 384 384" fill="currentColor"><path d="M180 240H60V120H180V240Z" fill-opacity="0.45"/><path d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z"/></svg>',
);

const minutes = (value: number) => value * 60_000;
const at = (offsetMs: number) => new Date(STORY_NOW + offsetMs).toISOString();
const hm = (hours: number, mins = 0) => minutes(hours * 60 + mins);

function window(
  kind: NonNullable<UsageWindow["kind"]>,
  usedPercent: number,
  resetInMs: number | null,
  extra: Partial<UsageWindow> = {},
): UsageWindow {
  const label =
    kind === "five-hour"
      ? "Five-hour limit"
      : kind === "weekly"
        ? "Weekly limit"
        : kind === "daily"
          ? "Daily limit"
          : "Monthly";
  return {
    kind,
    model: null,
    label,
    usedPercent,
    resetsAt: resetInMs === null ? null : at(resetInMs),
    cost: null,
    ...extra,
  };
}

function ok(
  email: string | null,
  planLabel: string | null,
  windows: UsageWindow[],
): ProviderUsage {
  return { status: "ok", accountEmail: email, planLabel, windows };
}

const brands = {
  "claude-code": {
    displayName: "Claude",
    logoUrl: claudeCodeLogoUrl,
    iconTint: { light: "#D97757", dark: "#E38A6E" },
  },
  codex: { displayName: "Codex", logoUrl: codexLogoUrl, iconTint: null },
  "acp-opencode-go": {
    displayName: "OpenCode Go",
    logoUrl: opencodeLogoUrl,
    iconTint: null,
  },
  "acp-reseller": { displayName: "Reseller", logoUrl: null, iconTint: null },
} as const;

function account(
  id: string,
  providerId: keyof typeof brands,
  usage: ProviderUsage | null,
  extra: Partial<UsageProvider> = {},
): UsageProvider {
  const brand = brands[providerId];
  return {
    id,
    providerId,
    accountLabel: null,
    displayName: brand.displayName,
    logoUrl: brand.logoUrl,
    icon: null,
    strings: { iconTint: brand.iconTint },
    signInHint: "Sign in to this account in the provider’s settings.",
    expiredHint: "Sign in again in the provider’s settings.",
    usage,
    scope: "shared",
    accountKey: null,
    observedAt: usage === null ? null : STORY_NOW - minutes(2),
    failure: null,
    ...extra,
  };
}

function pool(providers: UsageProvider[]): UsageMachine {
  return {
    id: "source:bb--account-pool",
    displayName: "Account Pooler",
    status: "connected",
    providers,
    error: null,
  };
}

function keys(providers: UsageProvider[]): UsageMachine {
  return {
    id: "source:sub2api-usage",
    displayName: "Sub2API",
    status: "connected",
    providers,
    error: null,
  };
}

function host(providers: UsageProvider[]): UsageMachine {
  return {
    id: "host-m4",
    displayName: "M4",
    status: "connected",
    providers: providers.map((provider) => ({ ...provider, scope: "host" })),
    error: null,
  };
}

const claudeAccounts = (observedAt: number) => [
  account(
    "pool-d",
    "claude-code",
    ok("d@example.com", "Max 5x", [
      window("five-hour", 17, hm(3, 20)),
      window("weekly", 77, hm(75)),
      window("weekly", 64, hm(75), { model: "fable", label: "Weekly · Fable" }),
    ]),
    { observedAt },
  ),
  account(
    "pool-c",
    "claude-code",
    ok("c@example.com", "Pro", [
      window("five-hour", 0, null),
      window("weekly", 100, hm(12, 8)),
    ]),
    { observedAt },
  ),
  account(
    "pool-e",
    "claude-code",
    ok("e@example.com", "Pro", [
      window("five-hour", 31, hm(4, 8)),
      window("weekly", 12, hm(122)),
    ]),
    { observedAt },
  ),
  account("pool-f", "claude-code", ok("f@example.com", "Pro", []), {
    accountLabel: "f@example.com",
    observedAt: null,
  }),
];

const codexAccounts = (observedAt: number) => [
  account(
    "pool-g",
    "codex",
    ok("g@example.com", "Plus", [window("weekly", 23, hm(98))]),
    { observedAt },
  ),
  account(
    "pool-h",
    "codex",
    ok("h@example.com", "Plus", [
      window("five-hour", 0, hm(4, 56)),
      window("weekly", 100, hm(75)),
    ]),
    { observedAt },
  ),
];

const opencodeGo = account(
  "m4-opencode-go",
  "acp-opencode-go",
  ok(null, "Go", [
    window("five-hour", 6, hm(2, 10)),
    window("weekly", 18, hm(98)),
    window("custom", 41, hm(19 * 24)),
  ]),
);

const resellerOk = account(
  "sub2api-reseller",
  "acp-reseller",
  ok(null, null, [
    window("daily", 36, hm(5, 50), {
      label: "Daily spend",
      cost: { usedUsdCents: 1800, limitUsdCents: 5000 },
    }),
    window("custom", 12, hm(19 * 24), {
      label: "Monthly spend",
      cost: { usedUsdCents: 6000, limitUsdCents: 50000 },
    }),
  ]),
  { accountLabel: "Reseller" },
);

const resellerError = account("sub2api-reseller", "acp-reseller", null, {
  accountLabel: "Reseller",
  failure: "key command failed",
});

const fresh = STORY_NOW - minutes(2);
const stale = STORY_NOW - minutes(47);

export const liveSnapshot: UsageSnapshot = {
  machines: [
    host([opencodeGo]),
    pool([...claudeAccounts(fresh), ...codexAccounts(fresh)]),
    keys([resellerOk]),
  ],
};

export const stalePoolSnapshot: UsageSnapshot = {
  machines: [
    host([opencodeGo]),
    pool([...claudeAccounts(stale), ...codexAccounts(stale)]),
    keys([resellerError]),
  ],
};

export const fullReturningSnapshot: UsageSnapshot = {
  machines: [
    pool([
      account(
        "pool-a",
        "claude-code",
        ok("a@example.com", "Max 5x", [
          window("five-hour", 100, minutes(25)),
          window("weekly", 58, hm(52)),
        ]),
      ),
      account(
        "pool-b",
        "claude-code",
        ok("b@example.com", "Pro", [
          window("five-hour", 64, hm(1, 40)),
          window("weekly", 100, hm(30, 15)),
        ]),
      ),
    ]),
  ],
};

export const newAccountSnapshot: UsageSnapshot = {
  machines: [
    pool([
      ...codexAccounts(fresh).slice(0, 1),
      account("pool-n", "codex", ok("n@example.com", "Plus", []), {
        accountLabel: "n@example.com",
        observedAt: null,
      }),
    ]),
  ],
};

export const sourceErrorSnapshot: UsageSnapshot = {
  machines: [
    pool([
      account(
        "pool-e",
        "claude-code",
        ok("e@example.com", "Pro", [
          window("five-hour", 31, hm(4, 8)),
          window("weekly", 12, hm(122)),
        ]),
      ),
      account("pool-x", "claude-code", null, {
        accountLabel: "x@example.com",
        failure:
          "Usage could not be collected for this account. Try refreshing usage.",
      }),
    ]),
    keys([resellerError]),
    host([
      account("m4-opencode-go", "acp-opencode-go", null, {
        failure: "Go usage API returned HTTP 500.",
      }),
    ]),
    {
      id: "source:team-keys",
      displayName: "Team keys",
      status: "connected",
      providers: [],
      error: "Usage resources could not be listed.",
    },
  ],
};

export const singleAccountSnapshot: UsageSnapshot = {
  machines: [host([opencodeGo])],
};

export const panelSnapshot: UsageSnapshot = {
  machines: [
    pool([
      account(
        "panel-claude-a",
        "claude-code",
        ok("a@example.com", "Pro", [
          window("five-hour", 0, null),
          window("weekly", 100, hm(4, 33)),
        ]),
      ),
      account(
        "panel-claude-b",
        "claude-code",
        ok("b@example.com", "Max 5x", [
          window("five-hour", 36, hm(1, 33)),
          window("weekly", 96, hm(5 * 24 + 14)),
        ]),
      ),
      account(
        "panel-claude-c",
        "claude-code",
        ok("c@example.com", "Max 5x", [
          window("five-hour", 0, null),
          window("weekly", 80, hm(24)),
        ]),
      ),
      account(
        "panel-claude-d",
        "claude-code",
        {
          status: "error",
          message: "Access blocked (HTTP 403)",
        },
        { accountLabel: "d@example.com" },
      ),
      account(
        "panel-codex-a",
        "codex",
        ok("a@example.com", "Pro", [window("weekly", 28, hm(5 * 24 + 3))]),
      ),
      account(
        "panel-codex-b",
        "codex",
        ok("b@example.com", "Pro", [
          window("five-hour", 0, hm(4, 59)),
          window("weekly", 100, hm(2 * 24 + 19)),
        ]),
      ),
    ]),
    host([
      account("m4-codex", "codex", ok(null, null, []), { observedAt: null }),
      account(
        "m4-opencode-go",
        "acp-opencode-go",
        ok(null, null, [
          window("five-hour", 0, hm(3, 26)),
          window("weekly", 7, hm(1, 42)),
          window("custom", 3, hm(25 * 24)),
        ]),
      ),
    ]),
    keys([resellerError]),
  ],
};

export const longChipSnapshot: UsageSnapshot = {
  machines: [
    pool([
      account(
        "chip-claude-a",
        "claude-code",
        ok("max-a@example.com", "Max (5x)", [
          window("five-hour", 0, hm(3, 12)),
          window("weekly", 98, hm(5 * 24 + 9)),
        ]),
      ),
      account(
        "chip-claude-b",
        "claude-code",
        ok("max-b@example.com", "Max (5x)", [
          window("five-hour", 98, hm(2, 10)),
          window("weekly", 88, hm(19, 29)),
        ]),
      ),
    ]),
    host([
      account(
        "chip-opencode-go",
        "acp-opencode-go",
        ok("user13@example.com", "OpenCode Go", [
          window("five-hour", 0, hm(3, 26)),
          window("weekly", 0, hm(1, 42)),
          window("custom", 3, hm(25 * 24)),
        ]),
      ),
    ]),
  ],
};

export const budgetSnapshot: UsageSnapshot = {
  machines: [
    pool([
      account(
        "budget-codex-a",
        "codex",
        ok("a@example.com", "Pro", [window("weekly", 28, hm(5 * 24 + 3))]),
      ),
    ]),
    host([opencodeGo]),
    keys([
      account(
        "sub2api-reseller",
        "acp-reseller",
        ok(null, "key", [
          window("custom", 36.8, hm(19 * 24), {
            label: "Total",
            cost: { usedUsdCents: 1840, limitUsdCents: 5000 },
          }),
          window("daily", 13, hm(5, 50), {
            label: "Daily spend",
            cost: { usedUsdCents: 130, limitUsdCents: 1000 },
          }),
        ]),
        { accountLabel: "Reseller" },
      ),
    ]),
  ],
};

export const monthlyBudgetSnapshot: UsageSnapshot = {
  machines: [
    keys([
      account(
        "assistant-anthropic",
        "acp-reseller",
        ok(null, "$190/mo", [
          window("custom", 72.9, hm(23 * 24), {
            label: "Monthly budget",
            cost: { usedUsdCents: 13842, limitUsdCents: 19000 },
          }),
        ]),
        { accountLabel: "Assistant" },
      ),
    ]),
  ],
};
