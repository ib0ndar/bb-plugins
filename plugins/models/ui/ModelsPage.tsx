import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type {
  CatalogResult,
  EffectiveResult,
  OwnerOpInput,
  PromoteResult,
} from "../src/contract";
import type { rpcContract } from "../rpc-contract";
import { CardsTab, type Editing } from "./CardsTab";
import {
  CardForm,
  ConfirmDialog,
  Dialog,
  PackForm,
  TemplatePicker,
  type StoredCard,
  type StoredPack,
} from "./Editor";
import { ImportDialog, type Choice, type Preview } from "./ImportDialog";
import { PacksTab, ProvidersTab } from "./ProvidersTab";
import { attention, groups, readText, statusChips } from "./model";
import "./models-page.css";

type Tab = "providers" | "cards" | "packs";
type Load =
  | { state: "loading" }
  | { state: "error" }
  | { state: "ok"; data: EffectiveResult; catalog?: CatalogResult };
/** Every draft and confirmation keeps the revision it was opened on and submits that one, so a refresh while it is open
 * never rebases it: a catalog changed meanwhile is refused as `revision-conflict` and nothing is overwritten. */
type Ask = {
  title: string;
  body: string;
  confirm: string;
  op: OwnerOpInput;
  revision: number;
};
type Proposal = NonNullable<Extract<PromoteResult, { ok: true }>["proposal"]>;
interface Project {
  id: string;
  name: string;
}
const isNarrow = () =>
  typeof window !== "undefined" &&
  !!window.matchMedia?.("(max-width: 760px)").matches;

/** Settings → Plugins → Models: the page of screens.md (owner pick A + Needs attention, `qst_4ksk3ei3sj`). Read-only in
 * mirror mode; after cutover (S3) the owner edits here through RPC `edit`, guarded by the revision the page read. The
 * page is the owner's UI, so its own dialogs confirm; the CLI asks natively instead (design D2).
 * Opening and returning to the page read the cache only; Read fresh and Retry are the only fresh provider reads. */
