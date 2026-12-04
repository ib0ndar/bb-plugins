import { expect, it, vi } from "vitest";
import type { ServerAdapter } from "../types";
import { cardTarget } from "./card-target";
it("distinguishes malformed, missing, foreign and nested; read failures never become missing", async () => {
  const getThread = vi.fn(async (id: string) => id === "thr_missing" ? null : { projectId: id === "thr_foreign" ? "other" : "project" });
  const adapter = { getThread, isDescendant: vi.fn(async (id: string) => id === "thr_nested") } as unknown as ServerAdapter;
  expect(await cardTarget(adapter, "coord", "../../x")).toBe("malformed"); expect(getThread).not.toHaveBeenCalled();
  expect(await cardTarget(adapter, "coord", "thr_missing")).toBe("missing");
  expect(await cardTarget(adapter, "coord", "thr_foreign")).toBe("foreign");
  expect(await cardTarget(adapter, "coord", "thr_nested")).toBe("ready");
  getThread.mockRejectedValueOnce(new Error("read denied")); await expect(cardTarget(adapter, "coord", "thr_valid")).rejects.toThrow("read denied");
});
