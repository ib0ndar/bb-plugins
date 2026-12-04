// Thread Titles: a thread-title AI service that writes short titles in the
// owner's style. bb still writes the title prompt (the task, follow-ups,
// current title); this service puts the style from style.ts in front of it
// and a closing reminder after it, then asks a fast model: Codex first, then
// the OpenCode Go subscription, and paid OpenRouter only when both refuse.
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { STYLE } from "./style.js";

// Tried in order. "bb" models go through bb's generation catalog (`id` is the
// model id's tail; the host part varies); "go" models are called on OpenCode
// Go directly, because bb's catalog does not list Go.
const CANDIDATES: readonly Candidate[] = [
  { via: "bb", provider: "codex", id: "/default/gpt-6-luna", effort: "low" },
  // Fastest on Go, measured 2026-11-18 with reasoning off: 1.7-2.0 s and 2.3-2.9 s.
  { via: "go", id: "glm-5.3-flash", effort: "none" },
  { via: "go", id: "deepseek-v4.1-flash", effort: "none" },
  // Paid per call; reached only when Codex and Go both fail.
  { via: "bb", provider: "openrouter", id: "/google%2Fgemini-3.5-flash-lite", effort: "minimal" },
];
// When the running model has not answered by then, the next one starts too.
// Go answers in about 2 s, so this rarely reaches the paid model.
const HEDGE_MS = 2_000;
// No deadline of our own: bb cancels `signal` when the task's time is up
// (8 s for a title, AI_TASK_TIMEOUT_MS in bb's ai-tasks.ts). bb's generate
// API wants a timeout, so it gets one longer than that.
const GENERATE_TIMEOUT_MS = 30_000;
// A model that refused is skipped for this long, so a dead quota does not
// eat the 5-second budget of every title.
const COOLDOWN_MS = 10 * 60_000;

const CLOSING =
  "Reply with only the title, in the title style given at the top: English, 2 or 3 words, a noun phrase, sentence case.";

export function wrapPrompt(bbPrompt: string): string {
  return `${STYLE}\n\n---\n\n${bbPrompt}\n\n---\n\n${CLOSING}`;
}

type Candidate =
  | { via: "bb"; provider: string; id: string; effort: string }
  | { via: "go"; id: string; effort: string };
type Model = { via: "bb" | "go"; id: string; effort: string };
type Call = (model: Model, content: string, signal: AbortSignal) => Promise<string>;

// The generation half of bb.experimental_aiServices. bb's own builds have it
// (the ai-gateway plugin uses it); the npm SDK 0.6.132 does not declare it yet.
interface GenerationApi {
  experimental_models(): Promise<readonly { id: string; provider: string }[]>;
  experimental_generate(
    request: {
      model: string;
      messages: readonly { role: "user"; content: string }[];
      maxOutputTokens: null;
      temperature: null;
      reasoningEffort: string;
      timeoutMs: number;
    },
    options: { signal: AbortSignal },
  ): Promise<{ text: string }>;
}

// --- OpenCode Go --------------------------------------------------------
// The credential is read the way bb's own Go usage collector reads it
// (provider-bridge-acp/src/bridge/opencode-usage.ts): OpenCode 2's database,
// read only, `opencode-go` before `opencode`; a Console sign-in is OAuth and
// OpenCode refreshes it. Go asks third-party clients for their own user agent
// and a stable x-opencode-session (opencode.ai/v2/docs/console/go).

type GoAuth = { key: string; orgId: string | null };

async function readGoAuth(): Promise<GoAuth | null> {
  const { DatabaseSync } = await import("node:sqlite");
  const dataHome = process.env.XDG_DATA_HOME;
  const file = path.join(
    dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(os.homedir(), ".local", "share"),
    "opencode",
    "opencode.db",
  );
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const query = db.prepare(
      "SELECT value FROM credential WHERE integration_id = ? ORDER BY active DESC, time_created DESC, id DESC LIMIT 1",
    );
    for (const integration of ["opencode-go", "opencode"]) {
      const row = query.get(integration) as { value?: unknown } | undefined;
      if (typeof row?.value !== "string") continue;
      const v = JSON.parse(row.value) as {
        type?: string; key?: string; access?: string; expires?: number;
        metadata?: { server?: string; orgID?: string };
      };
      if (v.type === "key" && v.key) return { key: v.key, orgId: null };
      if (v.type === "oauth" && v.access && new URL(v.metadata?.server ?? "x:").hostname === "opencode.ai") {
        if ((v.expires ?? Infinity) <= Date.now()) throw goError("refused", "OpenCode sign-in expired");
        return { key: v.access, orgId: v.metadata?.orgID ?? null };
      }
    }
    return null;
  } finally {
    db.close();
  }
}

function goError(code: "refused", message: string) {
  return Object.assign(new Error(message), { code });
}

const goSession = `bb-thread-titles-${randomUUID()}`;

