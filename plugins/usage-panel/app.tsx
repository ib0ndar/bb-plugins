import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_usePluginId,
  type ExperimentalSidebarFooterDisclosureProps,
} from "@get-bb/plugin-sdk/app";
import { Skeleton } from "./components/ui/skeleton";
import { ScrollArea } from "./components/ui/scroll-area";
import { cn } from "./lib/utils";
import { formatDuration } from "./usage-format.js";
import { usageRpcSuccessSchema, type UsageSnapshot } from "./usage-schema.js";
import {
  offlineUsageMessage,
  usageFeedbackMessages,
} from "./usage-feedback.js";
import { groupUsage } from "./usage-groups.js";
import { UsageTiles } from "./usage-popover.js";
import { usageTiles } from "./usage-tiles.js";
import { UsageSettings } from "./settings.js";

export interface UsageStoreSnapshot {
  data: UsageSnapshot | null;
  error: string | null;
  isRefreshing: boolean;
}

const CARD_MAX_AGE_MS = 2 * 60_000;
const FOCUS_MAX_AGE_MS = 5 * 60_000;
const SAFETY_REFRESH_INTERVAL_MS = 30 * 60_000;
const storeListeners = new Set<() => void>();
let storeSnapshot: UsageStoreSnapshot = {
  data: null,
  error: null,
  isRefreshing: false,
};
let activeRefreshCount = 0;
let queuedRefresh: Promise<void> = Promise.resolve();
function updateStore(next: UsageStoreSnapshot): void {
  storeSnapshot = next;
  for (const listener of storeListeners) listener();
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => storeListeners.delete(listener);
}

function getStoreSnapshot(): UsageStoreSnapshot {
  return storeSnapshot;
}

function rpcErrorMessage(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const error = Reflect.get(body, "error");
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return null;
  const message = Reflect.get(error, "message");
  return typeof message === "string" ? message : null;
}

