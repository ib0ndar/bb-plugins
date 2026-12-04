// The owner editor of the Models page (S3, authoritative mode): the card form, the pack form, the template picker and
// a confirmation dialog. Every save goes through the page's `run`, which sends one owner op to RPC `edit`; the server
// validates and answers a refusal the page shows. The page is the owner's UI, so its own dialog is the confirmation.
import { useEffect, useState, type ReactNode } from "react";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import type { CatalogResult, EffectiveResult } from "../src/contract";

type Provider = EffectiveResult["providers"][number];
export type StoredCard = Record<string, unknown> & { id: string };
export type StoredPack = CatalogResult["packs"][number];

function useEscape(onCancel: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
}

export function Dialog({
  label,
  title,
  sub,
  children,
  footer,
  onCancel,
}: {
  label: string;
  title: string;
  sub?: ReactNode;
  children?: ReactNode;
  footer: ReactNode;
  onCancel: () => void;
}) {
  useEscape(onCancel);
  return (
    <div className="mdl-scrim">
      <div
        className="mdl-dialog"
        role="dialog"
        aria-label={label}
        aria-modal="true"
      >
        <header>
          <div className="mdl-title">{title}</div>
          {sub && <div className="mdl-muted">{sub}</div>}
        </header>
        {children && <div className="mdl-body mdl-scroll">{children}</div>}
        <footer>{footer}</footer>
      </div>
    </div>
  );
}

