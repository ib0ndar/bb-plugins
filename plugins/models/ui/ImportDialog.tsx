import { useEffect, useState } from "react";
import type { ImportPreviewResult } from "../src/contract";

export type Preview =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ok"; data: ImportPreviewResult };
export type Choice = "models" | "source";
type Conflict = NonNullable<
  ImportPreviewResult["reimport"]
>["conflicts"][number];
type Problem = NonNullable<ImportPreviewResult["reimport"]>["problems"][number];

const brief = (v: unknown): string => {
  if (v === undefined || v === null) return "None";
  const text = typeof v === "string" ? v : JSON.stringify(v);
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
};
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One side of a row changed in both: for two objects (a card) only the fields that differ, else the whole value. */
export function sideText(mine: unknown, other: unknown): string {
  if (!isRecord(mine) || !isRecord(other)) return brief(mine);
  const keys = [...new Set([...Object.keys(mine), ...Object.keys(other)])];
  const diff = keys.filter(
    (k) => JSON.stringify(mine[k]) !== JSON.stringify(other[k]),
  );
  return diff.map((k) => `${k}: ${brief(mine[k])}`).join("; ") || "Same";
}

/** Why Confirm import is disabled, or null when it may be pressed (screens.md § Import). `data` is the server's check
 * of the current `choices`; `status` says whether that check is still running, failed, or saw other files. */
export function confirmBlock(
  data: ImportPreviewResult,
  choices: Record<string, Choice>,
  status: { pending?: boolean; error?: string; stale?: boolean } = {},
): string | null {
  if (data.scopes.some((s) => s.sourceError))
    return "A WProjects file can't be read. Fix it, then import.";
  if (data.blocked) return data.blocked.reason;
  if (status.stale)
    return "The WProjects files changed while this was open. Cancel and import again.";
  if (status.error) return `Couldn't check the choices: ${status.error}`;
  if (status.pending) return "Checking the choices…";
  const open = (data.reimport?.conflicts ?? []).filter((c) => !choices[c.key]);
  if (open.length)
    return `Choose Keep Models or Take WProjects for ${open.length} ${open.length === 1 ? "row" : "rows"}.`;
  const broken = data.reimport?.problems ?? [];
  if (broken.length)
    return `Resolve ${broken.length} ${broken.length === 1 ? "reference" : "references"} the import would break.`;
  return null;
}

/** The import dry run and its confirmation (screens.md § Import). The dry run writes nothing; Confirm import copies the
 * WProjects files into Models (bound to this dry run's fingerprint). Models keeps mirroring until WProjects adopts it. */
