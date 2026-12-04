// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageProvider } from "./usage-schema.js";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  globalThis.localStorage?.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const HOUR = 3_600_000;

function entry(
  id: string,
  providerId: string,
  displayName: string,
  usage: UsageProvider["usage"],
  extra: Partial<UsageProvider> = {},
): UsageProvider {
  return {
    id,
    providerId,
    accountLabel: null,
    displayName,
    logoUrl: `/api/v1/system/providers/${providerId}/logo`,
    icon: null,
    strings: { iconTint: null },
    signInHint: "Sign in.",
    expiredHint: "Sign in again.",
    usage,
    scope: "shared",
    accountKey: null,
    observedAt: usage?.status === "ok" ? Date.now() - 60_000 : null,
    failure: null,
    ...extra,
  };
}

function weekly(
  email: string,
  fiveHour: number | null,
  week: number,
): UsageProvider["usage"] {
  const resetsAt = (hours: number) =>
    new Date(Date.now() + hours * HOUR).toISOString();
  return {
    status: "ok",
    accountEmail: email,
    planLabel: "Pro",
    windows: [
      ...(fiveHour === null
        ? []
        : [
            {
              kind: "five-hour" as const,
              model: null,
              label: "Five-hour limit",
              usedPercent: fiveHour,
              resetsAt: resetsAt(3),
              cost: null,
            },
          ]),
      {
        kind: "weekly" as const,
        model: null,
        label: "Weekly limit",
        usedPercent: week,
        resetsAt: resetsAt(week >= 100 ? 12 : 51),
        cost: null,
      },
    ],
  };
}

function usageSnapshot() {
  return {
    machines: [
      {
        id: "host-m4",
        displayName: "M4",
        status: "connected",
        error: null,
        providers: [
          entry(
            "m4-codex",
            "codex",
            "Codex",
            { status: "unauthenticated" },
            {
              scope: "host",
            },
          ),
          entry(
            "m4-opencode",
            "acp-opencode-go",
            "OpenCode Go",
            weekly("go@example.com", 6, 18),
            { scope: "host" },
          ),
        ],
      },
      {
        id: "source:account-pool",
        displayName: "Account Pooler",
        status: "connected",
        error: null,
        providers: [
          entry(
            "pool-a",
            "claude-code",
            "Claude Code",
            weekly("a@example.com", 17, 77),
          ),
          entry(
            "pool-b",
            "claude-code",
            "Claude Code",
            weekly("b@example.com", 0, 100),
          ),
          entry("pool-c", "claude-code", "Claude Code", null, {
            accountLabel: "c@example.com",
          }),
          entry("pool-d", "codex", "Codex", weekly("d@example.com", 46, 82)),
        ],
      },
    ],
  };
}

