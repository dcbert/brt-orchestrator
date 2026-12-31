// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { RunTemplate, type Settings } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithFeed } from "../../testing/render.tsx";
import { SettingsPage } from "./Settings.tsx";

const saves: Settings[] = [];
beforeEach(() => {
  saves.length = 0;
  window.location.hash = "#/settings?section=cost-limit";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (String(url) !== "/api/settings") return new Response("{}", { status: 200 });
    saves.push(JSON.parse(String(init.body)));
    return new Response(String(init.body), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const page = (over: Partial<Settings> = {}) => renderWithFeed(<SettingsPage />, { settings: { repo_limits: {}, templates: [], ...over } });
const field = () => document.getElementById("new-run-cost") as HTMLInputElement | null;
const toggle = () => fireEvent.click(screen.getByRole("switch", { name: "Fill in a cost limit for new runs" }));
const save = async () => {
  fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
  await waitFor(() => expect(saves).toHaveLength(1));
  return saves[0]?.new_run_cost_limit_usd;
};

describe("the default cost limit in Settings", () => {
  it("shows the built-in value and saves a change of it", async () => {
    page();
    expect(field()?.value).toBe("10");
    fireEvent.change(field() as HTMLInputElement, { target: { value: "25" } });
    expect(await save()).toBe(25);
  });

  it("can be switched off", async () => {
    page();
    toggle();
    expect(field()).toBeNull();
    expect(await save()).toBeNull();
  });

  it("comes back with the built-in value when it is switched on again", async () => {
    page({ new_run_cost_limit_usd: null });
    toggle();
    expect(field()?.value).toBe("10");
    expect(await save()).toBe(10);
  });

  it("refuses a value that is not above 0", () => {
    page();
    fireEvent.change(field() as HTMLInputElement, { target: { value: "0" } });
    expect(screen.getByText("The limit must be a number above 0.")).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Save/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the cost of a template in Settings", () => {
  const capped = { id: "capped", name: "Capped", review: true, fix_rounds: 1, review_rounds: 0, max_cost_usd: 4 };
  const template = (over: object) => RunTemplate.parse({ id: "t1", name: "saved", kind: "ticket", repo: "solar", ...over });
  const label = () => document.getElementById("template-cost-none-t1")?.textContent;

  it.each([
    ["saved with the default", { cost_limit: "default" }, {}, "Default, $10"],
    ["saved with the default, which is off now", { cost_limit: "default" }, { new_run_cost_limit_usd: null }, "No limit"],
    ["saved with the default, of a preset with a limit", { cost_limit: "default", preset: "capped" }, {}, "$4, from the preset"],
    ["of a preset with a limit", { preset: "capped" }, {}, "$4, from the preset"],
    ["saved without a limit", { cost_limit: "none", preset: "capped" }, {}, "No limit"],
    ["that says nothing", {}, {}, "No limit"],
    ["of a prompt run", { kind: "prompt", cost_limit: "default" }, {}, "No limit"],
  ])("says what applies: %s", (_, over, settings, text) => {
    window.location.hash = "#/settings?section=templates";
    page({ templates: [template(over)], presets: [capped], ...settings });
    expect(label()).toBe(text);
  });
});
