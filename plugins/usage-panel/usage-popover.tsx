import { useState, type CSSProperties, type ReactNode } from "react";
import {
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
} from "@get-bb/plugin-sdk/app";
import { cn } from "./lib/utils";
import { tileTip, type TipLines } from "./usage-copy.js";
import { formatDay, formatUntil, formatUsdCents } from "./usage-format.js";
import { inferredKind, type GroupedWindow } from "./usage-groups.js";
import {
  paceFraction,
  ringTone,
  type RingTone,
  type UsageTile,
} from "./usage-tiles.js";

const MAIN_SIZE = "clamp(52px, 15.2cqw, 80px)";
const MINI_SIZE = "calc((var(--usage-main) - 5px) / 2)";
const MAIN_FONT = "clamp(13px, 3.7cqw, 18px)";
const MINI_FONT = "min(8px, calc((var(--usage-main) - 5px) / 2 * 0.26))";
const VIEW = 80;
const MAIN_STROKE = 6;
const MINI_STROKE = 8;
const PACE_HALF = 2;
const PACE_STROKE = 1.6;

const TONE_STROKE: Record<RingTone, string> = {
  neutral: "text-sidebar-foreground/85",
  warn: "text-[#ffd34d]",
  crit: "text-destructive",
};

const TONE_TEXT: Record<RingTone, string> = {
  neutral: "text-sidebar-foreground",
  warn: "text-[#ffd34d]",
  crit: "text-destructive",
};

function tipLabel(lines: TipLines): string {
  return lines.map((line) => line.replace(/[.:]$/u, "")).join(". ");
}

function Ring({
  mini = false,
  percent,
  tone,
  pace = null,
  dashed = false,
  children,
}: {
  mini?: boolean;
  percent: number;
  tone: RingTone;
  pace?: number | null;
  dashed?: boolean;
  children: ReactNode;
}) {
  const stroke = mini ? MINI_STROKE : MAIN_STROKE;
  const half = VIEW / 2;
  const radius = half - stroke / 2;
  const clamped = Math.max(0, Math.min(100, percent));
  const tick =
    pace === null
      ? null
      : {
          sin: Math.sin(pace * 2 * Math.PI),
          cos: Math.cos(pace * 2 * Math.PI),
          over: clamped / 100 > pace,
        };
  const size = mini ? MINI_SIZE : "var(--usage-main)";
  return (
    <span
      data-usage-ring={mini ? "mini" : "main"}
      className="relative grid shrink-0 place-items-center"
      style={{ width: size, height: size }}
    >
      <svg
        viewBox={`0 0 ${VIEW} ${VIEW}`}
        aria-hidden="true"
        className="absolute inset-0 size-full overflow-visible"
      >
        {dashed ? (
          <circle
            cx={half}
            cy={half}
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeDasharray="4 6"
            className="text-muted-foreground/60"
          />
        ) : (
          <circle
            cx={half}
            cy={half}
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth={stroke}
            className="text-sidebar-border"
          />
        )}
        {!dashed && clamped > 0 ? (
          <circle
            data-ring-arc={clamped.toFixed(1)}
            cx={half}
            cy={half}
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth={stroke}
            pathLength={100}
            strokeDasharray={clamped >= 100 ? undefined : `${clamped} 100`}
            transform={`rotate(-90 ${half} ${half})`}
            className={TONE_STROKE[tone]}
          />
        ) : null}
        {tick === null ? null : (
          <line
            data-pace-tick={pace!.toFixed(3)}
            data-pace-over={tick.over ? "" : undefined}
            x1={half + (radius - PACE_HALF) * tick.sin}
            y1={half - (radius - PACE_HALF) * tick.cos}
            x2={half + (radius + PACE_HALF) * tick.sin}
            y2={half - (radius + PACE_HALF) * tick.cos}
            stroke="currentColor"
            strokeWidth={PACE_STROKE}
            strokeLinecap="round"
            className={tick.over ? "text-destructive" : "text-[#77d7ff]"}
          />
        )}
      </svg>
      <span
        className="relative font-bold leading-none tabular-nums tracking-tighter"
        style={{ fontSize: mini ? MINI_FONT : MAIN_FONT }}
      >
        {children}
      </span>
    </span>
  );
}

function percentText(window: GroupedWindow, stale: boolean): string {
  return `${stale ? "~" : ""}${Math.round(window.usedPercent)}%`;
}

function wholeUsd(cents: number): string {
  return cents >= 1_000
    ? formatUsdCents(Math.floor(cents / 100) * 100, false)
    : formatUsdCents(cents, false);
}

