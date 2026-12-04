/** In-process FIFO per key for read-compare-write on one KV record that writers under different scheduler keys
 * (`thread:<id>` and `project:<id>`) can reach. A failed step does not poison later ones; finished chains are dropped. */
export class KeyedChain {
  private tails = new Map<string, Promise<void>>();
  run<T>(key: string, step: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(step);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return result;
  }
}
