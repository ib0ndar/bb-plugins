import { expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";
import { usageListMethod, usageFetchMethod } from "./usage-source-contract.js";
import { groupUsage } from "./usage-groups.js";
import { usageTiles } from "./usage-tiles.js";
import type { UsageSnapshot } from "./usage-schema.js";

it("lists cheaply, fetches only the selected source/provider, preserves failed measurements, and evicts removed resources", async () => {
  let enabled = true;
  let failure = false;
  let hasWork = true;
  const rpc = vi.fn(async ({ pluginId, method, input }) => {
    if (method === usageListMethod)
      return pluginId === "pool"
        ? {
            label: "Account Pooler",
            resources: [
              {
                id: "claude",
                providerId: "claude-code",
                label: "claude@example.com",
                scope: { kind: "shared" },
              },
              {
                id: "personal",
                providerId: "codex",
                label: "personal@example.com",
                scope: { kind: "shared" },
              },
              ...(hasWork
                ? [
                    {
                      id: "work",
                      providerId: "codex",
                      label: "work@example.com",
                      scope: { kind: "shared" },
                    },
                  ]
                : []),
            ],
          }
        : {
            resources: [
              {
                id: "host",
                providerId: "codex",
                label: "Codex",
                scope: { kind: "host", hostId: "host", hostName: "Machine" },
              },
            ],
          };
    if (failure) throw new Error("Upstream failed");
    return {
      observedAt: 123,
      usage: {
        status: "ok",
        accountEmail: `${input.resourceId}@example.com`,
        planLabel: null,
        windows: [
          {
            id: "week",
            label: "Weekly",
            usedPercent: 42,
            resetsAt: null,
            model: null,
            cost: null,
          },
        ],
      },
    };
  });
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [
          makeHostResponse({
            id: "host",
            name: "Machine",
            status: "connected",
          }),
        ],
      },
      providers: {
        list: async () => [
          { id: "codex", displayName: "Codex", logoUrl: "/codex.svg" },
          {
            id: "claude-code",
            displayName: "Claude Code",
            logoUrl: "/claude.svg",
          },
        ],
      },
      plugins: {
        experimental_discoverRpc: async () =>
          enabled
            ? [
                {
                  pluginId: "pool",
                  displayName: "Account Pooler",
                  method: usageListMethod,
                },
                {
                  pluginId: "local",
                  displayName: "Codex",
                  method: usageListMethod,
                },
              ]
            : [],
        callRpc: rpc,
      },
    },
  });
  plugin(host.bb);
  const request = {
    force: false,
    machineIds: null,
    providerIds: [],
    maxAgeMs: 60_000,
  };
  try {
    const listed = await host.harness.behavior.callRpc("getUsage", request);
    expect(listed).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          providers: [
            { providerId: "codex", usage: null },
            { providerId: "codex", usage: null },
            { providerId: "claude-code", usage: null },
          ],
        },
      ],
    });
    expect(
      rpc.mock.calls.every(([args]) => args.method === usageListMethod),
    ).toBe(true);
    const target = {
      ...request,
      machineIds: ["source:pool"],
      providerIds: ["codex"],
    };
    await host.harness.behavior.callRpc("getUsage", target);
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .map(([args]) => [
          args.pluginId,
          args.input.resourceId,
          args.input.refresh,
        ]),
    ).toEqual([
      ["pool", "personal", false],
      ["pool", "work", false],
    ]);
    await host.harness.behavior.callRpc("getUsage", target);
    expect(
      rpc.mock.calls.filter(([args]) => args.method === usageFetchMethod),
    ).toHaveLength(2);
    failure = true;
    expect(
      await host.harness.behavior.callRpc("getUsage", {
        ...target,
        force: true,
      }),
    ).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          error: "Some usage could not be refreshed.",
          providers: [
            {
              usage: { status: "ok" },
              observedAt: 123,
              failure: "Usage could not be refreshed.",
            },
            { usage: { status: "ok" }, scope: "shared" },
            { usage: null, failure: null },
          ],
        },
      ],
    });
    failure = false;
    hasWork = false;
    expect(
      await host.harness.behavior.callRpc("getUsage", {
        ...target,
        force: true,
      }),
    ).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          error: null,
          providers: [{ id: "pool:personal" }, { id: "pool:claude" }],
        },
      ],
    });
    await host.harness.behavior.callRpc("getUsage", {
      ...target,
      providerIds: ["claude-code"],
    });
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .at(-1)?.[0].input.resourceId,
    ).toBe("claude");
    await host.harness.behavior.callRpc("getUsage", {
      ...target,
      machineIds: null,
    });
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .at(-1)?.[0].pluginId,
    ).toBe("local");
    enabled = false;
    expect(
      await host.harness.behavior.callRpc("getUsage", request),
    ).toMatchObject({ machines: [{ id: "host", providers: [] }] });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

