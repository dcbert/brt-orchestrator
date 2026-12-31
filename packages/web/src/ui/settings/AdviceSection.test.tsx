// @vitest-environment jsdom
import { applySettingsUpdate, SettingsUpdate, type AdviceLog, type Settings } from "@brt/protocol";
import { cleanup, configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toggleAdvice } from "../../advice/settings.ts";
import { machine } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { SettingsPage } from "./Settings.tsx";

const base: Settings = { version: 0, repo_limits: {}, templates: [] };
let log: AdviceLog;
let logStatus = 200;
let puts: Settings[] = [];
// The page shows one section at a time; these tests read every section.
configure({ defaultHidden: true });

beforeEach(() => {
  localStorage.clear();
  puts = [];
  logStatus = 200;
  log = { dismissed: [{ rule: "cost.no_limit", subject: "ticket runs of solar", at: new Date().toISOString() }], counts: { "cost.no_limit": { shown: 4, accepted: 1, dismissed: 1, expired: 2 } } };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url === "/api/advice") return new Response(JSON.stringify(logStatus === 200 ? log : { error: "not found." }), { status: logStatus });
    if (url === "/api/advice/show-again") {
      log = { ...log, dismissed: [] };
      return new Response(null, { status: 204 });
    }
    if (url === "/api/settings" && init.method === "PUT") {
      const saved = applySettingsUpdate(base, SettingsUpdate.parse(body));
      puts.push(saved);
      return new Response(JSON.stringify(saved), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const page = () => renderWithFeed(<SettingsPage />, { machines: [machine()], settings: base });
const section = () => within(screen.getByRole("region", { name: "Suggestions" }));

it("switches one rule or all of them with the save bar, and off and on again is no change", async () => {
  page();
  const cost = () => section().getByRole("switch", { name: /no cost limit/ });
  expect(cost().getAttribute("aria-checked")).toBe("true");
  fireEvent.click(cost());
  expect(screen.getByTestId("changes").textContent).toContain("suggestion “The run has no cost limit, and the cost of earlier runs is known” off");
  fireEvent.click(cost());
  expect(screen.queryByTestId("save-bar")).toBeNull();
  fireEvent.click(cost());
  fireEvent.click(section().getByRole("switch", { name: "Show suggestions" }));
  expect((cost() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]?.advice).toEqual({ enabled: false, rules: { "cost.no_limit": false } });
});

it("shows the counts per rule, and shows a hidden suggestion again at once", async () => {
  page();
  await waitFor(() => expect(section().getByText(/shown 4, used 1, not useful 1, no answer 2/)).toBeTruthy());
  expect(section().getAllByText(/never shown/)).toHaveLength(9);
  expect(within(section().getByRole("list", { name: "Hidden suggestions" })).getByText("ticket runs of solar")).toBeTruthy();
  fireEvent.click(section().getByRole("button", { name: /^Show again/ }));
  await waitFor(() => expect(section().getByText(/No suggestion is hidden/)).toBeTruthy());
  expect(screen.queryByTestId("save-bar")).toBeNull();
});

it("cleans the name of a hidden suggestion also for a screen reader", async () => {
  log = { ...log, dismissed: [{ rule: "cost.no_limit", subject: "repo a\u202eb", at: new Date().toISOString() }] };
  page();
  await waitFor(() => expect(section().getByRole("button", { name: /^Show again/ }).getAttribute("aria-label")).toMatch(/, repo ab$/));
});

it("says that no page shows a suggestion when the server has no log of them", async () => {
  logStatus = 404;
  page();
  await waitFor(() => expect(section().getByText(/no page shows a suggestion/)).toBeTruthy());
});

it("sends an explicit on for a rule that is stored as off", () => {
  const stored = { enabled: true, rules: { "cost.no_limit": false } };
  expect(toggleAdvice(stored, stored, "cost.no_limit", true)).toEqual({ enabled: true, rules: { "cost.no_limit": true } });
});
