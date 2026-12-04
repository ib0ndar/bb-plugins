import { useState } from "react";
import type {
  CatalogResult,
  EffectiveResult,
  OwnerOpInput,
} from "../src/contract";
import type { StoredCard } from "./Editor";
import {
  effortText,
  explain,
  flags,
  groups,
  safeMessage,
  sourceLabel,
  type Card,
} from "./model";

/** What the page hands the Cards tab in authoritative mode; absent in mirror mode (no edit controls). */
export interface Editing {
  /** "" for the global scope, else the project id. */
  scope: string;
  catalog: CatalogResult;
  busy: boolean;
  /** Send one owner op; with `ask`, the page's confirmation dialog comes first. */
  run: (
    op: OwnerOpInput,
    ask?: { title: string; body: string; confirm: string },
  ) => void;
  editCard: (card: StoredCard, isNew: boolean) => void;
  promote: (id: string) => void;
  templates: () => void;
}

/** The stored body of a card as the editor sees it in a scope: the project's fork or local card, else the global one. */
export function storedCard(
  catalog: CatalogResult,
  scope: string,
  id: string,
): StoredCard | undefined {
  const project = scope
    ? (catalog.projects[scope] as
        | {
            forks?: Record<string, { profile: StoredCard }>;
            local?: StoredCard[];
          }
        | undefined)
    : undefined;
  return (
    project?.forks?.[id]?.profile ??
    project?.local?.find((c) => c.id === id) ??
    (catalog.cards as StoredCard[]).find((c) => c.id === id)
  );
}

const hiddenIn = (catalog: CatalogResult, scope: string): string[] =>
  scope
    ? ((catalog.projects[scope] as { hidden?: string[] } | undefined)?.hidden ??
      [])
    : [];