function BottomLine({
  tone = "muted",
  text,
}: {
  tone?: "muted" | "crit";
  text: string;
}) {
  return (
    <span
      data-usage-bottom=""
      className={cn(
        "block h-4 w-full min-w-0 truncate whitespace-nowrap text-center text-[0.625rem] leading-4 tabular-nums",
        tone === "crit" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {text}
    </span>
  );
}

function Gauges({ children }: { children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-end justify-center gap-1">
      {children}
    </span>
  );
}

function resetText(window: GroupedWindow, now: number): string {
  const until = formatUntil(window.resetsAt, now);
  const time = until === null ? "—" : until === "now" ? "due" : until;
  return window.short === "" ? time : `${window.short} · ${time}`;
}

function QuotaBody({
  tile,
  now,
}: {
  tile: Extract<UsageTile, { kind: "quota" }>;
  now: number;
}) {
  const { windows, account } = tile;
  const [order, setOrder] = useState<string[]>([]);
  const keys = windows.map((window) => window.key);
  const arranged = [
    ...order.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !order.includes(key)),
  ].map((key) => windows.find((window) => window.key === key)!);
  const main = arranged[0]!;
  const minis = arranged.slice(1);
  const swap = (slot: number) => {
    const next = arranged.map((window) => window.key);
    [next[0], next[slot + 1]] = [next[slot + 1]!, next[0]!];
    setOrder(next);
  };
  const text = (window: GroupedWindow) =>
    account.stale
      ? "text-muted-foreground"
      : TONE_TEXT[ringTone(window.usedPercent, window.full)];
  return (
    <>
      <Gauges>
        <Ring
          percent={main.usedPercent}
          tone={ringTone(main.usedPercent, main.full)}
          pace={paceFraction(main, now)}
        >
          <span data-ring-main={main.short} className={text(main)}>
            {percentText(main, account.stale)}
          </span>
        </Ring>
        {minis.length === 0 ? null : (
          <span
            className={cn(
              "flex flex-col",
              minis.length === 1 ? "justify-end" : "justify-between",
            )}
            style={{ height: "var(--usage-main)" }}
          >
            {minis.map((window, slot) => (
              <button
                key={slot}
                type="button"
                data-usage-mini={window.short}
                aria-label={`Show ${window.short || window.label}: ${Math.round(window.usedPercent)}% used`}
                className="rounded-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring"
                onClick={(event) => {
                  event.stopPropagation();
                  swap(slot);
                }}
              >
                <Ring
                  mini
                  percent={window.usedPercent}
                  tone={ringTone(window.usedPercent, window.full)}
                >
                  <span className={text(window)}>
                    {percentText(window, account.stale)}
                  </span>
                </Ring>
              </button>
            ))}
          </span>
        )}
      </Gauges>
      <BottomLine
        tone={main.full ? "crit" : "muted"}
        text={resetText(main, now)}
      />
    </>
  );
}

export function budgetLine(
  tile: Extract<UsageTile, { kind: "budget" }>,
  now: number,
): string {
  const { budget, today } = tile;
  const limit = formatUsdCents(budget.cost.limitUsdCents, false);
  if (today !== null && today !== budget)
    return `of ${limit} · today ${formatUsdCents(today.cost.usedUsdCents, true)}`;
  const pending = budget.resetsAt !== null && Date.parse(budget.resetsAt) > now;
  const kind = inferredKind(budget);
  const day =
    pending && kind !== "daily" && kind !== "five-hour"
      ? formatDay(budget.resetsAt)
      : null;
  if (day === null) return `of ${limit}`;
  const left = Math.max(0, budget.cost.limitUsdCents - budget.cost.usedUsdCents);
  return `${formatUsdCents(left, false)} left · ${day}`;
}

function BudgetBody({
  tile,
  now,
}: {
  tile: Extract<UsageTile, { kind: "budget" }>;
  now: number;
}) {
  const { budget, account } = tile;
  const tone = ringTone(tile.usedPercent, tile.full);
  const spent = `${account.stale ? "~" : ""}${wholeUsd(budget.cost.usedUsdCents)}`;
  return (
    <>
      <Gauges>
        <Ring percent={tile.usedPercent} tone={tone}>
          <span
            data-ring-main=""
            style={
              spent.length > 4
                ? { fontSize: `calc(${MAIN_FONT} * ${4 / spent.length})` }
                : undefined
            }
            className={
              account.stale ? "text-muted-foreground" : TONE_TEXT[tone]
            }
          >
            {spent}
          </span>
        </Ring>
      </Gauges>
      <BottomLine
        tone={tile.full ? "crit" : "muted"}
        text={budgetLine(tile, now)}
      />
    </>
  );
}

function ProblemBody({
  tile,
}: {
  tile: Extract<UsageTile, { kind: "problem" }>;
}) {
  return (
    <>
      <Gauges>
        <Ring percent={0} tone="neutral" dashed>
          <span className="text-warning">!</span>
        </Ring>
      </Gauges>
      <span className="flex h-4 min-w-0 items-center justify-center">
        <span className="flex min-w-0 items-center gap-0.5 rounded bg-warning/15 px-1.5 text-[0.625rem] font-medium leading-4 text-warning">
          <Icon
            name="AlertTriangle"
            aria-hidden="true"
            className="size-2.5 shrink-0"
          />
          <span className="truncate">{tile.action}</span>
        </span>
      </span>
    </>
  );
}

function EmptyBody({ tile }: { tile: Extract<UsageTile, { kind: "empty" }> }) {
  return (
    <>
      <Gauges>
        <Ring percent={0} tone="neutral" dashed>
          <span className="text-muted-foreground">–</span>
        </Ring>
      </Gauges>
      <BottomLine
        text={tile.reason === "new" ? "no reading yet" : "no limits"}
      />
    </>
  );
}

export function tileName(label: string): string {
  const at = label.indexOf("@");
  return at > 0 ? label.slice(0, at) : label;
}

function Tile({ tile, now }: { tile: UsageTile; now: number }) {
  const { account, provider } = tile;
  const full = (tile.kind === "quota" || tile.kind === "budget") && tile.full;
  return (
    <div
      role="listitem"
      tabIndex={0}
      aria-label={tipLabel(tileTip(tile, now))}
      data-usage-tile={tile.kind}
      data-usage-tile-full={full ? "" : undefined}
      className={cn(
        "flex min-w-0 flex-col gap-2 overflow-hidden rounded-lg border p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
        full
          ? "border-destructive/40 bg-destructive/10"
          : "border-sidebar-border bg-sidebar-accent/70",
      )}
    >
      <span
        data-usage-tile-head=""
        className="flex min-h-4 min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5"
      >
        <span className="flex min-w-0 max-w-full items-center gap-1">
          <ProviderIcon
            providerKind="agent"
            provider={{ ...provider, id: provider.providerId }}
            fallback="Bot"
            className="size-3 shrink-0 text-muted-foreground"
          />
          <span
            data-usage-tile-name=""
            className="min-w-0 truncate font-semibold text-sidebar-foreground"
          >
            {tileName(account.label)}
          </span>
        </span>
        {account.planLabel === null ||
        tileName(account.label).includes(account.planLabel) ? null : (
          <span
            data-usage-tile-plan=""
            className="ml-auto shrink-0 rounded-sm bg-sidebar-border/70 px-1 py-0.5 text-[0.5625rem] font-medium leading-none text-muted-foreground"
          >
            {account.planLabel}
          </span>
        )}
      </span>
      {tile.kind === "quota" ? (
        <QuotaBody tile={tile} now={now} />
      ) : tile.kind === "budget" ? (
        <BudgetBody tile={tile} now={now} />
      ) : tile.kind === "problem" ? (
        <ProblemBody tile={tile} />
      ) : (
        <EmptyBody tile={tile} />
      )}
    </div>
  );
}

function Legend() {
  return (
    <div
      aria-hidden="true"
      className="flex items-center gap-1.5 px-0.5 pt-2 text-[0.625rem] text-muted-foreground"
    >
      <i className="block h-1.5 w-px rotate-[24deg] bg-sky-400" />
      Even pace
    </div>
  );
}

export function UsageTiles({
  tiles,
  now,
}: {
  tiles: UsageTile[];
  now: number;
}) {
  if (tiles.length === 0) return null;
  return (
    <div className="@container py-1.5 text-2xs">
      <div
        role="list"
        aria-label="Accounts"
        className="grid grid-cols-2 gap-1.5 @max-[219px]:grid-cols-1 @min-[460px]:grid-cols-3 @min-[620px]:grid-cols-4"
        style={{ "--usage-main": MAIN_SIZE } as CSSProperties}
      >
        {tiles.map((tile) => (
          <Tile key={tile.key} tile={tile} now={now} />
        ))}
      </div>
      <Legend />
    </div>
  );
}