/** A yes/no confirmation (release of authority, promote, remove, reset). */
export function ConfirmDialog({
  label,
  title,
  children,
  confirm,
  busy,
  onConfirm,
  onCancel,
}: {
  label: string;
  title: string;
  children?: ReactNode;
  confirm: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog
      label={label}
      title={title}
      onCancel={onCancel}
      footer={
        <>
          <span className="mdl-grow" />
          <button type="button" className="mdl-btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="mdl-btn primary"
            disabled={busy}
            onClick={onConfirm}
          >
            {confirm}
          </button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

const PERMISSIONS = ["accept-edits", "auto", "full"] as const;
const text = (v: unknown) => (typeof v === "string" ? v : "");

/** The whole-card form. `card` is the stored card (or a draft for New card); `idEditable` only for a new card. */
export function CardForm({
  card,
  idEditable,
  title,
  providers,
  busy,
  onSave,
  onCancel,
}: {
  card: StoredCard;
  idEditable: boolean;
  title: string;
  providers: Provider[];
  busy?: boolean;
  onSave: (card: StoredCard) => void;
  onCancel: () => void;
}) {
  const effort = card.effort as
    { min: string; default: string; max: string } | undefined;
  const [f, setF] = useState({
    id: card.id,
    name: text(card.name),
    recommendedUse: text(card.recommendedUse),
    providerId: text(card.providerId),
    model: text(card.model),
    effortOn: !!effort,
    min: effort?.min ?? "low",
    def: effort?.default ?? "medium",
    max: effort?.max ?? "high",
    permissionMode: text(card.permissionMode) || "auto",
    serviceTier: text(card.serviceTier),
    fallback: ((card.fallback as string[] | undefined) ?? []).join(", "),
    enabled: card.enabled !== false,
    autoFallback: card.autoFallback === true,
    explicitOnly: card.explicitOnly === true,
    maxConcurrent:
      card.maxConcurrent === undefined ? "" : String(card.maxConcurrent),
  });
  const set = (patch: Partial<typeof f>) => setF({ ...f, ...patch });
  const provider = providers.find((p) => p.id === f.providerId);
  const efforts = provider?.models.find((m) => m.model === f.model)?.efforts;
  const save = () =>
    onSave({
      id: f.id.trim(),
      name: f.name.trim(),
      recommendedUse: f.recommendedUse,
      providerId: f.providerId.trim(),
      model: f.model.trim(),
      ...(f.effortOn
        ? { effort: { min: f.min, default: f.def, max: f.max } }
        : {}),
      permissionMode: f.permissionMode,
      ...(f.serviceTier.trim() ? { serviceTier: f.serviceTier.trim() } : {}),
      enabled: f.enabled,
      fallback: f.fallback
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      autoFallback: f.autoFallback,
      explicitOnly: f.explicitOnly,
      ...(f.maxConcurrent.trim()
        ? { maxConcurrent: Number(f.maxConcurrent) }
        : {}),
    });
  const field = (label: string, control: ReactNode) => (
    <label className="mdl-field">
      <span className="mdl-muted">{label}</span>
      {control}
    </label>
  );
  return (
    <Dialog
      label="Card editor"
      title={title}
      sub="Models checks the card when you save; the provider's models decide its status."
      onCancel={onCancel}
      footer={
        <>
          <span className="mdl-grow" />
          <button type="button" className="mdl-btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="mdl-btn primary"
            disabled={busy || !f.id.trim()}
            onClick={save}
          >
            Save card
          </button>
        </>
      }
    >
      <div className="mdl-form">
        {field(
          "Id",
          <input
            aria-label="Id"
            value={f.id}
            disabled={!idEditable}
            onChange={(e) => set({ id: e.target.value })}
          />,
        )}
        {field(
          "Name",
          <input
            aria-label="Name"
            value={f.name}
            onChange={(e) => set({ name: e.target.value })}
          />,
        )}
        {field(
          "Provider",
          <select
            aria-label="Provider"
            value={f.providerId}
            onChange={(e) => set({ providerId: e.target.value })}
          >
            {!providers.some((p) => p.id === f.providerId) && (
              <option value={f.providerId}>{f.providerId || "Choose…"}</option>
            )}
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.displayName}
              </option>
            ))}
          </select>,
        )}
        {field(
          "Model",
          <>
            <input
              aria-label="Model"
              list="mdl-models"
              value={f.model}
              onChange={(e) => set({ model: e.target.value })}
            />
            <datalist id="mdl-models">
              {provider?.models.map((m) => (
                <option key={m.model} value={m.model}>
                  {m.label}
                </option>
              ))}
            </datalist>
          </>,
        )}
        {field(
          f.effortOn ? "Effort (min · default · max)" : "Effort",
          <span className="mdl-inline mdl-nowrap">
            <label>
              <input
                type="checkbox"
                aria-label="Set effort"
                checked={f.effortOn}
                onChange={(e) => set({ effortOn: e.target.checked })}
              />{" "}
              {f.effortOn ? "" : "Provider default"}
            </label>
            {f.effortOn &&
              (["min", "def", "max"] as const).map((k) => (
                <input
                  key={k}
                  aria-label={`Effort ${k === "def" ? "default" : k}`}
                  className="mdl-short"
                  list="mdl-efforts"
                  value={f[k]}
                  onChange={(e) => set({ [k]: e.target.value })}
                />
              ))}
            <datalist id="mdl-efforts">
              {(efforts ?? []).map((e) => (
                <option key={e} value={e} />
              ))}
            </datalist>
          </span>,
        )}
        {field(
          "Permissions",
          <select
            aria-label="Permissions"
            value={f.permissionMode}
            onChange={(e) => set({ permissionMode: e.target.value })}
          >
            {PERMISSIONS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>,
        )}
        {field(
          "Service tier",
          <input
            aria-label="Service tier"
            value={f.serviceTier}
            placeholder="None"
            onChange={(e) => set({ serviceTier: e.target.value })}
          />,
        )}
        {field(
          "Fallback",
          <input
            aria-label="Fallback"
            value={f.fallback}
            placeholder="card ids, comma-separated"
            onChange={(e) => set({ fallback: e.target.value })}
          />,
        )}
        {field(
          "Max concurrent",
          <input
            aria-label="Max concurrent"
            className="mdl-short"
            inputMode="numeric"
            value={f.maxConcurrent}
            placeholder="Not set"
            onChange={(e) => set({ maxConcurrent: e.target.value })}
          />,
        )}
        <div className="mdl-inline">
          {(
            [
              ["enabled", "Enabled"],
              ["autoFallback", "Auto-fallback"],
              ["explicitOnly", "Explicit only"],
            ] as const
          ).map(([k, label]) => (
            <label key={k}>
              <input
                type="checkbox"
                checked={f[k]}
                onChange={(e) => set({ [k]: e.target.checked })}
              />{" "}
              {label}
            </label>
          ))}
        </div>
        {field(
          "Recommended use",
          <textarea
            aria-label="Recommended use"
            rows={3}
            value={f.recommendedUse}
            onChange={(e) => set({ recommendedUse: e.target.value })}
          />,
        )}
      </div>
    </Dialog>
  );
}