function refreshUsage({
  pluginId,
  force,
  machineIds,
  maxAgeMs,
  providerIds,
  signal,
}: {
  pluginId: string;
  force: boolean;
  machineIds: string[] | null;
  maxAgeMs: number;
  providerIds: string[];
  signal?: AbortSignal;
}): Promise<void> {
  activeRefreshCount += 1;
  updateStore({ ...storeSnapshot, error: null, isRefreshing: true });
  queuedRefresh = queuedRefresh.then(async () => {
    try {
      const response = await fetch(
        `/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/getUsage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ force, machineIds, maxAgeMs, providerIds }),
          signal:
            signal === undefined
              ? AbortSignal.timeout(60_000)
              : AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        },
      );
      if (!response.ok)
        throw new Error(`Usage request returned HTTP ${response.status}.`);
      const body: unknown = await response.json();
      const parsed = usageRpcSuccessSchema.safeParse(body);
      if (!parsed.success) {
        throw new Error(
          rpcErrorMessage(body) ?? "Provider usage could not be loaded.",
        );
      }
      updateStore({
        data: parsed.data.result,
        error: null,
        isRefreshing: activeRefreshCount > 1,
      });
    } catch (cause) {
      if (signal?.aborted === true) {
        return;
      }
      console.warn("Provider usage refresh failed", cause);
      updateStore({
        ...storeSnapshot,
        error: "Couldn’t refresh usage.",
      });
    } finally {
      activeRefreshCount -= 1;
      if (activeRefreshCount === 0 && storeSnapshot.isRefreshing) {
        updateStore({ ...storeSnapshot, isRefreshing: false });
      }
    }
  });
  return queuedRefresh;
}

type MessageNotice = {
  kind: "stale" | "empty";
  icon: "CloudOff" | "AlertTriangle" | "AlertCircle" | "Info";
  message: string;
  retry: boolean;
};

type CardNotice = { kind: "loading" } | MessageNotice;

function UsageNotice({
  notice,
  onRetry,
  className,
}: {
  notice: MessageNotice;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex min-w-0 items-start gap-1.5 text-2xs text-subtle-foreground",
        className,
      )}
    >
      <Icon
        name={notice.icon}
        aria-hidden="true"
        className={cn(
          "mt-px size-3 shrink-0",
          notice.icon === "AlertTriangle" && "text-warning",
        )}
      />
      <span className="min-w-0 flex-1">{notice.message}</span>
      {notice.retry ? (
        <button
          type="button"
          className="shrink-0 rounded-sm text-sidebar-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          onClick={onRetry}
        >
          Retry
        </button>
      ) : null}
    </div>
  );
}

function UsageSkeleton({ rows }: { rows: number }) {
  return (
    <div role="status" aria-label={usageFeedbackMessages.loading}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="py-2">
          <div className="mb-1 flex h-5 items-center gap-2">
            <Skeleton className="size-3.5 rounded-full" />
            <Skeleton
              className={cn("h-2", index % 2 === 0 ? "w-1/4" : "w-1/5")}
            />
            <span className="flex-1" />
            <Skeleton className="h-2 w-16" />
          </div>
          <Skeleton className="my-1.5 h-2 w-full" />
          <Skeleton className="my-1.5 h-2 w-full" />
        </div>
      ))}
    </div>
  );
}

function oldestObservedAt(
  groups: ReturnType<typeof groupUsage>,
): number | null {
  let oldest: number | null = null;
  for (const section of groups.sections)
    for (const account of section.accounts)
      if (account.observedAt !== null && account.state !== "new")
        oldest =
          oldest === null
            ? account.observedAt
            : Math.min(oldest, account.observedAt);
  return oldest;
}

function updatedText(observedAt: number | null, now: number): string | null {
  if (observedAt === null) return null;
  const age = now - observedAt;
  return age < 60_000
    ? "Updated just now"
    : `Updated ${formatDuration(age)} ago`;
}

export function ProviderUsageStatusContent({
  pluginId,
  dismiss,
  snapshot,
  refreshEnabled = true,
  now: fixedNow,
}: ExperimentalSidebarFooterDisclosureProps & {
  pluginId: string;
  snapshot: UsageStoreSnapshot;
  refreshEnabled?: boolean;
  now?: number;
}) {
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const timer = window.setInterval(() => setTick(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [fixedNow]);
  const now = fixedNow ?? tick;
  const data = snapshot.data;
  const groups = useMemo(() => groupUsage(data, now), [data, now]);
  const tiles = useMemo(() => usageTiles(groups.sections, now), [groups, now]);
  const providerKey = useMemo(
    () =>
      [
        ...new Set(
          (data?.machines ?? []).flatMap((machine) =>
            machine.providers.map((provider) => provider.providerId),
          ),
        ),
      ]
        .sort()
        .join("\n"),
    [data],
  );
  const sourceFailed = (data?.machines ?? []).some(
    (machine) =>
      machine.error !== null &&
      machine.providers.length > 0 &&
      (machine.providers.every(
        (provider) => (provider.failure ?? null) === null,
      ) ||
        machine.providers.some(
          (provider) =>
            (provider.failure ?? null) !== null &&
            provider.usage?.status === "ok" &&
            (provider.usage.windows.length > 0 ||
              (provider.observedAt ?? null) !== null),
        )),
  );
  const offline = (data?.machines ?? []).filter(
    (machine) =>
      machine.status === "disconnected" &&
      machine.providers.some((provider) => provider.usage?.status === "ok"),
  );

  useEffect(() => {
    if (!refreshEnabled || providerKey === "") return;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      void refreshUsage({
        pluginId,
        force: false,
        machineIds: null,
        providerIds: providerKey.split("\n"),
        maxAgeMs: CARD_MAX_AGE_MS,
      });
    };
    refresh();
    const timer = window.setInterval(refresh, CARD_MAX_AGE_MS);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [pluginId, providerKey, refreshEnabled]);

  // A normal open returns before every machine resource has answered. Pull the
  // rest in a few short follow-ups so the tiles fill without a 14-second wait.
  const missingReadings = (data?.machines ?? []).reduce(
    (count, machine) =>
      count +
      machine.providers.filter((provider) => (provider.usage ?? null) === null)
        .length,
    0,
  );
  const followUps = useRef(0);
  useEffect(() => {
    if (missingReadings === 0) {
      followUps.current = 0;
      return;
    }
    if (!refreshEnabled || providerKey === "" || followUps.current >= 10) return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState === "hidden") return;
      followUps.current += 1;
      void refreshUsage({
        pluginId,
        force: false,
        machineIds: null,
        providerIds: providerKey.split("\n"),
        maxAgeMs: CARD_MAX_AGE_MS,
      });
    }, 2_000);
    return () => window.clearTimeout(timer);
  }, [missingReadings, pluginId, providerKey, refreshEnabled]);

  const reload = () => {
    void refreshUsage({
      pluginId,
      force: true,
      machineIds: null,
      maxAgeMs: 0,
      providerIds: providerKey === "" ? [] : providerKey.split("\n"),
    });
  };

  const notice: CardNotice | null =
    data === null
      ? snapshot.error !== null
        ? {
            kind: "empty",
            icon: "AlertCircle",
            message: usageFeedbackMessages.loadFailed,
            retry: true,
          }
        : snapshot.isRefreshing
          ? { kind: "loading" }
          : {
              kind: "empty",
              icon: "Info",
              message: usageFeedbackMessages.noSources,
              retry: false,
            }
      : groups.sections.length === 0
        ? groups.sourceErrors.length > 0
          ? null
          : snapshot.error !== null
            ? {
                kind: "empty",
                icon: "AlertCircle",
                message: usageFeedbackMessages.loadFailed,
                retry: true,
              }
            : {
                kind: "empty",
                icon: "Info",
                message:
                  "No accounts report usage yet. Sign in or add accounts in Settings.",
                retry: false,
              }
        : snapshot.error !== null || sourceFailed
          ? {
              kind: "stale",
              icon: "AlertTriangle",
              message: usageFeedbackMessages.refreshFailed,
              retry: true,
            }
          : null;

  const staleShared = groups.staleScope !== null && groups.staleAgeMs !== null;
  const updated = updatedText(oldestObservedAt(groups), now);
  const panelId = useId();

  return (
    <>
      <div className="flex min-h-0 flex-col">
        <div
          data-provider-usage-header=""
          className="flex h-9 min-w-0 shrink-0 items-center gap-1.5 border-b border-sidebar-border pl-3 pr-1.5"
        >
          <span className="shrink-0 text-2xs font-semibold text-sidebar-foreground">
            Usage
          </span>
          {staleShared ? (
            <span
              data-provider-usage-stale=""
              className="flex min-w-0 items-center gap-1 truncate text-2xs text-warning"
            >
              <Icon
                name="AlertTriangle"
                aria-hidden="true"
                className="size-3 shrink-0"
              />
              <span className="truncate">
                {groups.staleScope === "shared" ? "Pool" : "Snapshot"}{" "}
                {formatDuration(groups.staleAgeMs!)} old
              </span>
            </span>
          ) : updated !== null ? (
            <span className="truncate text-2xs text-muted-foreground">
              {updated}
            </span>
          ) : null}
          <span className="flex-1" />
          <button
            type="button"
            aria-label="Reload provider usage"
            disabled={snapshot.isRefreshing}
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring disabled:opacity-50",
              staleShared
                ? "bg-warning/15 text-warning hover:bg-warning/25"
                : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground",
            )}
            onClick={reload}
          >
            <Icon
              name="RotateCcw"
              aria-hidden="true"
              className={cn(
                "size-3.5",
                snapshot.isRefreshing && "animate-spin",
              )}
            />
          </button>
          <button
            type="button"
            aria-label="Collapse provider usage"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
            onClick={dismiss}
          >
            <Icon name="ChevronDown" aria-hidden="true" className="size-4" />
          </button>
        </div>
        <ScrollArea
          overlay
          className="min-h-0"
          viewportProps={{
            id: panelId,
            "aria-label": "Provider usage",
            className: "max-h-[calc(50svh-2.25rem)] px-2.5 py-1",
          }}
        >
          {notice !== null && notice.kind !== "loading" ? (
            <UsageNotice
              notice={notice}
              onRetry={reload}
              className={notice.kind === "stale" ? "mt-2" : "my-2"}
            />
          ) : null}
          {groups.sourceErrors.map((error) => (
            <UsageNotice
              key={error.id}
              notice={{
                kind: "stale",
                icon: "AlertTriangle",
                message: `${error.label} · ${error.message}`,
                retry: true,
              }}
              onRetry={reload}
              className="mt-2"
            />
          ))}
          {offline.map((machine) => (
            <UsageNotice
              key={machine.id}
              notice={{
                kind: "stale",
                icon: "CloudOff",
                message: offlineUsageMessage(machine, true),
                retry: false,
              }}
              onRetry={reload}
              className="mt-2"
            />
          ))}
          {notice?.kind === "loading" ? (
            <UsageSkeleton rows={2} />
          ) : notice?.kind === "empty" ? null : (
            <UsageTiles tiles={tiles} now={now} />
          )}
        </ScrollArea>
      </div>
    </>
  );
}

function ProviderUsageStatus(props: ExperimentalSidebarFooterDisclosureProps) {
  const pluginId = experimental_usePluginId();
  const snapshot = useSyncExternalStore(
    subscribeStore,
    getStoreSnapshot,
    getStoreSnapshot,
  );
  return (
    <ProviderUsageStatusContent
      {...props}
      pluginId={pluginId}
      snapshot={snapshot}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "usage", component: UsageSettings });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "usage",
    label: "Provider usage",
    icon: "ChartColumn",
    component: ProviderUsageStatus,
  });
  app.contentScripts.register({
    id: "refresh-usage",
    mount({ pluginId, signal }) {
      let timer: number | null = null;
      let hiddenAt = document.visibilityState === "hidden" ? Date.now() : null;
      let blurredAt: number | null = null;
      const scheduleSafetyRefresh = () => {
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
        if (signal.aborted || document.visibilityState !== "visible") return;
        timer = window.setTimeout(runSafetyRefresh, SAFETY_REFRESH_INTERVAL_MS);
      };
      const reconcile = (maxAgeMs: number, machineIds: string[] | null) => {
        void refreshUsage({
          pluginId,
          force: false,
          machineIds,
          maxAgeMs,
          providerIds: [],
          signal,
        });
      };
      const runSafetyRefresh = () => {
        if (document.visibilityState === "visible") {
          reconcile(SAFETY_REFRESH_INTERVAL_MS, null);
        }
        scheduleSafetyRefresh();
      };
      const onActive = () => {
        const inactiveAt =
          hiddenAt === null
            ? blurredAt
            : blurredAt === null
              ? hiddenAt
              : Math.min(hiddenAt, blurredAt);
        hiddenAt = null;
        blurredAt = null;
        if (
          inactiveAt !== null &&
          Date.now() - inactiveAt >= FOCUS_MAX_AGE_MS
        ) {
          reconcile(FOCUS_MAX_AGE_MS, null);
        }
        scheduleSafetyRefresh();
      };
      const onVisibilityChange = () => {
        if (document.visibilityState === "hidden") {
          hiddenAt ??= Date.now();
          if (timer !== null) window.clearTimeout(timer);
          timer = null;
          return;
        }
        onActive();
      };
      const onBlur = () => {
        blurredAt ??= Date.now();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("blur", onBlur);
      window.addEventListener("focus", onActive);
      reconcile(SAFETY_REFRESH_INTERVAL_MS, null);
      scheduleSafetyRefresh();
      return () => {
        if (timer !== null) window.clearTimeout(timer);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("blur", onBlur);
        window.removeEventListener("focus", onActive);
      };
    },
  });
});