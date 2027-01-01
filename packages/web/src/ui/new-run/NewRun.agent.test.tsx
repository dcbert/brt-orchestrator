// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { RunTemplate, TYPED_TASK, type Machine, type MachineAgent, type Preset, type Settings } from "@brt/protocol";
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

const claude: MachineAgent = { name: "claude", version: "2.4.0", ready: true };
const grok: MachineAgent = { name: "grok", version: "1.0.122", ready: true };
const noLogin: MachineAgent = { name: "grok", ready: false, problem: "not logged in" };
const box = (over: Partial<Machine> = {}) => machine({ repos: ["solar"], capabilities: ["ticket", "read_only_prompt", TYPED_TASK], ...over });
const ready = box({ agents: [claude, grok] });
const modelled: Preset = { id: "modelled", name: "Modelled", review: true, fix_rounds: 1, review_rounds: 0, model: "opus", review_model: "haiku" };
const page = (machines: Machine[], over: Partial<Settings> = {}) => renderWithFeed(<NewRunPage />, { machines, settings: { repo_limits: {}, templates: [], presets: [modelled], ...over } });

const agent = () => document.getElementById("new-run-agent") as HTMLSelectElement | null;
const choose = (value: string) => fireEvent.change(agent() as HTMLSelectElement, { target: { value } });
const option = (name: string) => [...(agent()?.options ?? [])].find((o) => o.value === name);
const hint = () => screen.getByTestId("agent-field").textContent;
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const tab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });
const typeTask = () => {
  tab("Type the task");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Add a greeting" } });
};
const options = () => fireEvent.click(screen.getByRole("button", { name: "Options" }));
const startButton = () => screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement;
const start = async () => {
  fireEvent.click(startButton());
  await waitFor(() => expect(posts).toHaveLength(1));
  return posts[0] as Record<string, unknown>;
};