/** Cards grouped Ready / Excluded / Disabled, with the detail pane (screens.md § Tab: Cards). */
export function CardsTab({
  data,
  selected,
  onSelect,
  narrow,
  editing,
}: {
  data: EffectiveResult;
  selected: string;
  onSelect: (id: string) => void;
  narrow: boolean;
  editing?: Editing;
}) {
  const g = groups(data.cards);
  const [readyOpen, setReadyOpen] = useState(!narrow);
  const [disabledOpen, setDisabledOpen] = useState(false);
  const card = data.cards.find((c) => c.id === selected);
  if (data.sourceError)
    return (
      <p className="mdl-muted" role="status">
        This scope shows no cards. Other scopes are not affected.
      </p>
    );
  const hidden = editing ? hiddenIn(editing.catalog, editing.scope) : [];
  const toolbar = editing && (
    <div className="mdl-tools">
      <button
        type="button"
        className="mdl-btn sm"
        disabled={editing.busy}
        onClick={() =>
          editing.editCard(
            {
              id: "",
              name: "",
              recommendedUse: "",
              providerId: data.providers[0]?.id ?? "",
              model: "",
              permissionMode: "auto",
              enabled: true,
              fallback: [],
            },
            true,
          )
        }
      >
        {editing.scope ? "New local card" : "New card"}
      </button>
      <button
        type="button"
        className="mdl-btn sm"
        disabled={editing.busy}
        onClick={editing.templates}
      >
        Start from a template…
      </button>
      <button
        type="button"
        className="mdl-btn sm"
        disabled={editing.busy}
        onClick={() =>
          editing.run(
            {
              kind: "reset",
              ...(editing.scope ? { projectId: editing.scope } : {}),
            },
            editing.scope
              ? {
                  title: `Reset ${editing.scope}?`,
                  body: "Every fork, local card, hidden mark, default and order of this project is removed: it follows the global catalog again. Its pack is kept.",
                  confirm: "Reset project",
                }
              : {
                  title: "Clear the global catalog?",
                  body: "Every global card and pack is removed. Project forks and local cards are kept.",
                  confirm: "Clear catalog",
                },
          )
        }
      >
        {editing.scope ? "Reset project…" : "Clear catalog…"}
      </button>
    </div>
  );
  if (data.cards.length === 0 && editing && editing.catalog.cards.length === 0)
    return (
      <div className="mdl-empty" role="status">
        <p>No model cards yet.</p>
        <button
          type="button"
          className="mdl-btn primary mdl-top"
          disabled={editing.busy}
          onClick={editing.templates}
        >
          Start from a template…
        </button>
      </div>
    );
  if (data.cards.length === 0)
    return (
      <>
        {toolbar}
        <p className="mdl-muted" role="status">
          This scope has no model cards.
        </p>
        {editing && <HiddenList ids={hidden} editing={editing} />}
      </>
    );
  const group = (
    key: string,
    label: string,
    cards: Card[],
    open: boolean,
    toggle?: () => void,
    tone?: string,
  ) => (
    <>
      <tr>
        <th colSpan={6} className="mdl-gh" scope="colgroup">
          <button
            type="button"
            className="mdl-link"
            aria-expanded={open}
            aria-controls={`mdl-group-${key}`}
            onClick={toggle}
            disabled={!toggle}
          >
            <span className="mdl-chev" aria-hidden>
              {open ? "▾" : "▸"}
            </span>
            <span className={tone}>{label}</span>{" "}
            <span className="mdl-count">{cards.length}</span>
          </button>
        </th>
      </tr>
      {open &&
        cards.map((c) => (
          <CardRow
            key={c.id}
            card={c}
            data={data}
            selected={c.id === selected}
            onSelect={onSelect}
          />
        ))}
    </>
  );
  return (
    <>
      {toolbar}
      <div className="mdl-split">
        <div className="mdl-list mdl-scroll">
          <table className="mdl-table" aria-label="Model cards">
            <thead className="mdl-wide">
              <tr>
                <th>Card</th>
                <th>Provider · model</th>
                <th>Effort</th>
                <th>Permissions</th>
                <th>Source</th>
                <th>Flags</th>
              </tr>
            </thead>
            <tbody id="mdl-group-ready">
              {group("ready", "Ready", g.ready, readyOpen, () =>
                setReadyOpen(!readyOpen),
              )}
            </tbody>
            <tbody id="mdl-group-excluded">
              {group(
                "excluded",
                "Excluded",
                g.excluded,
                true,
                undefined,
                "mdl-warn-text",
              )}
            </tbody>
            <tbody id="mdl-group-disabled">
              {group("disabled", "Disabled", g.disabled, disabledOpen, () =>
                setDisabledOpen(!disabledOpen),
              )}
            </tbody>
          </table>
          {editing && <HiddenList ids={hidden} editing={editing} />}
        </div>
        {card && <Detail card={card} data={data} editing={editing} />}
      </div>
    </>
  );
}

/** A project's hidden cards with Show (screens.md § Tab: Cards, after cutover). */
function HiddenList({ ids, editing }: { ids: string[]; editing: Editing }) {
  if (!ids.length) return null;
  return (
    <div className="mdl-hidden-list" role="region" aria-label="Hidden cards">
      <span className="mdl-muted">Hidden in this project:</span>{" "}
      {ids.map((id) => (
        <span key={id} className="mdl-chip">
          <span className="mdl-mono">{id}</span>{" "}
          <button
            type="button"
            className="mdl-link"
            disabled={editing.busy}
            onClick={() =>
              editing.run({
                kind: "hide",
                projectId: editing.scope,
                id,
                hidden: false,
              })
            }
          >
            Show
          </button>
        </span>
      ))}
    </div>
  );
}

