import {
  normalizeUsageMeasurement,
  selectUsageResources,
} from "./usage-normalization.js";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod/mini";
import {
  usageSnapshotSchema,
  type ProviderUsage,
  type UsageMachine,
  type UsageProvider,
  type UsageSnapshot,
} from "./usage-schema.js";

import {
  usageListMethod,
  usageFetchMethod,
  type UsageResourceList,
  type UsageMeasurement,
  usageSourceRpcContract,
  type UsageResource as Resource,
} from "./usage-source-contract.js";

const REFRESH_FAILED_MESSAGE = "Usage could not be refreshed.";

class UsageSourceError extends Error {}

interface SourceResult {
  pluginId: string;
  label: string | null;
  resources: UsageResourceList["resources"];
  error: string | null;
  loadedAt: number;
}

const TINT_COLOR_PATTERN =
  /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([-+.%\w\s,/]*\)|[a-z]{3,20})$/iu;

// Machine resources that answered "not signed in" or "not installed" rarely
// change; re-probe them on a cooldown rather than on every card open.
const COLD_TTL_MS = 15 * 60_000;
const COLD_STATUSES = new Set(["unauthenticated", "not_installed"]);
// A normal open returns within this budget; slower resources land later.
const HOT_DEADLINE_MS = 1_500;
const HOT_CONCURRENCY = 8;
// How long a normal open waits for host provider catalogs before painting.
const PROVIDER_WAIT_MS = 400;

// Host provider catalogs change rarely and cost a host round trip each. Keep
// them for ten minutes; a miss refreshes in the background and the next poll
// picks the metadata up, so a cold open never waits for it.
const PROVIDER_TTL_MS = 10 * 60_000;
// Resource lists change when a source installs or signs in; a minute is enough.
const INVENTORY_TTL_MS = 60_000;


export const providerUsageRpcContract = defineRpcContract({
  getUsage: {
    input: z.strictObject({
      force: z.boolean(),
      machineIds: z.nullable(z.array(z.string().check(z.minLength(1)))),
      providerIds: z.array(z.string().check(z.minLength(1))),
      maxAgeMs: z.number().check(z.int(), z.nonnegative()),
    }),
    output: usageSnapshotSchema,
  },
});

export type UsageRequest = z.infer<
  typeof providerUsageRpcContract.getUsage.input
>;
function normalizedTint(
  tint: { light: string; dark: string } | undefined,
): { light: string; dark: string } | null {
  if (
    tint === undefined ||
    !TINT_COLOR_PATTERN.test(tint.light.trim()) ||
    !TINT_COLOR_PATTERN.test(tint.dark.trim())
  ) {
    return null;
  }
  return { light: tint.light.trim(), dark: tint.dark.trim() };
}

function normalizedUsage(
  usage: Resource["usage"] | undefined,
): ProviderUsage | null {
  if (usage === undefined) return null;
  switch (usage.status) {
    case "ok":
      return {
        status: "ok",
        accountEmail: usage.accountEmail || null,
        planLabel: usage.planLabel || null,
        plan: usage.plan ?? null,
        windows: usage.windows.map((window) => ({
          label: window.label,
          usedPercent: window.usedPercent,
          resetsAt: window.resetsAt || null,
          cost: window.cost ?? null,
          kind: window.kind ?? "custom",
          model: window.model || null,
        })),
      };
    case "not_installed":
      return { status: "not_installed" };
    case "unauthenticated":
      return { status: "unauthenticated" };
    case "expired":
      return { status: "expired" };
    case "error":
      return {
        status: "error",
        message: usage.message || "Usage could not be collected.",
      };
  }
}

type Provider = Awaited<
  ReturnType<BbPluginApi["sdk"]["providers"]["list"]>
>[number];

