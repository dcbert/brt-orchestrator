// @vitest-environment jsdom
import { SETTINGS_LIMITS, SettingsUpdate, applySettingsUpdate, isStaleSettingsUpdate, maskSettings, settingsUpdateError, type Preset, type Project, type Run, type RunTemplate, type Settings } from "@brt/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNavigationGuard } from "../../navigation-guard.ts";
import type * as NavigationGuardModule from "../../navigation-guard.ts";
import { NOTIFY_KEY, NOTIFY_LOOK_KEY, NOTIFY_MINE_KEY } from "../../notify.ts";
import { navigate, NEEDS_YOU_HREF, replaceHash, runHref } from "../../route.ts";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { FeedProvider } from "../../feed/react.tsx";
import { createFeedStore } from "../../feed/store.ts";
import { fakeNetwork, machine, run } from "../../testing/fixtures.ts";
import { settleHistory } from "../../testing/history.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { THEME_KEY } from "../../theme.ts";
import { AuthContext } from "../shared/useAuth.ts";
import { NewRunPage } from "../new-run/NewRun.tsx";
import { SettingsPage } from "./Settings.tsx";

// The real guard, with its calls kept: a test can say that the history moved on its own.
vi.mock("../../navigation-guard.ts", async (original) => {
  const real = await original<typeof NavigationGuardModule>();
  return { ...real, setNavigationGuard: vi.fn(real.setNavigationGuard) };
});

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let stored: Settings = { repo_limits: {}, templates: [] };
// Like the server: settings are merged into the stored ones and come back masked; anything else is echoed.
const serverReply = (call: Call) => {
  if (call.url === "/api/settings" && call.method === "GET") return { status: 200, body: maskSettings(stored) };
  if (call.url !== "/api/settings" || call.method !== "PUT") return { status: 200, body: call.body };
  const update = SettingsUpdate.parse(call.body);
  if (isStaleSettingsUpdate(stored, update)) return { status: 409, body: { error: "another save changed the settings first" } };
  const tooLong = settingsUpdateError(stored, update);
  if (tooLong !== null) return { status: 400, body: { error: tooLong } };
  stored = applySettingsUpdate(stored, update);
  return { status: 200, body: maskSettings(stored) };
};
let reply: (call: Call) => { status: number; body?: unknown } = serverReply;
// While set, the answer waits for it: the feed frame of a save can come before the answer.
let hold: Promise<void> | null = null;

// The page shows one section at a time; these tests read every section.
configure({ defaultHidden: true });

