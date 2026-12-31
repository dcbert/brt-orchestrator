// @vitest-environment jsdom
import type { Machine, Project, Run, Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { hubUrl, installCommands } from "./Enrol.tsx";
import { FleetPage } from "./Fleet.tsx";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let gets = 0;
// What GET /api/machines answers; the page loads it on open and after a removal.
let listed: Machine[] = [];
let reply: (call: Call) => { status: number; body?: unknown } = () => ({ status: 200, body: {} });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  calls = [];
  gets = 0;
  listed = fleet;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    if (call.method === "GET" && url === "/api/machines") {
      gets += 1;
      return new Response(JSON.stringify(listed), { status: 200 });
    }
    calls.push(call);
    const { status, body } = reply(call);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  });
  localStorage.clear();
  window.location.hash = "#/fleet";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The page reads the same standing clock, so an age does not change while a slow machine works through this file.
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const fleet: Machine[] = [
  machine({ id: "atlas", hostname: "atlas", labels: ["gpu"], repos: ["solar", "a", "b", "c", "d", "e"], capacity: 2, active_runs: ["r1"], claude_code_version: "2.4.0" }),
  machine({ id: "kestrel", hostname: "kestrel", draining: true, repos: ["photobook"], capabilities: [] }),
  machine({ id: "forge", hostname: "forge", online: false, last_seen: ago(3 * 60_000), repos: ["puzzle"] }),
  machine({ id: "old", hostname: "old-laptop", online: false, enabled: false, last_seen: ago(26 * 3_600_000) }),
];
const runs = [run({ id: "r1", machine_id: "atlas", prompt: "Fix the flaky test" }), run({ id: "q1", state: "queued", machine_id: null, session_id: null, repo: "puzzle" })];

const rowEl = (id: string) => {
  const el = document.querySelector<HTMLElement>(`[data-machine-id="${id}"]`);
  if (!el) throw new Error(`no row ${id}`);
  return el;
};
// The one line of a machine in the list.
const card = (id: string) => within(rowEl(id));

// The detail panel of a machine, opened from its name. `all` also opens "Show N more".
const panelEl = (id: string, all = false) => {
  const name = card(id).getByRole("heading").textContent ?? id;
  fireEvent.click(card(id).getByRole("button", { name }));
  const el = screen.getByRole("dialog", { name });
  if (all) {
    const more = within(el).queryByRole("button", { name: /^Show \d+ more$/ });
    if (more) fireEvent.click(more);
  }
  return el;
};
const panel = (id: string, all = false) => within(panelEl(id, all));
// The health markers of a row, by id and text.
const markers = (id: string) => [...rowEl(id).querySelectorAll("[data-marker]")].map((el) => `${el.getAttribute("data-marker")}: ${el.textContent}`);
const closePanel = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