function normalizedProvider(
  provider: Pick<
    Provider,
    "id" | "displayName" | "logoUrl" | "icon" | "strings"
  >,
  usage: Resource["usage"] | undefined,
): UsageProvider {
  return {
    id: provider.id,
    providerId: provider.id,
    accountLabel: null,
    displayName: provider.displayName,
    logoUrl: provider.logoUrl,
    icon: provider.icon ?? null,
    strings: { iconTint: normalizedTint(provider.strings?.iconTint) },
    signInHint:
      provider.strings?.signInHint ??
      "Sign in to " + provider.displayName + ", then reload usage.",
    expiredHint:
      provider.strings?.expiredHint ??
      "Your " +
        provider.displayName +
        " session expired. Sign in again, then reload usage.",
    usage: normalizedUsage(usage),
  };
}

function resourceProvider(
  resource: UsageResourceList["resources"][number],
  measurement: UsageMeasurement | undefined,
  pluginId: string,
  providers: Provider[],
  failure: string | null,
): UsageProvider {
  const metadata = providers.find(
    (provider) => provider.id === resource.providerId,
  );
  return {
    ...normalizedProvider(
      metadata ?? {
        id: resource.providerId,
        displayName: resource.providerId,
        logoUrl: null,
      },
      measurement?.usage,
    ),
    ...(resource.scope.kind === "shared"
      ? {
          signInHint:
            "Sign in to this account in the source plugin’s settings, then reload usage.",
          expiredHint:
            "This account’s session expired. Sign in again in the source plugin’s settings, then reload usage.",
        }
      : {}),
    id: `${pluginId}:${resource.id}`,
    accountLabel:
      resource.scope.kind === "shared"
        ? (measurement?.usage.accountEmail ?? resource.label)
        : null,
    scope: resource.scope.kind,
    accountKey: measurement?.accountKey ?? resource.accountKey ?? null,
    observedAt: measurement?.observedAt ?? null,
    failure,
  };
}