beforeEach(async () => {
  // jsdom moves through the history and fires popstate and hashchange in later tasks. A Back, Forward or held link of
  // an earlier test must land before this test sets its URL.
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  calls = [];
  stored = { repo_limits: {}, templates: [] };
  reply = serverReply;
  hold = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    // Read by the section Suggestions; not a call of the form.
    if (url === "/api/advice") return new Response(JSON.stringify({ dismissed: [], counts: {} }), { status: 200 });
    const call = { url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const { status, body } = reply(call);
    if (hold) await hold;
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  });
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const template: RunTemplate = {
  id: "t1",
  name: "solar bug fix",
  kind: "ticket",
  repo: "solar",
  change_type: "fix",
  labels: ["gpu"],
  limits: { max_cost_usd: 5 },
  priority: 2,
  model: "claude-opus-5-5",
};
const settings: Settings = { repo_limits: { solar: 2 }, templates: [template] };
const machines = [machine({ id: "atlas", repos: ["solar", "photobook"], labels: ["gpu"] })];
const save = () => screen.getByRole("button", { name: "Save settings" }) as HTMLButtonElement;
// With nothing changed there is no save bar, so nothing to save.
const noSaveBar = () => expect(screen.queryByRole("button", { name: "Save settings" })).toBeNull();

describe("SettingsPage", () => {
  it("says that the server has no login only when it has none", () => {
    const page = (required: boolean) => (
      <AuthContext.Provider value={{ required, logout: async () => undefined }}>
        <SettingsPage />
      </AuthContext.Provider>
    );
    const view = renderWithFeed(page(false), { machines, settings });
    expect(screen.getByText(/This server has no login/)).toBeTruthy();
    view.unmount();
    renderWithFeed(page(true), { machines, settings });
    expect(screen.getByTestId("webhook-masked")).toBeTruthy();
    expect(screen.queryByText(/has no login/)).toBeNull();
  });

  it("changes the theme of this browser at once, without the save bar", () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    const choice = within(screen.getByTestId("theme-choice"));
    const picked = () => choice.getAllByRole("radio").find((r) => r.getAttribute("aria-checked") === "true")?.textContent;
    expect(picked()).toBe("Follow the system");
    fireEvent.click(choice.getByRole("radio", { name: "Dark" }));
    expect(picked()).toBe("Dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    fireEvent.click(choice.getByRole("radio", { name: "Light" }));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    // A second press on the picked one takes nothing away.
    fireEvent.click(choice.getByRole("radio", { name: "Light" }));
    expect(picked()).toBe("Light");
    fireEvent.click(choice.getByRole("radio", { name: "Follow the system" }));
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    noSaveBar();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("checks every field before it can save", () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    expect((screen.getByLabelText("Limit for solar") as HTMLInputElement).value).toBe("2");
    noSaveBar();
    fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "0" } });
    expect(save().disabled).toBe(true);
    expect(screen.getByText("Write a whole number from 1, or leave it empty for no limit.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "3" } });
    fireEvent.change(screen.getByPlaceholderText("https://hooks.example.org/brt"), { target: { value: "file:///etc/passwd" } });
    expect(screen.getByText("The address must start with http:// or https://.")).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("https://hooks.example.org/brt"), { target: { value: "https://hooks.example.org/x" } });
    fireEvent.change(screen.getByLabelText("Template name"), { target: { value: "  " } });
    expect(screen.getByText("A template needs a name.")).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it("shows the cost limit of a template and refuses a new value above the cap", async () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    const field = screen.getByLabelText("Max cost of template solar bug fix") as HTMLInputElement;
    expect(field.value).toBe("5");
    fireEvent.change(field, { target: { value: "10001" } });
    expect(screen.getByText("The limit can be at most $10000.")).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(field, { target: { value: "0" } });
    expect(screen.getByText("The limit must be a number above 0.")).toBeTruthy();
    fireEvent.change(field, { target: { value: "2.5" } });
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((calls[0]?.body as Settings).templates[0]?.limits).toEqual({ max_cost_usd: 2.5 });
  });

  it("clears a typed cost limit on undo, on reload and after a save, and drops the key when the field is emptied", async () => {
    stored = { ...settings, version: 3 };
    const { socket } = renderWithFeed(<SettingsPage />, { machines, settings: stored });
    const field = () => screen.getByLabelText("Max cost of template solar bug fix") as HTMLInputElement;
    fireEvent.change(field(), { target: { value: "10001" } });
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Undo changes" }));
    expect(field().value).toBe("5");
    expect(screen.queryByText("The limit can be at most $10000.")).toBeNull();

    fireEvent.change(field(), { target: { value: "abc" } });
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Undo changes" }));
    expect(field().value).toBe("5");

    fireEvent.change(field(), { target: { value: "10001" } });
    stored = { ...stored, version: 4, repo_limits: { solar: 5 } };
    act(() => socket.receive({ type: "settings", settings: maskSettings(stored) }));
    fireEvent.click(await screen.findByRole("button", { name: "Reload settings" }));
    await waitFor(() => expect(field().value).toBe("5"));
    noSaveBar();

    fireEvent.change(field(), { target: { value: "" } });
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((calls.at(-1)?.body as Settings).templates[0]?.limits).toEqual({});
    expect("max_cost_usd" in ((calls.at(-1)?.body as Settings).templates[0]?.limits ?? {})).toBe(false);
    fireEvent.change(field(), { target: { value: "10001" } });
    fireEvent.click(screen.getByRole("button", { name: "Undo changes" }));
    expect(field().value).toBe("");
  });

  it("keeps a stored template limit above the cap usable, and lets it go down but not up", () => {
    const high = { ...template, limits: { max_cost_usd: 50_000 } };
    renderWithFeed(<SettingsPage />, { machines, settings: { ...settings, templates: [high] } });
    const field = screen.getByLabelText("Max cost of template solar bug fix") as HTMLInputElement;
    expect(field.value).toBe("50000");
    fireEvent.change(field, { target: { value: "20000" } });
    expect(save().disabled).toBe(false);
    fireEvent.change(field, { target: { value: "50001" } });
    expect(screen.getByText("The limit can be at most $50000.")).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it("saves the whole document in one request", async () => {
    renderWithFeed(<SettingsPage />, { machines, settings: { ...settings, templates: [template, { ...template, id: "t2", name: "old" }] } });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "1" } });
    fireEvent.change(screen.getByPlaceholderText("https://hooks.example.org/brt"), { target: { value: " https://hooks.example.org/x " } });
    fireEvent.change(screen.getAllByLabelText("Template name")[0] as HTMLElement, { target: { value: "solar fix" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete template old" }));
    expect(screen.getByText("You have changes that are not saved.")).toBeTruthy();
    expect(screen.getByTestId("changes").textContent).toBe("Changed: limit of photobook, limit of solar, webhook URL, template “solar fix”, template “old” deleted. Save sends all settings at once.");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect(calls).toEqual([
      { url: "/api/settings", method: "PUT", body: { repo_limits: { photobook: 1 }, webhook_url: "https://hooks.example.org/x", templates: [{ ...template, name: "solar fix" }] } },
    ]);
    noSaveBar();
  });

  it("shows the saved webhook masked, keeps it on save, and removes it when the field is cleared", async () => {
    stored = { ...settings, webhook_url: "https://hooks.example.org/brt/s3cret" };
    renderWithFeed(<SettingsPage />, { machines, settings: maskSettings(stored) });
    const field = screen.getByPlaceholderText("https://hooks.example.org/brt") as HTMLInputElement;
    expect(field.value).toBe("https://****.example.org/****");
    expect(document.body.textContent).not.toContain("s3cret");

    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect(calls.at(-1)?.body).toMatchObject({ webhook_url: "https://****.example.org/****" });
    expect(stored.webhook_url).toBe("https://hooks.example.org/brt/s3cret");
    expect(field.value).toBe("https://****.example.org/****");

    fireEvent.change(field, { target: { value: "" } });
    fireEvent.click(save());
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.at(-1)?.body).toMatchObject({ webhook_url: "" });
    await waitFor(() => expect(stored).not.toHaveProperty("webhook_url"));
  });

  it("sends the version it started from, and offers a reload when another tab saved first", async () => {
    stored = { ...settings, version: 3 };
    const { socket } = renderWithFeed(<SettingsPage />, { machines, settings: stored });
    fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "1" } });

    stored = { ...stored, version: 4, repo_limits: { solar: 5 } };
    act(() => socket.receive({ type: "settings", settings: maskSettings(stored) }));
    expect((await screen.findByRole("alert")).textContent).toContain("Someone saved the settings in another tab");
    expect(screen.queryByRole("button", { name: "Save settings" })).toBeNull();
    expect((screen.getByLabelText("Limit for photobook") as HTMLInputElement).value).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Reload settings" }));
    await waitFor(() => expect((screen.getByLabelText("Limit for solar") as HTMLInputElement).value).toBe("5"));
    expect((screen.getByLabelText("Limit for photobook") as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "2" } });
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect(calls.at(-1)?.body).toMatchObject({ version: 4, repo_limits: { solar: 5, photobook: 2 } });
    expect(stored.version).toBe(5);
  });

  it("shows the reload when the server refuses a save as old, and follows another tab while it has no change", async () => {
    stored = { ...settings, version: 1 };
    const { socket } = renderWithFeed(<SettingsPage />, { machines, settings: stored });
    stored = { ...stored, version: 2, repo_limits: { solar: 6 } };
    act(() => socket.receive({ type: "settings", settings: maskSettings(stored) }));
    expect((screen.getByLabelText("Limit for solar") as HTMLInputElement).value).toBe("6");

    // The frame of a later save has not arrived yet.
    stored = { ...stored, version: 3 };
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "7" } });
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toContain("Someone saved the settings in another tab");
    expect(calls.at(-1)?.body).toMatchObject({ version: 2 });
    expect(stored.repo_limits).toEqual({ solar: 6 });
    expect(screen.getByRole("button", { name: "Reload settings" })).toBeTruthy();
  });

  it("does not call its own save outdated when the feed frame comes before the answer", async () => {
    stored = { ...settings, version: 1 };
    const { socket } = renderWithFeed(<SettingsPage />, { machines, settings: stored });
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    // The feed shows the new URL masked, so the frame differs from the form until the answer comes.
    fireEvent.change(screen.getByPlaceholderText("https://hooks.example.org/brt"), { target: { value: "https://hooks.example.org/new" } });
    fireEvent.click(save());
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(stored.version).toBe(2);
    act(() => socket.receive({ type: "settings", settings: maskSettings(stored) }));
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => release());
    await screen.findByText("Saved.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload settings" })).toBeNull();
  });

  it("leaves a template of kind terminal out of a save", async () => {
    renderWithFeed(<SettingsPage />, { machines, settings: { ...settings, templates: [template, { ...template, id: "t9", kind: "terminal" }] } });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((calls[0]?.body as Settings).templates).toEqual([template]);
  });

  it("shows the server's error text", async () => {
    reply = () => ({ status: 400, body: { error: "webhook_url: Invalid URL" } });
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toContain("The server did not save the settings: webhook_url: Invalid URL");
  });

  it("asks the browser before it turns notifications on", async () => {
    const requestPermission = vi.fn(async () => "granted");
    vi.stubGlobal("Notification", { permission: "default", requestPermission });
    renderWithFeed(<SettingsPage />, { machines, settings });
    const toggle = screen.getByRole("switch", { name: "Notify me in this browser" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(NOTIFY_KEY)).toBe("1");
    fireEvent.click(toggle);
    expect(localStorage.getItem(NOTIFY_KEY)).toBeNull();
  });

  it("has a switch of its own for change requests, per browser and only with the notifications on", async () => {
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: async () => "granted" });
    renderWithFeed(<SettingsPage />, { machines, settings });
    const [, inBrowser] = screen.getAllByRole("switch", { name: "Also when a delivered change needs a look" }) as [HTMLElement, HTMLButtonElement];
    expect(inBrowser.disabled).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: "Notify me in this browser" }));
    await waitFor(() => expect(inBrowser.disabled).toBe(false));
    expect(inBrowser.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(inBrowser);
    expect(localStorage.getItem(NOTIFY_LOOK_KEY)).toBe("1");
    expect(calls).toHaveLength(0);
  });

  it("offers the choice for the own runs only to a user, off by default and only in this browser", async () => {
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: async () => "granted" });
    localStorage.setItem(NOTIFY_KEY, "1");
    const page = (user?: { id: string; name: string }) => (
      <AuthContext.Provider value={{ required: true, user, logout: async () => undefined }}>
        <SettingsPage />
      </AuthContext.Provider>
    );
    const view = renderWithFeed(page(), { machines, settings });
    expect(screen.queryByRole("switch", { name: "Only for the runs that I started or claimed" })).toBeNull();
    view.unmount();
    renderWithFeed(page({ id: "ana", name: "Ana" }), { machines, settings });
    const mine = screen.getByRole("switch", { name: "Only for the runs that I started or claimed" });
    expect(mine.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(mine);
    expect(localStorage.getItem(NOTIFY_MINE_KEY)).toBe("1");
    expect(calls).toHaveLength(0);
  });

  it("saves the webhook switch for change requests, off by default", async () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    const webhook = screen.getAllByRole("switch", { name: "Also when a delivered change needs a look" })[0] as HTMLElement;
    expect(webhook.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(webhook);
    expect(screen.getByText(/webhook for change requests on/)).toBeTruthy();
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect(calls[0]?.body).toMatchObject({ change_request_notice: true });
  });

  it("stays off when the browser blocks notifications", async () => {
    vi.stubGlobal("Notification", { permission: "default", requestPermission: async () => "denied" });
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.click(screen.getByRole("switch", { name: "Notify me in this browser" }));
    await waitFor(() => expect(screen.getByTestId("notify-permission").textContent).toContain("The browser blocks notifications for this page."));
    expect(localStorage.getItem(NOTIFY_KEY)).toBeNull();
  });
});