describe("provider usage footer disclosure", () => {
  it("shows one tile per account across machines and sources without a card popup", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ ok: true, result: usageSnapshot() }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const app = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(app, {
      pluginId: "bb--provider-usage",
    });
    const item = app.experimentalSidebarFooterItems[0];
    expect(item).toMatchObject({
      kind: "disclosure",
      id: "usage",
      label: "Provider usage",
      icon: "ChartColumn",
    });
    if (item?.kind !== "disclosure") throw new Error("missing disclosure");
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/plugins/bb--provider-usage/rpc/getUsage",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            force: false,
            machineIds: null,
            maxAgeMs: 30 * 60_000,
            providerIds: [],
          }),
        }),
      ),
    );
    const dismiss = vi.fn();
    const slot = renderSlot(
      item,
      { dismiss },
      { pluginId: "bb--provider-usage" },
    );
    const tileKinds = () =>
      [...slot.container.querySelectorAll("[data-usage-tile]")].map((tile) =>
        tile.getAttribute("data-usage-tile"),
      );
    await waitFor(() => expect(tileKinds()).toHaveLength(5));
    expect(tileKinds()).toEqual(["quota", "quota", "empty", "quota", "quota"]);
    expect(slot.queryByRole("tablist")).toBeNull();
    expect(slot.container.querySelector("[data-usage-section]")).toBeNull();
    expect(slot.queryByText(/of \d+ ready/u)).toBeNull();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/plugins/bb--provider-usage/rpc/getUsage",
        expect.objectContaining({
          body: JSON.stringify({
            force: false,
            machineIds: null,
            maxAgeMs: 2 * 60_000,
            providerIds: ["acp-opencode-go", "claude-code", "codex"],
          }),
        }),
      ),
    );

    const tiles = [
      ...slot.getByRole("list", { name: "Accounts" }).children,
    ] as HTMLElement[];
    expect(tiles.map((tile) => tile.textContent)).toEqual([
      expect.stringMatching(/^aPro77%17%7d · 2d 3h$/u),
      expect.stringMatching(/^bPro100%0%7d · 12h( 1m)?$/u),
      "c–no reading yet",
      expect.stringMatching(/^dPro82%46%7d · 2d 3h$/u),
      expect.stringMatching(/^goPro18%6%7d · 2d 3h$/u),
    ]);
    expect(tiles[1]!.hasAttribute("data-usage-tile-full")).toBe(true);
    expect(tiles[0]!.querySelector("[data-pace-tick]")).not.toBeNull();
    expect(tiles[1]!.querySelector("[data-pace-tick]")).toBeNull();
    expect(slot.container.textContent).toContain("Even pace");

    const fullSlot = tiles[1]!;
    expect(fullSlot.tabIndex).toBe(0);
    fireEvent.keyDown(document, { key: "Tab" });
    fullSlot.focus();
    expect(fullSlot.getAttribute("aria-label")).toContain(
      "b@example.com · Pro",
    );
    expect(fullSlot.getAttribute("aria-label")).toContain("Full. Back in 12h");
    expect(slot.queryByRole("tooltip")).toBeNull();
    const hostEscape = vi.fn();
    const hostListener = (event: KeyboardEvent) => {
      if (event.key === "Escape") hostEscape();
    };
    window.addEventListener("keydown", hostListener);
    try {
      fireEvent.keyDown(fullSlot, { key: "Escape" });
      expect(hostEscape).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", hostListener);
    }

    fireEvent.click(
      slot.getByRole("button", { name: "Collapse provider usage" }),
    );
    expect(dismiss).toHaveBeenCalledOnce();

    const reloadButton = slot.getByRole("button", {
      name: "Reload provider usage",
    });
    await waitFor(() =>
      expect(reloadButton.hasAttribute("disabled")).toBe(false),
    );
    const callsBeforeManualRefresh = fetchMock.mock.calls.length;
    fireEvent.click(reloadButton);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledTimes(callsBeforeManualRefresh + 1),
    );
    expect(fetchMock.mock.calls.at(-1)?.[1]).toEqual(
      expect.objectContaining({
        body: JSON.stringify({
          force: true,
          machineIds: null,
          maxAgeMs: 0,
          providerIds: ["acp-opencode-go", "claude-code", "codex"],
        }),
      }),
    );

    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    window.dispatchEvent(new Event("blur"));
    now.mockReturnValue(5 * 60_000 + 1_001);
    const callsBeforeFocus = fetchMock.mock.calls.length;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() =>
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBeforeFocus),
    );
    expect(
      fetchMock.mock.calls
        .slice(callsBeforeFocus)
        .map((call) => JSON.parse(String(call[1]?.body)) as unknown),
    ).toContainEqual({
      force: false,
      machineIds: null,
      maxAgeMs: 5 * 60_000,
      providerIds: [],
    });
    now.mockRestore();

    const diagnostics = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    for (const failure of [
      () => new Response("bb connect temporarily unavailable", { status: 503 }),
      () => new Response("bb connect is not JSON", { status: 200 }),
      () => Response.json({ ok: true, result: { machines: "invalid" } }),
    ]) {
      await waitFor(() =>
        expect(
          slot
            .getByRole("button", { name: "Reload provider usage" })
            .hasAttribute("disabled"),
        ).toBe(false),
      );
      fetchMock.mockResolvedValueOnce(failure());
      fireEvent.click(
        slot.getByRole("button", { name: "Reload provider usage" }),
      );
      await waitFor(() =>
        expect(
          slot.getByText("Couldn’t refresh. Showing last update."),
        ).toBeTruthy(),
      );
      expect(slot.container.querySelectorAll("[data-usage-tile]").length).toBe(
        5,
      );
      expect(
        slot.queryByText(/Unexpected token|bb connect|invalid JSON/i),
      ).toBeNull();
      fireEvent.click(
        slot.getByRole("button", { name: "Reload provider usage" }),
      );
      await waitFor(() =>
        expect(
          slot.queryByText("Couldn’t refresh. Showing last update."),
        ).toBeNull(),
      );
    }
    expect(diagnostics).toHaveBeenCalledTimes(3);
    await mounted.lifecycle.dispose();
  }, 15_000);
});