it("keeps an unconfigured shared group without hosts or measurement requests", async () => {
  const rpc = vi.fn(async () => ({ label: "Account Pooler", resources: [] }));
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "pool", displayName: "Pool", method: usageListMethod },
        ],
        callRpc: rpc,
      },
    },
  });
  plugin(host.bb);
  try {
    await expect(
      host.harness.behavior.callRpc("getUsage", {
        force: false,
        machineIds: null,
        providerIds: [],
        maxAgeMs: 0,
      }),
    ).resolves.toEqual({
      machines: [
        {
          id: "source:pool",
          displayName: "Account Pooler",
          status: "connected",
          providers: [],
          error: null,
        },
      ],
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

it("collapses known account observations per machine, preserves unknown identities, and normalizes display labels", async () => {
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "adapter", displayName: "Adapter" },
          { pluginId: "custom", displayName: "Custom" },
        ],
        callRpc: async ({ pluginId, method }) =>
          method === usageListMethod
            ? {
                resources: [
                  {
                    id: "account",
                    providerId: "codex",
                    accountKey: null,
                    label: "same@example.com",
                    scope: { kind: "host", hostId: "host", hostName: "Host" },
                  },
                  {
                    id: "unknown",
                    providerId: "other",
                    accountKey: null,
                    label: "same@example.com",
                    scope: { kind: "host", hostId: "host", hostName: "Host" },
                  },
                ],
              }
            : {
                accountKey: "issuer:account:1",
                observedAt: 123,
                usage: {
                  status: "ok",
                  accountEmail: "same@example.com",
                  planLabel: "max",
                  plan: { id: "max", multiplier: 20 },
                  windows: [
                    {
                      id: "week",
                      kind: "weekly",
                      label: "168 hour window",
                      model: null,
                      resetsAt: null,
                      cost: null,
                      usedPercent: pluginId === "adapter" ? 42 : 81,
                    },
                  ],
                },
              },
      },
    },
  });
  try {
    plugin(bb);
    const snapshot = await harness.behavior.callRpc("getUsage", {
      force: false,
      machineIds: ["host"],
      providerIds: ["codex"],
      maxAgeMs: 0,
    });
    expect(snapshot).toMatchObject({
      machines: [
        {
          providers: [
            {
              id: "adapter:account",
              scope: "host",
              accountKey: "issuer:account:1",
              observedAt: 123,
              failure: null,
              usage: {
                planLabel: "Max (20x)",
                plan: { id: "max", multiplier: 20 },
                windows: [
                  {
                    label: "Weekly limit",
                    usedPercent: 42,
                    kind: "weekly",
                    model: null,
                  },
                ],
              },
            },
            { id: "adapter:unknown", usage: null },
            { id: "custom:unknown", usage: null },
          ],
        },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain("81");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("keeps a source-reported error message next to the last good measurement", async () => {
  let failing = false;
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "keys", displayName: "Keys" },
        ],
        callRpc: async ({ method }) =>
          method === usageListMethod
            ? {
                label: "Keys",
                resources: [
                  {
                    id: "key",
                    providerId: "acp-keys",
                    label: "Key",
                    scope: { kind: "shared" },
                  },
                ],
              }
            : failing
              ? {
                  accountKey: null,
                  observedAt: 100,
                  usage: {
                    status: "error",
                    plan: null,
                    accountEmail: null,
                    planLabel: null,
                    message: "key command failed",
                  },
                }
              : {
                  accountKey: null,
                  observedAt: 100,
                  usage: {
                    status: "ok",
                    plan: null,
                    accountEmail: null,
                    planLabel: null,
                    windows: [
                      {
                        id: "total",
                        kind: "custom",
                        label: "Total",
                        usedPercent: 36,
                        resetsAt: null,
                        model: null,
                        cost: { usedUsdCents: 1800, limitUsdCents: 5000 },
                      },
                    ],
                  },
                },
      },
    },
  });
  try {
    plugin(bb);
    const request = {
      force: true,
      machineIds: null,
      providerIds: ["acp-keys"],
      maxAgeMs: 0,
    };
    await harness.behavior.callRpc("getUsage", request);
    failing = true;
    expect(await harness.behavior.callRpc("getUsage", request)).toMatchObject({
      machines: [
        {
          id: "source:keys",
          providers: [
            {
              failure: "key command failed",
              observedAt: 100,
              usage: { status: "ok", windows: [{ usedPercent: 36 }] },
            },
          ],
        },
      ],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("names providers that are installed only on a remote host", async () => {
  const list = vi.fn(async (query?: { hostId?: string }) =>
    query?.hostId === "m4"
      ? [
          {
            id: "acp-opencode-go",
            displayName: "OpenCode Go",
            logoUrl: "/go.svg",
          },
        ]
      : [{ id: "codex", displayName: "Codex", logoUrl: "/codex.svg" }],
  );
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: "pc" }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "pc", name: "PC", status: "connected" }),
          makeHostResponse({ id: "m4", name: "M4", status: "connected" }),
        ],
      },
      providers: { list },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "acp", displayName: "ACP", method: usageListMethod },
        ],
        callRpc: async ({ method }: { method: string }) =>
          method === usageListMethod
            ? {
                resources: [
                  {
                    id: "go",
                    providerId: "acp-opencode-go",
                    label: "OpenCode Go",
                    scope: { kind: "host", hostId: "m4", hostName: "M4" },
                  },
                ],
              }
            : {
                observedAt: 1,
                usage: {
                  status: "ok",
                  accountEmail: null,
                  planLabel: null,
                  windows: [],
                },
              },
      },
    },
  });
  plugin(host.bb);
  const snapshot = await host.harness.behavior.callRpc("getUsage", {
    force: false,
    machineIds: null,
    providerIds: ["acp-opencode-go"],
    maxAgeMs: 60_000,
  });
  expect(snapshot).toMatchObject({
    machines: [
      { id: "pc", providers: [] },
      {
        id: "m4",
        providers: [
          {
            providerId: "acp-opencode-go",
            displayName: "OpenCode Go",
            logoUrl: "/go.svg",
          },
        ],
      },
    ],
  });
  expect(list.mock.calls.map(([query]) => query?.hostId ?? null)).toEqual([
    null,
    "m4",
  ]);
  await host.harness.lifecycle.dispose();
});

