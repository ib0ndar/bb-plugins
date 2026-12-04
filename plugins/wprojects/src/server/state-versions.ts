import { createHash } from 'node:crypto';
import { STATE_SECTIONS, STATE_SECTION_FIELDS, type EnabledProjectState, type KnownSections, type OutcomeView, type ProjectState, type ProjectStateAnswer, type SectionVersions, type StateSection } from '../types';

/**
 * Versioned state answers (README § Versioned state, `versioned-project-state`). A version is a hash of one section's
 * canonical JSON, taken from the build the read already made; it is memoized only on that build's result object, so
 * joiners share one computation and nothing outlives the build. Settled outcomes are those the read model marks `done`
 * (archived or resolved); clients always present the union of both outcome sections.
 */
/** The delivered shape of one build, or `undefined` when the build fails the RPC output schema. */
export type Wire = (state: EnabledProjectState) => EnabledProjectState | undefined;
export interface Versioned { wire: EnabledProjectState; sections: Record<StateSection, Record<string, unknown>>; versions: SectionVersions; version: string; bytes: Record<StateSection, number>; ms: number }
export type AnswerKind = 'full' | 'delta' | 'unchanged';

const builds = new WeakMap<object, Versioned | null>();

/** JSON with keys sorted at every level, so equal facts serialize equally whatever the host's iteration order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(item => item === undefined || typeof item === 'function' ? 'null' : canonicalJson(item)).join(',')}]`;
  const entries = Object.keys(value).sort().flatMap(key => {
    const item = (value as Record<string, unknown>)[key];
    return item === undefined || typeof item === 'function' ? [] : [`${JSON.stringify(key)}:${canonicalJson(item)}`];
  });
  return `{${entries.join(',')}}`;
}
const hash = (text: string) => createHash('sha256').update(text).digest('base64url').slice(0, 16);

/** Splits one enabled state into its sections; deadline fields and versions belong to none. */
export function stateSections(state: EnabledProjectState): Record<StateSection, Record<string, unknown>> {
  const sections = Object.fromEntries(STATE_SECTIONS.map(name => [name, {} as Record<string, unknown>])) as Record<StateSection, Record<string, unknown>>;
  for (const [field, value] of Object.entries(state)) {
    if (field === 'nextChangeInMs' || field === 'nextChangeKey' || field === 'version' || field === 'sectionVersions' || value === undefined) continue;
    if (field === 'outcomes') {
      const live: Record<string, OutcomeView> = {}, settled: Record<string, OutcomeView> = {};
      for (const [id, outcome] of Object.entries(value as Record<string, OutcomeView>)) (outcome.taskStatus === 'done' ? settled : live)[id] = outcome;
      sections.outcomes.outcomes = live; sections.settledOutcomes.settledOutcomes = settled;
      continue;
    }
    const section = (STATE_SECTION_FIELDS as Record<string, StateSection | undefined>)[field];
    // An unmapped field fails the exhaustive guard test; at runtime it still travels, in the summary.
    sections[section ?? 'summary'][field] = value;
  }
  return sections;
}

/**
 * Versions of one build result, computed once per result object over its delivered shape (`wire`, the RPC output schema).
 * `undefined` when the build fails that schema: it is never split, so the RPC fails its output check as before.
 */
export function versioned(state: EnabledProjectState): Versioned;
export function versioned(state: EnabledProjectState, wire: Wire): Versioned | undefined;
export function versioned(state: EnabledProjectState, wire: Wire = s => s): Versioned | undefined {
  const kept = builds.get(state);
  if (kept !== undefined) return kept ?? undefined;
  const began = performance.now();
  const delivered = wire(state);
  if (!delivered) { builds.set(state, null); return undefined; }
  const sections = stateSections(delivered);
  const versions = {} as Record<StateSection, string>, bytes = {} as Record<StateSection, number>;
  for (const name of STATE_SECTIONS) { const text = canonicalJson(sections[name]); versions[name] = hash(text); bytes[name] = Buffer.byteLength(text); }
  const result: Versioned = { wire: delivered, sections, versions, version: hash(STATE_SECTIONS.map(name => versions[name]).join('.')), bytes, ms: performance.now() - began };
  builds.set(state, result);
  return result;
}

/** UTF-8 bytes of an answer's JSON as the handler returns it (before the host's transport envelope). */
export const answerBytes = (answer: unknown) => answer == null ? 4 : Buffer.byteLength(JSON.stringify(answer));

/**
 * One caller's answer from a shared build, over its delivered shape. No `known`: the full legacy state plus versions.
 * `known` (even `{}`): every differing section, or `unchanged` when none differ. Disabled projects and missing threads
 * answer as before. `bytes` is `answerBytes` of the answer.
 */
export function stateAnswer(state: ProjectState, known: KnownSections | undefined, wire?: Wire): { answer: ProjectStateAnswer; kind: AnswerKind; bytes: number; ms: number };
export function stateAnswer(state: ProjectState | null, known: KnownSections | undefined, wire?: Wire): { answer: ProjectStateAnswer | null; kind: AnswerKind; bytes: number; ms: number };
export function stateAnswer(state: ProjectState | null, known: KnownSections | undefined, wire?: Wire): { answer: ProjectStateAnswer | null; kind: AnswerKind; bytes: number; ms: number } {
  if (!state || !state.enabled) return { answer: state, kind: 'full', bytes: answerBytes(state), ms: 0 };
  const v = wire ? versioned(state, wire) : versioned(state);
  // A build that fails the output schema goes out whole and unversioned, so the host rejects it (`invalid_output`).
  if (!v) return { answer: state, kind: 'full', bytes: answerBytes(state), ms: 0 };
  const boundary = { ...(state.nextChangeInMs !== undefined ? { nextChangeInMs: state.nextChangeInMs } : {}), ...(state.nextChangeKey !== undefined ? { nextChangeKey: state.nextChangeKey } : {}) };
  const head = { enabled: true as const, projectId: state.projectId, version: v.version, sectionVersions: v.versions };
  const done = (answer: ProjectStateAnswer, kind: AnswerKind) => ({ answer, kind, bytes: answerBytes(answer), ms: v.ms });
  if (!known) return done({ ...v.wire, ...boundary, version: v.version, sectionVersions: v.versions }, 'full');
  const changed = STATE_SECTIONS.filter(name => known[name] !== v.versions[name]);
  if (!changed.length) return done({ ...head, ...boundary, unchanged: true }, 'unchanged');
  const fields = Object.assign({}, ...changed.map(name => v.sections[name])) as Record<string, unknown>;
  return done({ ...fields, ...head, ...boundary, delta: true, changed } as ProjectStateAnswer, 'delta');
}
