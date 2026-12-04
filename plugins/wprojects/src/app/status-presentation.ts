// Presentation only. These booleans never authorize input, navigation or mutations.
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;
export function createStatusPresentation(storage: () => Storage = () => localStorage) {
  const projects = new Map<string, Record<string, boolean>>();
  const key = (project: string) => `wprojects:status:v1:${project}`;
  const get = (project: string): Readonly<Record<string, boolean>> => {
    if (!project) return {};
    if (!projects.has(project)) {
      let marks: Record<string, boolean> = {};
      try {
        const raw = storage().getItem(key(project));
        const parsed: unknown = raw && raw.length <= 200000 ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          marks = Object.fromEntries(Object.entries(parsed).filter(([id, value]) => /^thr_[a-zA-Z0-9]+$/.test(id) && typeof value === 'boolean').slice(-2000));
      } catch { /* Storage can be disabled, full or malformed. Memory remains usable. */ }
      projects.set(project, marks);
    }
    return projects.get(project)!;
  };
  return {
    get,
    update(project: string, marks: Readonly<Record<string, boolean>>) {
      if (!project) return;
      const previous = get(project);
      if (Object.entries(marks).every(([id, value]) => previous[id] === value)) return;
      const next = Object.fromEntries(Object.entries({...previous, ...marks}).slice(-2000));
      projects.set(project, next);
      try { storage().setItem(key(project), JSON.stringify(next)); } catch { /* best effort */ }
    },
  };
}
export const statusPresentation = createStatusPresentation();
