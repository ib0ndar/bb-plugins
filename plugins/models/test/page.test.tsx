// @vitest-environment jsdom
// The Models page (tasks 2.2 and 3.3): every state of screens.md over the real service on synthetic fixtures, with the
// SDK app surface mocked. In mirror mode the page reads only effective and importPreview; after cutover it edits through
// RPC edit as a client caller, the way bb calls it from the page.
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  countingSource,
  fileText,
  fixtures,
  memoryRevision,
  scenarioFiles,
  tree,
  writeFiles,
  type Json,
} from "./fixtures";
import { ModelsService, type Caller } from "../src/service";
import { ModelsPage } from "../ui/ModelsPage";
import { attention, safeMessage } from "../ui/model";

const state = vi.hoisted(() => ({
  call: vi.fn(),
  projects: [] as { id: string; name: string }[],
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({ call: state.call }),
  useSdk: () => ({ projects: { list: async () => state.projects } }),
}));

// Edits run the real service on disk; under a loaded machine one round trip can pass the default 1 s.
configure({ asyncUtilTimeout: 8000 });

let service: ModelsService;
let calls: ReturnType<typeof countingSource>["calls"];
let dataDir: string;
let clock = new Date("2026-11-28T12:00:00Z");

async function open(
  files: Record<string, Json> = scenarioFiles("aged"),
  scenario = "aged",
) {
  dataDir = await writeFiles(files);
  const counted = countingSource(
    fixtures.scenarios[scenario].providers ?? fixtures.providers,
  );
  calls = counted.calls;
  service = new ModelsService(
    dataDir,
    counted.source,
    memoryRevision(),
    () => clock,
  );
  state.call.mockImplementation(route);
  render(<ModelsPage />);
}
const CLIENT: Caller = { kind: "client" };
const WPROJECTS: Caller = { kind: "plugin", pluginId: "wprojects" };
const PAGE = { interactionId: null, via: "page" } as const;
/** server.ts's handlers for the methods the page may call, with bb's client caller. */
async function route(method: string, input: any) {
  if (method === "effective") return service.effective(input ?? {});
  if (method === "importPreview")
    return service.importPreview(input ?? undefined);
  if (method === "catalog") return service.catalog();
  if (method === "promotePreview") return service.promotePreview(input);
  if (method === "edit") return service.edit(input, CLIENT, PAGE);
  if (method === "importConfirm")
    return service.importConfirm(input, CLIENT, PAGE);
  if (method === "releaseAuthority")
    return service.releaseAuthority(CLIENT, PAGE);
  throw new Error(`the page must not call ${method}`);
}
/** The aged fixture without its two unreadable layers (the import refuses an unreadable scope). */
function importable(): Record<string, Json> {
  const files = scenarioFiles("aged");
  for (const path of Object.keys(files))
    if (/^projects\/proj_(badlayer|toomany)\//.test(path)) delete files[path];
  return files;
}
/** Cutover before the page opens: the owner's confirmed import, then WProjects' adopt with the same fingerprint. */
async function cutover(files: Record<string, Json> = importable()) {
  dataDir = await writeFiles(files);
  service = new ModelsService(
    dataDir,
    countingSource().source,
    memoryRevision(),
    () => clock,
  );
  const { fingerprint } = await service.importPreview();
  expect((await service.importConfirm({ fingerprint }, CLIENT, PAGE)).ok).toBe(
    true,
  );
  expect(
    (await service.adopt({ importFingerprint: fingerprint }, WPROJECTS)).ok,
  ).toBe(true);
  state.call.mockImplementation(route);
  render(<ModelsPage />);
}
const cardButton = (id: string) =>
  waitFor(() => {
    const button = document.querySelector<HTMLElement>(
      `tr[data-card="${id}"] button`,
    );
    if (!button) throw new Error(`no row for card ${id}`);
    return button;
  });
const detailOf = (id: string) =>
  screen.findByRole("complementary", { name: `Card ${id}` });
const healthy = (): Record<string, Json> => {
  const files = scenarioFiles("aged");
  const global = structuredClone(files["profiles.json"]);
  global.profiles = global.profiles.filter((p: Json) =>
    ["lead", "planner", "reviewer"].includes(p.id),
  );
  for (const p of global.profiles) p.fallback = [];
  global.default = "lead";
  return { "profiles.json": global };
};
const methods = () => state.call.mock.calls.map((c) => c[0]);

beforeEach(() => {
  state.call.mockReset();
  state.projects = [];
  clock = new Date("2026-11-28T12:00:00Z");
});
afterEach(cleanup);

describe("mirror mode", () => {
  it("shows the banner, both chips with an excluded card, and no editor controls", async () => {
    await open();
    await screen.findByText("Needs attention");
    expect(
      screen.getByText(/Read-only: showing WProjects profiles\./),
    ).toBeTruthy();
    expect(screen.getByText(/\d+ cards? excluded/)).toBeTruthy();
    expect(screen.getByText("Mirroring WProjects")).toBeTruthy();
    // Decision 5: Fork / Revert / Promote / Hide are drawn disabled; nothing edits.
    for (const name of ["Fork", "Revert", "Promote", "Hide"])
      expect(
        (screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    expect(
      screen.getByText("Read-only while Models mirrors WProjects."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();
  });

  it("groups cards Ready / Excluded / Disabled and shows Not set for a missing maxConcurrent", async () => {
    await open();
    await screen.findByText("Needs attention");
    const table = screen.getByRole("table", { name: "Model cards" });
    const heads = within(table)
      .getAllByRole("columnheader", { name: /^(Ready|Excluded|Disabled)/ })
      .map((h) => h.textContent);
    expect(heads.map((h) => h!.replace(/[▾▸\d\s]/g, ""))).toEqual([
      "Ready",
      "Excluded",
      "Disabled",
    ]);
    expect(
      screen.getByText("Max concurrent").nextElementSibling!.textContent,
    ).toBe("Not set");
    // Decision 3: packs are not a table column.
    expect(
      within(table).queryByRole("columnheader", { name: "Packs" }),
    ).toBeNull();
  });

  it("never writes: the page calls only effective and importPreview and leaves the source files byte-identical", async () => {
    await open();
    await screen.findByText("Needs attention");
    const before = await tree(dataDir);
    fireEvent.click(screen.getByRole("button", { name: "Import…" }));
    await screen.findByRole("dialog");
    expect(new Set(methods())).toEqual(new Set(["effective", "importPreview"]));
    expect(await tree(dataDir)).toEqual(before);
  });
});

describe("excluded card and Needs attention", () => {
  it("lists the excluded astra card with its code, reason and suggestion, and Show card selects it", async () => {
    await open();
    const block = await screen.findByRole("region", {
      name: "Needs attention",
    });
    expect(within(block).getByText("Card astra is excluded")).toBeTruthy();
    expect(within(block).getAllByText("model-not-listed").length).toBe(2);
    expect(
      within(block).getByText(
        /Model gpt-6\.2-astra is not listed by codex; provider lists gpt-6-astra\./,
      ),
    ).toBeTruthy();
    // No auto-fix control anywhere.
    expect(screen.queryByRole("button", { name: /fix|apply/i })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Providers/ }));
    const item = within(block)
      .getByText("Card astra is excluded")
      .closest(".mdl-it") as HTMLElement;
    fireEvent.click(within(item).getByRole("button", { name: "Show card" }));
    const detail = await screen.findByRole("complementary", {
      name: "Card astra",
    });
    expect(detail.textContent).toContain("Excluded");
    expect(detail.textContent).toContain("gpt-6.2-astra");
  });

  it("hides the block when nothing needs attention", async () => {
    await open(healthy());
    await screen.findByText("All cards ready");
    expect(
      screen.queryByRole("region", { name: "Needs attention" }),
    ).toBeNull();
    expect(screen.getByText("Mirroring WProjects")).toBeTruthy();
  });
});

describe("failed provider", () => {
  it("shows the failed provider on the Providers tab with its one-line message and Retry", async () => {
    await open();
    await screen.findByText("Needs attention");
    fireEvent.click(screen.getByRole("tab", { name: /Providers/ }));
    const row = (await screen.findByText("MW API", { exact: false })).closest(
      ".mdl-prow",
    ) as HTMLElement;
    expect(row).toBeTruthy();
    expect(
      within(row).getByText(/Models failed to load \(failed\)/),
    ).toBeTruthy();
    expect(
      within(row).getByText(/agent exited during credential lookup/),
    ).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(
      within(row).getByText("Permissions enforced by the agent"),
    ).toBeTruthy();
  });

  it("an unavailable provider reads 'the provider plugin is not loaded' with no Retry", async () => {
    await open();
    await screen.findByText("Needs attention");
    fireEvent.click(screen.getByRole("tab", { name: /Providers/ }));
    const row = (await screen.findByText("Gemini CLI")).closest(
      ".mdl-prow",
    ) as HTMLElement;
    expect(
      within(row).getByText("Unavailable: the provider plugin is not loaded"),
    ).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

describe("cache versus fresh", () => {
  it("opening reads the cache only; Read fresh is the one fresh read, and only on click", async () => {
    await open();
    await screen.findByText("Needs attention");
    expect(state.call.mock.calls.every((c) => !c[1]?.fresh)).toBe(true);
    expect(screen.getAllByText(/^Cached · read/).length).toBeGreaterThan(0);
    const listsBefore = calls.list;
    fireEvent.click(screen.getByRole("button", { name: "Read fresh" }));
    await waitFor(() =>
      expect(
        screen.getAllByText(/^Fresh · read just now/).length,
      ).toBeGreaterThan(0),
    );
    expect(
      state.call.mock.calls.filter((c) => c[1]?.fresh === true),
    ).toHaveLength(1);
    expect(calls.list).toBeGreaterThan(listsBefore);
  });

  it("Retry on a failed provider is a fresh read", async () => {
    await open();
    const block = await screen.findByRole("region", {
      name: "Needs attention",
    });
    expect(state.call.mock.calls.some((c) => c[1]?.fresh)).toBe(false);
    fireEvent.click(
      within(block).getAllByRole("button", { name: "Retry" })[0]!,
    );
    await waitFor(() =>
      expect(state.call.mock.calls.some((c) => c[1]?.fresh === true)).toBe(
        true,
      ),
    );
  });

  it("reads 'Cached · read N min ago' from the age of the oldest entry", async () => {
    await open(healthy());
    await screen.findByText("All cards ready");
    clock = new Date("2026-11-28T12:03:00Z");
    fireEvent.focus(window);
    await waitFor(() =>
      expect(
        screen.getAllByText("Cached · read 3 min ago").length,
      ).toBeGreaterThan(0),
    );
  });
});

describe("unreadable source", () => {
  it("says which file, field and reason failed, and shows no cards", async () => {
    await open(scenarioFiles("global-unreadable"), "global-unreadable");
    await screen.findByText("Source unreadable");
    const region = await screen.findByRole("region", {
      name: "Needs attention",
    });
    expect(
      within(region).getByText(/Couldn't read profiles\.json: /),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "This scope shows no cards. Other scopes are not affected.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Model cards" })).toBeNull();
    const retry = within(
      screen.getByRole("region", { name: "Needs attention" }),
    ).getByRole("button", { name: "Retry" });
    state.call.mockClear();
    fireEvent.click(retry);
    await waitFor(() => expect(state.call).toHaveBeenCalledTimes(1));
    expect(state.call.mock.calls[0]![1]?.fresh).toBeUndefined();
  });
});

describe("catalog read failure", () => {
  it("shows 'Couldn't read the model catalog.' with Retry and no stale rows", async () => {
    await open(healthy());
    await screen.findByText("All cards ready");
    state.call.mockRejectedValue(new Error("boom"));
    fireEvent.focus(window);
    await screen.findByText(/Couldn't read the model catalog\./);
    expect(screen.queryByRole("table", { name: "Model cards" })).toBeNull();
  });
});

describe("import preview", () => {
  it("opens a dry run with a per-project table; an unreadable source disables Confirm import with its reason; Cancel closes", async () => {
    state.projects = [];
    await open();
    await screen.findByText("Needs attention");
    const before = await tree(dataDir);
    fireEvent.click(screen.getByRole("button", { name: "Import…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Import preview",
    });
    await within(dialog).findByRole("table", { name: "Import preview" });
    expect(
      within(dialog)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual([
      "Project",
      "Pack",
      "Synced",
      "Forked",
      "Local",
      "Hidden",
      "Default",
    ]);
    expect(within(dialog).getByText("Global")).toBeTruthy();
    const confirm = within(dialog).getByRole("button", {
      name: "Confirm import",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(
      within(dialog).getByText(
        "A WProjects file can't be read. Fix it, then import.",
      ),
    ).toBeTruthy();
    expect(confirm.getAttribute("aria-describedby")).toBe("mdl-confirm-reason");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await tree(dataDir)).toEqual(before);
  });

  it("a WProjects default that is not one of its profiles disables Confirm import with the fix", async () => {
    const files = importable();
    const global = structuredClone(files["profiles.json"]);
    global.default = "nope";
    files["profiles.json"] = global;
    await open(files);
    fireEvent.click(await screen.findByRole("button", { name: "Import…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Import preview",
    });
    await within(dialog).findByRole("table", { name: "Import preview" });
    const reason =
      "The WProjects default nope is not one of its profiles. Fix the default in Project settings → Profiles, then import.";
    expect(within(dialog).getByRole("alert").textContent).toBe(reason);
    const confirm = within(dialog).getByRole("button", {
      name: "Confirm import",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.getAttribute("aria-describedby")).toBe("mdl-confirm-reason");
    expect(document.getElementById("mdl-confirm-reason")!.textContent).toBe(
      reason,
    );
  });
});

describe("scope selector and packs", () => {
  it("lists bb's projects as the page finds them, reads the chosen scope and shows pack all", async () => {
    state.projects = [{ id: "proj_plain", name: "Plain project" }];
    await open();
    await screen.findByText("Needs attention");
    fireEvent.change(screen.getByLabelText("Scope"), {
      target: { value: "proj_plain" },
    });
    await waitFor(() =>
      expect(
        state.call.mock.calls.some((c) => c[1]?.projectId === "proj_plain"),
      ).toBe(true),
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Packs/ }));
    const table = await screen.findByRole("table", { name: "Packs" });
    expect(within(table).getByText("all")).toBeTruthy();
    expect(screen.getByText(/Mirror mode has one pack/)).toBeTruthy();
  });
});

describe("after cutover (task 3.3)", () => {
  it("Confirm import copies the files into Models; the page stays in mirror mode and reads nothing new", async () => {
    await open(importable());
    await screen.findByText("Needs attention");
    const before = await tree(dataDir);
    fireEvent.click(screen.getByRole("button", { name: "Import…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Import preview",
    });
    await within(dialog).findByRole("table", { name: "Import preview" });
    expect(within(dialog).getByText(/terra forked/)).toBeTruthy();
    const confirm = within(dialog).getByRole("button", {
      name: "Confirm import",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await screen.findByText(/^Imported .*\. Source unchanged\./);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByText(/Read-only: showing WProjects profiles\./),
    ).toBeTruthy();
    expect(new Set(methods())).toEqual(
      new Set(["effective", "importPreview", "importConfirm"]),
    );
    expect(await tree(dataDir)).toEqual(before);
    // The next dry run reports the import.
    fireEvent.click(screen.getByRole("button", { name: "Import…" }));
    const again = await screen.findByRole("dialog", { name: "Import preview" });
    await within(again).findByText(/^Imported .*\. Source unchanged\.$/);
    expect(
      within(again).getByText(/0 kept from Models · 0 taken from WProjects/),
    ).toBeTruthy();
  });

  it("drops the banner, edits a global card through the form, and shows a refusal as the server words it", async () => {
    await cutover();
    await screen.findByRole("button", { name: "Release authority…" });
    expect(
      screen.queryByText(/Read-only: showing WProjects profiles/),
    ).toBeNull();
    fireEvent.click(await cardButton("quick"));
    const detail = await detailOf("quick");
    fireEvent.click(within(detail).getByRole("button", { name: "Edit" }));
    const form = await screen.findByRole("dialog", { name: "Card editor" });
    fireEvent.change(within(form).getByLabelText("Name"), {
      target: { value: "Quick (edited)" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save card" }));
    await screen.findByText(/^Saved\. Revision \d+\.$/);
    expect(screen.queryByRole("dialog", { name: "Card editor" })).toBeNull();
    expect(
      (await service.effective({})).cards.find((c) => c.id === "quick")!.name,
    ).toBe("Quick (edited)");
    await screen.findByRole("button", { name: "Quick (edited)" });
    // An invalid card is refused and the form stays open.
    fireEvent.click(
      within(await detailOf("quick")).getByRole("button", { name: "Edit" }),
    );
    const again = await screen.findByRole("dialog", { name: "Card editor" });
    fireEvent.change(within(again).getByLabelText("Name"), {
      target: { value: "" },
    });
    fireEvent.click(within(again).getByRole("button", { name: "Save card" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/name/i);
    expect(screen.getByRole("dialog", { name: "Card editor" })).toBeTruthy();
  });

  it("a stale page is refused with revision-conflict and writes nothing", async () => {
    await cutover();
    fireEvent.click(await cardButton("quick"));
    const detail = await detailOf("quick");
    // Another writer (the CLI) edits after the page read the catalog.
    const { revision } = await service.revision();
    expect(
      (
        await service.edit(
          {
            revision,
            op: { kind: "setEnabled", id: "designer", enabled: false },
          },
          CLIENT,
          PAGE,
        )
      ).ok,
    ).toBe(true);
    const after = await service.catalog();
    fireEvent.click(within(detail).getByRole("button", { name: "Disable" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/The catalog changed/);
    const now = await service.catalog();
    expect(now.cards).toEqual(after.cards);
  });

  it("project scope: a Synced card forks; the fork edits and promotes through a confirmation with its diff; a fork reverts", async () => {
    state.projects = [{ id: "proj_plain", name: "Plain project" }];
    await cutover();
    await screen.findByRole("button", { name: "Release authority…" });
    fireEvent.change(screen.getByLabelText("Scope"), {
      target: { value: "proj_plain" },
    });
    await waitFor(() =>
      expect(
        state.call.mock.calls.some((c) => c[1]?.projectId === "proj_plain"),
      ).toBe(true),
    );
    fireEvent.click(await cardButton("builder"));
    let detail = await detailOf("builder");
    expect(within(detail).queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "Fork" }));
    await screen.findByText(/^Saved\./);
    detail = await detailOf("builder");
    await within(detail).findByRole("button", { name: "Revert" });
    fireEvent.click(within(detail).getByRole("button", { name: "Edit" }));
    const form = await screen.findByRole("dialog", { name: "Card editor" });
    fireEvent.change(within(form).getByLabelText("Name"), {
      target: { value: "Builder (plain)" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save card" }));
    await waitFor(async () =>
      expect(
        (await service.effective({ projectId: "proj_plain" })).cards.find(
          (c) => c.id === "builder",
        )!.name,
      ).toBe("Builder (plain)"),
    );
    expect(
      (await service.effective({})).cards.find((c) => c.id === "builder")!.name,
    ).not.toBe("Builder (plain)");
    fireEvent.click(
      within(await detailOf("builder")).getByRole("button", {
        name: "Promote",
      }),
    );
    const promote = await screen.findByRole("dialog", { name: "Promote" });
    expect(
      within(promote).getByRole("table", { name: "Promote diff" }).textContent,
    ).toContain("name");
    fireEvent.click(within(promote).getByRole("button", { name: "Promote" }));
    await waitFor(async () =>
      expect(
        (await service.effective({})).cards.find((c) => c.id === "builder")!
          .name,
      ).toBe("Builder (plain)"),
    );
    // A promoted fork leaves the project following the global card again.
    await waitFor(async () =>
      expect(
        (await service.effective({ projectId: "proj_plain" })).cards.find(
          (c) => c.id === "builder",
        )!.source,
      ).toBe("synced"),
    );
    fireEvent.click(
      await within(await detailOf("builder")).findByRole("button", {
        name: "Fork",
      }),
    );
    fireEvent.click(
      await within(await detailOf("builder")).findByRole("button", {
        name: "Revert",
      }),
    );
    const revert = await screen.findByRole("dialog", {
      name: "Confirm change",
    });
    fireEvent.click(within(revert).getByRole("button", { name: "Revert" }));
    await waitFor(async () =>
      expect(
        (await service.effective({ projectId: "proj_plain" })).cards.find(
          (c) => c.id === "builder",
        )!.source,
      ).toBe("synced"),
    );
  });

  it("hides a card in a project and shows it again from the hidden list", async () => {
    state.projects = [{ id: "proj_plain", name: "Plain project" }];
    await cutover();
    await screen.findByRole("button", { name: "Release authority…" });
    fireEvent.change(screen.getByLabelText("Scope"), {
      target: { value: "proj_plain" },
    });
    fireEvent.click(await cardButton("designer"));
    fireEvent.click(
      within(await detailOf("designer")).getByRole("button", { name: "Hide" }),
    );
    const hidden = await screen.findByRole("region", { name: "Hidden cards" });
    expect(hidden.textContent).toContain("designer");
    fireEvent.click(within(hidden).getByRole("button", { name: "Show" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Hidden cards" })).toBeNull(),
    );
  });

  it("packs: the global default pack and a project's pack are chosen on the Packs tab", async () => {
    state.projects = [{ id: "proj_plain", name: "Plain project" }];
    await cutover();
    await screen.findByRole("button", { name: "Release authority…" });
    fireEvent.click(screen.getByRole("tab", { name: /Packs/ }));
    const table = await screen.findByRole("table", { name: "Packs" });
    expect(within(table).getAllByRole("row").length).toBeGreaterThan(2);
    const global = screen.getByLabelText(
      "Default pack (every project without its own pack)",
    ) as HTMLSelectElement;
    expect(global.value).toBe("all");
    // Imported projects carry no pack: the confirmation counts them.
    const inherit = Object.values((await service.catalog()).projects).filter(
      (p) => !p.pack,
    ).length;
    expect(inherit).toBeGreaterThan(1);
    fireEvent.change(global, { target: { value: "roles" } });
    const ask = await screen.findByRole("dialog", { name: "Confirm change" });
    expect(ask.textContent).toContain(
      `Every project without its own pack reads the default pack: ${inherit} projects with rows here`,
    );
    fireEvent.click(
      within(ask).getByRole("button", { name: "Use as default" }),
    );
    await waitFor(async () =>
      expect((await service.catalog()).defaultPack).toBe("roles"),
    );
    fireEvent.change(screen.getByLabelText("Scope"), {
      target: { value: "proj_plain" },
    });
    const select = (await screen.findByLabelText(
      "This project uses",
    )) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "roles" } });
    await waitFor(async () =>
      expect((await service.effective({ projectId: "proj_plain" })).pack).toBe(
        "roles",
      ),
    );
  });

  it("re-import after a rollback lists the rows changed in both; Confirm waits for every choice", async () => {
    const files = importable();
    await cutover(files);
    await screen.findByRole("button", { name: "Release authority…" });
    const quick = (await service.catalog()).cards.find(
      (c) => c.id === "quick",
    )!;
    const { revision } = await service.revision();
    await service.edit(
      {
        revision,
        op: { kind: "saveCard", card: { ...quick, name: "Quick (Models)" } },
      },
      CLIENT,
      PAGE,
    );
    fireEvent.click(screen.getByRole("button", { name: "Release authority…" }));
    const release = await screen.findByRole("dialog", {
      name: "Release authority",
    });
    expect(release.textContent).toContain(
      "WProjects adopted Models in this load",
    );
    fireEvent.click(
      within(release).getByRole("button", { name: "Release authority" }),
    );
    await screen.findByText(/Models mirrors WProjects again/);
    await screen.findByText(/Read-only: showing WProjects profiles\./);
    expect(service.mode()).toBe("mirror");
    const global = structuredClone(files["profiles.json"]);
    global.profiles.find((c: Json) => c.id === "quick").name =
      "Quick (WProjects)";
    global.profiles.find((c: Json) => c.id === "designer").name =
      "Designer (WProjects)";
    await writeFile(join(dataDir, "profiles.json"), fileText(global));

    fireEvent.click(screen.getByRole("button", { name: "Import…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Import preview",
    });
    await within(dialog).findByText(/The WProjects files changed since\./);
    expect(
      within(dialog).getByText(
        "0 kept from Models · 1 taken from WProjects · 1 changed in both",
      ),
    ).toBeTruthy();
    const rows = within(dialog).getByRole("table", { name: "Changed in both" });
    expect(rows.textContent).toContain("name: Quick (Models)");
    expect(rows.textContent).toContain("name: Quick (WProjects)");
    expect(rows.textContent).not.toContain("recommendedUse");
    const confirm = within(dialog).getByRole("button", {
      name: "Confirm import",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(
      within(dialog).getByText(
        "Choose Keep Models or Take WProjects for 1 row.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(rows).getByRole("radio", { name: "Keep Models" }));
    // The server checks the new choice before Confirm is enabled.
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await screen.findByText(
      /^Imported .*\. Source unchanged\. \d+ kept from Models, 1 taken from WProjects, 1 chosen by you\.$/,
    );
    const { fingerprint } = await service.importPreview();
    await service.adopt({ importFingerprint: fingerprint }, WPROJECTS);
    const cards = (await service.effective({})).cards;
    expect(cards.find((c) => c.id === "quick")!.name).toBe("Quick (Models)");
    expect(cards.find((c) => c.id === "designer")!.name).toBe(
      "Designer (WProjects)",
    );
  });

  it("an empty catalog offers the four templates; a template creates its cards and default", async () => {
    await cutover({});
    await screen.findByText("No model cards yet.");
    fireEvent.click(
      screen.getByRole("button", { name: "Start from a template…" }),
    );
    const picker = await screen.findByRole("dialog", { name: "Templates" });
    expect(
      within(picker)
        .getAllByRole("button", { name: /^Apply / })
        .map((b) => b.textContent),
    ).toEqual(["Apply low-cost", "Apply default", "Apply claude", "Apply gpt"]);
    fireEvent.click(
      within(picker).getByRole("button", { name: "Apply default" }),
    );
    await screen.findByText(/^Saved\./);
    const data = await service.effective({});
    expect(data.cards.length).toBeGreaterThan(0);
    expect(data.default).toBe("general");
    expect(screen.queryByText("No model cards yet.")).toBeNull();
  });

  it("a draft keeps the revision it opened on: a refresh does not rebase it, and Save is refused without overwriting", async () => {
    await cutover();
    fireEvent.click(await cardButton("quick"));
    fireEvent.click(
      within(await detailOf("quick")).getByRole("button", { name: "Edit" }),
    );
    const form = await screen.findByRole("dialog", { name: "Card editor" });
    fireEvent.change(within(form).getByLabelText("Name"), {
      target: { value: "Quick (page)" },
    });
    // The CLI edits the same card while the draft is open; the page then refreshes on focus.
    const quick = (await service.catalog()).cards.find(
      (c) => c.id === "quick",
    )!;
    const { revision } = await service.revision();
    expect(
      (
        await service.edit(
          {
            revision,
            op: { kind: "saveCard", card: { ...quick, name: "Quick (CLI)" } },
          },
          CLIENT,
          PAGE,
        )
      ).ok,
    ).toBe(true);
    fireEvent.focus(window);
    await waitFor(() =>
      expect(
        document.querySelector('tr[data-card="quick"]')?.textContent,
      ).toContain("Quick (CLI)"),
    );
    for (let i = 0; i < 2; i++) {
      fireEvent.click(within(form).getByRole("button", { name: "Save card" }));
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toMatch(
          /The catalog changed/,
        ),
      );
      expect(
        (await service.catalog()).cards.find((c) => c.id === "quick")!.name,
      ).toBe("Quick (CLI)");
    }
    expect(screen.getByRole("dialog", { name: "Card editor" })).toBeTruthy();
    const edits = state.call.mock.calls.filter((c) => c[0] === "edit");
    expect(edits.map((c) => c[1].revision)).toEqual([revision, revision]);
  });

  it("resets a project and clears the global catalog through a confirmation, like the CLI", async () => {
    state.projects = [{ id: "proj_plain", name: "Plain project" }];
    await cutover();
    const { revision } = await service.revision();
    await service.edit(
      { revision, op: { kind: "fork", projectId: "proj_plain", id: "lead" } },
      CLIENT,
      PAGE,
    );
    fireEvent.change(await screen.findByLabelText("Scope"), {
      target: { value: "proj_plain" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Reset project…" }),
    );
    const ask = await screen.findByRole("dialog", { name: "Confirm change" });
    expect(ask.textContent).toContain("Its pack is kept.");
    fireEvent.click(within(ask).getByRole("button", { name: "Reset project" }));
    await screen.findByText(/^Saved\./);
    const plain = await service.effective({ projectId: "proj_plain" });
    expect(plain.cards.find((c) => c.id === "lead")!.source).toBe("synced");
    const reset = state.call.mock.calls.find((c) => c[0] === "edit")!;
    expect(reset[1].op).toEqual({ kind: "reset", projectId: "proj_plain" });

    fireEvent.change(screen.getByLabelText("Scope"), {
      target: { value: "" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Clear catalog…" }),
    );
    const clear = await screen.findByRole("dialog", { name: "Confirm change" });
    fireEvent.click(
      within(clear).getByRole("button", { name: "Clear catalog" }),
    );
    await screen.findByText("No model cards yet.");
    expect((await service.catalog()).cards).toEqual([]);
  });

  it("re-import problems follow the owner's choices: Take WProjects on the default resolves a deleted default with no Keep Models", async () => {
    const files = importable();
    await cutover(files);
    await screen.findByRole("button", { name: "Release authority…" });
    // Models sets default sol; WProjects sets default terra and deletes sol.
    const { revision } = await service.revision();
    expect(
      (
        await service.edit(
          { revision, op: { kind: "setDefault", id: "sol" } },
          CLIENT,
          PAGE,
        )
      ).ok,
    ).toBe(true);
    expect((await service.releaseAuthority(CLIENT, PAGE)).ok).toBe(true);
    const global = structuredClone(files["profiles.json"]);
    global.default = "terra";
    global.profiles = global.profiles.filter((c: Json) => c.id !== "sol");
    await writeFile(join(dataDir, "profiles.json"), fileText(global));
    fireEvent.click(screen.getByRole("button", { name: "Import…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Import preview",
    });
    const rows = await within(dialog).findByRole("table", {
      name: "Changed in both",
    });
    // Unchosen, the default counts as Keep Models: sol would stay the default of a pack without it.
    expect(
      within(dialog).getByRole("region", { name: "Would break" }).textContent,
    ).toContain("Pack all would keep default sol");
    const confirm = within(dialog).getByRole("button", {
      name: "Confirm import",
    }) as HTMLButtonElement;
    fireEvent.click(
      within(
        within(rows).getByRole("radiogroup", {
          name: "Choice for global:default",
        }),
      ).getByRole("radio", { name: "Take WProjects" }),
    );
    // The server's check for this choice finds nothing broken: no Keep Models for sol is asked.
    await waitFor(() => expect(confirm.disabled).toBe(false));
    expect(
      within(dialog).queryByRole("region", { name: "Would break" }),
    ).toBeNull();
    fireEvent.click(confirm);
    await screen.findByText(
      /^Imported .*\. Source unchanged\. 0 kept from Models, 1 taken from WProjects, 1 chosen by you\.$/,
    );
    const catalog = await service.catalog();
    expect(catalog.cards.some((c) => c.id === "sol")).toBe(false);
    expect(catalog.packs.find((p) => p.id === "all")!.default).toBe("terra");
    expect(
      state.call.mock.calls.some(
        (c) =>
          c[0] === "importPreview" &&
          c[1]?.choices?.["global:default"] === "source",
      ),
    ).toBe(true);
  });

  it("re-import lists a reference the merge would break; Confirm waits for Keep Models on its row", async () => {
    const files = importable();
    await cutover(files);
    await screen.findByRole("button", { name: "Release authority…" });
    expect((await service.releaseAuthority(CLIENT, PAGE)).ok).toBe(true);
    const global = structuredClone(files["profiles.json"]);
    global.profiles = global.profiles.filter((c: Json) => c.id !== "astra");
    await writeFile(join(dataDir, "profiles.json"), fileText(global));
    fireEvent.click(screen.getByRole("button", { name: "Import…" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Import preview",
    });
    const broken = await within(dialog).findByRole("region", {
      name: "Would break",
    });
    expect(broken.textContent).toContain(
      "Pack routing would keep default astra",
    );
    expect(
      within(dialog).getByText(
        "Authority was released after this import: WProjects adopts again only after a new import.",
      ),
    ).toBeTruthy();
    const confirm = within(dialog).getByRole("button", {
      name: "Confirm import",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(
      within(dialog).getByText("Resolve 1 reference the import would break."),
    ).toBeTruthy();
    fireEvent.click(
      within(broken).getByRole("checkbox", {
        name: "Keep Models for global:card:astra",
      }),
    );
    await waitFor(() => expect(confirm.disabled).toBe(false));
    // The kept row stays listed, checked, so the choice can be undone.
    expect(
      (
        within(broken).getByRole("checkbox", {
          name: "Keep Models for global:card:astra",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    fireEvent.click(confirm);
    await screen.findByText(
      /^Imported .*\. Source unchanged\. 1 kept from Models, 0 taken from WProjects\.$/,
    );
    expect((await service.catalog()).cards.some((c) => c.id === "astra")).toBe(
      true,
    );
  });
});

describe("view model", () => {
  it("truncates messages to 200 characters and never shows a full secret path", () => {
    const long = `ACP agent exited (code 1): could not read secret /home/someone/.config/secrets/pool/api-key.json ${"x".repeat(300)}`;
    const text = safeMessage(long);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).not.toContain("/home/someone/.config");
    expect(safeMessage("lookup secret://vault/team/pool/key failed")).toContain(
      "…/pool/key",
    );
  });

  it("an empty result has an empty attention list", async () => {
    dataDir = await writeFiles(healthy());
    const counted = countingSource();
    const svc = new ModelsService(dataDir, counted.source, memoryRevision());
    expect(attention(await svc.effective({}))).toEqual([]);
  });
});