describe("the memory switches", () => {
  const ws = machine({ id: "vega", repos: ["solar"], workspace: "work", capabilities: ["workspace"] });

  it("list every repo and workspace, say what on and off do, and save a switch with the other settings", async () => {
    stored = { ...settings, version: 2, memory: { repos: { solar: { enabled: true } }, workspaces: {} } };
    renderWithFeed(<SettingsPage />, { machines: [...machines, ws], settings: stored });
    const table = screen.getByRole("table", { name: "Memory per repo and workspace" });
    expect(screen.getByText(/On: later runs of the repo or workspace may get a small slice of its notes in their prompt\. Off: nothing is deleted, and agents get nothing\./)).toBeTruthy();
    const solar = screen.getByRole("switch", { name: "Memory for solar" });
    expect(solar.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("switch", { name: "Memory for photobook" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("switch", { name: "Memory for work" })).toBeTruthy();
    expect(table.querySelector('a[href="#/memory/workspace/work"]')).toBeTruthy();
    noSaveBar();
    fireEvent.click(screen.getByRole("switch", { name: "Memory for work" }));
    fireEvent.click(solar);
    expect(screen.getByTestId("changes").textContent).toBe("Changed: memory of solar off, memory of work on. Save sends all settings at once.");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((calls.at(-1)?.body as Settings).memory).toEqual({ repos: { solar: { enabled: false } }, workspaces: { work: { enabled: true } } });
    expect(stored.memory?.workspaces.work).toEqual({ enabled: true });
  });

  it("count a switch turned on and off again as no change", () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    const photobook = screen.getByRole("switch", { name: "Memory for photobook" });
    fireEvent.click(photobook);
    expect(screen.getByTestId("changes").textContent).toContain("memory of photobook on");
    fireEvent.click(photobook);
    noSaveBar();
  });

  it("keep the stored switches when another setting is saved", async () => {
    stored = { ...settings, memory: { repos: { solar: { enabled: true } }, workspaces: {} } };
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "3" } });
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((calls.at(-1)?.body as Settings).memory).toEqual({ repos: { solar: { enabled: true } }, workspaces: {} });
  });
});

it("stored presets are no change of the form, and a save leaves them to the server", async () => {
  stored = { ...settings, version: 4, presets: [{ id: "own-a1b2", name: "Own", review: false, fix_rounds: 1, review_rounds: 0 }] };
  renderWithFeed(<SettingsPage />, { machines, settings: stored });
  noSaveBar();
  fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "3" } });
  fireEvent.click(save());
  await screen.findByText("Saved.");
  expect(calls.at(-1)?.body).not.toHaveProperty("presets");
  expect(stored.presets).toHaveLength(1);
  noSaveBar();
});

