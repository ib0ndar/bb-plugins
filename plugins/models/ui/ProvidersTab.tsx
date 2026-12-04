import { useState } from "react";
import type { EffectiveResult } from "../src/contract";
import type { Editing } from "./CardsTab";
import type { StoredPack } from "./Editor";
import {
  modelEffortText,
  permissionLine,
  providerState,
  readText,
  safeMessage,
} from "./model";

/** One row per provider bb lists, with Read fresh (the only fresh provider read besides Retry; design D2). */
export function ProvidersTab({
  data,
  busy,
  onFresh,
}: {
  data: EffectiveResult;
  busy: boolean;
  onFresh: () => void;
}) {
  const [open, setOpen] = useState<string>("");
  const fresh = data.providerList.source === "fresh";
  return (
    <div>
      <div className="mdl-tools">
        <span className="mdl-muted">
          Provider list:{" "}
          {fresh ? "just read from every provider." : "served from the cache."}{" "}
          <b>Read fresh</b> starts ACP agents.
        </span>
        <span className="mdl-sp" />
        <button
          type="button"
          className="mdl-btn sm"
          disabled={busy}
          onClick={onFresh}
        >
          Read fresh
        </button>
      </div>
      {data.providers.length === 0 && (
        <p className="mdl-muted" role="status">
          No providers read yet. {readText(data.providerList)}.
        </p>
      )}
      {data.providers.map((p) => {
        const bad = p.state !== "ready";
        const expanded = open === p.id;
        return (
          <div key={p.id} className={`mdl-prow${bad ? " bad" : ""}`}>
            <div className="mdl-hd">
              <div className="mdl-nm">
                <span className={`mdl-dot ${bad ? "bad" : "ok"}`} />
                &nbsp;<b>{p.displayName}</b>{" "}
                <span className="mdl-mono mdl-muted">{p.id}</span>
              </div>
              <div className={`mdl-st${bad ? " mdl-bad-text" : ""}`}>
                {providerState(p)}
                {p.state === "models-failed" && p.loadError && (
                  <span className="mdl-muted">
                    {" "}
                    · {safeMessage(p.loadError.message)}
                  </span>
                )}
              </div>
              <div className="mdl-meta">
                <span className="mdl-chip">
                  {p.modelCatalogScope === "host"
                    ? "Host catalog"
                    : "Per project"}
                </span>
                <span className="mdl-chip">{permissionLine(p)}</span>
                {p.serviceTiers.length > 0 && (
                  <span className="mdl-chip">
                    tiers: {p.serviceTiers.map((t) => t.label).join(", ")}
                  </span>
                )}
              </div>
              {p.state === "models-failed" ? (
                <button
                  type="button"
                  className="mdl-btn sm"
                  disabled={busy}
                  onClick={onFresh}
                >
                  Retry
                </button>
              ) : p.models.length > 0 ? (
                <button
                  type="button"
                  className="mdl-link"
                  aria-expanded={expanded}
                  aria-label={`Models of ${p.displayName}`}
                  onClick={() => setOpen(expanded ? "" : p.id)}
                >
                  {expanded ? "▾" : "▸"}
                </button>
              ) : null}
            </div>
            {expanded && (
              <div className="mdl-ex mdl-scroll">
                <table className="mdl-table">
                  <tbody>
                    {p.models.map((m) => (
                      <tr key={m.model}>
                        <td className="mdl-mono">{m.model}</td>
                        <td>{m.label}</td>
                        <td
                          className={
                            m.reasoningDiscovery === "unknown"
                              ? "mdl-muted"
                              : ""
                          }
                        >
                          {modelEffortText(m)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Mirror mode has one pack, `all` (screens.md § Tab: Packs; decision 3: packs appear in the detail pane, not a column). */
export function PacksTab({
  data,
  projectCount,
  editing,
  names = {},
  onEditPack,
}: {
  data: EffectiveResult;
  projectCount: number;
  editing?: Editing;
  names?: Record<string, string>;
  onEditPack?: (pack?: StoredPack) => void;
}) {
  if (editing && onEditPack)
    return (
      <EditablePacks editing={editing} names={names} onEditPack={onEditPack} />
    );
  return (
    <div>
      <div className="mdl-scroll">
        <table className="mdl-table" aria-label="Packs">
          <thead>
            <tr>
              <th>Pack</th>
              <th className="n">Cards</th>
              <th>Default card</th>
              <th>Used by</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <b>{data.pack}</b>{" "}
                <span className="mdl-chip">effective set</span>
              </td>
              <td className="n">{data.cards.length}</td>
              <td className="mdl-mono">{data.default ?? "None"}</td>
              <td>
                Global{projectCount ? ` and ${projectCount} projects` : ""}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="mdl-muted">
        Mirror mode has one pack, <code>{data.pack}</code>: the effective set
        WProjects resolves. More packs arrive with editing.
      </p>
    </div>
  );
}

/** After cutover (screens.md § Tab: Packs): every pack with its cards, default and users; the scope's pack selector. */
function EditablePacks({
  editing,
  names,
  onEditPack,
}: {
  editing: Editing;
  names: Record<string, string>;
  onEditPack: (pack?: StoredPack) => void;
}) {
  const { catalog, scope, run, busy } = editing;
  const users = (id: string) =>
    Object.entries(catalog.projects)
      .filter(([, p]) => (p as { pack?: string }).pack === id)
      .map(([pid]) => names[pid] ?? pid);
  const inherit = Object.values(catalog.projects).filter(
    (p) => !(p as { pack?: string }).pack,
  ).length;
  const DEFAULT_PACK = "Default pack (every project without its own pack)";
  const current = scope
    ? ((catalog.projects[scope] as { pack?: string } | undefined)?.pack ??
      catalog.defaultPack ??
      "")
    : (catalog.defaultPack ?? "");
  return (
    <div>
      {catalog.packs.length > 0 && (
        <label className="mdl-scope">
          <span className="mdl-muted">
            {scope ? "This project uses:" : `${DEFAULT_PACK}:`}
          </span>
          <select
            aria-label={scope ? "This project uses" : DEFAULT_PACK}
            value={current}
            disabled={busy}
            onChange={(e) => {
              const pack = e.target.value;
              if (scope)
                return run({ kind: "selectPack", projectId: scope, pack });
              const name =
                catalog.packs.find((p) => p.id === pack)?.name ?? pack;
              run(
                { kind: "selectPack", pack },
                {
                  title: `Make ${name} the default pack?`,
                  body: `Every project without its own pack reads the default pack: ${inherit} ${inherit === 1 ? "project" : "projects"} with rows here, every project Models has no rows for, and new projects. Projects with their own pack keep it.`,
                  confirm: "Use as default",
                },
              );
            }}
          >
            {catalog.packs.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="mdl-scroll mdl-top">
        <table className="mdl-table" aria-label="Packs">
          <thead>
            <tr>
              <th>Pack</th>
              <th className="n">Cards</th>
              <th>Default card</th>
              <th>Used by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {catalog.packs.map((p) => {
              const used = users(p.id);
              return (
                <tr key={p.id}>
                  <td>
                    <b>{p.name}</b>{" "}
                    <span className="mdl-mono mdl-muted">{p.id}</span>
                    {p.id === catalog.defaultPack && (
                      <span className="mdl-chip">default pack</span>
                    )}
                    {p.description && (
                      <div className="mdl-muted">{p.description}</div>
                    )}
                  </td>
                  <td className="n">{p.cards.length}</td>
                  <td className="mdl-mono">{p.default}</td>
                  <td>
                    {used.length ? (
                      used.join(", ")
                    ) : (
                      <span className="mdl-muted">None</span>
                    )}
                  </td>
                  <td>
                    <span className="mdl-inline">
                      <button
                        type="button"
                        className="mdl-btn sm"
                        disabled={busy}
                        onClick={() => onEditPack(p)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="mdl-btn sm"
                        disabled={busy}
                        onClick={() =>
                          run(
                            { kind: "removePack", id: p.id },
                            {
                              title: `Remove pack ${p.id}?`,
                              body: "Its cards stay in the catalog.",
                              confirm: "Remove pack",
                            },
                          )
                        }
                      >
                        Remove
                      </button>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {catalog.packs.length === 0 && <p className="mdl-muted">No packs yet.</p>}
      <div className="mdl-actions">
        <button
          type="button"
          className="mdl-btn sm"
          disabled={busy || catalog.cards.length === 0}
          onClick={() => onEditPack()}
        >
          New pack
        </button>
      </div>
    </div>
  );
}