describe("FleetPage", () => {
  it("shows each machine's state in words, sorted online first", () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    const names = [...document.querySelectorAll("[data-machine-id]")].map((el) => el.getAttribute("data-machine-id"));
    expect(names).toEqual(["atlas", "kestrel", "forge", "old"]);
    expect(card("atlas").getByText("Online")).toBeTruthy();
    expect(card("kestrel").getByText("Draining")).toBeTruthy();
    expect(card("forge").getByText("Offline")).toBeTruthy();
    expect(card("forge").getByText("· last seen 3 min ago")).toBeTruthy();
    expect(card("old").getByText("Disabled")).toBeTruthy();
    expect(card("atlas").getByRole("meter").getAttribute("aria-valuenow")).toBe("1");
    expect(markers("forge")).toEqual(["sandbox_not_reported: Sandbox not reported", "blocked_queue: 1 queued run can only run on this machine"]);

    let details = panel("atlas", true);
    expect(details.getByText("Fix the flaky test").closest("a")?.getAttribute("href")).toBe("#/runs/r1");
    expect(details.getByText("+3 more")).toBeTruthy();
    expect(details.getByText("2.4.0")).toBeTruthy();
    expect(details.getByText("ticket runs")).toBeTruthy();
    expect(details.queryByRole("button", { name: "Remove" })).toBeNull();
    closePanel();
    expect(panel("kestrel").getByText("prompt runs only")).toBeTruthy();
    closePanel();
    details = panel("forge");
    expect(details.getByText("1 queued run can only run on this machine")).toBeTruthy();
    expect(details.getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("sums the fleet up at the top and counts only online machines that need a look", () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Fleet: 1 of 4 slots in use");
    expect(screen.getByTestId("fleet-summary").textContent).toBe("2 of 4 machines online. atlas and kestrel need a look. forge is offline.");
    expect(within(screen.getByTestId("fleet-queue")).getByRole("heading").textContent).toBe("1 run waits for a slot");
    expect(markers("atlas")).toEqual(["sandbox_not_reported: Sandbox not reported"]);
    expect(card("forge").getByTestId("machine-health").textContent).toBe("Last report:Sandbox not reported1 queued run can only run on this machine");
    expect(card("old").getByTestId("machine-health").textContent).toBe("Last report:Sandbox not reported");
  });

  it("says in words that no machine is online, and that waiting runs start by themselves", () => {
    renderWithFeed(<FleetPage />, { machines: fleet.map((m) => ({ ...m, online: false })), runs: [] });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No machine is online");
    expect(screen.getByTestId("fleet-summary").textContent).toBe("0 of 4 machines online. Waiting runs start by themselves when the runner on a machine connects.");
  });

  it("says how many runs are over the limit, gives a waiting run one action, and keeps the rules behind a fold", () => {
    const full = machine({ id: "a", hostname: "a", capacity: 2, slot_limit: 1 });
    const busy = [run({ id: "r1", machine_id: "a", state: "running" }), run({ id: "r2", machine_id: "a", state: "running" }), run({ id: "q", state: "queued", queued_reason: "the repo solar is at its limit of 1 run" })];
    renderWithFeed(<FleetPage />, { machines: [full], runs: busy });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Fleet: 2 runs on 1 slot, 1 over the limit");
    const queue = within(screen.getByTestId("fleet-queue"));
    expect(queue.getByText("The repo solar is at its limit of 1 run")).toBeTruthy();
    expect(queue.getByRole("link", { name: "Change the limit of solar" }).getAttribute("href")).toBe("#/settings?section=repo-limits&limit_of=solar");
    expect(queue.getByRole("button", { name: "How the queue works" }).getAttribute("aria-expanded")).toBe("false");
  });

  describe("opened from a waiting run", () => {
    const has = (id: string, over: Partial<Machine> = {}) => machine({ id, hostname: id, repos: ["solar"], ...over });
    const three = [has("a"), has("b", { draining: true }), has("c", { repos: ["web"], workspace: "work", capabilities: ["workspace"] })];
    const rows = () => within(screen.getByRole("list", { name: "Machines" })).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    const go = (hash: string) =>
      act(() => {
        window.location.hash = hash;
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
    beforeEach(() => {
      listed = three;
    });
    afterEach(() => {
      window.location.hash = "";
    });

    it("shows only the machines that have its repo or its workspace, also when the page is open already", () => {
      renderWithFeed(<FleetPage />, { machines: three, runs: [] });
      expect(rows()).toEqual(["a", "b", "c"]);
      expect(screen.queryByTestId("fleet-only")).toBeNull();
      go("#/fleet?with_repo=solar");
      expect(rows()).toEqual(["a", "b"]);
      expect(screen.getByTestId("fleet-only").textContent).toBe("2 of 3 machines have the repo solar.Show every machine");
      expect(document.activeElement).toBe(screen.getByTestId("fleet-only"));
      go("#/fleet?with_workspace=work");
      expect(rows()).toEqual(["c"]);
      expect(screen.getByTestId("fleet-only").textContent).toContain("1 of 3 machines has the workspace work.");
      expect(screen.getByRole("link", { name: "Show every machine" }).getAttribute("href")).toBe("#/fleet");
      screen.getByRole("link", { name: "Show every machine" }).focus();
      go("#/fleet");
      expect(rows()).toEqual(["a", "b", "c"]);
      // The link is gone: the keyboard stays at the list.
      expect(document.activeElement).toBe(screen.getByRole("list", { name: "Machines" }));
    });

    it("shows every machine when none has the repo", () => {
      window.location.hash = "#/fleet?with_repo=gone";
      renderWithFeed(<FleetPage />, { machines: three, runs: [] });
      expect(rows()).toEqual(["a", "b", "c"]);
      expect(screen.getByTestId("fleet-only").textContent).toBe("No machine has the repo gone.");
    });

    it("opens the draining machine with the button that resumes it, and the slot limit, each on its address", async () => {
      renderWithFeed(<FleetPage />, { machines: three, runs: [] });
      go("#/fleet?resume=b");
      const dialog = await screen.findByRole("dialog", { name: "b" });
      await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Resume" })));
      expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(window.location.hash).toBe("#/fleet");
      go("#/fleet?slot_limit=a");
      expect(within(await screen.findByRole("dialog", { name: "a" })).getByRole("textbox", { name: "Slot limit" })).toBeTruthy();
    });
  });

  it("names every problem in the row, safety first", () => {
    const busy = machine({
      id: "busy",
      hostname: "busy",
      sandbox: { gates: false, sessions: false, dedicated_user: false },
      repos: ["solar", "web", "api"],
      preflight: {
        finished_at: ago(60_000),
        duration_ms: 5,
        checks: [
          { id: "gates", repo: "web", status: "warn", message: "no gates defined: runs will not be verified" },
          { id: "gates", repo: "api", status: "failed", message: "gates.json is not valid" },
          { id: "tracker", status: "failed", message: "gh is not logged in" },
          { id: "origin_head", repo: "solar", status: "warn", message: "origin/HEAD is dev" },
        ],
      },
    });
    listed = [busy];
    renderWithFeed(<FleetPage />, { machines: [busy], runs: [] });
    expect(markers("busy")).toEqual(["gates_invalid: Gates refused: api", "preflight_failed: Preflight: 1 failed", "not_confined: Not confined", "no_gates: No gates: web", "preflight_warn: Preflight: 1 warning"]);
    expect(screen.getByTestId("fleet-summary").textContent).toContain("busy needs a look.");
  });

  it("keeps every action in the row menu, behind the same confirmation", async () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.keyDown(card("atlas").getByRole("button", { name: "Actions for atlas" }), { key: "Enter" });
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Drain", "Disable", "Edit labels", "Change the slot limit", "New token", "Remove: when offline"]);
    expect(menu.getByRole("menuitem", { name: "Remove: when offline" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(menu.getByRole("menuitem", { name: "Drain" }));
    expect(within(await screen.findByRole("alertdialog")).getByText("atlas finishes the 1 run it has and then takes no new run.")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("gives the focus to the row menu when the labels dialog it opened closes on Escape", async () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    const trigger = card("atlas").getByRole("button", { name: "Actions for atlas" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const item = within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Edit labels" });
    item.focus();
    fireEvent.click(item);
    const dialog = await screen.findByRole("dialog", { name: "Labels of atlas" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Labels of atlas" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("gives the focus back to the machine name when the panel closes", async () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    const name = card("kestrel").getByRole("button", { name: "kestrel" });
    name.focus();
    panel("kestrel");
    closePanel();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(name));
  });

  it("asks before draining and sends draining true", async () => {
    reply = () => ({ status: 200, body: { ...fleet[0], draining: true } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("atlas").getByRole("button", { name: "Drain" }));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText("atlas finishes the 1 run it has and then takes no new run.")).toBeTruthy();
    expect(calls).toHaveLength(0);
    fireEvent.click(dialog.getByRole("button", { name: "Drain" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls).toEqual([{ url: "/api/machines/atlas", method: "PATCH", body: { draining: true } }]);
    expect(card("atlas").getByText("Draining")).toBeTruthy();
  });

  it("resumes and enables without a dialog", async () => {
    reply = (c) => ({ status: 200, body: c.url.endsWith("kestrel") ? { ...fleet[1], draining: false } : { ...fleet[3], enabled: true } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("kestrel").getByRole("button", { name: "Resume" }));
    closePanel();
    fireEvent.click(panel("old").getByRole("button", { name: "Enable" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toContainEqual({ url: "/api/machines/kestrel", method: "PATCH", body: { draining: false } });
    expect(calls).toContainEqual({ url: "/api/machines/old", method: "PATCH", body: { enabled: true } });
  });

  it("explains what disabling does before it sends enabled false", async () => {
    reply = () => ({ status: 200, body: { ...fleet[0], enabled: false, online: false } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("atlas").getByRole("button", { name: "Disable" }));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText(/Disabling disconnects the runner/)).toBeTruthy();
    expect(dialog.getByText(/keeps going on the machine, but nothing reaches the server/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(calls).toEqual([{ url: "/api/machines/atlas", method: "PATCH", body: { enabled: false } }]));
  });

  it.each([
    ["atlas", "Disable"],
    ["atlas", "New token"],
    ["forge", "Remove"],
  ])("starts a dangerous confirmation (%s, %s) on Cancel", async (id, action) => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel(id).getByRole("button", { name: action }));
    const dialog = within(screen.getByRole("alertdialog"));
    await waitFor(() => expect(document.activeElement).toBe(dialog.getByRole("button", { name: "Cancel" })));
  });

  it("starts the drain confirmation on its action", async () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("atlas").getByRole("button", { name: "Drain" }));
    const dialog = within(screen.getByRole("alertdialog"));
    await waitFor(() => expect(document.activeElement).toBe(dialog.getByRole("button", { name: "Drain" })));
  });

  it("keeps a confirmation open on a click outside it", async () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("forge").getByRole("button", { name: "Remove" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    await act(async () => {});
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("edits labels", async () => {
    reply = (c) => ({ status: 200, body: { ...fleet[0], labels: (c.body as { labels: string[] }).labels } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("atlas").getByRole("button", { name: "Edit labels" }));
    const dialog = within(screen.getByRole("dialog", { name: "Labels of atlas" }));
    const input = dialog.getByLabelText("Labels");
    fireEvent.change(input, { target: { value: "bad label!" } });
    expect(dialog.getByRole("alert").textContent).toMatch(/1 to 40 letters/);
    fireEvent.change(input, { target: { value: "linux" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(dialog.getByRole("button", { name: "Remove label gpu" }));
    fireEvent.click(dialog.getByRole("button", { name: "Save labels" }));
    await waitFor(() => expect(calls).toEqual([{ url: "/api/machines/atlas", method: "PATCH", body: { labels: ["linux"] } }]));
  });

  it("changes the slot limit from the panel", async () => {
    reply = () => ({ status: 200, body: { ...fleet[0], slot_limit: 1 } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    const details = panel("atlas");
    expect(details.getByTestId("slot-limit").textContent).toBe("no limit");
    fireEvent.click(details.getByRole("button", { name: "Change" }));
    fireEvent.change(details.getByLabelText("Slot limit"), { target: { value: "1" } });
    fireEvent.click(details.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls).toEqual([{ url: "/api/machines/atlas", method: "PATCH", body: { slot_limit: 1 } }]));
    expect(await details.findByText("at most 1")).toBeTruthy();
  });

  it("shows the server's 409 text when removing fails", async () => {
    reply = () => ({ status: 409, body: { error: "forge has 1 run that is not final: r9." } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("forge").getByRole("button", { name: "Remove" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("forge has 1 run that is not final: r9.")).toBeTruthy();
    expect(calls).toEqual([{ url: "/api/machines/forge", method: "DELETE", body: undefined }]);
    expect(document.querySelector('[data-machine-id="forge"]')).toBeTruthy();
  });

  it("loads the list on open, so a machine enrolled elsewhere and never connected shows up", async () => {
    listed = [...fleet, machine({ id: "worker-9", hostname: "", online: false, last_seen: null, repos: [], capacity: 1, runner_version: "", active_runs: [] })];
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    await waitFor(() => expect(document.querySelector('[data-machine-id="worker-9"]')).toBeTruthy());
    expect(gets).toBe(1);
    expect(card("worker-9").getByText("Never connected")).toBeTruthy();
    expect(card("worker-9").queryByRole("meter")).toBeNull();
    expect(card("worker-9").getByRole("heading", { level: 3 }).textContent).toBe("worker-9");
    expect(panel("worker-9", true).getAllByText("known when the runner connects")).toHaveLength(3);
  });

  it("does not count a run waiting for the user in the slots", async () => {
    renderWithFeed(<FleetPage />, { machines: fleet, runs: [...runs, run({ id: "r2", state: "to_evaluate", machine_id: "atlas", prompt: "Review me" })] });
    expect(card("atlas").getByRole("meter").getAttribute("aria-valuenow")).toBe("1");
    expect(panel("atlas", true).queryByText("Review me")).toBeNull();
  });

  it("removes a machine from the page when the server accepts", async () => {
    reply = () => ({ status: 204 });
    listed = fleet.filter((m) => m.id !== "old");
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("old").getByRole("button", { name: "Remove" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(document.querySelector('[data-machine-id="old"]')).toBeNull());
  });

  it("gives the focus to the next row's menu after a remove from the row menu, and to the page after the last row", async () => {
    reply = () => ({ status: 204 });
    listed = fleet;
    const view = renderWithFeed(
      <main id="page" tabIndex={-1}>
        <FleetPage />
      </main>,
      { machines: fleet, runs },
    );
    const removeFromMenu = async (id: string, after: Machine[]) => {
      const name = card(id).getByRole("heading").textContent ?? id;
      const trigger = card(id).getByRole("button", { name: `Actions for ${name}` });
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Remove" }));
      listed = after;
      fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(document.querySelector(`[data-machine-id="${id}"]`)).toBeNull());
    };
    await removeFromMenu("forge", fleet.filter((m) => m.id !== "forge"));
    await waitFor(() => expect(document.activeElement).toBe(card("old").getByRole("button", { name: "Actions for old-laptop" })));
    view.unmount();

    const only = [machine({ id: "solo", hostname: "solo", online: false, last_seen: ago(3 * 60_000) })];
    listed = only;
    renderWithFeed(
      <main id="page" tabIndex={-1}>
        <FleetPage />
      </main>,
      { machines: only, runs: [] },
    );
    await removeFromMenu("solo", []);
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("page")));
  });

  it("tells two machines with one host name apart", () => {
    const machines = [machine({ id: "m1", hostname: "box" }), machine({ id: "m2", hostname: "box" }), machine({ id: "m3", hostname: "solo" })];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines, runs: [] });
    expect(card("m1").getByRole("heading").textContent).toBe("box (m1)");
    expect(card("m2").getByRole("heading").textContent).toBe("box (m2)");
    expect(card("m3").getByRole("heading").textContent).toBe("solo");
  });
});

describe("a machine with no repo", () => {
  it("says an online machine with no repo takes no run, and links the guide", () => {
    const bare = machine({ id: "bare", hostname: "bare", repos: [], sandbox: { gates: true, sessions: true, dedicated_user: true } });
    const off = machine({ id: "off", hostname: "off", online: false, last_seen: ago(60_000), repos: [] });
    listed = [bare, off];
    renderWithFeed(<FleetPage />, { machines: [bare, off], runs: [] });
    expect(card("bare").getByTestId("machine-health").textContent).toContain("No repo: takes no run");
    const details = panel("bare");
    expect(details.getByTestId("no-repos").textContent).toContain("none: this machine takes no run.");
    expect(details.getByRole("link", { name: "How to add repos" }).getAttribute("href")).toContain("add-a-worker.md");
    closePanel();
    expect(panel("off").queryByTestId("no-repos")).toBeNull();
  });
});

describe("token panel", () => {
  const TOKEN = "tok_9f8e7d6c5b4a3210secret";

  const assertClean = (log: ReturnType<typeof vi.spyOn>[]) => {
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain(TOKEN);
    for (const spy of log) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
  };

  it("enrols, shows the token once with the install steps, and drops it on close", async () => {
    const log = (["log", "info", "warn", "error", "debug"] as const).map((k) => vi.spyOn(console, k));
    const enrolled = machine({ id: "worker-3", hostname: "worker-3", online: false, last_seen: null, labels: ["linux"], repos: [] });
    reply = () => ({ status: 201, body: { machine: enrolled, token: TOKEN } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });

    fireEvent.click(screen.getByRole("button", { name: "Enrol a machine" }));
    const form = within(screen.getByRole("dialog"));
    fireEvent.change(form.getByPlaceholderText("worker-2"), { target: { value: "worker-3" } });
    const labels = form.getByLabelText("Labels (optional)");
    fireEvent.change(labels, { target: { value: "linux" } });
    fireEvent.keyDown(labels, { key: "," });
    fireEvent.click(form.getByRole("button", { name: /Enrol and make a token/ }));

    expect(await screen.findByText("Copy the token now. It will not be shown again.")).toBeTruthy();
    expect(calls).toEqual([{ url: "/api/machines", method: "POST", body: { id: "worker-3", labels: ["linux"] } }]);
    expect(screen.getByText(TOKEN)).toBeTruthy();
    const origin = `ws://${window.location.host}`;
    expect(screen.getByText(`printf '%s\\n' ${TOKEN} | deploy/install-runner.sh --server ${origin} --token - --machine-id worker-3 --apply`)).toBeTruthy();
    expect(screen.getByText("systemctl --user enable --now brt-runner")).toBeTruthy();
    expect(document.querySelector('[data-machine-id="worker-3"]')).toBeTruthy();
    assertClean(log);

    fireEvent.click(screen.getByRole("button", { name: "I have copied it, close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    assertClean(log);
  });

  it("asks before a new token, then shows it once", async () => {
    reply = () => ({ status: 200, body: { machine: { ...fleet[0], online: false }, token: TOKEN } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(panel("atlas").getByRole("button", { name: "New token" }));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText(/The current runner stops being accepted/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Make a new token" }));
    expect(await screen.findByText(TOKEN)).toBeTruthy();
    expect(calls).toEqual([{ url: "/api/machines/atlas/token", method: "POST", body: {} }]);
    expect(screen.getByText(/The runner that used the old token is no longer accepted/)).toBeTruthy();
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(document.body.innerHTML).toContain(TOKEN);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "I have copied it, close" }));
    });
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(localStorage.length).toBe(0);
  });

  it("uses ws:// for a loopback page and wss:// for any other host", () => {
    expect(hubUrl({ protocol: "http:", host: "127.0.0.1:7400" })).toBe("ws://127.0.0.1:7400");
    expect(hubUrl({ protocol: "http:", host: "localhost:7400" })).toBe("ws://localhost:7400");
    expect(hubUrl({ protocol: "http:", host: "[::1]:7400" })).toBe("ws://[::1]:7400");
    expect(hubUrl({ protocol: "https:", host: "127.0.0.1:7400" })).toBe("wss://127.0.0.1:7400");
    expect(hubUrl({ protocol: "http:", host: "orchestrator.example:7400" })).toBe("wss://orchestrator.example:7400");
    expect(hubUrl({ protocol: "http:", host: "localhost.example:7400" })).toBe("wss://localhost.example:7400");
    expect(hubUrl({ protocol: "http:", host: "127.0.0.1.evil.com:80" })).toBe("wss://127.0.0.1.evil.com:80");
  });

  it("adds the workspace folder to the install command of a new machine, not to a new token", () => {
    expect(installCommands("wss://brt.example", "t", "m1", false, " /home/me/my work ")[0]).toBe(
      `printf '%s\\n' t | deploy/install-runner.sh --server wss://brt.example --token - --machine-id m1 --workspace-root '/home/me/my work' --apply`,
    );
    expect(installCommands("wss://brt.example", "t", "m1", true, "/home/me/work")[0]).not.toContain("--workspace-root");
    expect(installCommands("wss://brt.example", "t", "m1", false, "  ")[0]).not.toContain("--workspace-root");
  });

  it("puts the workspace folder of the enrol form in the command, and warns when there is none", async () => {
    const enrolled = machine({ id: "worker-4", hostname: "worker-4", online: false, last_seen: null, repos: [] });
    reply = () => ({ status: 201, body: { machine: enrolled, token: TOKEN } });
    renderWithFeed(<FleetPage />, { machines: fleet, runs });
    fireEvent.click(screen.getByRole("button", { name: "Enrol a machine" }));
    let form = within(screen.getByRole("dialog"));
    fireEvent.change(form.getByPlaceholderText("worker-2"), { target: { value: "worker-4" } });
    fireEvent.change(form.getByPlaceholderText("/home/me/work"), { target: { value: "/srv/brt" } });
    fireEvent.click(form.getByRole("button", { name: /Enrol and make a token/ }));
    expect(await screen.findByText(/--workspace-root \/srv\/brt --apply$/)).toBeTruthy();
    expect(screen.queryByTestId("no-repos-note")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "I have copied it, close" }));

    fireEvent.click(screen.getByRole("button", { name: "Enrol a machine" }));
    form = within(screen.getByRole("dialog"));
    fireEvent.change(form.getByPlaceholderText("worker-2"), { target: { value: "worker-4" } });
    fireEvent.click(form.getByRole("button", { name: /Enrol and make a token/ }));
    expect((await screen.findByTestId("no-repos-note")).textContent).toContain("takes no run yet");
    fireEvent.click(screen.getByRole("button", { name: "I have copied it, close" }));
  });

  it("quotes a token that the shell would split", () => {
    expect(installCommands("wss://brt.example:8443", "a b'c", "m1")[0]).toBe(
      `printf '%s\\n' 'a b'"'"'c' | deploy/install-runner.sh --server wss://brt.example:8443 --token - --machine-id m1 --apply`,
    );
  });

  it("shows what confines runs on each machine, and warns when nothing does", () => {
    const machines = [
      machine({ id: "safe", hostname: "safe", sandbox: { gates: true, sessions: true, dedicated_user: true } }),
      machine({ id: "part", hostname: "part", sandbox: { gates: true, sessions: false, dedicated_user: false } }),
      machine({ id: "open", hostname: "open", sandbox: { gates: false, sessions: false, dedicated_user: false } }),
      machine({ id: "old", hostname: "old" }),
    ];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines });
    const look = (id: string) => {
      closePanel();
      return panel(id, true);
    };
    const items = (details: ReturnType<typeof panel>) => details.queryAllByRole("listitem").map((li) => li.textContent).filter((t) => /: (yes|no|on|off)$/.test(t ?? ""));
    let details = look("safe");
    expect(items(details)).toEqual(["Dedicated user: yes", "Gate sandbox: on", "Session sandbox: on"]);
    expect(details.queryByTestId("sandbox-none")).toBeNull();
    details = look("part");
    expect(items(details)).toEqual(["Dedicated user: no", "Gate sandbox: on", "Session sandbox: off"]);
    expect(details.queryByTestId("sandbox-none")).toBeNull();
    const warning = "Nothing confines the code that runs here. See the README: Run the runner as its own Unix user.";
    details = look("open");
    expect(details.getByTestId("sandbox-none").textContent).toBe(warning);
    expect(items(details)).toEqual([]);
    details = look("old");
    expect(details.getByTestId("sandbox-none").textContent).toBe(warning);
    closePanel();
    expect(markers("open")).toEqual(["not_confined: Not confined"]);
    expect(markers("old")).toEqual(["sandbox_not_reported: Sandbox not reported"]);
    expect(card("safe").getByTestId("machine-health").textContent).toBe("Ready");
  });

  it("shows the last preflight of each machine, problems first, and every check on demand", () => {
    const checks = [
      { id: "git_identity", status: "ok", message: "git has a user name and an e-mail" },
      { id: "tracker", status: "failed", message: "gh is not logged in on this machine" },
      { id: "fetch", repo: "solar", status: "ok", message: "origin can be read" },
      { id: "origin_head", repo: "solar", status: "warn", message: "origin/HEAD is dev on the remote" },
    ] as const;
    const machines = [
      machine({ id: "bad", hostname: "bad", preflight: { finished_at: ago(5 * 60_000), duration_ms: 80, checks: [...checks] } }),
      machine({ id: "good", hostname: "good", preflight: { finished_at: ago(5 * 60_000), duration_ms: 80, checks: [checks[0]] } }),
      machine({ id: "old", hostname: "old" }),
    ];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines });
    const rows = (details: ReturnType<typeof panel>) => details.queryAllByRole("listitem").map((li) => li.textContent).filter((t) => /^(Git identity|Tracker|Fetch|origin\/HEAD)/.test(t ?? ""));
    expect(markers("bad")).toEqual(["preflight_failed: Preflight: 1 failed", "sandbox_not_reported: Sandbox not reported", "preflight_warn: Preflight: 1 warning"]);
    let details = panel("bad");
    expect(details.getByTestId("preflight-summary").textContent).toMatch(/^1 failed, 1 warning of 4 checks · checked 5 min ago/);
    expect(rows(details)).toEqual(["Tracker failed: gh is not logged in on this machine", "origin/HEAD solar warn: origin/HEAD is dev on the remote"]);
    fireEvent.click(details.getByRole("button", { name: "show all" }));
    expect(rows(details)).toHaveLength(4);
    closePanel();
    details = panel("good", true);
    expect(details.getByTestId("preflight-summary").textContent).toMatch(/^No problem found in 1 check · /);
    expect(rows(details)).toEqual([]);
    closePanel();
    expect(within(panel("old", true).getByTestId("machine-preflight")).getByText("none reported yet")).toBeTruthy();
  });

  it("says which machine the server slowed or disconnected for its events, and why", () => {
    const reason = "It sent 100200 events, 71.0 MB without a pause.";
    const traffic = { state: "disconnected" as const, since: ago(2 * 60_000), reason };
    const machines = [
      machine({ id: "noisy", hostname: "noisy", online: false, last_seen: ago(2 * 60_000), traffic }),
      machine({ id: "calmer", hostname: "calmer", traffic: { ...traffic, state: "slowed", ended_at: ago(60_000) } }),
      machine({ id: "calm", hostname: "calm" }),
    ];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines });
    expect(markers("noisy")).toContain("traffic: Disconnected: too many events");
    expect(panel("noisy").getByTestId("machine-traffic").textContent).toContain(`Disconnected by the server 2 min ago. ${reason}`);
    closePanel();
    expect(markers("calmer").join()).not.toContain("traffic");
    expect(panel("calmer", true).getByTestId("machine-traffic").textContent).toContain("Slowed by the server 2 min ago, over now.");
    closePanel();
    expect(panel("calm", true).queryByTestId("machine-traffic")).toBeNull();
  });

  describe("preflight on demand", () => {
    const able = (over: Partial<Machine> = {}) =>
      machine({ id: "w1", hostname: "w1", capabilities: ["ticket", "preflight_run"], preflight: { finished_at: ago(50 * 60_000), duration_ms: 80, checks: [{ id: "git_identity", status: "failed", message: "git has no identity" }] }, ...over });
    const button = (details: ReturnType<typeof panel>) => details.getByRole("button", { name: /^(Run preflight now|Running the preflight)$/ });

    it("sends one request on two quick presses, shows the run, and announces the fresh result", async () => {
      const m = able();
      listed = [m];
      const started = new Date().toISOString();
      reply = (call) => (call.url === "/api/machines/w1/preflight" ? { status: 202, body: { ...m, preflight_run: { started_at: started } } } : { status: 200, body: {} });
      const { socket } = renderWithFeed(<FleetPage />, { machines: [m] });
      const details = panel("w1");
      const run = button(details);
      act(() => {
        run.click();
        run.click();
      });
      await waitFor(() => expect(button(details).textContent).toBe("Running the preflight"));
      expect(calls.filter((c) => c.url === "/api/machines/w1/preflight")).toEqual([{ url: "/api/machines/w1/preflight", method: "POST", body: {} }]);
      expect(button(details).getAttribute("aria-disabled")).toBe("true");
      expect(details.getByRole("status").textContent).toBe("Running the preflight on the machine…");

      const finished = new Date().toISOString();
      act(() => {
        socket.receive({ type: "machine", machine: { ...m, preflight: { finished_at: finished, duration_ms: 70, checks: m.preflight?.checks ?? [] } } });
        socket.receive({ type: "machine", machine: { ...m, preflight: { finished_at: finished, duration_ms: 70, checks: m.preflight?.checks ?? [] }, preflight_run: { started_at: started, finished_at: finished, changed: false, wait_ms: 29_000 } } });
      });
      expect(details.getByTestId("preflight-checked").textContent).toContain("checked just now");
      expect(details.getByRole("status").textContent).toMatch(/^Checked at .+: nothing changed\.$/);
      expect(button(details).textContent).toBe("Run preflight now");
      expect(details.getByTestId("preflight-run-reason").textContent).toMatch(/^The preflight of machine w1 ran less than 30 s ago\. Run it again in \d+ s\.$/);
      fireEvent.click(button(details));
      expect(calls.filter((c) => c.url === "/api/machines/w1/preflight")).toHaveLength(1);
    });

    it("ends the running state with the reason when the runner fails or the request is refused", async () => {
      const m = able();
      listed = [m];
      reply = () => ({ status: 409, body: { error: "The preflight of machine w1 is running. Its result shows here when it ends." } });
      const { socket } = renderWithFeed(<FleetPage />, { machines: [m] });
      const details = panel("w1");
      fireEvent.click(button(details));
      await waitFor(() => expect(details.getByRole("status").textContent).toBe("The preflight of machine w1 is running. Its result shows here when it ends."));
      const started = ago(60_000);
      act(() => socket.receive({ type: "machine", machine: { ...m, preflight_run: { started_at: started } } }));
      expect(button(details).textContent).toBe("Running the preflight");
      act(() => socket.receive({ type: "machine", machine: { ...m, preflight_run: { started_at: started, finished_at: new Date().toISOString(), error: "Machine w1 did not finish the preflight in 180 s. The runner's log says why." } } }));
      expect(button(details).textContent).toBe("Run preflight now");
      expect(button(details).getAttribute("aria-disabled")).toBe("false");
      expect(details.getByRole("status").textContent).toBe("Machine w1 did not finish the preflight in 180 s. The runner's log says why.");
    });

    it("trusts the wait the server sent, not the browser's clock", () => {
      const real = Date.now();
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      // The browser's clock is 60 s behind the server's.
      vi.setSystemTime(real - 60_000);
      const m = able({ preflight_run: { started_at: new Date(real - 5_000).toISOString(), finished_at: new Date(real - 4_000).toISOString(), changed: false, wait_ms: 25_000 } });
      listed = [m];
      renderWithFeed(<FleetPage />, { machines: [m] });
      const details = panel("w1");
      expect(details.getByTestId("preflight-run-reason").textContent).toContain("Run it again in 25 s.");
      act(() => vi.advanceTimersByTime(26_000));
      expect(button(details).getAttribute("aria-disabled")).toBe("false");
      expect(details.queryByTestId("preflight-run-reason")).toBeNull();
      vi.useRealTimers();
    });

    it("says why the action is off for an older runner and an offline machine", () => {
      const machines = [able({ id: "older", hostname: "older", capabilities: ["ticket"] }), able({ id: "gone", hostname: "gone", online: false })];
      listed = machines;
      renderWithFeed(<FleetPage />, { machines });
      let details = panel("older");
      expect(button(details).getAttribute("aria-disabled")).toBe("true");
      expect(details.getByTestId("preflight-run-reason").textContent).toContain("The runner of machine older cannot run the preflight on demand. Upgrade the runner.");
      fireEvent.click(button(details));
      closePanel();
      details = panel("gone", true);
      expect(details.getByTestId("preflight-run-reason").textContent).toBe("Machine gone is offline. Its runner runs the preflight when it connects.");
      expect(calls.filter((c) => c.url.endsWith("/preflight"))).toEqual([]);
    });
  });

  it("marks each repo without gates, gives the command to start them, and warns when a runner does not report it", () => {
    const preflight = (checks: NonNullable<Machine["preflight"]>["checks"]) => ({ finished_at: ago(60_000), duration_ms: 50, checks });
    const machines = [
      machine({
        id: "new",
        hostname: "new",
        repos: ["solar", "web", "api"],
        preflight: preflight([
          { id: "gates", repo: "solar", status: "ok", message: "2 gates (test, lint) and 1 setup step" },
          { id: "gates", repo: "web", status: "warn", message: "no gates defined: runs will not be verified" },
          { id: "gates", repo: "api", status: "failed", message: "agent-docs/gates.json is not valid, so a run stops in prepare" },
        ]),
      }),
      machine({ id: "older", hostname: "older", repos: ["solar"], preflight: preflight([{ id: "fetch", repo: "solar", status: "ok", message: "origin can be read" }]) }),
    ];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines });
    const marks = (id: string) => {
      closePanel();
      return [...panelEl(id).querySelectorAll("[data-gates]")].map((el) => [el.textContent, el.getAttribute("data-gates")]);
    };
    expect(markers("new")).toEqual(["gates_invalid: Gates refused: api", "sandbox_not_reported: Sandbox not reported", "no_gates: No gates: web"]);
    expect(marks("new")).toEqual([
      ["solar", "ok"],
      ["web: no gates", "none"],
      ["api: gates refused", "invalid"],
    ]);
    expect(within(screen.getByRole("dialog", { name: "new" })).getByTestId("no-gates-repos").textContent).toBe(
      "No gates defined for web: runs will not be verified. On this machine run node packages/runner/src/main.ts gates-init web to start from a template.",
    );
    expect(marks("older")).toEqual([["solar", "unknown"]]);
    expect(within(screen.getByRole("dialog", { name: "older" })).queryByTestId("no-gates-repos")).toBeNull();
  });

  it("shows a GitHub login that a person left out as a fact, not as a problem", () => {
    const at = { finished_at: ago(60_000), duration_ms: 50 };
    const machines = [machine({ id: "left", hostname: "left", preflight: { ...at, checks: [{ id: "tracker", status: "skipped", left_out: true, message: "the GitHub login was skipped in the setup step" }] } })];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines });
    expect(markers("left").filter((text) => /preflight|tracker/i.test(text ?? ""))).toEqual([]);
    closePanel();
    const details = panel("left", true);
    expect(details.getByTestId("preflight-summary").querySelector('[data-kind="failed"]')).toBeNull();
    expect(details.getByText(/not set up:/).className).not.toContain("failed");
  });

  it("shows what the gates doctor found for each repo with gates, and warns only for a failed one", () => {
    const repos = ["solar", "web", "api", "docs", "nogates"];
    const checks = repos.map((repo) => ({ id: "gates", repo, status: repo === "nogates" ? ("warn" as const) : ("ok" as const), message: "x" }));
    const preflight = { finished_at: ago(60_000), duration_ms: 50, checks };
    const at = ago(2 * 3_600_000);
    const sandbox = { gates: true, sessions: true, dedicated_user: true };
    const doctor: Machine["doctor"] = {
      enabled: true,
      repos: [
        { repo: "solar", state: "passed", finished_at: at },
        { repo: "web", state: "failed", failing_gates: ["lint", "unit"], finished_at: at },
        { repo: "api", state: "could_not_run", reason: "the repo could not be cloned", finished_at: at },
      ],
    };
    const machines = [
      machine({ id: "new", hostname: "new", repos, sandbox, preflight, doctor }),
      machine({ id: "off", hostname: "off", repos, sandbox, preflight, doctor: { enabled: false, repos: [] } }),
      machine({ id: "older", hostname: "older", repos, sandbox, preflight }),
    ];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines });
    expect(markers("new")).toEqual(["no_gates: No gates: nogates", expect.stringMatching(/^doctor_failed: Gates check failed: /)]);
    const facts = panel("new").getByTestId("machine-doctor");
    expect([...facts.querySelectorAll("[data-doctor]")].map((el) => [el.getAttribute("data-doctor"), el.textContent])).toEqual([
      ["passed", "solar: passed, 2 h ago"],
      ["failed", "web: failed (lint, unit), 2 h ago"],
      ["could_not_run", "api: could not run (the repo could not be cloned), 2 h ago"],
      ["never", "docs: not checked yet"],
    ]);
    expect(facts.textContent).toContain("Runs can still start.");
    closePanel();
    expect(panel("off").getByTestId("machine-doctor").textContent).toContain("Off on this machine (BRT_IDLE_DOCTOR)");
    closePanel();
    expect(panel("older").getByTestId("machine-doctor").textContent).toContain("not reported by this runner");
  });

  it("shows a check result before the hourly preflight knows the new entry, and no 'No gates' next to it", () => {
    const at = ago(60_000);
    const checks = [
      { id: "gates", repo: "web", status: "warn" as const, message: "no gates defined: runs will not be verified" },
      { id: "gates", repo: "api", status: "failed" as const, message: "refused" },
    ];
    const doctor: Machine["doctor"] = {
      enabled: true,
      repos: [
        { repo: "web", state: "failed", failing_gates: ["unit"], finished_at: at },
        { repo: "new", state: "passed", finished_at: at },
        { repo: "api", state: "could_not_run", finished_at: at },
      ],
    };
    const sandbox = { gates: true, sessions: true, dedicated_user: true };
    listed = [machine({ id: "m", hostname: "m", repos: ["web", "new", "api"], sandbox, preflight: { finished_at: ago(1_800_000), duration_ms: 1, checks }, doctor })];
    renderWithFeed(<FleetPage />, { machines: listed });
    expect(markers("m")).toEqual(["gates_invalid: Gates refused: api", expect.stringMatching(/^doctor_failed: Gates check failed: /)]);
    const details = panel("m");
    expect(details.queryByTestId("no-gates-repos")).toBeNull();
    expect([...details.getByTestId("machine-doctor").querySelectorAll("[data-doctor]")].map((el) => el.getAttribute("data-doctor"))).toEqual(["failed", "passed", "could_not_run"]);
  });

  it("shows how the gate sandbox reaches the network and the tool caches, and a fallback from the proxy", () => {
    const machines = [
      machine({ id: "proxy", hostname: "proxy", sandbox: { gates: true, sessions: true, dedicated_user: true, gate_net: "proxy", gate_cache: "overlay", gate_allow: ["10.1.2.3:5432 (as 127.0.0.1:5432)"] } }),
      machine({ id: "fallback", hostname: "fallback", sandbox: { gates: true, sessions: true, dedicated_user: true, gate_net: "host", gate_net_fallback: true, gate_cache: "shared" } }),
    ];
    listed = machines;
    renderWithFeed(<FleetPage />, { machines });
    const items = (id: string) => {
      closePanel();
      return panel(id, true)
        .queryAllByRole("listitem")
        .map((li) => li.textContent)
        .filter((t) => /^(Gate network|Tool caches|Opened for gates):/.test(t ?? ""));
    };
    expect(items("proxy")).toEqual(["Gate network: no loopback", "Opened for gates: 10.1.2.3:5432 (as 127.0.0.1:5432)", "Tool caches: per run"]);
    expect(items("fallback")).toEqual(["Gate network: host (proxy unavailable)", "Tool caches: shared"]);
  });

  it("lists open terminal sessions apart: they use no slot", () => {
    const machines = [machine({ id: "atlas", hostname: "atlas", capacity: 1, active_runs: ["term-1"] })];
    listed = machines;
    renderWithFeed(<FleetPage />, {
      machines,
      runs: [run({ id: "term-1", kind: "terminal", prompt: undefined, machine_id: "atlas", state: "running" })],
    });
    expect(card("atlas").getByRole("meter").getAttribute("aria-valuenow")).toBe("0");
    const details = panel("atlas");
    expect(details.getByRole("list", { name: "Terminal sessions" })).toBeTruthy();
    expect(details.getByText("Terminal sessions use no slot.")).toBeTruthy();
  });

  it("names a ticket run in a slot as the rest of the UI does, without a GitHub prefix", () => {
    const tickets = [
      run({ id: "t1", kind: "ticket", prompt: undefined, machine_id: "atlas", repo: "energy-report", ticket: { number: 12 }, forge: "gitlab" }),
      run({ id: "t2", kind: "ticket", prompt: undefined, machine_id: "atlas", ticket: { key: "SOL-214" } }),
    ];
    renderWithFeed(<FleetPage />, { machines: [{ ...fleet[0] as Machine, active_runs: ["t1", "t2"] }], runs: tickets });
    const details = panel("atlas");
    expect(details.getByText("#12").closest("a")?.getAttribute("href")).toBe("#/runs/t1");
    expect(details.getByText("SOL-214")).toBeTruthy();
    expect(details.queryByText("GH-12")).toBeNull();
  });
});

describe("FleetPage with projects", () => {
  const project = (id: string, name: string, repos: string[], over: Partial<Project> = {}): Project => ({ id, name, colour: "blue", repos, workspaces: [], ...over });
  const alpha = project("alpha", "Alpha", ["solar"]);
  const beta = project("beta", "Beta", ["metro"]);
  const settings = (projects?: Project[]): Settings => ({ version: 1, repo_limits: {}, ...(projects ? { projects } : {}) }) as Settings;
  const atlas = machine({ id: "atlas", hostname: "atlas", capacity: 4, repos: ["solar", "metro", "dotfiles"] });
  const vega = machine({ id: "vega", hostname: "vega", capacity: 4, repos: ["solar", "metro"] });
  const working = (id: string, repo: string, machineId = "atlas", over: Partial<Run> = {}) => run({ id, repo, machine_id: machineId, ...over });
  const header = () => document.querySelector<HTMLElement>('[data-slot="page-header"]');
  const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, " ").trim();
  // React ids differ between two renders.
  const html = (el: Element) => el.innerHTML.replace(/_r_[0-9a-z]+_/g, "_id_");

  beforeEach(() => {
    listed = [atlas, vega];
  });

  it("looks as without projects when Settings has none: no line in the header, none in the panel", () => {
    const runs = [working("1", "solar"), working("2", "metro", "vega")];
    const without = renderWithFeed(<FleetPage />, { machines: [atlas, vega], runs });
    const before = html(without.container);
    const panelBefore = html(panelEl("atlas"));
    cleanup();
    const empty = renderWithFeed(<FleetPage />, { machines: [atlas, vega], runs, settings: settings([]) });
    expect(html(empty.container)).toBe(before);
    expect(header()?.children).toHaveLength(1);
    expect(screen.queryByTestId("fleet-projects")).toBeNull();
    const details = panelEl("atlas");
    expect(html(details)).toBe(panelBefore);
    expect(within(details).queryByText("Working now")).toBeNull();
  });

  it("shows no header line when one project holds every slot, and names it in the panel", () => {
    renderWithFeed(<FleetPage />, { machines: [atlas, vega], runs: [working("1", "solar"), working("2", "solar"), working("3", "solar", "vega")], settings: settings([alpha, beta]) });
    expect(screen.queryByTestId("fleet-projects")).toBeNull();
    expect(header()?.children).toHaveLength(1);
    expect(text(panel("atlas").getByTestId("machine-projects"))).toBe("Alpha 2 runs");
  });

  it("shows slots by project when two projects hold slots, and the counts add up to Slots in use", () => {
    const runs = [working("1", "solar"), working("2", "solar"), working("3", "metro"), working("4", "solar", "vega"), working("5", "metro", "vega", { state: "to_evaluate" })];
    renderWithFeed(<FleetPage />, { machines: [atlas, vega], runs, settings: settings([alpha, beta]) });
    expect(text(screen.getByTestId("slots-by-project"))).toBe("Slots by project: Alpha 3 runs · , Beta 1 run");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Fleet: 4 of 8 slots in use");
    expect(screen.queryByTestId("projects-at-limit")).toBeNull();
    expect(text(panel("atlas").getByTestId("machine-projects"))).toBe("Alpha 2 runs, Beta 1 run");
  });

  it("counts and names the runs in no project as Other", () => {
    renderWithFeed(<FleetPage />, { machines: [atlas], runs: [working("1", "solar"), working("2", "dotfiles")], settings: settings([alpha, beta]) });
    expect(text(screen.getByTestId("slots-by-project"))).toBe("Slots by project: Alpha 1 run · , Other 1 run");
    expect(text(panel("atlas").getByTestId("machine-projects"))).toBe("Alpha 1 run, Other 1 run");
  });

  it("says when a project is at or over its slot limit, also with one project", () => {
    const limited = [project("alpha", "Alpha", ["solar"], { slot_limit: 2 }), project("beta", "Beta", ["metro"], { slot_limit: 1 })];
    const { socket } = renderWithFeed(<FleetPage />, { machines: [atlas, vega], runs: [working("1", "solar"), working("2", "solar", "vega")], settings: settings(limited) });
    expect(screen.queryByTestId("slots-by-project")).toBeNull();
    expect(text(screen.getByTestId("projects-at-limit"))).toBe("Alpha at its limit of 2 runs");
    act(() => {
      socket.receive({ type: "run", run: working("3", "metro") });
      socket.receive({ type: "run", run: working("4", "metro", "vega") });
    });
    expect(text(screen.getByTestId("projects-at-limit"))).toBe("Alpha at its limit of 2 runs · , Beta over its limit: 2 working, limit 1");
  });

  it("gives each count its unit for screen readers and keeps the visible count short", () => {
    renderWithFeed(<FleetPage />, { machines: [atlas], runs: [working("1", "solar"), working("2", "solar"), working("3", "metro")], settings: settings([alpha, beta]) });
    const shares = within(screen.getByTestId("slots-by-project")).getAllByTestId("project-share");
    expect(shares.map(text)).toEqual(["Alpha 2 runs", "Beta 1 run"]);
    const unit = within(shares[1] as HTMLElement).getByText("run");
    expect(unit.className).toContain("sr-only");
  });

  it("does not show slots by project for one project and a run not known yet, and names that run when the line shows", () => {
    const ghost = machine({ ...atlas, active_runs: ["ghost"] });
    listed = [ghost];
    const { socket } = renderWithFeed(<FleetPage />, { machines: [ghost], runs: [working("1", "solar")], settings: settings([alpha, beta]) });
    expect(screen.queryByTestId("slots-by-project")).toBeNull();
    act(() => socket.receive({ type: "run", run: working("2", "metro") }));
    expect(text(screen.getByTestId("slots-by-project"))).toBe("Slots by project: Alpha 1 run · , Beta 1 run · , not known yet 1 run");
  });

  it("says where the rest of a project's limit count is when a run holds a slot on a machine that is offline", () => {
    const limited = [alpha, project("beta", "Beta", ["metro"], { slot_limit: 2 })];
    const forge = machine({ id: "forge", hostname: "forge", capacity: 4, online: false, repos: ["metro"] });
    listed = [atlas, forge];
    renderWithFeed(<FleetPage />, { machines: [atlas, forge], runs: [working("1", "solar"), working("2", "metro"), working("3", "metro", "forge")], settings: settings(limited) });
    expect(text(screen.getByTestId("slots-by-project"))).toBe("Slots by project: Alpha 1 run · , Beta 1 run");
    expect(text(screen.getByTestId("projects-at-limit"))).toBe("Beta at its limit of 2 runs (1 on a machine that is offline or disabled)");
  });

  it("adds no words to the limit line when every run of the project is on an online, enabled machine", () => {
    const limited = [alpha, project("beta", "Beta", ["metro"], { slot_limit: 2 })];
    renderWithFeed(<FleetPage />, { machines: [atlas, vega], runs: [working("1", "solar"), working("2", "metro"), working("3", "metro", "vega")], settings: settings(limited) });
    expect(text(screen.getByTestId("slots-by-project"))).toBe("Slots by project: Beta 2 runs · , Alpha 1 run");
    expect(text(screen.getByTestId("projects-at-limit"))).toBe("Beta at its limit of 2 runs");
  });

  it("cuts a long list after three projects; the rest opens with a button, for the keyboard too", () => {
    const many = ["A", "B", "C", "D", "E", "F"].map((n) => project(n.toLowerCase(), `Project ${n}`, [`repo-${n}`]));
    const big = machine({ id: "atlas", hostname: "atlas", capacity: 30, repos: many.flatMap((p) => p.repos) });
    listed = [big];
    const runs = many.flatMap((p, i) => Array.from({ length: 6 - i }, (_, k) => working(`${p.id}-${k}`, p.repos[0] as string)));
    renderWithFeed(<FleetPage />, { machines: [big], runs, settings: settings(many) });
    const line = within(screen.getByTestId("slots-by-project"));
    expect(line.getAllByTestId("project-share").map(text)).toEqual(["Project A 6 runs", "Project B 5 runs", "Project C 4 runs"]);
    const more = line.getByRole("button", { name: "and 3 more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(line.getAllByTestId("project-share").map(text)).toEqual(["Project A 6 runs", "Project B 5 runs", "Project C 4 runs", "Project D 3 runs", "Project E 2 runs", "Project F 1 run"]);
    expect(line.getByRole("button", { name: "show less" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("shows four projects without a button", () => {
    const four = ["A", "B", "C", "D"].map((n) => project(n.toLowerCase(), n, [`repo-${n}`]));
    const big = machine({ id: "atlas", hostname: "atlas", capacity: 8, repos: four.flatMap((p) => p.repos) });
    listed = [big];
    renderWithFeed(<FleetPage />, { machines: [big], runs: four.map((p) => working(p.id, p.repos[0] as string)), settings: settings(four) });
    expect(within(screen.getByTestId("slots-by-project")).getAllByTestId("project-share")).toHaveLength(4);
    expect(within(screen.getByTestId("slots-by-project")).queryByRole("button")).toBeNull();
  });

  it("cleans a project name of bidi and control characters and isolates it", () => {
    const hostile = project("evil", "Ev\u202Eil\u200B", ["metro"]);
    renderWithFeed(<FleetPage />, { machines: [atlas], runs: [working("1", "solar"), working("2", "metro")], settings: settings([alpha, hostile]) });
    const names = [...screen.getByTestId("slots-by-project").querySelectorAll("bdi")].map((b) => b.textContent);
    expect(names).toEqual(["Alpha", "Evil"]);
  });
});
