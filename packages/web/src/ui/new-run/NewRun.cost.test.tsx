// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { RunTemplate, type Preset, type Settings } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { NewRunPage } from "./NewRun.tsx";

const posts: Record<string, unknown>[] = [];
const saves: Settings[] = [];
beforeEach(() => {
  posts.length = 0;
  saves.length = 0;
  localStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (String(url) === "/api/runs") posts.push(JSON.parse(String(init.body)));
    if (String(url) === "/api/settings") {
      saves.push(JSON.parse(String(init.body)));
      return new Response(String(init.body), { status: 200 });
    }
    return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const box = machine({ id: "a", repos: ["solar"], capabilities: ["ticket", "read_only_prompt", "workspace"], workspace: "work" });
const capped: Preset = { id: "capped", name: "Capped", review: true, fix_rounds: 1, review_rounds: 0, max_cost_usd: 4 };
const template = (over: Partial<RunTemplate>): RunTemplate => RunTemplate.parse({ id: "t1", name: "saved", kind: "ticket", repo: "solar", ...over });
const page = (over: Partial<Settings> = {}) => renderWithFeed(<NewRunPage />, { machines: [box], settings: { repo_limits: {}, templates: [], presets: [capped], ...over } });

const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const set = (id: string, value: string) => fireEvent.change(field(id), { target: { value } });
const options = () => fireEvent.click(screen.getByRole("button", { name: "Options" }));
const cost = () => field("new-run-max-cost").value;
const facts = () => screen.getByTestId("run-facts").textContent;
const start = async () => {
  set("new-run-issue", "12");
  fireEvent.click(screen.getByRole("button", { name: /^(Start|Queue)/ }));
  await waitFor(() => expect(posts).toHaveLength(1));
  return posts[0] as { limits: object; no_cost_limit?: true };
};

describe("the default cost limit in the New run form", () => {
  it("stands in the field and goes with the request", async () => {
    page();
    options();
    expect(cost()).toBe("10");
    expect(facts()).toContain("$10, the default");
    expect(screen.getByTestId("options-summary").textContent).toContain("Cost limit $10.");
    const body = await start();
    expect(body.limits).toEqual({ max_cost_usd: 10 });
    expect(body.no_cost_limit).toBeUndefined();
  });

  it("holds the start until the settings are there", () => {
    renderWithFeed(<NewRunPage />, { machines: [box], ready: false });
    set("new-run-issue", "12");
    expect(facts()).toContain("Not known yet");
    expect(screen.getByText("Waiting for the settings of the server.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^(Start|Queue)/ }));
    expect(posts).toHaveLength(0);
  });

  it("is the value set in Settings", () => {
    page({ new_run_cost_limit_usd: 25 });
    expect(facts()).toContain("$25, the default");
  });

  it("is absent when a person switched it off", async () => {
    page({ new_run_cost_limit_usd: null });
    options();
    expect(cost()).toBe("");
    const body = await start();
    expect(body.limits).toEqual({});
    expect(body.no_cost_limit).toBeUndefined();
  });

  it("can be removed for one run, and set again", async () => {
    page();
    options();
    fireEvent.click(screen.getByRole("button", { name: "Remove limit" }));
    expect(cost()).toBe("");
    expect(facts()).toContain("No cost limit");
    fireEvent.click(screen.getByRole("button", { name: "Use $10" }));
    expect(cost()).toBe("10");
    fireEvent.click(screen.getByRole("button", { name: "Remove limit" }));
    const body = await start();
    expect(body.limits).toEqual({});
    expect(body.no_cost_limit).toBe(true);
  });

  it("gives way to the limit of the preset, which can be removed too", async () => {
    page();
    options();
    set("new-run-preset", "capped");
    expect(cost()).toBe("4");
    fireEvent.click(screen.getByRole("button", { name: "Remove limit" }));
    const body = await start();
    expect(body.limits).toEqual({});
    expect(body.no_cost_limit).toBe(true);
  });

  it("leaves the limit of the preset to the server", async () => {
    page();
    set("new-run-preset", "capped");
    const body = await start();
    expect(body.limits).toEqual({});
    expect(body.no_cost_limit).toBeUndefined();
  });

  it.each([
    ["a prompt run", () => fireEvent.click(screen.getByRole("radio", { name: "Prompt" }))],
    ["a run on a whole workspace", () => fireEvent.change(field("new-run-repo"), { target: { value: [...(field("new-run-repo") as unknown as HTMLSelectElement).options].find((o) => o.textContent === "workspace work")?.value } })],
  ])("is not filled in for %s, and the form says so", (kind, pick) => {
    page();
    pick();
    options();
    expect(cost()).toBe("");
    expect(facts()).toContain("No default: this run cannot raise a limit.");
    expect(document.getElementById("cost-hint")?.textContent).toContain(`No default limit: ${kind} could not raise it`);
  });

  it("is not filled in by a template that was saved without a limit, until the person asks", async () => {
    page({ templates: [template({})] });
    set("new-run-template", "t1");
    options();
    expect(cost()).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Use $10" }));
    expect(cost()).toBe("10");
  });

  it("is filled in by a template that was saved with the default", () => {
    page({ templates: [template({ cost_limit: "default" })], new_run_cost_limit_usd: 7 });
    set("new-run-template", "t1");
    options();
    expect(cost()).toBe("7");
  });

  const saveTemplate = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    set("template-name", "nightly");
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(saves).toHaveLength(1));
    return saves[0]?.templates[0] as RunTemplate;
  };
  const remove = () => fireEvent.click(screen.getByRole("button", { name: "Remove limit" }));
  const prompt = () => fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));

  it.each([
    ["untouched", () => {}, {}, {}, "default"],
    ["removed", remove, {}, {}, "none"],
    ["typed", () => set("new-run-max-cost", "3"), {}, { max_cost_usd: 3 }, undefined],
    ["with the default switched off", () => {}, { new_run_cost_limit_usd: null }, {}, undefined],
    ["of a prompt run", prompt, {}, {}, undefined],
    ["with the limit of a preset", () => set("new-run-preset", "capped"), {}, {}, undefined],
  ])("is saved in a template as the form held it: %s", async (_, change, over, limits, stored) => {
    page(over);
    options();
    change();
    const saved = await saveTemplate();
    expect(saved.limits).toEqual(limits);
    expect(saved.cost_limit).toBe(stored);
  });

  it("stays removed in a template of a preset that has a limit", async () => {
    page();
    options();
    set("new-run-preset", "capped");
    remove();
    const saved = await saveTemplate();
    cleanup();
    page({ templates: [saved] });
    set("new-run-template", saved.id);
    options();
    expect(cost()).toBe("");
    const body = await start();
    expect(body.limits).toEqual({});
    expect(body.no_cost_limit).toBe(true);
  });
});