export function ModelsPage() {
  const rpcClient = useRpc<typeof rpcContract>();
  const sdkClient = useSdk();
  // Hold the SDK handles in refs so a new handle identity never re-runs a read.
  const rpcRef = useRef(rpcClient);
  rpcRef.current = rpcClient;
  const sdkRef = useRef(sdkClient);
  sdkRef.current = sdkClient;
  const [scope, setScope] = useState("");
  const [tab, setTab] = useState<Tab>("cards");
  const [selected, setSelected] = useState("");
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [importing, setImporting] = useState<Preview | null>(null);
  const [importRefusal, setImportRefusal] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ bad: boolean; text: string } | null>(
    null,
  );
  const [ask, setAsk] = useState<Ask | null>(null);
  const [cardForm, setCardForm] = useState<{
    card: StoredCard;
    isNew: boolean;
    revision: number;
  } | null>(null);
  const [packForm, setPackForm] = useState<{
    pack?: StoredPack;
    revision: number;
  } | null>(null);
  /** The revision the template picker opened on, or null when it is closed. */
  const [templates, setTemplates] = useState<number | null>(null);
  const [templateConflict, setTemplateConflict] = useState<{
    id: string;
    cards: string[];
    revision: number;
  } | null>(null);
  const [promoting, setPromoting] = useState<
    (Proposal & { revision: number }) | null
  >(null);
  const [releasing, setReleasing] = useState(false);
  const [narrow] = useState(isNarrow);
  const seq = useRef(0);

  const read = useCallback(
    async (fresh: boolean) => {
      const mine = ++seq.current;
      setBusy(true);
      try {
        const data = await rpcRef.current.call("effective", {
          ...(scope ? { projectId: scope } : {}),
          ...(fresh ? { fresh: true } : {}),
        });
        // Mirror mode reads exactly what S2 read; the stored catalog is the editor's, read only after cutover.
        const catalog =
          data.mode === "authoritative"
            ? await rpcRef.current.call("catalog", null)
            : undefined;
        if (mine === seq.current)
          setLoad({ state: "ok", data, ...(catalog ? { catalog } : {}) });
      } catch {
        if (mine === seq.current) setLoad({ state: "error" });
      } finally {
        if (mine === seq.current) setBusy(false);
      }
    },
    [scope],
  );
  useEffect(() => {
    setLoad({ state: "loading" });
    void read(false);
  }, [read]);
  useEffect(() => {
    const onFocus = () => void read(false);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [read]);
  useEffect(() => {
    let live = true;
    Promise.resolve(sdkRef.current.projects.list())
      .then((rows) => {
        if (live)
          setProjects(
            (rows as { id: string; name?: string }[]).map((p) => ({
              id: p.id,
              name: p.name ?? p.id,
            })),
          );
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const openImport = useCallback(() => {
    setImporting({ state: "loading" });
    rpcRef.current.call("importPreview", null).then(
      (data) => setImporting({ state: "ok", data }),
      (e) =>
        setImporting({
          state: "error",
          message: e instanceof Error ? e.message : String(e),
        }),
    );
  }, []);

  /** The server's dry run for the owner's current choices: the import dialog never computes counts or problems. */
  const checkImport = useCallback(
    (choices: Record<string, Choice>) =>
      rpcRef.current.call("importPreview", { choices }),
    [],
  );

  const data = load.state === "ok" ? load.data : undefined;
  const catalog = load.state === "ok" ? load.catalog : undefined;

  /** One owner edit on `revision`: the one its draft or confirmation opened on, else the one the page shows. A refusal
   * is shown as the server words it, and nothing changes. */
  const send = useCallback(
    async (op: OwnerOpInput, revision?: number): Promise<boolean> => {
      if (!data) return false;
      const drafted = revision ?? data.revision;
      setBusy(true);
      try {
        const result = await rpcRef.current.call("edit", {
          revision: drafted,
          op,
        });
        if (!result.ok) {
          if (
            result.code === "template-conflict" &&
            op.kind === "applyTemplate"
          ) {
            setTemplates(null);
            setTemplateConflict({
              id: op.template,
              cards: (result.detail?.cards as string[] | undefined) ?? [],
              revision: drafted,
            });
            return false;
          }
          setNotice({ bad: true, text: result.reason });
          return false;
        }
        setNotice({ bad: false, text: `Saved. Revision ${result.revision}.` });
        return true;
      } catch (e) {
        setNotice({
          bad: true,
          text: e instanceof Error ? e.message : String(e),
        });
        return false;
      } finally {
        setBusy(false);
        void read(false);
      }
    },
    [data, read],
  );
  const editing: Editing | undefined =
    data?.mode === "authoritative" && catalog
      ? {
          scope,
          catalog,
          busy,
          run: (op, confirm) =>
            confirm
              ? setAsk({ ...confirm, op, revision: data.revision })
              : void send(op),
          editCard: (card, isNew) =>
            setCardForm({ card, isNew, revision: data.revision }),
          promote: (id) => {
            if (!scope) return;
            const revision = data.revision;
            rpcRef.current
              .call("promotePreview", { projectId: scope, id })
              .then(
                (r) =>
                  r.ok && r.proposal
                    ? setPromoting({ ...r.proposal, revision })
                    : setNotice({
                        bad: true,
                        text: r.ok ? "Nothing to promote." : r.reason,
                      }),
                (e) =>
                  setNotice({
                    bad: true,
                    text: e instanceof Error ? e.message : String(e),
                  }),
              );
          },
          templates: () => setTemplates(data.revision),
        }
      : undefined;
  const confirmImport = async (
    fingerprint: string,
    choices: Record<string, Choice>,
  ) => {
    setBusy(true);
    setImportRefusal(null);
    try {
      const r = await rpcRef.current.call("importConfirm", {
        fingerprint,
        ...(Object.keys(choices).length ? { choices } : {}),
      });
      if (!r.ok) return setImportRefusal(r.reason);
      setImporting(null);
      // Rows changed in both that the owner chose; rows kept from Models are counted in `keptModels`.
      const conflicts =
        importing?.state === "ok"
          ? (importing.data.reimport?.conflicts ?? [])
          : [];
      const chosen = conflicts.filter((c) => choices[c.key]).length;
      setNotice({
        bad: false,
        text: `Imported ${r.importedAt}. Source unchanged. ${r.keptModels} kept from Models, ${r.takenSource} taken from WProjects${chosen ? `, ${chosen} chosen by you` : ""}.`,
      });
    } catch (e) {
      setImportRefusal(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      void read(false);
    }
  };
  const release = async () => {
    setBusy(true);
    try {
      const r = await rpcRef.current.call("releaseAuthority", null);
      setReleasing(false);
      setNotice(
        r.ok
          ? {
              bad: false,
              text: "Models mirrors WProjects again. Its catalog is kept for a later import; WProjects adopts again only after it.",
            }
          : { bad: true, text: r.reason },
      );
    } finally {
      setBusy(false);
      void read(false);
    }
  };
  // Desktop opens with the first excluded card (else the first ready one) in the detail pane; mobile with none.
  const effectiveSelected =
    selected ||
    (data && !narrow
      ? (groups(data.cards).excluded[0]?.id ?? data.cards[0]?.id ?? "")
      : "");
  const names = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  const scopeName = scope ? (names[scope] ?? scope) : "Global";
  const items = data ? attention(data) : [];

  return (
    <section className="mdl-page" aria-label="Models">
      <div className="mdl-top-row">
        <label className="mdl-scope">
          <span className="mdl-muted">Scope</span>
          <select
            aria-label="Scope"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value);
              setSelected("");
            }}
          >
            <option value="">Global</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {data &&
          statusChips(data).map((c) => (
            <span key={c.text} className={`mdl-chip ${c.tone}`}>
              {c.tone !== "neutral" && <span className="mdl-dot" />}
              {c.text}
            </span>
          ))}
        <span className="mdl-sp" />
        {data?.mode === "authoritative" && (
          <button
            type="button"
            className="mdl-btn"
            onClick={() => setReleasing(true)}
          >
            Release authority…
          </button>
        )}
        <button
          type="button"
          className="mdl-btn"
          onClick={() => {
            setImportRefusal(null);
            openImport();
          }}
        >
          Import…
        </button>
      </div>

      {notice && (
        <div
          className={`mdl-notice${notice.bad ? " bad" : ""}`}
          role={notice.bad ? "alert" : "status"}
        >
          <span className="mdl-grow">{notice.text}</span>
          <button
            type="button"
            className="mdl-btn sm"
            onClick={() => setNotice(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {data?.mode === "mirror" && (
        <div className="mdl-banner" role="note">
          <span aria-hidden>ⓘ</span>
          <span>
            Read-only: showing WProjects profiles. Edit in{" "}
            <b>Project settings → Profiles</b>.
          </span>
        </div>
      )}

      {load.state === "loading" && (
        <p className="mdl-muted" role="status">
          Loading the model catalog…
        </p>
      )}
      {load.state === "error" && (
        <div role="alert" className="mdl-warnbox">
          Couldn't read the model catalog.{" "}
          <button
            type="button"
            className="mdl-btn sm"
            onClick={() => void read(false)}
          >
            Retry
          </button>
        </div>
      )}

      {data && items.length > 0 && (
        <div className="mdl-attn" role="region" aria-label="Needs attention">
          <div className="mdl-ah">
            <span className="mdl-dot warn" />
            <b>Needs attention</b>
            <span className="mdl-muted">{items.length}</span>
          </div>
          {items.map((it) => (
            <div key={it.key} className="mdl-it">
              <span
                className={`mdl-dot ${it.kind === "card" ? "warn" : "bad"}`}
              />
              <div className="mdl-tx">
                <b>{it.title}</b>
                {it.kind !== "source" && (
                  <>
                    {" "}
                    <code className="mdl-muted">{it.code}</code>
                  </>
                )}
                <div className="mdl-muted">{it.detail}</div>
              </div>
              {it.kind === "card" ? (
                <button
                  type="button"
                  className="mdl-btn sm"
                  onClick={() => {
                    setTab("cards");
                    setSelected(it.card);
                  }}
                >
                  Show card
                </button>
              ) : (
                <button
                  type="button"
                  className="mdl-btn sm"
                  disabled={busy}
                  title={
                    it.kind === "provider" ? "Starts ACP agents" : undefined
                  }
                  onClick={() => void read(it.kind === "provider")}
                >
                  Retry
                </button>
              )}
            </div>
          ))}
          <div className="mdl-af">
            <span
              className={`mdl-chip ${data.providerList.source === "fresh" ? "ok" : ""}`}
            >
              {readText(data.providerList)}
            </span>
            <span>
              {data.providerList.source === "fresh"
                ? "Every provider was just read."
                : "Provider list served from the cache."}
            </span>
            <span className="mdl-sp" />
            <button
              type="button"
              className="mdl-btn sm"
              disabled={busy}
              title="Starts ACP agents"
              onClick={() => void read(true)}
            >
              Read fresh
            </button>
          </div>
        </div>
      )}

      {data && (
        <>
          <div className="mdl-tabs" role="tablist">
            {(
              [
                ["providers", "Providers", data.providers.length],
                ["cards", "Cards", data.cards.length],
                ["packs", "Packs", catalog ? catalog.packs.length : 1],
              ] as const
            ).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={tab === key ? "on" : ""}
                onClick={() => setTab(key)}
              >
                {label}
                <b>{count}</b>
              </button>
            ))}
            <span className="mdl-sp" />
            <span className="mdl-chip mdl-wide" title="Provider list">
              {readText(data.providerList)}
            </span>
          </div>
          {tab === "cards" && (
            <CardsTab
              data={data}
              selected={effectiveSelected}
              onSelect={setSelected}
              narrow={narrow}
              {...(editing ? { editing } : {})}
            />
          )}
          {tab === "providers" && (
            <ProvidersTab
              data={data}
              busy={busy}
              onFresh={() => void read(true)}
            />
          )}
          {tab === "packs" && (
            <PacksTab
              data={data}
              projectCount={projects.length}
              names={names}
              {...(editing
                ? {
                    editing,
                    onEditPack: (pack?: StoredPack) =>
                      setPackForm({
                        ...(pack ? { pack } : {}),
                        revision: data.revision,
                      }),
                  }
                : {})}
            />
          )}
          <div className="mdl-foot">
            Hide models from pickers: Settings → Plugins → Model Filter · Scope:{" "}
            {scopeName}
          </div>
        </>
      )}

      {importing && (
        <ImportDialog
          preview={importing}
          names={names}
          busy={busy}
          refusal={importRefusal}
          onCancel={() => setImporting(null)}
          onRetry={openImport}
          onConfirm={(fp, choices) => void confirmImport(fp, choices)}
          check={checkImport}
        />
      )}
      {ask && (
        <ConfirmDialog
          label="Confirm change"
          title={ask.title}
          confirm={ask.confirm}
          busy={busy}
          onCancel={() => setAsk(null)}
          onConfirm={() => {
            const { op, revision } = ask;
            setAsk(null);
            void send(op, revision);
          }}
        >
          <p>{ask.body}</p>
        </ConfirmDialog>
      )}
      {cardForm && data && (
        <CardForm
          card={cardForm.card}
          idEditable={cardForm.isNew}
          title={
            cardForm.isNew
              ? scope
                ? "New local card"
                : "New card"
              : `Edit ${cardForm.card.id}`
          }
          providers={data.providers}
          busy={busy}
          onCancel={() => setCardForm(null)}
          onSave={(card) =>
            void send(
              {
                kind: "saveCard",
                ...(scope ? { projectId: scope } : {}),
                card,
              },
              cardForm.revision,
            ).then((ok) => ok && setCardForm(null))
          }
        />
      )}
      {packForm && catalog && (
        <PackForm
          {...(packForm.pack ? { pack: packForm.pack } : {})}
          cards={catalog.cards as StoredCard[]}
          busy={busy}
          onCancel={() => setPackForm(null)}
          onSave={(pack) =>
            void send({ kind: "savePack", pack }, packForm.revision).then(
              (ok) => ok && setPackForm(null),
            )
          }
        />
      )}
      {templates !== null && catalog && (
        <TemplatePicker
          templates={catalog.templates}
          busy={busy}
          onCancel={() => setTemplates(null)}
          onPick={(template) =>
            void send({ kind: "applyTemplate", template }, templates).then(
              (ok) => ok && setTemplates(null),
            )
          }
        />
      )}
      {templateConflict && (
        <Dialog
          label="Template conflict"
          title={`Template ${templateConflict.id} has cards the catalog already has`}
          sub={templateConflict.cards.join(", ")}
          onCancel={() => setTemplateConflict(null)}
          footer={
            <>
              <span className="mdl-grow mdl-muted">
                Merge keeps the existing cards; Replace overwrites them.
              </span>
              <button
                type="button"
                className="mdl-btn"
                onClick={() => setTemplateConflict(null)}
              >
                Cancel
              </button>
              {(["merge", "replace"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className="mdl-btn primary"
                  disabled={busy}
                  onClick={() => {
                    const { id: template, revision } = templateConflict;
                    setTemplateConflict(null);
                    void send(
                      { kind: "applyTemplate", template, mode },
                      revision,
                    );
                  }}
                >
                  {mode === "merge" ? "Merge" : "Replace"}
                </button>
              ))}
            </>
          }
        />
      )}
      {promoting && scope && (
        <ConfirmDialog
          label="Promote"
          title={`Promote ${promoting.id} to the global catalog?`}
          confirm="Promote"
          busy={busy || promoting.outcome === "conflict"}
          onCancel={() => setPromoting(null)}
          onConfirm={() => {
            const { id, globalHash, forkHash, revision } = promoting;
            setPromoting(null);
            void send(
              {
                kind: "promote",
                projectId: scope,
                id,
                globalHash,
                forkHash,
              },
              revision,
            );
          }}
        >
          {promoting.outcome === "conflict" ? (
            <p className="mdl-bad-text">
              The global card changed since this fork. Acknowledge or revert
              first.
            </p>
          ) : (
            <p>
              Every project that follows the global card gets this fork's
              version. Changed fields:
            </p>
          )}
          <table className="mdl-table" aria-label="Promote diff">
            <thead>
              <tr>
                <th>Field</th>
                <th>Global</th>
                <th>This project</th>
              </tr>
            </thead>
            <tbody>
              {promoting.diff.map((k) => (
                <tr key={k}>
                  <td className="mdl-mono">{k}</td>
                  <td className="mdl-mono">
                    {JSON.stringify(promoting.global[k] ?? null)}
                  </td>
                  <td className="mdl-mono">
                    {JSON.stringify(promoting.fork[k] ?? null)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ConfirmDialog>
      )}
      {releasing && (
        <ConfirmDialog
          label="Release authority"
          title="Release Models authority?"
          confirm="Release authority"
          busy={busy}
          onCancel={() => setReleasing(false)}
          onConfirm={() => void release()}
        >
          <p>
            Models goes back to mirroring the WProjects files. Its catalog is
            kept; a later import compares the two. WProjects adopts again only
            after that new import.
          </p>
          {catalog?.adoptedInLoad && (
            <p className="mdl-warn-text">
              WProjects adopted Models in this load: its managed spawns refuse
              until you import again and WProjects adopts.
            </p>
          )}
        </ConfirmDialog>
      )}
    </section>
  );
}
