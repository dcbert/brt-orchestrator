// @vitest-environment jsdom
import type { AdviceLog, Machine, Run, Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../testing/fixtures.ts";
import { renderWithFeed } from "../testing/render.tsx";
import { BoardPage } from "./board/Board.tsx";
import { FleetPage } from "./fleet/Fleet.tsx";
import { SettingsPage } from "./settings/Settings.tsx";
import { forgetRunFilter } from "./shared/useRunFilter.ts";

let log: AdviceLog;
let entries: { rule: string; entry: string }[] = [];
let patches: unknown[] = [];
let listed: Machine[] = [];
let failures: unknown[] = [];
let failuresAsked = 0;

beforeEach(() => {
  localStorage.clear();
  forgetRunFilter();
  window.location.hash = "";
  log = { dismissed: [], counts: {} };
  entries = [];
  patches = [];
  failures = [];
  failuresAsked = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url === "/api/advice") return new Response(JSON.stringify(log), { status: 200 });
    if (url === "/api/advice/log") {
      entries.push({ rule: body.rule, entry: body.entry });
      return new Response(null, { status: 204 });
    }
    if (url === "/api/advice/fetch-failures") {
      failuresAsked++;
      return new Response(JSON.stringify({ machines: failures }), { status: 200 });
    }
    if (url === "/api/machines") return new Response(JSON.stringify(listed), { status: 200 });
    if (url === "/api/machines/a" && init.method === "PATCH") {
      patches.push(body);
      return new Response(JSON.stringify({ ...listed[0], ...body }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const sandbox = { gates: true, sessions: true, dedicated_user: true };
const atlas = machine({ id: "a", hostname: "atlas", capacity: 3, slot_limit: 1, sandbox, capabilities: ["ticket_comment"] });
const lynx = machine({ id: "l", hostname: "lynx", repos: ["web"], sandbox, capabilities: [] });
const working = run({ id: "w", machine_id: "a", created_at: ago(30), updated_at: ago(30) });
const waits = run({ id: "q", state: "queued", machine_id: null, session_id: null, created_at: ago(10), updated_at: ago(10) });
const settings = (over: Partial<Settings> = {}): Settings => ({ repo_limits: {}, templates: [], ...over });
const page = (ui: ReactNode, over: { machines?: Machine[]; runs?: Run[]; settings?: Settings } = {}) => {
  listed = over.machines ?? [atlas, lynx];
  return renderWithFeed(<main id="page" tabIndex={-1}>{ui}</main>, { machines: listed, runs: [working, waits], settings: settings(), ...over });
};
const blocks = () => screen.queryAllByRole("region", { name: "Suggestion" });
const shown = () => screen.findByRole("region", { name: "Suggestion" });
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));
const use = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("the suggestion of the Board", () => {
  it("shows one line under the header, and its button opens the Fleet page at the slot limit", async () => {
    page(<BoardPage />);
    const el = await shown();
    expect(blocks()).toHaveLength(1);
    expect(el.textContent).toContain("atlas could take it, but its slot limit is 1 and its runner offers 3 slots.");
    expect(within(el).getByRole("heading", { level: 2, name: "Suggestion" })).toBeTruthy();
    expect(el.compareDocumentPosition(screen.getByTestId("board")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    use("Open the slot limit of atlas");
    expect(window.location.hash).toBe("#/fleet?slot_limit=a");
    cleanup();
    page(<FleetPage />);
    const panel = within(await screen.findByRole("dialog", { name: "atlas" }));
    expect((panel.getByRole("textbox", { name: "Slot limit" }) as HTMLInputElement).value).toBe("1");
    expect(patches).toEqual([]);
    fireEvent.click(panel.getByRole("button", { name: "Cancel" }));
    expect(panel.queryByRole("textbox", { name: "Slot limit" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "atlas" })).toBeTruthy();
    expect(window.location.hash).toBe("#/fleet");
  });

  it("opens the limit of the repo in Settings", async () => {
    page(<BoardPage />, { machines: [{ ...atlas, slot_limit: undefined }], settings: settings({ repo_limits: { solar: 1 } }) });
    await shown();
    use("Open the repo limits");
    cleanup();
    page(<SettingsPage />, { machines: [atlas], settings: settings({ repo_limits: { solar: 1 } }) });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Limit for solar" })));
    expect(screen.queryByTestId("save-bar")).toBeNull();
  });

  it("goes away after Not useful and leaves the focus on the page", async () => {
    page(<BoardPage />);
    await shown();
    use("Not useful");
    await waitFor(() => expect(blocks()).toHaveLength(0));
    expect(document.activeElement).toBe(document.getElementById("page"));
    expect(entries.map((e) => e.entry)).toEqual(["shown", "dismissed"]);
  });

  it("is silent before the settings are there, and with its rule off", async () => {
    page(<BoardPage />, { settings: undefined as unknown as Settings });
    await settle();
    expect(blocks()).toHaveLength(0);
    cleanup();
    page(<BoardPage />, { settings: settings({ advice: { enabled: true, rules: { "queue.slot_limit": false } } }) });
    await settle();
    expect(blocks()).toHaveLength(0);
  });
});

describe("the suggestion of the Fleet page", () => {
  it("shows the first of two in one line and in the panel of its machine only, and saves nothing by itself", async () => {
    page(<FleetPage />);
    await shown();
    expect(blocks()).toHaveLength(1);
    use("lynx");
    expect(within(screen.getByRole("dialog", { name: "lynx" })).queryByText("Suggestion")).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    use("atlas");
    const panel = within(screen.getByRole("dialog", { name: "atlas" }));
    expect(panel.getByRole("heading", { level: 3, name: "Suggestion" })).toBeTruthy();
    fireEvent.click(panel.getByRole("button", { name: "Open the slot limit of atlas" }));
    const field = panel.getByRole("textbox", { name: "Slot limit" });
    expect(patches).toEqual([]);
    fireEvent.change(field, { target: { value: "2" } });
    fireEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches).toEqual([{ slot_limit: 2 }]));
    await waitFor(() => expect(panel.queryByRole("textbox", { name: "Slot limit" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "atlas" })).toBeTruthy();
  });

  it("can open the slot limit again after the panel was closed", async () => {
    page(<FleetPage />);
    await shown();
    for (let i = 0; i < 2; i++) {
      use("Open the slot limit of atlas");
      expect(within(screen.getByRole("dialog", { name: "atlas" })).getByRole("textbox", { name: "Slot limit" })).toBeTruthy();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  });

  it("links the upgrade guide for an older runner", async () => {
    page(<FleetPage />, { runs: [] });
    const link = within(await shown()).getByRole("link", { name: "Open the upgrade guide" });
    expect(link.getAttribute("href")).toMatch(/docs\/guides\/upgrading\.md#steps$/);
    expect(link.getAttribute("target")).toBe("_blank");
    use("lynx");
    expect(within(screen.getByRole("dialog", { name: "lynx" })).getByRole("link", { name: "Open the upgrade guide" })).toBeTruthy();
  });

  it("goes to the preflight button of a machine that could not fetch, and starts nothing", async () => {
    failures = [{ machine_id: "a", runs: 2, last_at: ago(20) }];
    const able = { ...atlas, slot_limit: undefined, capabilities: ["preflight_run"] };
    const stopped = ["s1", "s2"].map((id) => run({ id, kind: "ticket", prompt: undefined, ticket: { number: 1 }, state: "failed", updated_at: ago(20) }));
    page(<FleetPage />, { machines: [able], runs: stopped });
    await shown();
    for (let i = 0; i < 2; i++) {
      fireEvent.click(within(document.getElementById("page") as HTMLElement).getByRole("button", { name: "Go to the preflight of atlas", hidden: true }));
      const button = within(screen.getByRole("dialog", { name: "atlas" })).getByRole("button", { name: /Run preflight now/ });
      await waitFor(() => expect(document.activeElement).toBe(button));
      fireEvent.keyDown(button, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    expect(patches).toEqual([]);
  });

  it("does not ask for the failed fetches again at each change of a run", async () => {
    const stopped = (id: string, state: Run["state"]) => run({ id, kind: "ticket", prompt: undefined, ticket: { number: 1 }, state, updated_at: ago(20) });
    const { store } = page(<FleetPage />, { runs: [stopped("s1", "failed"), stopped("s2", "running")] });
    await waitFor(() => expect(failuresAsked).toBe(1));
    act(() => store.upsertRun(stopped("s2", "failed")));
    act(() => store.upsertRun(stopped("s3", "failed")));
    await settle();
    expect(failuresAsked).toBe(1);
  });

  it("says in the open slot limit form that another person changed the limit", async () => {
    window.location.hash = "#/fleet?slot_limit=a";
    const { store } = page(<FleetPage />);
    const box = () => screen.getByRole("textbox", { name: "Slot limit" }) as HTMLInputElement;
    act(() => store.upsertMachine({ ...atlas, slot_limit: 3 }));
    expect(box().value).toBe("3");
    expect(screen.getByText("The limit was changed to 3 while this was open.")).toBeTruthy();
    fireEvent.change(box(), { target: { value: "7" } });
    act(() => store.upsertMachine({ ...atlas, slot_limit: 2 }));
    expect(box().value).toBe("7");
    expect(screen.getByText("The limit was changed to 2 while this was open.")).toBeTruthy();
  });

  it("leaves the markers and the row of every machine as they are", async () => {
    const rows = () => [...document.querySelectorAll("[data-machine-id]")].map((el) => el.outerHTML.replace(/(id|aria-controls)="radix[^"]*"/g, ""));
    const machines = [atlas, { ...lynx, sandbox: undefined }];
    page(<FleetPage />, { machines });
    await shown();
    const withOne = rows();
    cleanup();
    page(<FleetPage />, { machines, settings: settings({ advice: { enabled: false, rules: {} } }) });
    await settle();
    expect(blocks()).toHaveLength(0);
    expect(rows()).toEqual(withOne);
    expect(withOne.join()).toContain('data-marker="sandbox_not_reported"');
  });
});
