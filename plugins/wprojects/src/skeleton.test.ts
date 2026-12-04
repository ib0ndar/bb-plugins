import { describe, expect, it } from "vitest";
import { appAdapter } from "./bb-adapter-app";
import { formatString } from "./format";
import { t } from "./app/strings";
import { cliText } from "./server/strings";

describe("skeleton", () => {
  it("fills placeholders and keeps unknown ones", () => {
    expect(formatString("{a} and {b}", { a: 1 })).toBe("1 and {b}");
  });

  it("serves copy from the string tables", () => {
    expect(t("group.needsYou")).toBe("Waiting on you");
    expect(cliText("cli.enable.already", { projectId: "p1" })).toContain("p1");
  });


});

import type { ProjectState, ToolResult } from "./types";

describe("types", () => {
  it("allows a bare success result and a readonly state", () => {
    const ok: ToolResult = { ok: true };
    const state: ProjectState = { enabled: true, next: null, projectId: "p", coordinatorThreadId: null, paused: false, spawnsUsed: 0, brainPath: "/b", claudeAcceptEditsInPlay: false };
    // @ts-expect-error ProjectState is read-only
    state.paused = true;
    expect(ok.ok).toBe(true);
  });
});
