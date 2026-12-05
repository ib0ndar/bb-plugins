import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MARKS_BATCH_SIZE, createMarksStore } from "./marks-store";
import type { MarksBackend } from "./marks-store";

function backend(overrides: Partial<MarksBackend> & {get?: (id:string)=>Promise<boolean>} = {}): MarksBackend & { [K in keyof MarksBackend]: ReturnType<typeof vi.fn> } & {get:ReturnType<typeof vi.fn>} {
  return {
    list: vi.fn(async () => ({marks:{}})),
    get: vi.fn(async () => false),
    set: vi.fn(async () => undefined),
    ...overrides,
  } as never;
}

describe("marks store", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reads the retained ids in one batch and publishes ready", async () => {
    const b = backend({ list: vi.fn(async () => ({ marks:{a: true, b: false} })) });
    const store = createMarksStore();
    store.attach(b);
    store.retain(["a", "b"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.list).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toEqual({ status: "ready", marks: { a: true, b: false } });
    store.reset();
  });

  it("reset drops a read that never settles, so the next refresh asks the backend again", async () => {
    const b = backend({ list: vi.fn(() => new Promise<{marks:Record<string, boolean>}>(() => {})) });
    const store = createMarksStore();
    store.attach(b);
    store.retain(["a"]);
    await vi.advanceTimersByTimeAsync(0);
    store.reset();
    b.list.mockResolvedValue({marks:{ a: true }});
    store.retain(["a"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot()).toEqual({ status: "ready", marks: { a: true } });
    store.reset();
  });

  it("is ready at once when nothing is retained", async () => {
    const store = createMarksStore();
    store.attach(backend());
    store.retain([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().status).toBe("ready");
    store.reset();
  });

  it("splits more than 200 ids into batches", async () => {
    const ids = Array.from({ length: MARKS_BATCH_SIZE + 5 }, (_, i) => `t${i}`);
    const b = backend();
    const store = createMarksStore();
    store.attach(b);
    store.retain(ids);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.list.mock.calls.map((c) => (c[0] as string[]).length)).toEqual([MARKS_BATCH_SIZE, 5]);
    store.reset();
  });

  it("keeps one batch on failure instead of serial per-row calls", async () => {
    const b = backend({
      list: vi.fn(async () => {
        throw new Error("unavailable");
      }),
      get: vi.fn(async (id: string) => id === "a"),
    });
    const store = createMarksStore();
    store.attach(b);
    store.retain(["a", "b"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.get).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toMatchObject({ status: "error", marks: {}, errors: ["a", "b"] });
    store.reset();
  });

  it("reports an error when both reads fail, keeps old marks, and recovers on the next poll", async () => {
    let healthy = true;
    const b = backend({
      list: vi.fn(async () => {
        if (!healthy) throw new Error("down");
        return { marks:{a: true} };
      }),
      get: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    const store = createMarksStore({ pollMs: 1000 });
    store.attach(b);
    store.retain(["a"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().marks).toEqual({ a: true });
    healthy = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getSnapshot()).toEqual({ status: "error", marks: { a: true }, errors: ["a"] });
    healthy = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getSnapshot().status).toBe("ready");
    store.reset();
  });

  it("polls while ids are retained and stops when the last one is released", async () => {
    const b = backend();
    const store = createMarksStore({ pollMs: 1000 });
    store.attach(b);
    const releaseA = store.retain(["a"]);
    const releaseB = store.retain(["a", "b"]);
    await vi.advanceTimersByTimeAsync(0);
    const afterFirst = b.list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(b.list.mock.calls.length).toBe(afterFirst + 3);
    releaseA();
    releaseB();
    releaseB(); // releasing twice is harmless
    const stopped = b.list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(b.list.mock.calls.length).toBe(stopped);
    store.reset();
  });

  it("keeps the acknowledged mark closed until a write finishes, including a racing poll", async () => {
    let finish: () => void = () => undefined;
    const b = backend({
      list: vi.fn(async () => ({ marks:{a: false} })),
      set: vi.fn(() => new Promise<void>((resolve) => (finish = resolve))),
    });
    const store = createMarksStore({ pollMs: 1000 });
    store.attach(b);
    store.retain(["a"]);
    await vi.advanceTimersByTimeAsync(0);
    const write = store.setResolved("a", true);
    expect(store.getSnapshot()).toEqual({ status: "ready", marks: { a: false }, pending: ["a"] });
    await vi.advanceTimersByTimeAsync(1000); // poll returns the old value while the write is in flight
    expect(store.getSnapshot().marks.a).toBe(false);
    finish();
    await write;
    expect(store.getSnapshot().marks.a).toBe(true);
    expect(b.set).toHaveBeenCalledWith("a", true, undefined);
    store.reset();
  });

  it("does not publish an old poll after a successful write, or publish unchanged reads", async () => {
    const b=backend({list:vi.fn(async()=>({marks:{a:false}}))});
    const store=createMarksStore();store.attach(b);const release=store.retain(['a']);await store.refresh();
    const listener=vi.fn();const stop=store.subscribe(listener);await store.refresh();expect(listener).not.toHaveBeenCalled();
    let finish!:(value:{marks:Record<string,boolean>})=>void;
    b.list.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
    const poll=store.refresh();await store.setResolved('a',true);finish({marks:{a:false}});await poll;
    expect(store.getSnapshot().marks.a).toBe(true);
    let fail!:(error:unknown)=>void;
    b.list.mockImplementation(()=>new Promise((_resolve,reject)=>{fail=reject;}));
    const staleError=store.refresh();await store.setResolved('a',false);fail(Error('offline'));await staleError;
    expect(store.getSnapshot()).toEqual({status:'ready',marks:{a:false}});
    stop();release();store.reset();
  });

  it("rolls back and rejects when the write fails", async () => {
    const b = backend({
      list: vi.fn(async () => ({ marks:{a: false} })),
      set: vi.fn(async () => {
        throw new Error("denied");
      }),
    });
    const store = createMarksStore();
    store.attach(b);
    store.retain(["a"]);
    await vi.advanceTimersByTimeAsync(0);
    await expect(store.setResolved("a", true)).rejects.toThrow("denied");
    expect(store.getSnapshot().marks.a).toBe(false);
    store.reset();
  });

  it("rolls back to no mark when the thread had none", async () => {
    const b = backend({
      set: vi.fn(async () => {
        throw new Error("denied");
      }),
    });
    const store = createMarksStore();
    store.attach(b);
    await expect(store.setResolved("new", true)).rejects.toThrow();
    expect("new" in store.getSnapshot().marks).toBe(false);
  });
});

it('preserves successful members of a partial batch without per-row retries',async()=>{
  const store=createMarksStore();
  const b=backend({list:vi.fn(async()=>({marks:{good:false},rowErrors:['bad']}))});
  store.attach(b);const release=store.retain(['good','bad']);await store.refresh();
  expect(store.getSnapshot()).toMatchObject({status:'ready',marks:{good:false},rowErrors:['bad']});
  expect(b.get).not.toHaveBeenCalled();
  b.list.mockResolvedValue({marks:{good:true,bad:false}});await store.refresh();
  expect(store.getSnapshot()).toMatchObject({marks:{good:true,bad:false}});
  release();store.reset();
});

it('holds server family membership through a shared outage and replaces it on recovery',async()=>{
  const list=vi.fn<MarksBackend['list']>();
  list.mockResolvedValueOnce({marks:{root:false},rowErrors:['leaf'],families:{root:['root','archived','leaf']}})
    .mockRejectedValueOnce(Error('configuration unavailable'))
    .mockResolvedValueOnce({marks:{root:false,leaf:false},families:{root:['root'],leaf:['leaf']}});
  const store=createMarksStore();store.attach(backend({list}));
  const release=store.retain(['root','leaf']);
  await store.refresh();
  await store.refresh();
  expect(store.getSnapshot()).toMatchObject({status:'error',errors:['root','leaf'],families:{root:['root','archived','leaf']}});
  await store.refresh();
  expect(store.getSnapshot()).toMatchObject({status:'ready',families:{root:['root'],leaf:['leaf']}});
  release();store.reset();
});