export default function providerUsagePlugin(bb: BbPluginApi): void {
  const inventories = new Map<string, SourceResult>();
  const measurements = new Map<
    string,
    { value: UsageMeasurement; loadedAt: number }
  >();
  const providerCache = new Map<
    string,
    { at: number; value: Provider[] }
  >();
  const failures = new Map<string, string>();
  const pending = new Map<
    string,
    { force: boolean; promise: Promise<UsageMeasurement> }
  >();
  const keyOf = (pluginId: string, resourceId: string) =>
    JSON.stringify([pluginId, resourceId]);
  const fetchResource = async (
    pluginId: string,
    resourceId: string,
    force: boolean,
  ): Promise<UsageMeasurement> => {
    const key = keyOf(pluginId, resourceId);
    const running = pending.get(key);
    if (running) {
      if (!force || running.force) return running.promise;
      await running.promise.catch(() => undefined);
      return fetchResource(pluginId, resourceId, force);
    }
    const promise = bb.sdk.plugins
      .callRpc({
        pluginId,
        method: usageFetchMethod,
        input: { resourceId, refresh: force },
        outputSchema: usageSourceRpcContract[usageFetchMethod].output,
        signal: AbortSignal.timeout(45_000),
      })
      .then((raw) => {
        const value = normalizeUsageMeasurement(raw);
        if (value.usage.status === "error")
          throw new UsageSourceError(
            value.usage.message || REFRESH_FAILED_MESSAGE,
          );
        measurements.set(key, { value, loadedAt: Date.now() });
        failures.delete(key);
        return value;
      })
      .finally(() => pending.delete(key));
    pending.set(key, { force, promise });
    return promise;
  };
  const readUsage = async (request: UsageRequest): Promise<UsageSnapshot> => {
    const hostId = request.machineIds?.find((id) => !id.startsWith("source:"));
    const [hosts, sources, config] = await Promise.all([
      bb.sdk.hosts
        .list()
        .then((hosts) => hosts.filter((host) => host.type !== "ephemeral")),
      bb.sdk.plugins.experimental_discoverRpc({ method: usageListMethod }),
      bb.sdk.system.config().catch(() => null),
    ]);
    hosts.sort(
      (a, b) =>
        Number(b.id === config?.primaryHostId) -
        Number(a.id === config?.primaryHostId),
    );
    for (const id of inventories.keys())
      if (!sources.some((source) => source.pluginId === id))
        inventories.delete(id);
    // Listing a source costs a round trip to it, and a source's resource list
    // changes only when a tool is installed or signed in. Keep the list for a
    // minute and refresh it in the background, so a card open does not queue
    // behind discovery. The first sight of a source is awaited: without its
    // list there is nothing to show at all.
    const listOne = async (source: { pluginId: string }) => {
      try {
        const inventory = await bb.sdk.plugins.callRpc({
          pluginId: source.pluginId,
          method: usageListMethod,
          input: {},
          outputSchema: usageSourceRpcContract[usageListMethod].output,
          signal: AbortSignal.timeout(45_000),
        });
        inventories.set(source.pluginId, {
          pluginId: source.pluginId,
          label: inventory.label ?? null,
          resources: inventory.resources,
          error: null,
          loadedAt: Date.now(),
        });
      } catch {
        const previous = inventories.get(source.pluginId);
        inventories.set(source.pluginId, {
          pluginId: source.pluginId,
          label: previous?.label ?? null,
          resources: previous?.resources ?? [],
          error: "Usage resources could not be listed.",
          loadedAt: previous?.loadedAt ?? 0,
        });
      }
    };
    const listingAt = Date.now();
    await Promise.all(
      sources.map((source) => {
        const cached = inventories.get(source.pluginId);
        if (cached && !request.force && listingAt - cached.loadedAt < INVENTORY_TTL_MS)
          return;
        const task = listOne(source);
        return cached ? void task : task;
      }),
    );
    const keys = new Set(
      [...inventories.values()].flatMap((source) =>
        source.resources.map((resource) => keyOf(source.pluginId, resource.id)),
      ),
    );
    for (const key of measurements.keys())
      if (!keys.has(key)) {
        measurements.delete(key);
        failures.delete(key);
      }
    const selected = [...inventories.values()].flatMap((source) =>
      source.resources
        .filter((resource) => {
          const machineId =
            resource.scope.kind === "shared"
              ? `source:${source.pluginId}`
              : resource.scope.hostId;
          return (
            request.providerIds.includes(resource.providerId) &&
            (request.machineIds === null ||
              request.machineIds.includes(machineId)) &&
            (resource.scope.kind === "shared" ||
              hosts.some(
                (host) =>
                  resource.scope.kind === "host" &&
                  host.id === resource.scope.hostId &&
                  host.status === "connected",
              ))
          );
        })
        .map((resource) => ({ source, resource })),
    );
    const now = Date.now();
    const due = selected.filter(({ source, resource }) => {
      const cached = measurements.get(keyOf(source.pluginId, resource.id));
      if (!cached) return true;
      if (request.force) return true;
      if (now - cached.loadedAt < request.maxAgeMs) return false;
      // A machine resource that last answered "not signed in" or "not
      // installed" is cold: probing it costs a host round trip and the answer
      // rarely changes. Serve it from cache and re-check it on a long
      // cooldown instead of on every card open.
      return !(
        resource.scope.kind === "host" &&
        COLD_STATUSES.has(cached.value.usage.status) &&
        now - cached.loadedAt < COLD_TTL_MS
      );
    });
    const refresh = (async () => {
      for (let offset = 0; offset < due.length; offset += HOT_CONCURRENCY) {
        await Promise.all(
          due
            .slice(offset, offset + HOT_CONCURRENCY)
            .map(async ({ source, resource }) => {
              const key = keyOf(source.pluginId, resource.id);
              try {
                await fetchResource(
                  source.pluginId,
                  resource.id,
                  request.force,
                );
              } catch (error) {
                failures.set(
                  key,
                  error instanceof UsageSourceError
                    ? error.message
                    : REFRESH_FAILED_MESSAGE,
                );
              }
            }),
        );
      }
    })();
    // An explicit force is a user waiting on the button: finish the work.
    // Otherwise return as soon as the hot resources answer and let the rest
    // land in the background; the caller's next poll picks them up.
    if (request.force) await refresh;
    else
      await Promise.race([
        refresh,
        new Promise((resolve) => setTimeout(resolve, HOT_DEADLINE_MS)),
      ]);
    const providerHosts = new Set(
      [...inventories.values()].flatMap((source) =>
        source.resources.flatMap(({ scope }) =>
          scope.kind === "host" &&
          hosts.some(
            (host) => host.id === scope.hostId && host.status === "connected",
          )
            ? [scope.hostId]
            : [],
        ),
      ),
    );
    providerHosts.delete(hostId ?? config?.primaryHostId ?? "");
    const providers: Provider[] = [];
    const wantedHosts = [hostId, ...providerHosts];
    const cachedLists = wantedHosts.map(
      (id) => providerCache.get(id ?? "primary")?.value ?? [],
    );
    const listsPromise = Promise.all(
      wantedHosts.map(async (id) => {
        const key = id ?? "primary";
        const hit = providerCache.get(key);
        if (hit && Date.now() - hit.at < PROVIDER_TTL_MS)
          return hit.value as Provider[];
        const value = await bb.sdk.providers
          .list(
            id === undefined
              ? { capability: "usage" }
              : { capability: "usage", hostId: id },
          )
          .catch(() => hit?.value ?? ([] as Provider[]));
        providerCache.set(key, { at: Date.now(), value });
        return value;
      }),
    );
    // Provider catalogs decorate the tiles with names and logos; the numbers do
    // not depend on them. Give them a short window and fall back to the last
    // known catalog, so a cold host never holds the card hostage.
    const lists = request.force
      ? await listsPromise
      : await Promise.race([
          listsPromise,
          new Promise<Provider[][]>((resolve) =>
            setTimeout(() => resolve(cachedLists), PROVIDER_WAIT_MS),
          ),
        ]);
    for (const list of lists)
      for (const provider of list)
        if (!providers.some((known) => known.id === provider.id))
          providers.push(provider);
    const machines: UsageMachine[] = hosts.map((host) => ({
      id: host.id,
      displayName: host.name,
      status: host.status,
      providers: [],
      error: null,
    }));
    const candidates: Array<{
      source: SourceResult;
      resource: UsageResourceList["resources"][number];
      machineId: string;
    }> = [];
    for (const source of inventories.values()) {
      const hasShared =
        source.label !== null ||
        source.resources.some((resource) => resource.scope.kind === "shared");
      if (hasShared || (source.error !== null && source.resources.length === 0))
        machines.push({
          id: `source:${source.pluginId}`,
          displayName:
            source.label ??
            sources.find((item) => item.pluginId === source.pluginId)
              ?.displayName ??
            source.pluginId,
          status: "connected",
          providers: [],
          error: source.error,
        });
      for (const resource of source.resources) {
        const machineId =
          resource.scope.kind === "shared"
            ? `source:${source.pluginId}`
            : resource.scope.hostId;
        candidates.push({ source, resource, machineId });
      }
    }
    for (const machine of machines) {
      const visible = selectUsageResources(
        candidates.filter((candidate) => candidate.machineId === machine.id),
        ({ source, resource }) => ({
          ...resource,
          accountKey: measurements.has(keyOf(source.pluginId, resource.id))
            ? measurements.get(keyOf(source.pluginId, resource.id))!.value
                .accountKey
            : resource.accountKey,
        }),
      );
      for (const { source, resource } of visible) {
        const key = keyOf(source.pluginId, resource.id);
        const cached = measurements.get(key);
        machine.providers.push(
          resourceProvider(
            resource,
            cached?.value,
            source.pluginId,
            providers,
            failures.get(key) ?? null,
          ),
        );
        if (source.error !== null || failures.has(key))
          machine.error = "Some usage could not be refreshed.";
      }
    }
    const providerOrder = new Map(
      providers.map((provider, index) => [provider.id, index]),
    );
    for (const machine of machines)
      machine.providers.sort(
        (a, b) =>
          (providerOrder.get(a.providerId) ?? Number.MAX_SAFE_INTEGER) -
          (providerOrder.get(b.providerId) ?? Number.MAX_SAFE_INTEGER),
      );
    return { machines };
  };
  bb.rpc.register(providerUsageRpcContract, { getUsage: readUsage });
  const markDirty = () => {
    for (const value of measurements.values()) value.loadedAt = 0;
  };
  bb.events.on("thread.idle", markDirty);
  bb.events.on("thread.failed", markDirty);
}