function CardRow({
  card,
  data,
  selected,
  onSelect,
}: {
  card: Card;
  data: EffectiveResult;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const excluded = card.status === "excluded" && card.enabled;
  const cls = `mdl-row${excluded ? " mdl-ex" : ""}${selected ? " mdl-sel" : ""}`;
  return (
    <>
      <tr
        className={cls}
        aria-selected={selected}
        data-card={card.id}
        onClick={() => onSelect(card.id)}
      >
        <td>
          <span
            className={`mdl-dot ${excluded ? "warn" : card.enabled ? "ok" : "mut"}`}
          />
          &nbsp;
          <button
            type="button"
            className="mdl-link mdl-name"
            onClick={() => onSelect(card.id)}
          >
            {card.name}
          </button>{" "}
          <span className="mdl-mono mdl-muted">{card.id}</span>
        </td>
        <td className="mdl-wide">
          <span className="mdl-muted">{card.providerId}</span>{" "}
          <span className="mdl-mono">{card.model}</span>
        </td>
        <td className="mdl-wide">
          {effortText(card)}
          {card.effortUnverified && (
            <span className="mdl-muted"> · Effort not verified</span>
          )}
        </td>
        <td className="mdl-wide mdl-muted">{card.permissionMode}</td>
        <td className="mdl-wide">
          <span className="mdl-chip">{sourceLabel(card.source)}</span>
        </td>
        <td>
          {flags(card, data.default).map((f) => (
            <span key={f} className="mdl-chip">
              {f}
            </span>
          ))}
        </td>
      </tr>
      {excluded && (
        <tr className="mdl-exr">
          <td colSpan={6}>
            <code>{card.code}</code> {safeMessage(explain(card))}
          </td>
        </tr>
      )}
    </>
  );
}

function Detail({
  card,
  data,
  editing,
}: {
  card: Card;
  data: EffectiveResult;
  editing?: Editing;
}) {
  const excluded = card.status === "excluded" && card.enabled;
  const provider = data.providers.find((p) => p.id === card.providerId);
  return (
    <aside className="mdl-detail" aria-label={`Card ${card.id}`}>
      <div className="mdl-between">
        <div>
          <h3>{card.name}</h3>
          <span className="mdl-mono mdl-muted">{card.id}</span>
        </div>
        <span
          className={`mdl-chip ${excluded ? "warn" : card.enabled ? "ok" : ""}`}
        >
          <span className="mdl-dot" />
          {excluded ? "Excluded" : card.enabled ? "Ready" : "Disabled"}
        </span>
      </div>
      {excluded && (
        <div className="mdl-warnbox">
          <code>{card.code}</code>
          <div>{safeMessage(explain(card))}</div>
          <div className="mdl-muted">
            {editing
              ? "No auto-fix. Edit the card to change its model or effort."
              : "No auto-fix. Change the card in Project settings → Profiles; this page reads it again when you return to it."}
          </div>
        </div>
      )}
      <dl>
        <dt>Provider</dt>
        <dd>
          {provider?.displayName ?? card.providerId}{" "}
          <span className="mdl-mono mdl-muted">{card.providerId}</span>
        </dd>
        <dt>Model</dt>
        <dd className="mdl-mono">{card.model}</dd>
        <dt>Effort</dt>
        <dd>
          {effortText(card)}
          {card.effort && (
            <span className="mdl-muted"> · default {card.effort.default}</span>
          )}
          {card.effortUnverified && (
            <div className="mdl-muted">Effort not verified</div>
          )}
        </dd>
        <dt>Permissions</dt>
        <dd>{card.permissionMode}</dd>
        <dt>Source</dt>
        <dd>
          {sourceLabel(card.source)}
          <span className="mdl-muted">
            {" "}
            · global unchanged: {card.globalChanged ? "no" : "yes"}
          </span>
        </dd>
        <dt>Packs</dt>
        <dd>
          {(editing
            ? editing.catalog.packs
                .filter((p) => p.cards.includes(card.id))
                .map((p) => p.id)
            : [data.pack]
          ).map((p) => (
            <span key={p} className="mdl-chip">
              {p}
            </span>
          ))}
        </dd>
        <dt>Fallback</dt>
        <dd>
          {card.fallback.length ? (
            card.fallback.map((f) => (
              <span key={f} className="mdl-chip mdl-mono">
                {f}
              </span>
            ))
          ) : (
            <span className="mdl-muted">None</span>
          )}
        </dd>
        <dt>Flags</dt>
        <dd>
          {[
            card.autoFallback ? "auto-fallback" : null,
            card.explicitOnly ? "explicit-only" : null,
            card.id === data.default ? "default" : null,
          ]
            .filter(Boolean)
            .join(", ") || <span className="mdl-muted">None</span>}
        </dd>
        <dt>Max concurrent</dt>
        <dd className={card.maxConcurrent === undefined ? "mdl-muted" : ""}>
          {card.maxConcurrent === undefined ? "Not set" : card.maxConcurrent}
        </dd>
      </dl>
      <div className="mdl-muted mdl-top">Recommended use</div>
      <div>{card.recommendedUse}</div>
      {editing ? (
        <CardActions card={card} data={data} editing={editing} />
      ) : (
        <>
          <div className="mdl-actions">
            {["Fork", "Revert", "Promote", "Hide"].map((a) => (
              <button key={a} type="button" className="mdl-btn sm" disabled>
                {a}
              </button>
            ))}
          </div>
          <div className="mdl-muted mdl-note">
            Read-only while Models mirrors WProjects.
          </div>
        </>
      )}
    </aside>
  );
}

/** The live actions after cutover, by scope and source (the global-profile-catalog rules): a synced card forks before
 * it changes; a fork edits, reverts, promotes and acknowledges a global change; a local card edits and is removed. */
function CardActions({
  card,
  data,
  editing,
}: {
  card: Card;
  data: EffectiveResult;
  editing: Editing;
}) {
  const { scope, run, busy } = editing;
  const projectId = scope || undefined;
  const at = projectId ? { projectId } : {};
  const stored = storedCard(editing.catalog, scope, card.id);
  const actions: [string, () => void][] = [];
  const edit = () => stored && editing.editCard(stored, false);
  const setDefault = () => run({ kind: "setDefault", ...at, id: card.id });
  if (!projectId) {
    actions.push(["Edit", edit]);
    actions.push([
      card.enabled ? "Disable" : "Enable",
      () => run({ kind: "setEnabled", id: card.id, enabled: !card.enabled }),
    ]);
    if (card.id !== data.default) actions.push(["Set default", setDefault]);
    actions.push([
      "Remove",
      () =>
        run(
          { kind: "removeCard", id: card.id },
          {
            title: `Remove ${card.id}?`,
            body: "The card leaves the global catalog and every pack. Projects that forked it keep their fork.",
            confirm: "Remove card",
          },
        ),
    ]);
  } else if (card.source === "synced") {
    actions.push(["Fork", () => run({ kind: "fork", projectId, id: card.id })]);
    if (card.id !== data.default) actions.push(["Set default", setDefault]);
    actions.push([
      "Hide",
      () => run({ kind: "hide", projectId, id: card.id, hidden: true }),
    ]);
  } else if (card.source === "forked") {
    actions.push(["Edit", edit]);
    actions.push([
      "Revert",
      () =>
        run(
          { kind: "revert", projectId, id: card.id },
          {
            title: `Revert ${card.id}?`,
            body: "The project's fork is dropped and the card follows the global catalog again.",
            confirm: "Revert",
          },
        ),
    ]);
    actions.push(["Promote", () => editing.promote(card.id)]);
    if (card.globalChanged)
      actions.push([
        "Acknowledge",
        () => run({ kind: "acknowledge", projectId, id: card.id }),
      ]);
    if (card.id !== data.default) actions.push(["Set default", setDefault]);
    actions.push([
      "Hide",
      () => run({ kind: "hide", projectId, id: card.id, hidden: true }),
    ]);
  } else {
    actions.push(["Edit", edit]);
    if (card.id !== data.default) actions.push(["Set default", setDefault]);
    actions.push([
      "Remove",
      () =>
        run(
          { kind: "removeCard", projectId, id: card.id },
          {
            title: `Remove ${card.id}?`,
            body: "The local card leaves this project.",
            confirm: "Remove card",
          },
        ),
    ]);
  }
  return (
    <>
      <div className="mdl-actions">
        {actions.map(([label, act]) => (
          <button
            key={label}
            type="button"
            className="mdl-btn sm"
            disabled={busy}
            onClick={act}
          >
            {label}
          </button>
        ))}
      </div>
      {card.globalChanged && card.source === "forked" && (
        <div className="mdl-muted mdl-note">
          The global card changed since this fork.
        </div>
      )}
    </>
  );
}