export function ImportDialog({
  preview,
  names,
  busy,
  refusal,
  onCancel,
  onRetry,
  onConfirm,
  check,
}: {
  preview: Preview;
  names: Record<string, string>;
  busy?: boolean;
  refusal?: string | null;
  onCancel: () => void;
  onRetry: () => void;
  onConfirm: (fingerprint: string, choices: Record<string, Choice>) => void;
  /** The server's dry run for `choices` (`importPreview {choices}`): its counts and problems are the ones confirm
   * checks, so the dialog never computes them itself. */
  check: (choices: Record<string, Choice>) => Promise<ImportPreviewResult>;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  // The opening dry run is the check of no choices; every other choice set is checked by the server again.
  const opened = preview.state === "ok" ? preview.data : undefined;
  const [checked, setChecked] = useState<{
    for: Record<string, Choice>;
    data?: ImportPreviewResult;
    error?: string;
  } | null>(null);
  const chosen = Object.keys(choices).length > 0;
  useEffect(() => {
    if (!opened?.reimport || !chosen) return;
    let live = true;
    check(choices).then(
      (data) => live && setChecked({ for: choices, data }),
      (e) =>
        live &&
        setChecked({
          for: choices,
          error: e instanceof Error ? e.message : String(e),
        }),
    );
    return () => {
      live = false;
    };
  }, [opened, choices, chosen, check]);
  const current = !chosen || checked?.for === choices;
  const data = chosen ? (checked?.data ?? opened) : opened;
  const scopes = data?.scopes ?? [];
  const forked = scopes.reduce((n, s) => n + s.forked.length, 0);
  const synced = scopes.reduce((n, s) => n + s.synced.length, 0);
  const reimport = data?.reimport;
  const block = data
    ? confirmBlock(data, choices, {
        pending: !current,
        error: current && chosen ? checked?.error : undefined,
        stale: data.fingerprint !== opened?.fingerprint,
      })
    : "Reading the WProjects files…";
  const scopeName = (scope: string) =>
    scope === "global" ? "Global" : (names[scope] ?? scope);
  return (
    <div className="mdl-scrim">
      <div
        className="mdl-dialog"
        role="dialog"
        aria-label="Import preview"
        aria-modal="true"
      >
        <header>
          <div className="mdl-title">Import WProjects profiles into Models</div>
          <div className="mdl-muted">
            Dry run. Nothing is written and the WProjects files stay unchanged.
          </div>
          {data?.imported && (
            <div
              className={data.imported.sourceUnchanged ? "" : "mdl-warn-text"}
            >
              {data.imported.sourceUnchanged
                ? `Imported ${data.imported.at}. Source unchanged.`
                : `Imported ${data.imported.at}. The WProjects files changed since.`}
            </div>
          )}
          {data?.imported?.released && (
            <div className="mdl-muted">
              Authority was released after this import: WProjects adopts again
              only after a new import.
            </div>
          )}
        </header>
        <div className="mdl-body mdl-scroll">
          {preview.state === "loading" && (
            <p className="mdl-muted" role="status">
              Reading the WProjects files…
            </p>
          )}
          {preview.state === "error" && (
            <p role="alert">
              Couldn't read the import preview.{" "}
              <button type="button" className="mdl-btn sm" onClick={onRetry}>
                Retry
              </button>
            </p>
          )}
          {data?.blocked && (
            <p role="alert" className="mdl-bad-text">
              {data.blocked.reason}
            </p>
          )}
          {data && (
            <div className="mdl-hscroll">
              <table className="mdl-table" aria-label="Import preview">
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Pack</th>
                    <th className="n">Synced</th>
                    <th className="n">Forked</th>
                    <th className="n">Local</th>
                    <th className="n">Hidden</th>
                    <th>Default</th>
                  </tr>
                </thead>
                <tbody>
                  {scopes.map((s) => (
                    <tr key={s.scope}>
                      <td>
                        {scopeName(s.scope)}
                        {s.sourceError && (
                          <span className="mdl-bad-text">
                            {" "}
                            · source unreadable
                          </span>
                        )}
                      </td>
                      <td className="mdl-mono">{s.pack}</td>
                      <td className="n">{s.synced.length}</td>
                      <td
                        className={`n${s.forked.length ? " mdl-warn-text" : ""}`}
                      >
                        {s.forked.length}
                      </td>
                      <td className="n">{s.local.length}</td>
                      <td className="n">
                        {s.hidden.length}
                        {s.hiddenForks?.length ? (
                          <span
                            className="mdl-muted"
                            title="Hidden forks: the import carries their body and keeps them hidden"
                          >
                            {" "}
                            ({s.hiddenForks.join(", ")} forked)
                          </span>
                        ) : null}
                      </td>
                      <td className="mdl-mono">{s.default ?? "None"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {reimport && (
            <section aria-label="Re-import" className="mdl-top">
              <p>
                {`${reimport.keptModels} kept from Models · ${reimport.takenSource} taken from WProjects · ${reimport.conflicts.length} changed in both`}
              </p>
              {reimport.conflicts.length > 0 && (
                <div className="mdl-hscroll">
                  <table
                    className="mdl-table mdl-conflicts"
                    aria-label="Changed in both"
                  >
                    <thead>
                      <tr>
                        <th>Row</th>
                        <th>Models</th>
                        <th>WProjects</th>
                        <th>Choice</th>
                      </tr>
                    </thead>
                    <tbody>
                      {reimport.conflicts.map((c) => (
                        <ConflictRow
                          key={c.key}
                          conflict={c}
                          scope={scopeName(c.scope)}
                          choice={choices[c.key]}
                          onChoose={(v) =>
                            setChoices({ ...choices, [c.key]: v })
                          }
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {(reimport.problems.length > 0 ||
                reimport.keptSource.length > 0) && (
                <ProblemList
                  problems={reimport.problems}
                  kept={reimport.keptSource}
                  conflicts={new Set(reimport.conflicts.map((c) => c.key))}
                  onToggle={(key, keep) => {
                    const next = { ...choices };
                    if (keep) next[key] = "models";
                    else delete next[key];
                    setChoices(next);
                  }}
                />
              )}
            </section>
          )}
          {refusal && (
            <p role="alert" className="mdl-bad-text mdl-top">
              {refusal}
            </p>
          )}
        </div>
        <footer>
          <span className="mdl-muted mdl-grow">
            {data
              ? `${scopes.length} scopes · ${synced} synced, ${forked} forked · Models keeps mirroring WProjects until WProjects adopts the import`
              : ""}
          </span>
          {block && (
            <span className="mdl-muted" id="mdl-confirm-reason">
              {block}
            </span>
          )}
          <button type="button" className="mdl-btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="mdl-btn primary"
            disabled={!!block || busy}
            aria-describedby={block ? "mdl-confirm-reason" : undefined}
            onClick={() => opened && onConfirm(opened.fingerprint, choices)}
          >
            Confirm import
          </button>
        </footer>
      </div>
    </div>
  );
}

function ConflictRow({
  conflict: c,
  scope,
  choice,
  onChoose,
}: {
  conflict: Conflict;
  scope: string;
  choice?: Choice;
  onChoose: (choice: Choice) => void;
}) {
  return (
    <tr className="mdl-conflict" data-key={c.key}>
      <td>
        {scope} · {c.kind}
        {c.id ? <span className="mdl-mono"> {c.id}</span> : null}
      </td>
      <td className="mdl-mono mdl-wrap" data-label="Models">
        {sideText(c.models, c.source)}
      </td>
      <td className="mdl-mono mdl-wrap" data-label="WProjects">
        {sideText(c.source, c.models)}
      </td>
      <td>
        <span
          className="mdl-inline"
          role="radiogroup"
          aria-label={`Choice for ${c.key}`}
        >
          {(
            [
              ["models", "Keep Models"],
              ["source", "Take WProjects"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={choice === v}
              className={`mdl-btn sm${choice === v ? " primary" : ""}`}
              onClick={() => onChoose(v)}
            >
              {label}
            </button>
          ))}
        </span>
      </td>
    </tr>
  );
}

/** What the merge for the current choices would break (design D4), as the server words it: each problem names its
 * rows, and Keep Models on enough of them resolves it (the server's next check drops it). The rows already kept from
 * Models stay listed, checked, so a choice can be undone. A row changed in both is chosen in its conflict row above. */
function ProblemList({
  problems,
  kept,
  conflicts,
  onToggle,
}: {
  problems: Problem[];
  kept: string[];
  conflicts: Set<string>;
  onToggle: (key: string, keep: boolean) => void;
}) {
  const box = (key: string, keep: boolean) => (
    <label key={key} className="mdl-mono">
      <input
        type="checkbox"
        checked={keep}
        aria-label={`Keep Models for ${key}`}
        onChange={(e) => onToggle(key, e.target.checked)}
      />{" "}
      Keep Models: {key}
    </label>
  );
  return (
    <div role="region" aria-label="Would break" className="mdl-warnbox mdl-top">
      <b>
        {problems.length
          ? "The import would break these references"
          : "Every reference holds with these choices"}
      </b>
      <ul className="mdl-problems">
        {problems.map((p) => (
          <li key={p.ref} data-ref={p.ref}>
            <span className="mdl-dot bad" /> {p.message}
            {p.need > 1 && (
              <span className="mdl-muted"> Keep at least {p.need}.</span>
            )}
            {p.keys.length > 0 && (
              <span className="mdl-inline mdl-wrap">
                {p.keys.map((key) =>
                  conflicts.has(key) ? (
                    <span key={key} className="mdl-muted mdl-mono">
                      {key} (choose above)
                    </span>
                  ) : (
                    box(key, false)
                  ),
                )}
              </span>
            )}
          </li>
        ))}
        {kept.length > 0 && (
          <li>
            <span className="mdl-dot ok" />{" "}
            <span className="mdl-muted">Kept as Models has them:</span>{" "}
            <span className="mdl-inline mdl-wrap">
              {kept.map((key) => box(key, true))}
            </span>
          </li>
        )}
      </ul>
    </div>
  );
}