it.each([false, true])(
  "shows a source whose first inventory failed (other sources working: %s)",
  async (withOther) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          result: {
            machines: [
              ...(withOther
                ? [
                    {
                      id: "m4",
                      displayName: "M4",
                      status: "connected",
                      providers: [
                        entry(
                          "go",
                          "acp-opencode-go",
                          "OpenCode Go",
                          {
                            status: "ok",
                            accountEmail: null,
                            planLabel: null,
                            windows: [
                              {
                                label: "Five-hour limit",
                                kind: "five-hour",
                                usedPercent: 18,
                                resetsAt: null,
                                cost: null,
                              },
                            ],
                          },
                          { scope: "host" },
                        ),
                      ],
                      error: null,
                    },
                  ]
                : []),
              {
                id: "source:pool",
                displayName: "Account Pooler",
                status: "connected",
                providers: [],
                error: "Usage resources could not be listed.",
              },
            ],
          },
        }),
      ),
    );
    const app = await loadPluginApp(() => import("./app"));
    const mounted = await mountPluginContentScripts(app, {
      pluginId: "bb--provider-usage",
    });
    const item = app.experimentalSidebarFooterItems[0];
    if (item?.kind !== "disclosure") throw new Error("missing disclosure");
    const slot = renderSlot(
      item,
      { dismiss: vi.fn() },
      { pluginId: "bb--provider-usage" },
    );
    await waitFor(() =>
      expect(
        slot.getByText("Account Pooler · Usage resources could not be listed."),
      ).toBeTruthy(),
    );
    expect(slot.queryByText(/No accounts report usage yet/u)).toBeNull();
    expect(slot.queryByText("18%") !== null).toBe(withOther);
    await mounted.lifecycle.dispose();
  },
);

it("shows a failing entry's own problem tile without the last-update notice", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        ok: true,
        result: {
          machines: [
            {
              id: "m4",
              displayName: "M4",
              status: "connected",
              providers: [
                entry("go", "acp-opencode-go", "OpenCode Go", null, {
                  scope: "host",
                  failure: "Go usage API returned HTTP 500.",
                }),
              ],
              error: "Some usage could not be refreshed.",
            },
          ],
        },
      }),
    ),
  );
  const app = await loadPluginApp(() => import("./app"));
  const mounted = await mountPluginContentScripts(app, {
    pluginId: "bb--provider-usage",
  });
  const item = app.experimentalSidebarFooterItems[0];
  if (item?.kind !== "disclosure") throw new Error("missing disclosure");
  const slot = renderSlot(
    item,
    { dismiss: vi.fn() },
    { pluginId: "bb--provider-usage" },
  );
  await waitFor(() => expect(slot.getByText("500 · Fix")).toBeTruthy());
  expect(
    slot.container
      .querySelector('[data-usage-tile="problem"]')
      ?.getAttribute("aria-label"),
  ).toContain("Go usage API returned HTTP 500");
  expect(slot.queryByText("Couldn’t refresh. Showing last update.")).toBeNull();
  await mounted.lifecycle.dispose();
});