describe("the save bar and leaving the page", () => {
  it("shows No limit as text next to an empty limit, not in the field", () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    const field = screen.getByLabelText("Limit for photobook") as HTMLInputElement;
    expect(field.value).toBe("");
    expect(field.placeholder).toBe("");
    expect(screen.getByText("No limit", { selector: `#${field.getAttribute("aria-describedby")}` })).toBeTruthy();
    expect((screen.getByLabelText("Max cost of template solar bug fix") as HTMLInputElement).placeholder).toBe("");
  });

  it.each([
    ["5.0", false],
    [" 5 ", false],
    ["5", false],
    ["", true],
    ["6", true],
    ["abc", true],
  ])("treats a template cost typed as %j, with 5 stored, the same in the bar, its list, Save and the leave question", async (typed, changed) => {
    window.history.replaceState(null, "", "#/settings");
    renderWithFeed(
      <>
        <a href="#/board">Board</a>
        <SettingsPage />
      </>,
      { machines, settings },
    );
    const field = screen.getByLabelText("Max cost of template solar bug fix");
    fireEvent.change(field, { target: { value: "7" } });
    fireEvent.change(field, { target: { value: typed } });
    const bar = screen.queryByTestId("save-bar");
    expect(bar !== null).toBe(changed);
    expect(screen.queryByTestId("changes")?.textContent ?? null).toBe(changed ? "Changed: template “solar bug fix”. Save sends all settings at once." : null);
    if (changed) expect(save().disabled).toBe(typed === "abc");
    const ask = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ask);
    expect(ask.defaultPrevented).toBe(changed);
    fireEvent.click(screen.getByRole("link", { name: "Board" }));
    if (changed) expect(await screen.findByRole("alertdialog")).toBeTruthy();
    else await waitFor(() => expect(window.location.hash).toBe("#/board"));
    expect(screen.queryByRole("alertdialog") !== null).toBe(changed);
  });

  it("sends one save for a double click in the same moment", async () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    const button = save();
    // Both clicks in one task: React does not re-render the disabled button between them.
    act(() => {
      button.click();
      button.click();
    });
    await screen.findByText("Saved.");
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  });

  it("asks before a link leaves the page with changes, and stays or leaves as told", async () => {
    window.history.replaceState(null, "", "#/settings");
    renderWithFeed(
      <>
        <a href="#/board">Board</a>
        <SettingsPage />
      </>,
      { machines, settings },
    );
    const link = screen.getByRole("link", { name: "Board" });
    fireEvent.click(link);
    await waitFor(() => expect(window.location.hash).toBe("#/board"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    window.location.hash = "#/settings";
    await waitFor(() => expect(window.location.hash).toBe("#/settings"));
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    fireEvent.click(link);
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("Changed: limit of solar.");
    expect(document.activeElement?.textContent).toBe("Stay on Settings");
    fireEvent.click(screen.getByRole("button", { name: "Stay on Settings" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe("#/settings"));
    expect((screen.getByLabelText("Limit for solar") as HTMLInputElement).value).toBe("4");
    fireEvent.click(link);
    fireEvent.click(await screen.findByRole("button", { name: "Leave without saving" }));
    await waitFor(() => expect(window.location.hash).toBe("#/board"));
  });

  it("asks on the browser's Back and keeps the page and the history, and leaves when told", async () => {
    replaceHash("#/fleet");
    await act(async () => {
      const landed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
      window.location.hash = "#/settings";
      await landed;
    });
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    const length = window.history.length;
    for (let i = 0; i < 2; i++) {
      act(() => window.history.back());
      fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stay on Settings" }));
      await waitFor(() => expect(window.location.hash).toBe("#/settings"));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect((screen.getByLabelText("Limit for solar") as HTMLInputElement).value).toBe("4");
    }
    expect(window.history.length).toBe(length);
    act(() => window.history.back());
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave without saving" }));
    await waitFor(() => expect(window.location.hash).toBe("#/fleet"));
  });

  it("asks before a navigation of the app itself, such as a notification click, and not within Settings", async () => {
    window.history.replaceState(null, "", "#/settings");
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    act(() => navigate("#/settings?section=memory"));
    await waitFor(() => expect(window.location.hash).toBe("#/settings?section=memory"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    act(() => navigate(runHref("run-1")));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stay on Settings" }));
    await waitFor(() => expect(window.location.hash).toBe("#/settings?section=memory"));
    expect((screen.getByLabelText("Limit for solar") as HTMLInputElement).value).toBe("4");
    act(() => navigate(runHref("run-1")));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave without saving" }));
    await waitFor(() => expect(window.location.hash).toBe("#/runs/run-1"));
  });

  it("does not ask on Back once the changes are saved", async () => {
    replaceHash("#/fleet");
    await act(async () => {
      const landed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
      window.location.hash = "#/settings";
      await landed;
    });
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    fireEvent.click(save());
    await screen.findByText("Saved.");
    act(() => window.history.back());
    await waitFor(() => expect(window.location.hash).toBe("#/fleet"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  // Fleet, then Settings, then Board, and Back: the page shows Settings with Board ahead.
  const settingsWithEntryAhead = async () => {
    replaceHash("#/fleet");
    for (const hash of ["#/settings?section=repo-limits", "#/board"]) {
      await act(async () => {
        const landed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
        window.location.hash = hash;
        await landed;
      });
    }
    await act(async () => {
      const landed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
      window.history.back();
      await landed;
    });
    expect(window.location.hash).toBe("#/settings?section=repo-limits");
  };

  it("leaves the history as it was after a refused link, also with an entry ahead", async () => {
    await settingsWithEntryAhead();
    renderWithFeed(
      <>
        <a href="#/fleet">Fleet</a>
        <SettingsPage />
      </>,
      { machines, settings },
    );
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    const length = window.history.length;
    expect(fireEvent.click(screen.getByRole("link", { name: "Fleet" }))).toBe(false);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stay on Settings" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(window.location.hash).toBe("#/settings?section=repo-limits");
    expect(window.history.length).toBe(length);
    act(() => window.history.forward());
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stay on Settings" }));
    await waitFor(() => expect(window.location.hash).toBe("#/settings?section=repo-limits"));
    act(() => window.history.back());
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave without saving" }));
    await waitFor(() => expect(window.location.hash).toBe("#/fleet"));
  });

  it("closes the question when the history moved on its own", async () => {
    window.history.replaceState(null, "", "#/settings?section=repo-limits");
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    act(() => navigate("#/board"));
    await screen.findByRole("alertdialog");
    const giveUp = vi.mocked(setNavigationGuard).mock.calls.at(-1)?.[1];
    act(() => giveUp?.());
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("gives the focus back to the field after a refused Back, and to the project menu button when the menu item is gone", async () => {
    await settingsWithEntryAhead();
    function Switcher() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" data-testid="project-switcher">
            Project
          </button>
          {open && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                navigate(NEEDS_YOU_HREF);
              }}
            >
              Needs you everywhere
            </button>
          )}
        </>
      );
    }
    renderWithFeed(
      <>
        <Switcher />
        <SettingsPage />
      </>,
      { machines, settings },
    );
    const field = screen.getByLabelText("Limit for solar");
    fireEvent.change(field, { target: { value: "4" } });
    field.focus();
    act(() => window.history.back());
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stay on Settings" }));
    await waitFor(() => expect(document.activeElement).toBe(field));
    await waitFor(() => expect(window.location.hash).toBe("#/settings?section=repo-limits"));
    const item = screen.getByRole("button", { name: "Needs you everywhere" });
    item.focus();
    fireEvent.click(item);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stay on Settings" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("project-switcher")));
    expect(window.location.hash).toBe("#/settings?section=repo-limits");
  });

  it("moves the focus to the page after Leave, not to the project menu button", async () => {
    window.history.replaceState(null, "", "#/settings?section=repo-limits");
    renderWithFeed(
      <>
        <button type="button" data-testid="project-switcher">
          Project
        </button>
        <main id="page" tabIndex={-1}>
          <SettingsPage />
        </main>
      </>,
      { machines, settings },
    );
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    // What asked is gone before the question closes, as the menu item of a project menu is.
    const gone = document.body.appendChild(document.createElement("button"));
    gone.focus();
    act(() => navigate("#/board"));
    const ask = await screen.findByRole("alertdialog");
    gone.remove();
    fireEvent.click(within(ask).getByRole("button", { name: "Leave without saving" }));
    await waitFor(() => expect(window.location.hash).toBe("#/board"));
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("page")));
  });

  it("gives the focus back to the field when a second navigation came while the question was open", async () => {
    window.history.replaceState(null, "", "#/settings?section=repo-limits");
    renderWithFeed(
      <>
        <button type="button" data-testid="project-switcher">
          Project
        </button>
        <SettingsPage />
      </>,
      { machines, settings },
    );
    const field = screen.getByLabelText("Limit for solar");
    fireEvent.change(field, { target: { value: "4" } });
    field.focus();
    act(() => navigate("#/board"));
    await screen.findByRole("alertdialog");
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Stay on Settings"));
    act(() => navigate(runHref("run-1")));
    fireEvent.click(screen.getByRole("button", { name: "Stay on Settings" }));
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  it("closes the question without leaving when a save ends while it is open", async () => {
    await settingsWithEntryAhead();
    renderWithFeed(<SettingsPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    let release: () => void = () => undefined;
    hold = new Promise((resolve) => (release = resolve));
    fireEvent.click(save());
    act(() => window.history.back());
    await screen.findByRole("alertdialog");
    await act(async () => release());
    await screen.findByText("Saved.");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await settleHistory();
    expect(window.location.hash).toBe("#/settings?section=repo-limits");
    act(() => window.history.back());
    await waitFor(() => expect(window.location.hash).toBe("#/fleet"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks the browser before the tab closes with changes", () => {
    renderWithFeed(<SettingsPage />, { machines, settings });
    const quiet = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(quiet);
    expect(quiet.defaultPrevented).toBe(false);
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    const ask = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ask);
    expect(ask.defaultPrevented).toBe(true);
  });

  it("keeps the saved webhook out of the page in clear, also in the changes it lists", () => {
    stored = { ...settings, webhook_url: "https://hooks.example.org/brt/s3cret" };
    renderWithFeed(<SettingsPage />, { machines, settings: maskSettings(stored) });
    fireEvent.change(screen.getByLabelText("Limit for solar"), { target: { value: "4" } });
    fireEvent.change(screen.getByPlaceholderText("https://hooks.example.org/brt"), { target: { value: "https://other.example.org/x" } });
    expect(screen.getByTestId("changes").textContent).toBe("Changed: limit of solar, webhook URL. Save sends all settings at once.");
    expect(document.documentElement.innerHTML).not.toContain("s3cret");
    expect(screen.queryByRole("button", { name: /copy(?! the preset)/i })).toBeNull();
  });
});

describe("templates in the new run form", () => {
  it("fill the form from a template", () => {
    renderWithFeed(<NewRunPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });
    expect((screen.getByLabelText("Change type") as HTMLSelectElement).value).toBe("fix");
    expect((screen.getByLabelText("Max cost in USD") as HTMLInputElement).value).toBe("5");
    expect((screen.getByLabelText("Priority") as HTMLInputElement).value).toBe("2");
    expect(screen.getByText("gpu")).toBeTruthy();
  });

  it("block Submit for a template limit above the cap, as the server refuses such a run", () => {
    const high = { ...template, limits: { max_cost_usd: 50_000 } };
    renderWithFeed(<NewRunPage />, { machines, settings: { ...settings, templates: [high] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });
    expect((screen.getByLabelText("Max cost in USD") as HTMLInputElement).value).toBe("50000");
    expect(screen.getByText("Write a number above 0 and at most 10000, for example 5 or 2.50.")).toBeTruthy();
  });

  it("save the form as a template, and need a name", async () => {
    localStorage.setItem("brt.newRun.repo", "photobook");
    renderWithFeed(<NewRunPage />, { machines, settings });
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    fireEvent.change(screen.getByPlaceholderText("Describe the task for the agent…"), { target: { value: "Count the tests" } });
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "-3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    expect(screen.getByText("A template needs a name.")).toBeTruthy();
    expect(calls).toEqual([]);
    fireEvent.change(screen.getByPlaceholderText("Name of the template"), { target: { value: "count tests" } });
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await screen.findByText(/Saved as the template “count tests”/);
    const body = calls[0]?.body as Settings;
    expect(calls[0]?.method).toBe("PUT");
    expect(body.repo_limits).toEqual({ solar: 2 });
    expect(body.templates[0]).toEqual(template);
    expect(body.templates[1]).toMatchObject({ name: "count tests", kind: "prompt", repo: "photobook", prompt: "Count the tests", priority: -3, labels: [], limits: {} });
  });

  it("show the template limit of a prompt and do not offer to save it", () => {
    renderWithFeed(<NewRunPage />, { machines, settings });
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    const text = screen.getByPlaceholderText("Describe the task for the agent…");
    fireEvent.change(text, { target: { value: "x".repeat(SETTINGS_LIMITS.prompt) } });
    expect((screen.getByRole("button", { name: "Save as template" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(text, { target: { value: "x".repeat(SETTINGS_LIMITS.prompt + 1) } });
    expect((screen.getByRole("button", { name: "Save as template" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("template-problem").textContent).toBe("A template keeps a prompt of at most 20000 characters; this one has 20001.");
  });

  it("add the template to the newer settings when another save came first", async () => {
    localStorage.setItem("brt.newRun.repo", "photobook");
    stored = { ...settings, version: 2, repo_limits: { solar: 9 } };
    renderWithFeed(<NewRunPage />, { machines, settings: { ...settings, version: 1 } });
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    fireEvent.change(screen.getByPlaceholderText("Name of the template"), { target: { value: "again" } });
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await screen.findByText(/Saved as the template “again”/);
    expect(calls.map((c) => c.method)).toEqual(["PUT", "GET", "PUT"]);
    expect(calls[2]?.body).toMatchObject({ version: 2, repo_limits: { solar: 9 } });
    expect(stored.templates.map((t) => t.name)).toEqual(["solar bug fix", "again"]);
  });

  it("fill the instructions from a template and save them back", async () => {
    const withText: RunTemplate = { ...template, id: "t2", name: "with text", instructions: "Keep the current API routes." };
    renderWithFeed(<NewRunPage />, { machines, settings: { ...settings, templates: [template, withText] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t2" } });
    const field = screen.getByLabelText("Instructions") as HTMLTextAreaElement;
    expect(field.value).toBe("Keep the current API routes.");
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });
    expect(field.value).toBe("");
    fireEvent.change(field, { target: { value: "  Do not touch the DTOs.  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    fireEvent.change(screen.getByPlaceholderText("Name of the template"), { target: { value: "dtos" } });
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await screen.findByText(/Saved as the template “dtos”/);
    const body = calls[0]?.body as Settings;
    expect(body.templates[2]).toMatchObject({ name: "dtos", kind: "ticket", instructions: "Do not touch the DTOs." });
    expect(body.templates[0]).toEqual(template);
  });

  it("leave the instructions empty when a prompt template carries some", () => {
    const odd: RunTemplate = { id: "t3", name: "odd", kind: "prompt", repo: "photobook", prompt: "Count", labels: [], limits: {}, priority: 0, instructions: "Old text" };
    renderWithFeed(<NewRunPage />, { machines, settings: { ...settings, templates: [odd] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t3" } });
    fireEvent.click(screen.getByRole("radio", { name: "Ticket" }));
    expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toBe("");
  });

  it("do not offer to save instructions longer than the limit", () => {
    renderWithFeed(<NewRunPage />, { machines, settings });
    const field = screen.getByLabelText("Instructions");
    fireEvent.change(field, { target: { value: "x".repeat(SETTINGS_LIMITS.instructions) } });
    expect((screen.getByRole("button", { name: "Save as template" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(field, { target: { value: "x".repeat(SETTINGS_LIMITS.instructions + 1) } });
    expect((screen.getByRole("button", { name: "Save as template" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("template-problem").textContent).toBe("A template keeps instructions of at most 4000 characters; these have 4001.");
  });

  it("refuse a priority out of range", () => {
    renderWithFeed(<NewRunPage />, { machines, settings });
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "101" } });
    expect(screen.getByText("Write a whole number from -100 to 100.")).toBeTruthy();
  });
});

describe("the presets", () => {
  const own: Preset = { id: "own-a1b2", name: "Own", review: false, fix_rounds: 1, review_rounds: 0 };
  const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [], default_preset: own.id };
  const row = (name: string) => screen.getAllByTestId("preset-row").find((r) => r.textContent?.startsWith(name)) as HTMLElement;
  const menu = async (name: string, item: string) => {
    const trigger = screen.getByRole("button", { name: `Actions for the preset ${name}` });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: item }));
  };
  const dialog = async () => within(await screen.findByRole("dialog"));
  const body = () => calls.findLast((c) => c.method === "PUT")?.body as Settings;

  it("lists the built-in ones without a menu, says who shares the saved ones, and adds one", async () => {
    stored = { ...settings, version: 1 };
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    expect(screen.getByText(/Saved presets belong to everybody/)).toBeTruthy();
    expect(screen.getAllByTestId("preset-row")).toHaveLength(3);
    expect(row("Quick").textContent).toContain("No review: a person must approve.");
    expect(screen.queryByRole("button", { name: /Actions for the preset/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    const d = await dialog();
    fireEvent.click(d.getByRole("button", { name: "Add preset" }));
    expect(d.getByText("It needs a name.")).toBeTruthy();
    fireEvent.change(d.getByLabelText("Name"), { target: { value: "quick" } });
    expect(d.getByText("The name “quick” is reserved.")).toBeTruthy();
    fireEvent.change(d.getByLabelText("Name"), { target: { value: " Careful " } });
    fireEvent.change(d.getByLabelText(/^Cost limit/), { target: { value: "0" } });
    fireEvent.click(d.getByRole("button", { name: "Add preset" }));
    expect(d.getByText(/Write a number above 0/)).toBeTruthy();
    fireEvent.change(d.getByLabelText(/^Cost limit/), { target: { value: "8" } });
    fireEvent.change(d.getByLabelText("Fix rounds"), { target: { value: "2" } });
    fireEvent.change(d.getByLabelText(/^Instructions for the reviewer/), { target: { value: "Errors first." } });
    expect(d.getByTestId("preset-effect").textContent).toContain("so a person must approve");
    fireEvent.click(d.getByRole("button", { name: "Add preset" }));
    expect(screen.getByTestId("changes").textContent).toContain("preset “Careful” added");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect(body().presets).toEqual([{ id: expect.stringMatching(/^careful-[a-z0-9]{4}$/), name: "Careful", review: true, fix_rounds: 2, review_rounds: 1, max_cost_usd: 8, review_instructions: "Errors first." }]);
    noSaveBar();
  });

  it("has a box for the plan step, and sends null when it is taken back", async () => {
    stored = { ...settings, version: 1, presets: [{ id: "careful", name: "Careful", review: true, fix_rounds: 3, review_rounds: 1, plan: true }] };
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    expect(row("Careful").textContent).toContain("a plan to approve first");
    await menu("Careful", "Edit");
    const d = await dialog();
    const box = d.getByRole("checkbox", { name: /Approve a plan first/ });
    expect(box.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(box);
    fireEvent.click(d.getByRole("button", { name: "Apply" }));
    expect(screen.getByTestId("changes").textContent).toContain("preset “Careful”");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((body().presets as { plan?: unknown }[] | undefined)?.[0]?.plan).toBeNull();
  });

  it("copies and edits one; without a review the fields of the review are not saved", async () => {
    const careful: Preset = { ...own, name: "Careful", review: true, review_rounds: 1, review_model: "opus", review_instructions: "x" };
    stored = { ...settings, version: 1, presets: [careful] };
    window.location.hash = "#/settings?section=presets";
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    await menu("Careful", "Copy");
    let d = await dialog();
    expect((d.getByLabelText("Name") as HTMLInputElement).value).toBe("Careful copy");
    fireEvent.click(d.getByRole("button", { name: "Add preset" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The menu closes in a later task; the next one opens after it.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New preset" })));
    await menu("Careful", "Edit");
    d = await dialog();
    fireEvent.click(d.getByRole("switch", { name: "Review" }));
    fireEvent.click(d.getByRole("button", { name: "Apply" }));
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect(body().presets).toEqual([{ ...own, name: "Careful" }, { ...careful, id: expect.stringMatching(/^careful-copy-/), name: "Careful copy" }]);
  });

  it("the deletion of a default says so first, and the project goes back to Full", async () => {
    stored = { ...settings, version: 1, presets: [own], projects: [alpha], templates: [{ ...template, preset: own.id }] };
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    expect(screen.getByTestId("project-row").textContent).toContain("Default preset: Own");
    expect(row("Own").textContent).toContain("Default of “Alpha”");
    await menu("Own", "Delete");
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("It is the default of the project “Alpha”. The project goes back to “Full”.");
    expect(ask.textContent).toContain("The template “solar bug fix” uses it.");
    fireEvent.click(within(ask).getByRole("button", { name: "Delete preset" }));
    expect(screen.getByTestId("project-row").textContent).not.toContain("Default preset");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect(body()).toMatchObject({ presets: [], projects: [{ id: alpha.id, default_preset: null }] });
    expect(stored.projects?.[0]).not.toHaveProperty("default_preset");
  });

  it("a project gets a default and loses it", async () => {
    const { default_preset, ...plain } = alpha;
    void default_preset;
    stored = { ...settings, version: 1, presets: [own], projects: [plain] };
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    for (const [value, want] of [[own.id, own.id], ["full", null]] as const) {
      fireEvent.click(screen.getByRole("button", { name: "Edit the project Alpha" }));
      const d = await dialog();
      fireEvent.change(d.getByLabelText("Default preset"), { target: { value } });
      fireEvent.click(d.getByRole("button", { name: "Apply" }));
      fireEvent.click(save());
      await waitFor(() => expect(body()?.projects?.[0]?.default_preset).toBe(want));
      await screen.findByText("Saved.");
    }
    expect(stored.projects?.[0]).not.toHaveProperty("default_preset");
  });

  it("reads the change log only when it is opened, and older changes on request", async () => {
    const entry = (seq: number, over: object) => ({ seq, at: "2026-12-24T10:00:00.000Z", preset_id: own.id, name: "Own", ...over });
    reply = (call) =>
      !call.url.startsWith("/api/presets/log")
        ? serverReply(call)
        : { status: 200, body: call.url.includes("before=2") ? { entries: [entry(1, { action: "added", new: own }), entry(3, { action: "default", project: { id: alpha.id, name: "Alpha" }, old_default: { id: own.id, name: "Own" } })], next_before: null } : { entries: [entry(2, { action: "changed", old: own, new: { ...own, fix_rounds: 2 } })], next_before: 2 } };
    renderWithFeed(<SettingsPage />, { machines, settings });
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Change log" }));
    expect((await screen.findByTestId("preset-log")).textContent).toContain("Fix rounds: 1 → 2");
    fireEvent.click(screen.getByRole("button", { name: "Show older changes" }));
    await waitFor(() => expect(screen.getByTestId("preset-log").textContent).toContain("Own added"));
    expect(screen.getByTestId("preset-log").textContent).toContain("Default of Alpha changed");
    expect(screen.getByTestId("preset-log").textContent).toContain("Own → none");
  });
});

describe("the projects", () => {
  const ws = machine({ id: "vega", repos: ["solar", "web"], workspace: "work", capabilities: ["workspace"] });
  const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: ["work"] };
  const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "violet", repos: ["solar", "gone-repo"], workspaces: [] };
  const rows = () => screen.getAllByTestId("project-row").map((row) => row.querySelector("button")?.textContent);
  const menu = async (name: string, item: string) => {
    const trigger = screen.getByRole("button", { name: `Actions for ${name}` });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: item }));
  };

  it("say that every run is in Other without a project, and add one with the general save", async () => {
    stored = { ...settings, version: 1 };
    renderWithFeed(<SettingsPage />, { machines: [...machines, ws], settings: stored });
    expect(screen.getByText(/No project yet\. Every run is in “Other”\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Add project" }));
    expect(dialog.getByText("It needs a name.")).toBeTruthy();
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "  Tools  " } });
    fireEvent.click(dialog.getByRole("checkbox", { name: "solar" }));
    fireEvent.click(dialog.getByRole("checkbox", { name: "work" }));
    fireEvent.click(dialog.getByRole("button", { name: "Add project" }));
    expect(screen.getByTestId("changes").textContent).toBe("Changed: project “Tools” added. Save sends all settings at once.");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    const sent = (calls.at(-1)?.body as Settings).projects;
    expect(sent).toHaveLength(1);
    expect(sent?.[0]).toMatchObject({ name: "Tools", colour: "blue", repos: ["solar"], workspaces: ["work"] });
    expect(sent?.[0]?.id).toMatch(/^tools-[a-z0-9]{4}$/);
    expect(sent?.[0]?.slot_limit).toBeNull();
    expect(stored.projects).toEqual(sent?.map(({ slot_limit, default_preset, ...p }) => (void slot_limit, void default_preset, p)));
  });

  it("refuse a hostile, reserved or duplicate name in the form, and show a stored one only as text", async () => {
    const hostile: Project = { ...beta, name: "<img src=x onerror=alert(1)>\u202Egnp" };
    stored = { ...settings, version: 1, projects: [alpha, hostile] };
    renderWithFeed(<SettingsPage />, { machines: [...machines, ws], settings: stored });
    expect(document.querySelector("img")).toBeNull();
    expect(rows()).toEqual(["Alpha", "<img src=x onerror=alert(1)>gnp"]);
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    const dialog = within(await screen.findByRole("dialog"));
    const name = dialog.getByLabelText("Name");
    for (const [value, text] of [
      ["ALPHA", "Another project has the same name (upper and lower case, and letters that look the same, count as the same)."],
      ["other", "The name “other” is reserved."],
      ["a\u200Bb", "Its name has a control, bidi or zero-width character."],
    ] as const) {
      fireEvent.change(name, { target: { value } });
      fireEvent.click(dialog.getByRole("button", { name: "Add project" }));
      expect(dialog.getByText(text)).toBeTruthy();
    }
    expect(screen.queryByTestId("changes")).toBeNull();
  });

  it("show the default of a repo in several projects and what no machine reports, and follow a reorder", async () => {
    stored = { ...settings, version: 4, projects: [alpha, beta] };
    renderWithFeed(<SettingsPage />, { machines: [...machines, ws], settings: stored });
    const [first, second] = screen.getAllByTestId("project-row");
    expect(first?.textContent).toContain("Default for solar, work".replace(", work", ""));
    expect(second?.textContent).toContain("1 not reported by any machine");
    await menu("Beta", "Move up");
    expect(rows()).toEqual(["Beta", "Alpha"]);
    expect(screen.getAllByTestId("project-row")[0]?.textContent).toContain("Default for solar");
    expect(screen.getByTestId("changes").textContent).toBe("Changed: order of projects. Save sends all settings at once.");
    fireEvent.click(screen.getByRole("button", { name: "Edit the project Alpha" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Default for runs started without a choice: Beta")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  });

  it("delete a project only after the confirmation, and send [] when the last one goes", async () => {
    stored = { ...settings, version: 2, projects: [alpha] };
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    await menu("Alpha", "Delete");
    const confirm = within(await screen.findByRole("alertdialog"));
    expect(confirm.getByText(/Its runs move to the next project that holds their repo or workspace, or to “Other”/)).toBeTruthy();
    fireEvent.click(confirm.getByRole("button", { name: "Keep the project" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(rows()).toEqual(["Alpha"]);
    await menu("Alpha", "Delete");
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete project" }));
    expect(screen.queryAllByTestId("project-row")).toEqual([]);
    expect(screen.getByTestId("changes").textContent).toBe("Changed: project “Alpha” deleted. Save sends all settings at once.");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((calls.at(-1)?.body as Settings).projects).toEqual([]);
  });

  it("send the stored projects back unchanged when another setting is saved", async () => {
    stored = { ...settings, version: 1, projects: [alpha, beta] };
    renderWithFeed(<SettingsPage />, { machines, settings: stored });
    fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "3" } });
    fireEvent.click(save());
    await screen.findByText("Saved.");
    // A missing slot_limit keeps the stored one on the server, so the page says null for none.
    expect((calls.at(-1)?.body as Settings).projects).toEqual([
      { ...alpha, slot_limit: null, default_preset: null },
      { ...beta, slot_limit: null, default_preset: null },
    ]);
  });

  it("say in the New run form that a run waits for the slot limit of its project", () => {
    localStorage.setItem("brt.newRun.repo", "photobook");
    const limited = { ...alpha, name: "Al\u202Epha", repos: ["photobook", "solar"], slot_limit: 1 };
    renderWithFeed(<NewRunPage />, { machines, settings: { ...settings, projects: [limited] }, runs: [run({ id: "r1", repo: "solar", machine_id: "atlas", state: "running" })] });
    expect(screen.getByTestId("placement").textContent).toContain("It will wait: The project Alpha is at its limit of 1 run");
    expect(screen.getByTestId("placement").textContent).toContain("starts by itself when a run of its project ends or the limit of the project is raised");
    expect(screen.getByTestId("placement").textContent).not.toContain("when a machine is free");
  });

  it("say whether a project is under, at or over its slot limit", () => {
    const working = (id: string) => run({ id, repo: "solar", machine_id: "atlas", state: "running" });
    const runs = [working("r1"), working("r2"), working("r3"), working("r4")];
    const texts = (limit: number, count: number) => {
      cleanup();
      renderWithFeed(<SettingsPage />, { machines, settings: { ...settings, version: 1, projects: [{ ...alpha, slot_limit: limit }] }, runs: runs.slice(0, count) });
      return screen.getByTestId("project-row").textContent;
    };
    expect(texts(3, 1)).toContain("1 run working, under the limit of 3");
    expect(texts(2, 2)).toContain("2 runs working, at the limit of 2");
    expect(texts(1, 4)).toContain("4 runs working, over the limit of 1");
  });

  it("set, show and remove the slot limit of a project", async () => {
    const working = (id: string, state: Run["state"]) => run({ id, repo: "solar", machine_id: "atlas", state });
    stored = { ...settings, version: 1, projects: [{ ...alpha, slot_limit: 2 }, beta] };
    renderWithFeed(<SettingsPage />, { machines: [...machines, ws], settings: stored, runs: [working("r1", "running"), working("r2", "to_evaluate"), working("r3", "delivering")] });
    const [first, second] = screen.getAllByTestId("project-row");
    expect(first?.textContent).toContain("2 runs working, at the limit of 2");
    expect(second?.textContent).not.toContain("working");

    fireEvent.click(screen.getByRole("button", { name: "Edit the project Beta" }));
    let dialog = within(await screen.findByRole("dialog"));
    const field = dialog.getByLabelText("Slot limit");
    expect((field as HTMLInputElement).value).toBe("");
    for (const bad of ["0", "1001", "1.5", "x"]) {
      fireEvent.change(field, { target: { value: bad } });
      fireEvent.click(dialog.getByRole("button", { name: "Apply" }));
      expect(dialog.getByText("Write a whole number from 1 to 1000, or leave it empty for no limit.")).toBeTruthy();
    }
    fireEvent.change(field, { target: { value: " 3 " } });
    fireEvent.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getAllByTestId("project-row")[1]?.textContent).toContain("0 runs working, under the limit of 3");

    fireEvent.click(screen.getByRole("button", { name: "Edit the project Alpha" }));
    dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByLabelText("Slot limit") as HTMLInputElement).value).toBe("2");
    fireEvent.change(dialog.getByLabelText("Slot limit"), { target: { value: "" } });
    fireEvent.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("changes").textContent).toBe("Changed: project “Alpha”, project “Beta”. Save sends all settings at once.");
    fireEvent.click(save());
    await screen.findByText("Saved.");
    expect((calls.at(-1)?.body as Settings).projects).toEqual([
      { ...alpha, slot_limit: null, default_preset: null },
      { ...beta, slot_limit: 3, default_preset: null },
    ]);
  });

  describe("cost of the last 7 and 30 days", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const usage = (cost: number, incomplete = false) => ({ input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost, ...(incomplete ? { incomplete: true } : {}) });
    const spent = (id: string, repo: string, daysAgo: number, cost: number, incomplete = false) =>
      run({ id, repo, state: "discarded", created_at: new Date(Date.now() - daysAgo * DAY).toISOString(), usage: usage(cost, incomplete) });
    const costs = () => screen.queryAllByTestId("project-cost").map((line) => line.querySelector("[aria-hidden]")?.textContent);
    const gamma: Project = { id: "gamma-q1w2", name: "Gamma", colour: "green", repos: ["recipe"], workspaces: [] };

    it("show one line per project with runs, one for Other, nothing for a project without runs, and keep the form clean", () => {
      const runs = [spent("r1", "solar", 0, 2), spent("r2", "solar", 12, 10, true), spent("r3", "dotfiles", 1, 0.5), spent("r4", "solar", 45, 99)];
      stored = { ...settings, version: 1, projects: [alpha, gamma] };
      renderWithFeed(<SettingsPage />, { machines, settings: stored, runs });
      const [first, second] = screen.getAllByTestId("project-row");
      expect(first?.textContent).toContain("Cost: ~$2.00 last 7 days, at least $12.00 last 30 days");
      expect(within(first as HTMLElement).getByText(/about \$2\.00 last 7 days, at least \$12\.00 last 30 days/).className).toContain("sr-only");
      expect(second?.textContent).not.toContain("Cost");
      expect(costs()).toEqual([
        "Cost: ~$2.00 last 7 days, at least $12.00 last 30 days",
        "Other (runs in no project): cost ~$0.50 last 7 days, ~$0.50 last 30 days",
      ]);
      expect(screen.getAllByText(/Costs are estimates, counted by the day a run started\./)).toHaveLength(1);
      noSaveBar();
    });

    it("say nothing of costs when no project has a run in the last 30 days", () => {
      stored = { ...settings, version: 1, projects: [alpha, gamma] };
      renderWithFeed(<SettingsPage />, { machines, settings: stored, runs: [spent("r1", "solar", 31, 2)] });
      expect(costs()).toEqual([]);
      expect(screen.queryByText(/Costs are estimates/)).toBeNull();
    });

    it("follow a run frame live without touching typed fields, and hide while the feed reconnects", () => {
      stored = { ...settings, version: 1, projects: [alpha] };
      const { socket } = renderWithFeed(<SettingsPage />, { machines, settings: stored, runs: [spent("r1", "solar", 0, 2)] });
      fireEvent.change(screen.getByLabelText("Limit for photobook"), { target: { value: "3" } });
      const changes = screen.getByTestId("changes").textContent;
      act(() => socket.receive({ type: "run", run: { ...spent("r1", "solar", 0, 5), state: "running" } }));
      act(() => socket.receive({ type: "run", run: spent("r2", "solar", 3, 1) }));
      expect(costs()).toEqual(["Cost: ~$6.00 last 7 days, ~$6.00 last 30 days, open turns not counted yet"]);
      expect((screen.getByLabelText("Limit for photobook") as HTMLInputElement).value).toBe("3");
      expect(screen.getByTestId("changes").textContent).toBe(changes);
      act(() => socket.drop());
      expect(costs()).toEqual(["Cost: ~$6.00 last 7 days, ~$6.00 last 30 days, open turns not counted yet"]);
      expect(screen.getByTestId("project-cost").hasAttribute("data-stale")).toBe(true);
      expect(screen.getByTestId("project-cost-stale").textContent).toMatch(/^ Reconnecting\. Costs as of \d\d:\d\d\.$/);
    });

    it("show no cost line before the first complete snapshot", () => {
      stored = { ...settings, version: 1, projects: [alpha] };
      const net = fakeNetwork();
      const store = createFeedStore({ url: "ws://x/api/feed", ...net });
      store.start();
      const socket = net.sockets[0];
      act(() => {
        socket?.open();
        socket?.receive({ type: "settings", settings: stored });
        socket?.receive({ type: "run", run: spent("r1", "solar", 0, 2) });
      });
      render(
        <QueryClientProvider client={new QueryClient()}>
          <FeedProvider store={store}>
            <TooltipProvider>
              <SettingsPage />
            </TooltipProvider>
          </FeedProvider>
        </QueryClientProvider>,
      );
      expect(screen.getAllByTestId("project-row")).toHaveLength(1);
      expect(costs()).toEqual([]);
      expect(screen.queryByText(/Costs are estimates/)).toBeNull();
      act(() => socket?.receive({ type: "ready" }));
      expect(costs()).toEqual(["Cost: ~$2.00 last 7 days, ~$2.00 last 30 days"]);
      expect(screen.getByTestId("project-cost").hasAttribute("data-stale")).toBe(false);
    });

    it("add nothing to the page without projects", () => {
      stored = { ...settings, version: 1 };
      // React's ids differ between two renders.
      const html = () => screen.getByText(/No project yet/).closest("section")?.outerHTML.replace(/_r_[a-z0-9]+_/g, "id");
      renderWithFeed(<SettingsPage />, { machines, settings: stored });
      const without = html();
      cleanup();
      renderWithFeed(<SettingsPage />, { machines, settings: stored, runs: [spent("r1", "solar", 0, 2), spent("r2", "dotfiles", 3, 1, true)] });
      expect(html()).toBe(without);
      expect(screen.queryByTestId("project-cost")).toBeNull();
      expect(screen.queryByText(/last 7 days/)).toBeNull();
    });
  });
});

describe("one section at a time", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "#/settings");
    configure({ defaultHidden: false });
  });
  afterEach(() => {
    configure({ defaultHidden: true });
    window.location.hash = "";
  });
  const go = async (hash: string) => {
    await act(async () => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
  };
  const open = () => screen.getByRole("navigation", { name: "Sections of the settings" }).querySelector('[aria-current="page"]')?.textContent;
  const headings = () => screen.queryAllByRole("heading", { level: 2 }).map((h) => h.textContent);

  it("shows Projects first, and one section for each address of the list", async () => {
    renderWithFeed(<SettingsPage />, { settings: { repo_limits: {}, templates: [] } });
    expect(open()).toBe("Projects");
    expect(headings()).toEqual(["Projects"]);
    for (const link of within(screen.getByRole("navigation", { name: "Sections of the settings" })).getAllByRole("link")) {
      await go(link.getAttribute("href") ?? "");
      expect(open()).toBe(link.textContent);
    }
  });

  it("follows the old anchors and goes back with the address", async () => {
    renderWithFeed(<SettingsPage />, { settings: { repo_limits: {}, templates: [] } });
    await go("#/settings?section=memory");
    expect(headings()).toEqual(["Memory"]);
    await go("#/settings?section=repo-limits&limit_of=solar");
    expect(headings()).toEqual(["Runs per repo"]);
    await go("#/settings?section=nothing");
    expect(headings()).toEqual(["Projects"]);
  });

  it.each([[500, []], [1500, ["settings-repo-limits start", "limit-of-solar nearest"]]] as const)("a link to the limit of a repo: the page stays at its top when the field is in sight (its bottom at %i px)", async (bottom, want) => {
    await go("#/settings?section=repo-limits&limit_of=solar");
    const scrolled: string[] = [];
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, bottom - 30, 100, 30));
    HTMLElement.prototype.scrollIntoView = function (how) {
      scrolled.push(`${this.id} ${(how as ScrollIntoViewOptions).block}`);
    };
    renderWithFeed(<SettingsPage />, { settings: { repo_limits: { solar: 2 }, templates: [] } });
    expect(document.activeElement?.id).toBe("limit-of-solar");
    expect(scrolled).toEqual(want);
    rect.mockRestore();
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it("keeps a change while another section is open, and shows it", async () => {
    renderWithFeed(<SettingsPage />, { settings: { repo_limits: {}, templates: [] } });
    await go("#/settings?section=webhook");
    fireEvent.change(screen.getByLabelText(/Public URL/), { target: { value: "http://x.example" } });
    await go("#/settings?section=theme");
    expect(screen.getByTestId("changes").textContent).toContain("public URL");
    await go("#/settings?section=webhook");
    expect((screen.getByLabelText(/Public URL/) as HTMLInputElement).value).toBe("http://x.example");
  });
});