describe("the agent in the New run form", () => {
  it.each<[string, Machine[]]>([
    ["of older machines", [box()]],
    ["with Claude only", [box({ agents: [claude] })]],
    ["with an agent that this page does not know", [box({ agents: [claude, { name: "next", ready: true }] })]],
  ])("has no field on a fleet %s, and sends none", async (_, machines) => {
    page(machines);
    expect(agent()).toBeNull();
    typeTask();
    expect(await start()).not.toHaveProperty("agent");
  });

  it("offers another agent for a typed task only, and says why not for an issue", () => {
    page([ready]);
    expect(agent()?.selectedOptions[0]?.textContent).toBe("Default (Claude)");
    expect(option("grok")?.disabled).toBe(true);
    expect(hint()).toContain("Grok Build can only do typed tasks for now.");
    fireEvent.click(screen.getByRole("button", { name: "Type the task" }));
    expect(option("grok")?.disabled).toBe(false);
    expect(hint()).not.toContain("can only do");
  });

  it("names only the agents that a machine has, and shows the button for a typed task once", () => {
    page([ready]);
    expect(option("opencode")).toBeUndefined();
    cleanup();
    page([box({ agents: [claude, grok, { name: "opencode", version: "2.7.0", ready: true }] })]);
    expect(hint()).toContain("opencode can only do typed tasks for now.");
    fireEvent.click(screen.getByRole("button", { name: "Type the task" }));
    expect(option("opencode")?.disabled).toBe(false);
  });

  it("sends the agent that the person chose", async () => {
    page([ready]);
    typeTask();
    choose("grok");
    expect(screen.getByTestId("run-agent").textContent).toBe("Grok Build");
    expect(hint()).toContain("Grok Build is experimental.");
    options();
    expect(document.getElementById("cost-hint")?.textContent).toContain("its last model call can go above it");
    expect((await start()).agent).toBe("grok");
  });

  it("follows the default of the settings, and says when a run cannot", async () => {
    page([ready], { default_agent: "grok" });
    expect(agent()?.selectedOptions[0]?.textContent).toBe("Default (Claude)");
    expect(hint()).toContain("This run uses Claude: Grok Build can only do typed tasks for now.");
    typeTask();
    expect(agent()?.selectedOptions[0]?.textContent).toBe("Default (Grok Build)");
    expect(hint()).not.toContain("This run uses Claude");
    // The server can have another default by now.
    expect((await start()).agent).toBe("grok");
  });

  it("sends Claude with its model, also without the field", async () => {
    page([box()]);
    typeTask();
    options();
    fireEvent.change(field("new-run-model"), { target: { value: "opus" } });
    expect(agent()).toBeNull();
    expect(await start()).toMatchObject({ model: "opus", agent: "claude" });
  });

  it("holds the start when the chosen agent cannot do the run any more", () => {
    page([ready]);
    typeTask();
    choose("grok");
    tab("Issue number");
    fireEvent.change(field("new-run-issue"), { target: { value: "12" } });
    expect(agent()?.getAttribute("aria-invalid")).toBe("true");
    expect(startButton().disabled).toBe(true);
    choose("");
    expect(startButton().disabled).toBe(false);
  });

  it("says what is wrong when no machine has the agent ready", () => {
    page([box({ agents: [claude, noLogin] })]);
    typeTask();
    expect(option("grok")?.disabled).toBe(true);
    expect(hint()).toContain("Grok Build is not ready on any machine. atlas: not logged in.");
  });

  it("guesses a machine that has the agent", () => {
    page([box({ id: "a", hostname: "a" }), box({ id: "b", hostname: "b", agents: [claude, grok] })]);
    typeTask();
    expect(screen.getByTestId("placement").textContent).toContain("Will start on a");
    choose("grok");
    expect(screen.getByTestId("placement").textContent).toContain("Will start on b");
    options();
    fireEvent.change(field("new-run-machine"), { target: { value: "a" } });
    expect(screen.getByTestId("placement").textContent).toContain("A cannot use Grok Build: it has no Grok Build");
  });

  it("neither shows nor sends a model for Claude to another agent", async () => {
    page([ready]);
    typeTask();
    options();
    fireEvent.change(document.getElementById("new-run-preset") as HTMLSelectElement, { target: { value: "modelled" } });
    expect(field("new-run-model").placeholder).toBe("opus (preset)");
    fireEvent.change(field("new-run-model"), { target: { value: "sonnet" } });
    choose("grok");
    expect(field("new-run-model").value).toBe("");
    expect(field("new-run-model").placeholder).toBe("default of Grok Build");
    expect(screen.getByTestId("run-facts").textContent).not.toContain("opus");
    expect(screen.getByTestId("preset-field").textContent).not.toContain("opus");
    choose("claude");
    expect(field("new-run-model").value).toBe("sonnet");
    choose("grok");
    const body = await start();
    expect(body).toMatchObject({ agent: "grok", preset: "modelled" });
    expect(body).not.toHaveProperty("model");
  });
});

describe("the agent of a template", () => {
  const template = (over: object): RunTemplate => RunTemplate.parse({ id: "t1", name: "saved", kind: "ticket", repo: "solar", ...over });
  const apply = () => fireEvent.change(field("new-run-template"), { target: { value: "t1" } });
  const saveTemplate = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    fireEvent.change(field("template-name"), { target: { value: "mine" } });
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(saves).toHaveLength(1));
    return saves[0]?.templates.at(-1);
  };

  it("fills the form with a typed task, its agent and its model", () => {
    page([ready], { templates: [template({ agent: "grok", model: "grok-4.7" })] });
    apply();
    expect(agent()?.value).toBe("grok");
    expect(field("new-run-model").value).toBe("grok-4.7");
    expect(screen.getByRole("tab", { name: "Type the task" }).getAttribute("aria-selected")).toBe("true");
  });

  it("does not give a model saved for Claude to the default agent", () => {
    page([ready], { default_agent: "grok", templates: [template({ model: "opus" })] });
    apply();
    tab("Type the task");
    expect(field("new-run-model").value).toBe("");
  });

  it("is saved when the person chose it, and not for the default", async () => {
    page([ready]);
    typeTask();
    choose("grok");
    expect((await saveTemplate())?.agent).toBe("grok");
  });

  it("is not saved for the default", async () => {
    page([ready], { default_agent: "grok" });
    typeTask();
    expect(await saveTemplate()).not.toHaveProperty("agent");
  });
});