/** The pack form: name, description, member cards and the default (one of them). */
export function PackForm({
  pack,
  cards,
  busy,
  onSave,
  onCancel,
}: {
  pack?: StoredPack;
  cards: StoredCard[];
  busy?: boolean;
  onSave: (pack: StoredPack) => void;
  onCancel: () => void;
}) {
  const [f, setF] = useState<StoredPack>(
    pack ?? { id: "", name: "", description: "", cards: [], default: "" },
  );
  const toggle = (id: string, on: boolean) =>
    setF({
      ...f,
      cards: on ? [...f.cards, id] : f.cards.filter((c) => c !== id),
    });
  return (
    <Dialog
      label="Pack editor"
      title={pack ? `Edit pack ${pack.id}` : "New pack"}
      onCancel={onCancel}
      footer={
        <>
          <span className="mdl-grow" />
          <button type="button" className="mdl-btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="mdl-btn primary"
            disabled={busy || !f.id.trim()}
            onClick={() =>
              onSave({
                ...f,
                id: f.id.trim(),
                name: f.name.trim() || f.id.trim(),
              })
            }
          >
            Save pack
          </button>
        </>
      }
    >
      <div className="mdl-form">
        <label className="mdl-field">
          <span className="mdl-muted">Id</span>
          <input
            aria-label="Pack id"
            value={f.id}
            disabled={!!pack}
            onChange={(e) => setF({ ...f, id: e.target.value })}
          />
        </label>
        <label className="mdl-field">
          <span className="mdl-muted">Name</span>
          <input
            aria-label="Pack name"
            value={f.name}
            onChange={(e) => setF({ ...f, name: e.target.value })}
          />
        </label>
        <label className="mdl-field">
          <span className="mdl-muted">Description</span>
          <input
            aria-label="Pack description"
            value={f.description}
            onChange={(e) => setF({ ...f, description: e.target.value })}
          />
        </label>
        <label className="mdl-field">
          <span className="mdl-muted">Default card</span>
          <select
            aria-label="Pack default"
            value={f.default}
            onChange={(e) => setF({ ...f, default: e.target.value })}
          >
            <option value="">Choose…</option>
            {f.cards.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <fieldset className="mdl-checks">
          <legend className="mdl-muted">Cards</legend>
          {cards.map((c) => (
            <label key={c.id}>
              <input
                type="checkbox"
                checked={f.cards.includes(c.id)}
                onChange={(e) => toggle(c.id, e.target.checked)}
              />{" "}
              <span className="mdl-mono">{c.id}</span>
            </label>
          ))}
        </fieldset>
      </div>
    </Dialog>
  );
}

/** Start from a template… (screens.md § Empty catalog): the four former WProjects presets. */
export function TemplatePicker({
  templates,
  busy,
  onPick,
  onCancel,
}: {
  templates: CatalogResult["templates"];
  busy?: boolean;
  onPick: (id: string) => void;
  onCancel: () => void;
}) {
  return (
    <Dialog
      label="Templates"
      title="Start from a template"
      sub="Creates the template's cards and pack; its catch-all card becomes the default."
      onCancel={onCancel}
      footer={
        <>
          <span className="mdl-grow" />
          <button type="button" className="mdl-btn" onClick={onCancel}>
            Cancel
          </button>
        </>
      }
    >
      <table className="mdl-table" aria-label="Templates">
        <tbody>
          {templates.map((t) => (
            <tr key={t.id}>
              <td>
                <b>{t.id}</b>
              </td>
              <td className="mdl-mono mdl-muted">{t.cards.join(", ")}</td>
              <td className="mdl-mono">default {t.default}</td>
              <td>
                <button
                  type="button"
                  className="mdl-btn sm"
                  disabled={busy}
                  onClick={() => onPick(t.id)}
                >
                  Apply {t.id}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}

/** The native confirmation a `bb models` CLI command raises in its thread (renderer `confirm-change`, server.ts). It
 * shows what the command will write and answers with the request's nonce; the server refuses any other answer. Only
 * the owner answers it: an agent never confirms its own change. */
export function ConfirmChange({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const payload = (interaction.payload ?? {}) as Record<string, unknown>;
  const [busy, setBusy] = useState(false);
  const { nonce, op, global, fork, diff, conflicts, ...facts } = payload;
  const answer = async (yes: boolean) => {
    setBusy(true);
    try {
      if (yes)
        await submit({
          confirmed: true,
          interactionId: interaction.id,
          nonce: nonce as string,
        });
      else await cancel();
    } finally {
      setBusy(false);
    }
  };
  const details = { op, diff, global, fork, conflicts };
  const shown = Object.entries(details).filter(([, v]) => v !== undefined);
  return (
    <div
      className="mdl-page mdl-confirm"
      role="group"
      aria-label={interaction.title}
    >
      <div className="mdl-title">{interaction.title}</div>
      <dl>
        {Object.entries(facts).map(([k, v]) => (
          <div key={k} className="mdl-inline">
            <dt className="mdl-muted">{k}</dt>
            <dd className="mdl-mono">
              {typeof v === "string" ? v : JSON.stringify(v)}
            </dd>
          </div>
        ))}
      </dl>
      {shown.length > 0 && (
        <pre className="mdl-mono mdl-scroll mdl-pre">
          {JSON.stringify(Object.fromEntries(shown), null, 2)}
        </pre>
      )}
      <div className="mdl-muted">
        A `bb models` command asks for your confirmation. Nothing is written
        until you confirm.
      </div>
      <div className="mdl-actions">
        <button
          type="button"
          className="mdl-btn"
          disabled={busy}
          onClick={() => void answer(false)}
        >
          Cancel
        </button>
        <button
          type="button"
          className="mdl-btn primary"
          disabled={busy}
          onClick={() => void answer(true)}
        >
          Confirm
        </button>
      </div>
    </div>
  );
}
