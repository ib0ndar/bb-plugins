import { describe, expect, it } from "vitest";
import { applyRow, createCursor, endingOf, isCompactRequest, isWithheldByOwner, replay, type CursorState } from "./cursor.js";
import type { EventRow } from "./host.js";

const row = (seq: number, type: string, data: Record<string, unknown> = {}, turnId: string | null = "turn_1"): EventRow =>
  ({ seq, type, data, scope: turnId === null ? { kind: "thread" } : { kind: "turn", turnId }, createdAt: seq });

const start = (seq: number, turnId = "turn_1") => row(seq, "turn/started", {}, turnId);
const said = (seq: number, text: string, id = `msg_${seq}`, turnId = "turn_1") =>
  row(seq, "item/completed", { item: { type: "agentMessage", id, text } }, turnId);
const done = (seq: number, turnId = "turn_1", status = "completed") => row(seq, "turn/completed", { status }, turnId);

const ending = (cursor: CursorState) => endingOf(cursor);

describe("cursor", () => {
  it("folds one attempt into one ending", () => {
    const cursor = replay([start(1), said(2, "Готово."), done(3)]);
    expect(ending(cursor)).toEqual({ runId: "turn_1", messageId: "msg_2", messageRevision: 2, finalText: "Готово." });
    expect(isWithheldByOwner(cursor)).toBe(false);
  });

  it("takes the newest attempt, not the first one in the list", () => {
    const cursor = replay([start(1), said(2, "Старое.", "msg_a"), done(3), start(4, "turn_2"), said(5, "Новое.", "msg_b", "turn_2"), done(6, "turn_2")]);
    expect(ending(cursor)?.runId).toBe("turn_2");
    expect(ending(cursor)?.finalText).toBe("Новое.");
  });

  it("proves nothing when the attempt never completed", () => {
    expect(ending(replay([start(1), said(2, "Дальше беру S2.")]))).toBeNull();
  });

  it("proves nothing when the window starts in the middle of an attempt", () => {
    // The rows a desc window would hand back: message and completion, no start.
    expect(ending(replay([said(2, "Готово."), done(3)]))).toBeNull();
  });

  it("does not pair a message with a completion from an earlier attempt of the same turn", () => {
    // A resumed turn reuses the id: completion 3 ended the first attempt, message 4 opened another.
    expect(ending(replay([start(1), said(2, "Первое."), done(3), said(4, "После resume.", "msg_4")]))).toBeNull();
    expect(ending(replay([start(1), said(2, "Первое."), done(3), said(4, "После resume.", "msg_4"), done(5)]))?.messageId).toBe("msg_4");
  });

  it("wipes the run when the context is cleared", () => {
    const cursor = replay([start(1), said(2, "Готово."), done(3), row(4, "thread/context/cleared", {}, null)]);
    expect(ending(cursor)).toBeNull();
    expect(cursor.runId).toBeNull();
    // The next real run is an ending on its own.
    applyRow(cursor, start(5, "turn_2"));
    applyRow(cursor, said(6, "После /clear.", "msg_6", "turn_2"));
    applyRow(cursor, done(7, "turn_2"));
    expect(ending(cursor)).toMatchObject({ runId: "turn_2", finalText: "После /clear." });
  });

  it("wipes the run when the thread was compacted", () => {
    expect(ending(replay([start(1), said(2, "Готово."), done(3), row(4, "thread/compacted", {}, null)]))).toBeNull();
  });

  it("does not treat a /compact maintenance turn as the ending", () => {
    const request = (seq: number) => row(seq, "client/turn/requested", { requestId: "req_1", input: [{ type: "text", text: "/compact", mentions: [{ resource: { kind: "command", name: "compact" } }] }] }, null);
    const cursor = replay([
      start(1), said(2, "Работа сделана."), done(3),
      request(4), start(5, "turn_m"), said(6, "Сжал контекст.", "msg_m", "turn_m"), done(7, "turn_m"),
    ]);
    expect(ending(cursor)).toMatchObject({ runId: "turn_1", finalText: "Работа сделана." });
  });

  it("recognises a /compact command by its mention, not by its text", () => {
    expect(isCompactRequest({ input: [{ type: "text", text: "/compact", mentions: [{ resource: { kind: "command", name: "compact" } }] }] })).toBe(true);
    expect(isCompactRequest({ input: [{ type: "text", text: "про компакт в целом" }] })).toBe(false);
    expect(isCompactRequest({})).toBe(false);
  });

  it("turns a maintenance turn into a real run when another request started it", () => {
    const cursor = replay([
      row(1, "client/turn/requested", { requestId: "req_1", input: [{ type: "text", text: "/compact", mentions: [{ resource: { kind: "command", name: "compact" } }] }] }, null),
      start(2, "turn_m"),
      row(3, "turn/input/accepted", { clientRequestId: "req_2" }, "turn_m"),
      said(4, "Это уже работа.", "msg_4", "turn_m"),
      done(5, "turn_m"),
    ]);
    expect(ending(cursor)).toMatchObject({ runId: "turn_m", finalText: "Это уже работа." });
  });

  it("withholds the ending after a Stop and after a later owner request", () => {
    const stopped = replay([start(1), said(2, "Готово."), done(3), row(4, "system/thread/interrupted", { reason: "manual-stop" }, null)]);
    expect(isWithheldByOwner(stopped)).toBe(true);
    // A Stop from before the run began says nothing about it.
    expect(isWithheldByOwner(replay([row(1, "system/thread/interrupted", { reason: "manual-stop" }, null), start(2), said(3, "Готово."), done(4)]))).toBe(false);
    const answered = replay([start(1), said(2, "Готово."), done(3), row(4, "client/turn/requested", { initiator: "user", requestId: "u1" }, null)]);
    expect(isWithheldByOwner(answered)).toBe(true);
    expect(answered.knownStop).toBe(false);
  });

  it("ignores a message produced inside a tool call", () => {
    const nested = row(2, "item/completed", { item: { type: "agentMessage", id: "msg_n", text: "внутри", parentToolCallId: "call_1" } });
    expect(ending(replay([start(1), nested, done(3)]))).toBeNull();
  });

  it("ignores a failed completion", () => {
    expect(ending(replay([start(1), said(2, "Упал."), done(3, "turn_1", "failed")]))).toBeNull();
  });

  it("applies a row only once, however often it is read", () => {
    const cursor = createCursor();
    applyRow(cursor, start(1));
    applyRow(cursor, said(2, "Готово."));
    applyRow(cursor, said(2, "Готово."));
    applyRow(cursor, done(3));
    applyRow(cursor, done(3));
    expect(ending(cursor)).toMatchObject({ messageRevision: 2 });
  });
});