it("turns a failed refresh after an empty first reading into an error account", async () => {
  let fail = false;
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: { list: async () => [] },
      providers: {
        list: async () => [
          { id: "claude-code", displayName: "Claude", logoUrl: null },
        ],
      },
      plugins: {
        experimental_discoverRpc: async () => [
          {
            pluginId: "pool",
            displayName: "Account Pooler",
            method: usageListMethod,
          },
        ],
        callRpc: async ({ method }: { method: string }) =>
          method === usageListMethod
            ? {
                label: "Account Pooler",
                resources: [
                  {
                    id: "n",
                    accountKey: "anthropic:account:n",
                    providerId: "claude-code",
                    label: "n@example.com",
                    scope: { kind: "shared" },
                  },
                ],
              }
            : {
                accountKey: "anthropic:account:n",
                observedAt: null,
                usage: fail
                  ? {
                      status: "error",
                      plan: null,
                      accountEmail: "n@example.com",
                      planLabel: null,
                      message:
                        "Usage could not be collected for this account. Try refreshing usage.",
                    }
                  : {
                      status: "ok",
                      plan: null,
                      accountEmail: "n@example.com",
                      planLabel: null,
                      windows: [],
                    },
              },
      },
    },
  });
  plugin(host.bb);
  const read = (force: boolean) =>
    host.harness.behavior.callRpc("getUsage", {
      force,
      machineIds: null,
      providerIds: ["claude-code"],
      maxAgeMs: 0,
    }) as Promise<UsageSnapshot>;
  const first = groupUsage(await read(false), Date.now());
  expect(first.sections[0]!.accounts[0]!.state).toBe("new");
  fail = true;
  const second = await read(true);
  expect(second.machines[0]!.providers[0]).toMatchObject({
    usage: { status: "ok", windows: [] },
    observedAt: null,
    failure:
      "Usage could not be collected for this account. Try refreshing usage.",
  });
  const grouped = groupUsage(second, Date.now());
  const section = grouped.sections[0]!;
  if (section.kind !== "quota") throw new Error("quota expected");
  expect(section.accounts[0]!.state).toBe("error");
  expect(usageTiles(grouped.sections, Date.now())[0]).toMatchObject({
    kind: "problem",
    action: "Fix",
  });
  await host.harness.lifecycle.dispose();
});