const callGo: Call = async (model, content, signal) => {
  const auth = await readGoAuth();
  if (!auth) throw goError("refused", "no OpenCode Go credential");
  const response = await fetch(
    auth.orgId
      ? "https://opencode.ai/inference/go/openai/v1/chat/completions"
      : "https://opencode.ai/zen/go/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.key}`,
        "Content-Type": "application/json",
        "User-Agent": "bb-thread-titles/0.1",
        "x-opencode-session": goSession,
        ...(auth.orgId ? { "x-opencode-org-id": auth.orgId } : {}),
      },
      body: JSON.stringify({
        model: model.id,
        messages: [{ role: "user", content }],
        reasoning_effort: model.effort,
      }),
      redirect: "error",
      signal,
    },
  );
  if (!response.ok) throw goError("refused", `Go ${model.id}: HTTP ${response.status}`);
  const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  const text = body.choices?.[0]?.message?.content?.trim();
  if (!text) throw goError("refused", `Go ${model.id}: empty answer`);
  return text;
};

// --- Plugin -------------------------------------------------------------

export default async function plugin(bb: BbPluginApi) {
  const ai = bb.experimental_aiServices as BbPluginApi["experimental_aiServices"] &
    Partial<GenerationApi>;
  // Stock bb has no generation API: the bb models (Codex, OpenRouter) drop out
  // and the service runs on OpenCode Go alone, which never needed it.
  const hasGeneration = Boolean(ai.experimental_models && ai.experimental_generate);
  if (!hasGeneration) bb.log.warn("this bb has no AI generation API; using OpenCode Go only");
  const listModels = async () => (hasGeneration ? ai.experimental_models!.call(ai) : []);
  const generate: GenerationApi["experimental_generate"] = (request, options) =>
    ai.experimental_generate!.call(ai, request, options);

  const callBb: Call = async (model, content, signal) =>
    (
      await generate(
        {
          model: model.id,
          messages: [{ role: "user", content }],
          maxOutputTokens: null,
          temperature: null,
          reasoningEffort: model.effort,
          timeoutMs: GENERATE_TIMEOUT_MS,
        },
        { signal },
      )
    ).text;

  async function resolveModels(): Promise<Model[]> {
    const list = await listModels();
    const ids = CANDIDATES.flatMap((c): Model[] => {
      if (c.via === "go") return [c];
      const found = list.find((m) => m.provider === c.provider && m.id.endsWith(c.id));
      return found ? [{ via: "bb", id: found.id, effort: c.effort }] : [];
    });
    return ids;
  }

  let modelIds: Promise<Model[]> | null = null;
  function models(): Promise<Model[]> {
    modelIds ??= resolveModels().catch((error: unknown) => {
      modelIds = null; // retry on the next call
      throw error;
    });
    return modelIds;
  }
  // Go models do not need bb's list, so a slow list never blocks them.
  const goOnly = CANDIDATES.filter((c) => c.via === "go") as Model[];

  // Resolve early so the first title does not pay for the model list, which
  // can take longer than bb's 5-second title budget right after a start.
  let stopped = false;
  bb.onDispose(() => {
    stopped = true;
  });
  void (async () => {
    for (let attempt = 1; attempt <= 6 && !stopped; attempt += 1) {
      try {
        await models();
        return;
      } catch (error) {
        bb.log.warn(`model lookup ${attempt} failed: ${String(error)}`);
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
    }
  })();

  const failedAt = new Map<string, number>();

  ai.register({
    id: "styled-titles",
    displayName: "Styled titles",
    async complete(prompt, { signal }) {
      // Wait for bb's list at most a second; without it, start on Go.
      const all = await Promise.race([
        models().catch(() => goOnly),
        new Promise<Model[]>((resolve) => setTimeout(() => resolve(goOnly), 1_000)),
      ]);
      const live = all.filter(
        (m) => Date.now() - (failedAt.get(m.id) ?? -Infinity) > COOLDOWN_MS,
      );
      // When every model is cooling down, try the one that failed longest ago.
      const order =
        live.length > 0
          ? live
          : [...all].sort((a, b) => failedAt.get(a.id)! - failedAt.get(b.id)!);
      // Hedged: start the next model when the running ones are slow
      // (HEDGE_MS) or have all failed; the first answer wins and the
      // rest are cancelled.
      const losers = new AbortController();
      const both = AbortSignal.any([signal, losers.signal]);
      const content = wrapPrompt(prompt);
      return await new Promise<string>((resolve, reject) => {
        let next = 0;
        let running = 0;
        let settled = false;
        let lastError: unknown = new Error("no model answered");
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          losers.abort();
          fn();
        };

        const launch = () => {
          clearTimeout(timer);
          if (settled || next >= order.length) {
            if (running === 0) finish(() => reject(lastError));
            return;
          }
          const model = order[next++]!;
          running += 1;
          timer = setTimeout(launch, HEDGE_MS);
          (model.via === "go" ? callGo : callBb)(model, content, both).then(
            (text) => {
              failedAt.delete(model.id);
              finish(() => resolve(text));
            },
            (error: unknown) => {
              running -= 1;
              if (settled) return;
              // A refusal (usage limit, outage) parks the model; bb's
              // cancel does not.
              if (!signal.aborted) {
                failedAt.set(model.id, Date.now());
              }
              bb.log.warn(`${model.id} failed: ${String(error)}`);
              lastError = error;
              if (signal.aborted) finish(() => reject(error));
              else launch();
            },
          );
        };
        launch();
      });
    },
  });
}