it.each([
  ["empty", "No accounts report usage yet."],
  ["expired", "Sign in"],
  ["unauthenticated", "Sign in"],
  ["no-limits", "no limits"],
  ["not-observed", "no reading yet"],
  ["source-error", "Couldn’t refresh. Showing last update."],
] as const)("renders the %s shared-source state", async (state, expected) => {
  const usage: UsageProvider["usage"] =
    state === "expired" || state === "unauthenticated"
      ? { status: state }
      : {
          status: "ok",
          accountEmail: "review@example.com",
          planLabel: null,
          windows:
            state === "no-limits" || state === "not-observed"
              ? []
              : [
                  {
                    label: "Weekly limit",
                    usedPercent: 42,
                    resetsAt: null,
                    cost: null,
                  },
                ],
        };
  const account: UsageProvider = {
    id: "account",
    providerId: "codex",
    accountLabel: "review@example.com",
    displayName: "Codex",
    logoUrl: null,
    icon: null,
    strings: { iconTint: null },
    signInHint: "Sign in to this account in the source plugin’s settings.",
    expiredHint: "Sign in again in the source plugin’s settings.",
    usage,
    accountKey: "openai:chatgpt:review",
    observedAt: state === "not-observed" ? null : Date.now() - 60_000,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        ok: true,
        result: {
          machines: [
            {
              id: "source:pool",
              displayName: "Review pool",
              status: "connected",
              providers: state === "empty" ? [] : [account],
              error: state === "source-error" ? "private backend error" : null,
            },
          ],
        },
      }),
    ),
  );
  const app = await loadPluginApp(() => import("./app"));
  const mounted = await mountPluginContentScripts(app, {
    pluginId: "bb--provider-usage",
  });
  const item = app.experimentalSidebarFooterItems[0];
  if (item?.kind !== "disclosure") throw new Error("missing disclosure");
  const slot = renderSlot(
    item,
    { dismiss: vi.fn() },
    { pluginId: "bb--provider-usage" },
  );
  await waitFor(() =>
    expect(slot.getByText(expected, { exact: false })).toBeTruthy(),
  );
  if (state === "source-error") {
    expect(slot.getByText("42%")).toBeTruthy();
    expect(slot.queryByText("private backend error")).toBeNull();
    expect(
      slot.queryByRole("button", { name: "Retry usage refresh" }),
    ).toBeNull();
  }
  await mounted.lifecycle.dispose();
});

it("keeps a measured refresh when an older snapshot response arrives late", async () => {
  const account = (usage: UsageProvider["usage"]): UsageProvider => ({
    id: "account",
    providerId: "codex",
    accountLabel: "review@example.com",
    displayName: "Codex",
    logoUrl: null,
    icon: null,
    strings: { iconTint: null },
    signInHint: "Sign in.",
    expiredHint: "Sign in again.",
    usage,
  });
  const snapshot = (usage: UsageProvider["usage"]) =>
    Response.json({
      ok: true,
      result: {
        machines: [
          {
            id: "source:pool",
            displayName: "Review pool",
            status: "connected",
            providers: [account(usage)],
            error: null,
          },
        ],
      },
    });
  let releaseInventory: (() => void) | null = null;
  const fetchMock = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { providerIds } = JSON.parse(String(init?.body)) as {
        providerIds: string[];
      };
      if (providerIds.length > 0)
        return snapshot({
          status: "ok",
          accountEmail: "review@example.com",
          planLabel: null,
          windows: [
            {
              label: "Weekly limit",
              usedPercent: 37,
              resetsAt: null,
              cost: null,
            },
          ],
        });
      if (fetchMock.mock.calls.length === 1) return snapshot(null);
      await new Promise<void>((resolve) => {
        releaseInventory = resolve;
      });
      return snapshot(null);
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  const app = await loadPluginApp(() => import("./app"));
  const mounted = await mountPluginContentScripts(app, {
    pluginId: "bb--provider-usage",
  });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  window.dispatchEvent(new Event("blur"));
  now.mockReturnValue(5 * 60_000 + 1_001);
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(releaseInventory).not.toBeNull());
  now.mockRestore();

  const item = app.experimentalSidebarFooterItems[0];
  if (item?.kind !== "disclosure") throw new Error("missing disclosure");
  const slot = renderSlot(
    item,
    { dismiss: vi.fn() },
    { pluginId: "bb--provider-usage" },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  releaseInventory!();
  await waitFor(() => expect(slot.getByText("37%")).toBeTruthy());
  await waitFor(() =>
    expect(
      slot
        .getByRole("button", { name: "Reload provider usage" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  expect(slot.queryByText("Usage not reported.")).toBeNull();
  expect(slot.getByText("37%")).toBeTruthy();
  await mounted.lifecycle.dispose();
});
