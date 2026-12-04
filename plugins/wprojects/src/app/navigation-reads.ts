/** Read policy boundary for navigation guards. Readers enforce freshness;
 * consumers still validate identity, membership and activation.
 */
export function readNavigationProject<P>(read: (id: string) => Promise<P>, projectId: string): Promise<P> {
  return read(projectId);
}

export async function readNavigationTask<P, M>(reads: {
  project: (id: string) => Promise<P>;
  projectId: () => Promise<string>;
  member: () => Promise<M>;
}, projectId: string) {
  const project = projectId
    ? readNavigationProject(reads.project, projectId).then(project=>({project,id:projectId}))
    : reads.projectId().then(id => {
      if (!/^proj_[a-zA-Z0-9]+$/.test(id)) throw new Error('Invalid navigation project');
      return readNavigationProject(reads.project, id).then(project=>({project,id}));
    });
  const [value, member] = await Promise.all([project, reads.member()]);
  return { project: value.project, projectId: value.id, member };
}

/** Explicit hover/pointerdown results only. Click reads never populate this cache.
 * Freshness is measured from request start, including time waiting on drafts.
 */
export function createNavigationWarmReads(now: () => number = Date.now) {
  const entries = new Map<string, { at: number; value: Promise<unknown> }>();
  const ttl = 2000;
  return {
    warm<T>(key: string, read: () => Promise<T>) {
      const existing = entries.get(key);
      if (existing && now() - existing.at <= ttl) return;
      const entry = { at: now(), value: read() };
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > 64) entries.delete(entries.keys().next().value!);
      void entry.value.catch(() => { if (entries.get(key) === entry) entries.delete(key); });
    },
    read<T>(key: string, read: () => Promise<T>): Promise<T> {
      const entry = entries.get(key);
      entries.delete(key);
      if (!entry || now() - entry.at > ttl) return read();
      // An in-flight read can cross the freshness boundary while awaited.
      return entry.value.then(value => now() - entry.at <= ttl ? value as T : read(), () => read());
    },
  };
}
