// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_INSTRUCTIONS_LENGTH, type Machine, type Preset, type Project, type RunTemplate, type Settings } from "@brt/protocol";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { defaultKind, NewRunPage } from "./NewRun.tsx";
import { followUpHref, navigate, useRoute } from "../../route.ts";
import { resetProjectFocus } from "../shell/useProjectFocus.ts";
import { NO_PROJECT } from "../../projects/new-run.ts";

afterEach(cleanup);

// What a browser does on Enter in a text field (HTML implicit submission): the field's own key handlers run first;
// then the default button of the form is clicked, and nothing happens when that button is disabled.
// fireEvent.submit would skip that rule.
function pressEnter(field: HTMLElement) {
  if (!fireEvent.keyDown(field, { key: "Enter" })) return;
  const button = (field as HTMLInputElement).form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (button && !button.disabled) button.click();
}
// The page remembers the last kind of run; each test starts without a stored choice.
beforeEach(() => localStorage.clear());

describe("the optional fields of the form", () => {
  const toggle = () => screen.getByRole("button", { name: "Options" });
  const open = () => toggle().getAttribute("aria-expanded") === "true";
  const summary = () => screen.getByTestId("options-summary").textContent;

  it("are folded away by default and the fold names what differs from the defaults", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    expect(open()).toBe(false);
    expect(summary()).toBe("Any machine, the runner's model, priority 0.No cost limit.");
    fireEvent.click(toggle());
    expect(open()).toBe(true);
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Max cost in USD"), { target: { value: "5" } });
    fireEvent.click(toggle());
    expect(open()).toBe(false);
    expect(summary()).toBe("max $5 · priority 3");
  });

  it("warn when the cost limit is too small for a review", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    fireEvent.click(toggle());
    const hint = () => document.getElementById("cost-hint")?.textContent;
    fireEvent.change(screen.getByLabelText("Max cost in USD"), { target: { value: "0.5" } });
    expect(hint()).toContain("Under $1 a run may stop before its review.");
    fireEvent.change(screen.getByLabelText("Max cost in USD"), { target: { value: "1" } });
    expect(hint()).not.toContain("Under $1");
  });

  it("open when a template sets one of them", () => {
    const tpl: RunTemplate = { id: "t1", name: "costly", kind: "prompt", repo: "solar", labels: [], limits: { max_cost_usd: 2 }, priority: 0, prompt: "x" };
    renderWithFeed(<NewRunPage />, { machines: [machine()], settings: { repo_limits: {}, templates: [tpl] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });
    expect(open()).toBe(true);
  });

  it("open by themselves when one of them has a problem, and the closed fold still names it", () => {
    const off = machine({ id: "off", hostname: "off", online: false });
    renderWithFeed(<NewRunPage />, { machines: [machine(), off] });
    fireEvent.click(toggle());
    fireEvent.change(document.getElementById("new-run-machine") as HTMLSelectElement, { target: { value: "off" } });
    fireEvent.click(toggle());
    expect(open()).toBe(false);
    expect(summary()).toContain("off is offline. The run will wait until it connects.");
    fireEvent.change(screen.getByLabelText("Max cost in USD"), { target: { value: "-1" } });
    expect(open()).toBe(true);
    expect(summary()).toContain("Max cost: fix the value.");
  });
});

describe("the start button", () => {
  const start = () => screen.getByRole("button", { name: /^Start/ }) as HTMLButtonElement;

  it("says next to it why it is off, until the task is given", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    expect(start().disabled).toBe(true);
    expect(screen.getByRole("button", { name: /^Start/, description: "Write the issue number or key to start." })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "x y" } });
    expect(screen.getByTestId("start-blocked").textContent).toBe("Fix the fields marked in red to start.");
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    expect(start().disabled).toBe(false);
    expect(screen.queryByTestId("start-blocked")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(screen.getByTestId("start-blocked").textContent).toBe("Write a prompt to start.");
  });
});

describe("the kind of run the page opens on", () => {
  const kind = () => screen.getByRole("radio", { checked: true }).textContent;

  it("opens on Prompt when no machine can take a ticket run, and says why on the Ticket tab", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ capabilities: [] })] });
    expect(kind()).toBe("Prompt");
    expect(screen.getByRole("radio", { name: "Ticket", description: /No machine takes ticket runs yet/ })).toBeTruthy();
  });

  it("opens on Ticket when a machine can take ticket runs", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    expect(kind()).toBe("Ticket");
    expect(screen.getByRole("radio", { name: "Ticket", description: "" })).toBeTruthy();
  });

  it("opens on the kind the person used last", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    expect(kind()).toBe("Prompt");
  });

  it("does not open on a stored Ticket that no machine can take", () => {
    expect(defaultKind("ticket", false)).toBe("prompt");
    expect(defaultKind("ticket", true)).toBe("ticket");
    expect(defaultKind("prompt", true)).toBe("prompt");
    expect(defaultKind(null, false)).toBe("prompt");
    expect(defaultKind("junk", true)).toBe("ticket");
  });
});

describe("the placement line of the new run form", () => {
  const a = machine({ id: "a", hostname: "a", capacity: 1 });
  const ahead = run({ id: "q1", state: "queued", machine_id: null, session_id: null, priority: 0 });

  it("says the run waits behind a queued run of the same priority", () => {
    renderWithFeed(<NewRunPage />, { machines: [a], runs: [ahead] });
    expect(screen.getByTestId("placement").textContent).toContain("It will wait: A queued run ahead of this one will take the free slot");
  });

  it("starts on the machine when the priority is above the queued run", () => {
    renderWithFeed(<NewRunPage />, { machines: [a], runs: [ahead] });
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "10" } });
    expect(screen.getByTestId("placement").textContent).toContain("Will start on a");
  });
});

describe("a template whose repo no machine reports", () => {
  const a = machine({ id: "a", hostname: "a", repos: ["solar", "zeta"] });
  const tpl: RunTemplate = { id: "t1", name: "gone", kind: "prompt", repo: "lost-repo", labels: [], limits: {}, priority: 0, prompt: "do it" };
  const settings: Settings = { repo_limits: {}, templates: [tpl] };
  const start = () => screen.getByRole("button", { name: /^Start/ }) as HTMLButtonElement;

  it("keeps the repo in the field, marked, and blocks the start", () => {
    renderWithFeed(<NewRunPage />, { machines: [a], settings });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });
    const field = screen.getByLabelText("Repository") as HTMLSelectElement;
    expect(field.value).toBe("lost-repo");
    expect(field.selectedOptions[0]?.textContent).toBe("lost-repo (not reported by any machine)");
    expect(screen.getByTestId("repo-missing").textContent).toContain("lost-repo");
    expect(start().disabled).toBe(true);
  });

  const sent: unknown[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body)) as { repo: string };
      sent.push(body);
      return new Response(JSON.stringify({ ...run({ id: "new1" }), repo: body.repo }), { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const pick = () => fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });

  it("starts on the repo the user picks instead", async () => {
    renderWithFeed(<NewRunPage />, { machines: [a], settings });
    pick();
    fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "zeta" } });
    expect(screen.queryByTestId("repo-missing")).toBeNull();
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ repo: "zeta", prompt: "do it" });
  });

  it("starts on the template repo once a machine reports it", async () => {
    const { socket } = renderWithFeed(<NewRunPage />, { machines: [a], settings });
    pick();
    expect(start().disabled).toBe(true);
    act(() => socket.receive({ type: "machine", machine: { ...a, repos: ["solar", "zeta", "lost-repo"] } }));
    expect(screen.queryByTestId("repo-missing")).toBeNull();
    expect((screen.getByLabelText("Repository") as HTMLSelectElement).value).toBe("lost-repo");
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ repo: "lost-repo" });
  });

  it("does not start a run by Enter in a field or by a click", async () => {
    renderWithFeed(<NewRunPage />, { machines: [a], settings });
    pick();
    pressEnter(document.getElementById("new-run-model") as HTMLElement);
    start().click();
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(0);
    expect(document.activeElement?.id).toBe("new-run-repo");
  });
});

describe("a ticket run on a whole workspace", () => {
  const ws = machine({ id: "w", hostname: "w", repos: ["api", "web"], capabilities: ["ticket", "workspace"], workspace: "work" });
  const plain = machine({ id: "p", hostname: "p", repos: ["solar"] });
  const sent: Record<string, unknown>[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      sent.push(body);
      return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const start = () => screen.getByRole("button", { name: /^Start/ }) as HTMLButtonElement;
  const target = () => screen.getByLabelText("Repository") as HTMLSelectElement;
  const chooseWorkspace = () => fireEvent.change(target(), { target: { value: [...target().options].find((o) => o.textContent === "workspace work")?.value } });

  it("offers a workspace only for a ticket run and only when a machine has one", () => {
    localStorage.setItem("brt.newRun.repo", "api");
    renderWithFeed(<NewRunPage />, { machines: [plain] });
    expect([...target().options].map((o) => o.textContent)).toEqual(["solar"]);
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [plain, ws] });
    expect([...target().options].map((o) => o.textContent)).toEqual(["api", "solar", "web", "workspace work"]);
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect([...target().options].map((o) => o.textContent)).not.toContain("workspace work");
  });

  it("sends the workspace and the repo with the issue for an issue number, and places it on the machine with the workspace", async () => {
    renderWithFeed(<NewRunPage />, { machines: [plain, ws] });
    chooseWorkspace();
    expect(screen.getByTestId("workspace-note").textContent).toContain("every repo of the workspace (api, web)");
    expect(screen.getByTestId("placement").textContent).toContain("Will start on w");
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("Repo with the issue"), { target: { value: "web" } });
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "ticket", workspace: "work", repo: "web", ticket_number: 12 });
    expect(sent[0]).not.toHaveProperty("picked_repos");
  });

  it("lets the user pick the repos of the run, all by default, and sends only a real subset", async () => {
    localStorage.setItem("brt.newRun.repo", "api");
    const able = { ...ws, capabilities: [...ws.capabilities, "workspace_pick"] };
    const settings: Settings = { repo_limits: { web: 1 }, templates: [] };
    const wide = { ...able, capacity: 3, active_runs: ["r1"] };
    renderWithFeed(<NewRunPage />, { machines: [wide], settings, runs: [run({ id: "r1", machine_id: "w", state: "running", repo: "web" })] });
    chooseWorkspace();
    const box = (name: string) => screen.getByRole("checkbox", { name });
    expect([box("api").getAttribute("aria-checked"), box("web").getAttribute("aria-checked")]).toEqual(["true", "true"]);
    expect(screen.getByTestId("placement").textContent).toContain("The repo web of the workspace work is at its limit of 1 run");
    fireEvent.click(box("web"));
    expect(screen.getByTestId("workspace-note").textContent).toContain("only the picked repos (api)");
    // web is not picked, so its limit does not hold the run.
    expect(screen.getByTestId("placement").textContent).toContain("Will start on w");
    fireEvent.click(box("api"));
    expect(screen.getByTestId("picked-repos").textContent).toContain("Pick at least one repo.");
    expect(start().disabled).toBe(true);
    fireEvent.click(box("api"));
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "PROJ-3" } });
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "ticket", workspace: "work", ticket_key: "PROJ-3", picked_repos: ["api"] });
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [ws] });
    chooseWorkspace();
    fireEvent.click(screen.getByRole("checkbox", { name: "web" }));
    expect(screen.getByTestId("placement").textContent).toContain("It will wait: No enabled machine that can do workspace runs has the workspace work and the repo api and the picked repos api");
  });

  it("sends no repo for a ticket key, and waits when the machine is busy", async () => {
    const busy = { ...ws, capabilities: [...ws.capabilities, "ticket_key"], capacity: 1, active_runs: ["r1"] };
    renderWithFeed(<NewRunPage />, { machines: [busy], runs: [run({ id: "r1", machine_id: "w", state: "running", repo: "api" })] });
    chooseWorkspace();
    fireEvent.change(screen.getByRole("textbox", { name: "Ticket key" }), { target: { value: "proj-7" } });
    expect(screen.queryByLabelText("Repo with the issue")).toBeNull();
    expect(screen.getByTestId("placement").textContent).toContain("It will wait: All machines with the workspace work are busy (1 of 1 slot used)");
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "ticket", workspace: "work", ticket_key: "PROJ-7" });
    expect(sent[0]).not.toHaveProperty("repo");
  });

  it("says which repo of the workspace is at its limit", () => {
    const settings: Settings = { repo_limits: { web: 1 }, templates: [] };
    const wide = { ...ws, capacity: 3, active_runs: ["r1"] };
    renderWithFeed(<NewRunPage />, { machines: [wide], settings, runs: [run({ id: "r1", machine_id: "w", state: "running", repo: "web" })] });
    chooseWorkspace();
    expect(screen.getByTestId("placement").textContent).toContain("It will wait: The repo web of the workspace work is at its limit of 1 run");
  });

  it("offers no workspace of a machine whose runner cannot do workspace runs", () => {
    localStorage.setItem("brt.newRun.repo", "api");
    const old = machine({ id: "o", hostname: "o", repos: ["api", "web"], capabilities: ["ticket"], workspace: "work" });
    renderWithFeed(<NewRunPage />, { machines: [old] });
    expect([...target().options].map((o) => o.textContent)).toEqual(["api", "web"]);
    expect(screen.getByText("Repository")).toBeTruthy();
  });

  it("saves a template with the workspace and the repo with the issue", async () => {
    const puts: { templates: RunTemplate[] }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body)) as Settings;
      if (String(url).endsWith("/api/settings") && init.method === "PUT") puts.push(body);
      return new Response(JSON.stringify({ ...body, version: 1 }), { status: 200 });
    });
    renderWithFeed(<NewRunPage />, { machines: [ws], settings: { version: 0, repo_limits: {}, templates: [] } });
    chooseWorkspace();
    fireEvent.change(screen.getByLabelText("Repo with the issue"), { target: { value: "web" } });
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    fireEvent.change(screen.getByPlaceholderText("Name of the template"), { target: { value: "both sides" } });
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.templates).toEqual([expect.objectContaining({ name: "both sides", kind: "ticket", workspace: "work", repo: "web" })]);
  });

  it("offers only the REPOS of the workspace, says when the repo with the issue is not picked, and keeps the pick in a template", async () => {
    const puts: { templates: RunTemplate[] }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body)) as Settings;
      if (String(url).endsWith("/api/settings") && init.method === "PUT") puts.push(body);
      return new Response(JSON.stringify({ ...body, version: 1 }), { status: 200 });
    });
    const scratchy = { ...ws, repos: ["api", "scratch", "web"], workspace_repos: ["api", "web"] };
    renderWithFeed(<NewRunPage />, { machines: [scratchy], settings: { version: 0, repo_limits: {}, templates: [] } });
    chooseWorkspace();
    expect([...screen.getByTestId("picked-repos").querySelectorAll("label")].map((l) => l.textContent)).toEqual(["api", "web"]);
    expect(screen.queryByRole("checkbox", { name: "scratch" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("Repo with the issue"), { target: { value: "web" } });
    expect(screen.queryByTestId("issue-not-picked")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "web" }));
    expect(screen.getByTestId("issue-not-picked").textContent).toBe("web has the issue but is not picked: no change request will close #12.");
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    fireEvent.change(screen.getByPlaceholderText("Name of the template"), { target: { value: "api only" } });
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.templates).toEqual([expect.objectContaining({ workspace: "work", repo: "web", picked_repos: ["api"] })]);
    cleanup();
    const tpl = puts[0]?.templates[0] as RunTemplate;
    renderWithFeed(<NewRunPage />, { machines: [scratchy], settings: { repo_limits: {}, templates: [tpl] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: tpl.id } });
    expect([screen.getByRole("checkbox", { name: "api" }).getAttribute("aria-checked"), screen.getByRole("checkbox", { name: "web" }).getAttribute("aria-checked")]).toEqual(["true", "false"]);
  });

  it("keeps the workspace and the repo with the issue in a template", () => {
    const tpl: RunTemplate = { id: "t2", name: "ws", kind: "ticket", repo: "web", workspace: "work", labels: [], limits: {}, priority: 0 };
    renderWithFeed(<NewRunPage />, { machines: [ws], settings: { repo_limits: {}, templates: [tpl] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t2" } });
    expect(target().selectedOptions[0]?.textContent).toBe("workspace work");
    expect((screen.getByLabelText("Repo with the issue") as HTMLSelectElement).value).toBe("web");
  });
});

describe("the verify-only mode", () => {
  const a = machine({ id: "a", hostname: "a", repos: ["solar"], capabilities: ["ticket"] });
  const sent: Record<string, unknown>[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const start = () => screen.getByRole("button", { name: /^Start/ }) as HTMLButtonElement;

  it("sends the mode of a ticket run, and the gates on the base only when asked", async () => {
    renderWithFeed(<NewRunPage />, { machines: [a] });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    expect(screen.queryByLabelText(/Run the gates on the base/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Preset"), { target: { value: "verify" } });
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "ticket", mode: "verify" });
    expect(sent[0]).not.toHaveProperty("verify_gates");
    fireEvent.click(screen.getByLabelText(/Run the gates on the base/));
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ kind: "ticket", mode: "verify", verify_gates: true });
  });

  it("sends the mode of a prompt run, which waits for a runner that can start it read-only", async () => {
    renderWithFeed(<NewRunPage />, { machines: [a] });
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    fireEvent.click(screen.getByLabelText(/Verify only/));
    expect(screen.getByTestId("placement").textContent).toContain("verify-only prompt runs");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [{ ...a, capabilities: ["ticket", "read_only_prompt"] }] });
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    fireEvent.click(screen.getByLabelText(/Verify only/));
    fireEvent.change(screen.getByPlaceholderText("Describe the task for the agent…"), { target: { value: "Where is the CLI parsed?" } });
    expect(screen.getByTestId("placement").textContent).toContain("Will start on a");
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: "prompt", mode: "verify", prompt: "Where is the CLI parsed?" });
  });
});

describe("the gates of the chosen repo", () => {
  const preflight = (checks: NonNullable<Machine["preflight"]>["checks"]) => ({ finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 50, checks });
  const gates = (repo: string, status: "ok" | "warn" | "failed") => ({ id: "gates", repo, status, message: status === "warn" ? "no gates defined: runs will not be verified" : "x" });
  const notice = () => screen.queryByTestId("gates-notice")?.textContent ?? null;

  it("says before the start that the repo has submodules, also when its gates are fine", () => {
    const content = { id: "content", repo: "solar", status: "warn" as const, message: "this repo has a git submodule (proto), and BRT does not fetch submodules" };
    renderWithFeed(<NewRunPage />, { machines: [machine({ repos: ["solar"], preflight: preflight([gates("solar", "ok"), content]) })] });
    expect(screen.getByTestId("gates-line").textContent).toBe(`solar: ${content.message}.`);
  });

  it("warns before a ticket run when no machine with the repo defines gates, with the command to start them", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ repos: ["solar"], preflight: preflight([gates("solar", "warn")]) })] });
    expect(screen.getByTestId("gates-line").textContent).toBe("No gates defined for solar: runs will not be verified. On the worker, run this: it looks for the checks of the repo, tries them and asks what to keep:");
    expect(screen.getByTestId("gates-command").textContent).toBe("node packages/runner/src/main.ts gates-init solar");
    expect(screen.getByRole("button", { name: "Copy the gates-init command for solar" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(notice()).toBeNull();
  });

  it("names the machines without gates when others have them, and follows the pinned machine", () => {
    const machines = [
      machine({ id: "a", hostname: "a", repos: ["solar"], preflight: preflight([gates("solar", "ok")]) }),
      machine({ id: "b", hostname: "b", repos: ["solar"], preflight: preflight([gates("solar", "warn")]) }),
    ];
    renderWithFeed(<NewRunPage />, { machines });
    expect(notice()).toMatch(/^No gates defined for solar on b: runs will not be verified\./);
    fireEvent.change(screen.getByDisplayValue("Any machine"), { target: { value: "a" } });
    expect(notice()).toBeNull();
  });

  it("warns a verify-only run only when it runs the gates on the base", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ repos: ["solar"], preflight: preflight([gates("solar", "warn")]) })] });
    fireEvent.change(screen.getByLabelText("Preset"), { target: { value: "verify" } });
    expect(notice()).toBeNull();
    fireEvent.click(screen.getByLabelText(/Run the gates on the base/));
    expect(notice()).toMatch(/^No gates defined for solar: runs will not be verified\./);
  });

  it("names only the machines that can take the run, and every machine with the repo when none can", () => {
    const machines = [
      machine({ id: "a", hostname: "a", repos: ["solar"], preflight: preflight([gates("solar", "warn")]) }),
      machine({ id: "off", hostname: "off", online: false, repos: ["solar"], preflight: preflight([gates("solar", "warn")]) }),
      machine({ id: "noticket", hostname: "noticket", capabilities: [], repos: ["solar"], preflight: preflight([gates("solar", "warn")]) }),
      machine({ id: "b", hostname: "b", repos: ["solar"], preflight: preflight([gates("solar", "ok")]) }),
    ];
    renderWithFeed(<NewRunPage />, { machines });
    expect(notice()).toMatch(/^No gates defined for solar on a: runs/);
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: machines.map((m) => ({ ...m, online: false })) });
    expect(notice()).toMatch(/^No gates defined for solar on a, noticket, off: runs/);
  });

  it("says a refused gates.json stops the run, and says unknown, never no gates, for a runner that does not report it", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ repos: ["solar"], preflight: preflight([gates("solar", "failed")]) })] });
    expect(notice()).toBe("agent-docs/gates.json is refused for solar: a run stops in prepare. The Fleet page shows why.");
    expect(screen.getByTestId("gates-notice").querySelector("[data-gates]")?.getAttribute("data-gates")).toBe("problem");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [machine({ repos: ["solar"], preflight: preflight([{ id: "fetch", repo: "solar", status: "ok", message: "origin can be read" }]) })] });
    expect(notice()).toBe("Whether solar has gates is unknown: the runner did not report it.");
    expect(screen.getByTestId("gates-notice").querySelector("[data-gates]")?.getAttribute("data-gates")).toBe("unknown");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [machine({ repos: ["solar"] })] });
    expect(notice()).toBe("Whether solar has gates is unknown: the runner did not report it.");
  });
});

describe("the gates check next to the repo", () => {
  const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const ready = (id: string, doctor: Machine["doctor"], repos = ["solar"]) =>
    machine({
      id,
      hostname: id,
      repos,
      capabilities: ["ticket", "workspace"],
      workspace: "work",
      preflight: { finished_at: at, duration_ms: 1, checks: repos.map((repo) => ({ id: "gates", repo, status: "ok" as const, message: "x" })) },
      ...(doctor === undefined ? {} : { doctor }),
    });
  const lines = () => [...document.querySelectorAll("[data-doctor]")].map((el) => el.textContent);

  it("shows each state with its machine, and a failed check does not block the start", () => {
    const machines = [
      ready("a", { enabled: true, repos: [{ repo: "solar", state: "passed", finished_at: at }] }),
      ready("b", { enabled: true, repos: [{ repo: "solar", state: "failed", failing_gates: ["unit"], finished_at: at }] }),
      ready("c", { enabled: true, repos: [] }),
      ready("d", { enabled: false, repos: [] }),
      ready("e", { enabled: true, repos: [{ repo: "solar", state: "could_not_run", finished_at: at }] }),
      ready("older", undefined),
    ];
    renderWithFeed(<NewRunPage />, { machines });
    expect(lines().sort()).toEqual([
      "Gates check of solar on a: passed, 2 h ago.",
      "Gates check of solar on b: failed (unit), 2 h ago. The run can still start. The Fleet page shows more.",
      "Gates check of solar on c: not checked yet.",
      "Gates check of solar on d: the check is off on this machine.",
      "Gates check of solar on e: could not run, 2 h ago. The run can still start. The Fleet page shows more.",
    ]);
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(lines()).toEqual([]);
  });

  it("shows only the problems for the repos of a workspace", () => {
    const repos = ["api", "web"];
    renderWithFeed(<NewRunPage />, { machines: [ready("a", { enabled: true, repos: [{ repo: "web", state: "failed", failing_gates: ["unit"], finished_at: at }] }, repos)] });
    const target = document.getElementById("new-run-repo") as HTMLSelectElement;
    fireEvent.change(target, { target: { value: [...target.options].find((o) => o.textContent === "workspace work")?.value } });
    expect(lines()).toEqual(["Gates check of web on a: failed (unit), 2 h ago. The run can still start. The Fleet page shows more."]);
  });
});

describe("the gates of a workspace", () => {
  it("says in one line which repos have unknown gates, and keeps each missing gates warning on its own", () => {
    const preflight = { finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 50, checks: [{ id: "gates", repo: "web", status: "warn" as const, message: "no gates defined: runs will not be verified" }] };
    const ws = machine({ id: "w", hostname: "w", repos: ["api", "db", "web"], capabilities: ["ticket", "workspace"], workspace: "work", preflight });
    renderWithFeed(<NewRunPage />, { machines: [ws] });
    const target = document.getElementById("new-run-repo") as HTMLSelectElement;
    fireEvent.change(target, { target: { value: [...target.options].find((o) => o.textContent === "workspace work")?.value } });
    const lines = [...screen.getByTestId("gates-notice").querySelectorAll("[data-gates]")].map((l) => [l.getAttribute("data-gates"), l.querySelector("p")?.textContent]);
    expect(lines).toEqual([
      ["problem", "No gates defined for web: runs will not be verified. On the worker, run this: it looks for the checks of the repo, tries them and asks what to keep:"],
      ["unknown", "Whether 2 repos have gates is unknown: the runner did not report it (api, db)."],
    ]);
  });
});

describe("a fleet with no repository", () => {
  it("tells how to give an online machine its repos", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "w", hostname: "w", repos: [] })] });
    expect(screen.getByText("The machines that are online have no repository.")).toBeTruthy();
    expect(screen.getByTestId("online-no-repos").textContent).toContain("BRT_REPOS=alias=/path");
    expect(screen.getByRole("link", { name: "How to add repos" }).getAttribute("href")).toContain("docs/guides/add-a-worker.md");
  });

  it("points to the fleet when no machine is online", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "w", hostname: "w", repos: [], online: false })] });
    expect(screen.getByText("No machine has reported a repository yet.")).toBeTruthy();
    expect(screen.queryByTestId("online-no-repos")).toBeNull();
  });
});

describe("starting a run", () => {
  const sent: string[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (String(url) === "/api/runs") sent.push(String(init.body));
      if (String(url) === "/api/settings") return new Response(JSON.stringify({ ...JSON.parse(String(init.body)), version: 1 }), { status: 200 });
      return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const start = () => screen.getByRole("button", { name: /^(Start|Queue)/ }) as HTMLButtonElement;

  it("sends one request for a double click in the same moment", async () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    const button = start();
    fireEvent.click(button);
    fireEvent.click(button);
    pressEnter(screen.getByLabelText("Issue number or key"));
    await waitFor(() => expect(sent).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
  });

  it("says what it will start, and why it is off", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    expect(start().textContent).toBe("Start run");
    expect(start().disabled).toBe(true);
    expect(screen.getByTestId("start-blocked").textContent).toBe("Write the issue number or key to start.");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(start().textContent).toBe("Start run");
  });

  it("moves the focus to the first wrong field, with the error next to it, when Enter submits", async () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    pressEnter(document.getElementById("new-run-model") as HTMLElement);
    await waitFor(() => expect(document.activeElement?.id).toBe("new-run-issue"));
    expect(document.getElementById("issue-hint")?.textContent).toBe("Write the issue number or key.");
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    pressEnter(screen.getByLabelText("Issue number or key"));
    await waitFor(() => expect(document.activeElement?.id).toBe("new-run-priority"));
    expect(screen.getByRole("button", { name: "Options" }).getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("priority-hint")?.textContent).toBe("Write a whole number from -100 to 100.");
    expect(sent).toHaveLength(0);
  });

  it("sends one template save for a double submit of its dialog", async () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()], settings: { version: 0, repo_limits: {}, templates: [] } });
    const puts: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      puts.push(url);
      return new Response(JSON.stringify({ ...JSON.parse(String(init.body)), version: 1 }), { status: 200 });
    });
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    fireEvent.change(screen.getByPlaceholderText("Name of the template"), { target: { value: "twice" } });
    const save = screen.getByRole("button", { name: "Save template" });
    fireEvent.click(save);
    fireEvent.click(save);
    await screen.findByText(/Saved as the template “twice”/);
    expect(puts).toEqual(["/api/settings"]);
  });

  it("says in text why a template cannot be saved yet", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    expect((screen.getByRole("button", { name: "Save as template" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Save as template", description: "The settings are not loaded yet." })).toBeTruthy();
  });
});

describe("the warnings about the machines that may take the run", () => {
  const warnings = () => screen.queryByTestId("safety-warnings")?.textContent ?? null;

  it("names a machine that is not confined, and one that does not report its sandbox, as not confined", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "a", hostname: "a", sandbox: { gates: false, sessions: false, dedicated_user: false } })] });
    expect(warnings()).toBe("Not confined on a: nothing confines the code the run executes there.");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "b", hostname: "b", sandbox: undefined })] });
    expect(warnings()).toBe("Sandbox not reported by b: treated as not confined.");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "c", hostname: "c", sandbox: { gates: true, sessions: true, dedicated_user: true } })] });
    expect(warnings()).toBeNull();
  });

  it("counts only the failed checks that apply to this repo and run, and leaves disabled machines out", () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    const sandbox = { gates: true, sessions: true, dedicated_user: true };
    const pf = (checks: { id: string; status: "failed" | "ok"; repo?: string }[]) => ({ finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 50, checks: checks.map((c) => ({ ...c, message: "x" })) });
    const other = machine({ id: "a", hostname: "a", repos: ["solar", "zeta"], sandbox, preflight: pf([{ id: "fetch", status: "failed", repo: "zeta" }, { id: "git_identity", status: "failed" }]) });
    renderWithFeed(<NewRunPage />, { machines: [other] });
    expect(warnings()).toBe("Preflight failed on a: Git identity. The Fleet page shows why.");
    fireEvent.change(document.getElementById("new-run-repo") as HTMLSelectElement, { target: { value: "zeta" } });
    expect(warnings()).toBe("Preflight failed on a: Fetch zeta, Git identity. The Fleet page shows why.");
    fireEvent.change(screen.getByLabelText("Preset"), { target: { value: "verify" } });
    expect(warnings()).toBe("Preflight failed on a: Fetch zeta. The Fleet page shows why.");
    cleanup();
    const odd = machine({ id: "b", hostname: "b", sandbox, preflight: pf([{ id: "something_new", status: "failed" }]) });
    const off = machine({ id: "c", hostname: "c", enabled: false, sandbox: undefined, preflight: pf([{ id: "claude_code", status: "failed" }]) });
    renderWithFeed(<NewRunPage />, { machines: [odd, off] });
    expect(warnings()).toBe("Preflight failed on b: something_new. The Fleet page shows why.");
  });

  it("gives the start line the attention look and the reason when the machine does not confine the run or failed its preflight", () => {
    const placement = () => screen.getByTestId("placement");
    const concerns = () => screen.queryByTestId("placement-concerns")?.textContent ?? null;
    const preflight = { finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 50, checks: [{ id: "claude", status: "failed" as const, message: "claude not found" }] };
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "a", hostname: "a", sandbox: undefined })] });
    expect(placement().textContent).toContain("Will start on a");
    expect(placement().dataset.look).toBe("unsafe");
    expect(placement().querySelector("[data-slot=mark]")?.getAttribute("data-kind")).toBe("need");
    expect(concerns()).toBe("Not a safe start here: sandbox not reported. The warnings below say why.");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "a", hostname: "a", sandbox: { gates: false, sessions: false, dedicated_user: false }, preflight })] });
    expect(concerns()).toBe("Not a safe start here: not confined, preflight failed. The warnings below say why.");
    expect(screen.getByTestId("safety-warnings").textContent).toContain("Preflight failed on a: claude.");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "a", hostname: "a", sandbox: { gates: true, sessions: true, dedicated_user: true } })] });
    expect(placement().textContent).toContain("Will start on a");
    expect(placement().dataset.look).toBe("start");
    expect(concerns()).toBeNull();
  });

  it("does not warn a prompt run about a tracker login that only a ticket run needs", () => {
    const preflight = { finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 50, checks: [{ id: "tracker", status: "failed" as const, message: "gh has no working login" }] };
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "a", hostname: "a", sandbox: { gates: true, sessions: true, dedicated_user: true }, preflight })] });
    expect(warnings()).toBe("Preflight failed on a: Tracker. The Fleet page shows why.");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(screen.queryByTestId("safety-warnings")).toBeNull();
    expect(screen.queryByTestId("placement-concerns")).toBeNull();
    expect(screen.getByTestId("placement").dataset.look).toBe("start");
  });

  it("names a machine whose preflight failed, and shows the warnings for a prompt run too", () => {
    const preflight = { finished_at: "2026-12-13T10:00:00.000Z", duration_ms: 50, checks: [{ id: "claude", status: "failed" as const, message: "claude not found" }] };
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "a", hostname: "a", sandbox: { gates: true, sessions: true, dedicated_user: true }, preflight })] });
    expect(warnings()).toBe("Preflight failed on a: claude. The Fleet page shows why.");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(warnings()).toBe("Preflight failed on a: claude. The Fleet page shows why.");
  });
});

describe("every reason main refused a start", () => {
  const sent: string[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (String(url) === "/api/runs") sent.push(String(init.body));
      return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const start = () => screen.getByRole("button", { name: /^(Start|Queue)/ }) as HTMLButtonElement;
  const set = (id: string, value: string) => fireEvent.change(document.getElementById(id) as HTMLElement, { target: { value } });
  const ws = machine({ id: "w", hostname: "w", repos: ["api", "web"], capabilities: ["ticket", "workspace", "workspace_pick"], workspace: "work" });
  const lost: RunTemplate = { id: "t1", name: "gone", kind: "prompt", repo: "lost-repo", labels: [], limits: {}, priority: 0, prompt: "do it" };

  const cases: [string, () => ReturnType<typeof renderWithFeed>, string | null][] = [
    ["no repository", () => renderWithFeed(<NewRunPage />, { machines: [machine({ repos: [] })] }), null],
    [
      "a repo no machine reports",
      () => {
        const r = renderWithFeed(<NewRunPage />, { machines: [machine()], settings: { repo_limits: {}, templates: [lost] } });
        fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });
        return r;
      },
      "new-run-repo",
    ],
    [
      "no repo of the workspace picked",
      () => {
        const r = renderWithFeed(<NewRunPage />, { machines: [ws] });
        const target = document.getElementById("new-run-repo") as HTMLSelectElement;
        fireEvent.change(target, { target: { value: [...target.options].find((o) => o.textContent === "workspace work")?.value } });
        set("new-run-issue", "12");
        fireEvent.click(screen.getByRole("checkbox", { name: "api" }));
        fireEvent.click(screen.getByRole("checkbox", { name: "web" }));
        return r;
      },
      "picked-repos-first",
    ],
    ["an empty issue", () => renderWithFeed(<NewRunPage />, { machines: [machine()] }), "new-run-issue"],
    [
      "an issue that is not a whole number",
      () => {
        const r = renderWithFeed(<NewRunPage />, { machines: [machine()] });
        set("new-run-issue", "1.5");
        return r;
      },
      "new-run-issue",
    ],
    [
      "instructions that are too long",
      () => {
        const r = renderWithFeed(<NewRunPage />, { machines: [machine()] });
        set("new-run-issue", "12");
        set("new-run-instructions", "x".repeat(MAX_INSTRUCTIONS_LENGTH + 1));
        return r;
      },
      "new-run-instructions",
    ],
    [
      "an empty prompt",
      () => {
        const r = renderWithFeed(<NewRunPage />, { machines: [machine()] });
        fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
        return r;
      },
      "new-run-prompt",
    ],
    [
      "a max cost that is not a number",
      () => {
        const r = renderWithFeed(<NewRunPage />, { machines: [machine()] });
        set("new-run-issue", "12");
        set("new-run-max-cost", "abc");
        return r;
      },
      "new-run-max-cost",
    ],
    [
      "a priority out of range",
      () => {
        const r = renderWithFeed(<NewRunPage />, { machines: [machine()] });
        set("new-run-issue", "12");
        set("new-run-priority", "101");
        return r;
      },
      "new-run-priority",
    ],
    [
      "a pinned machine that became disabled",
      () => {
        const m = machine({ id: "a", hostname: "a" });
        const r = renderWithFeed(<NewRunPage />, { machines: [m] });
        set("new-run-issue", "12");
        set("new-run-machine", "a");
        act(() => r.socket.receive({ type: "machine", machine: { ...m, enabled: false } }));
        expect(screen.getByTestId("placement").textContent).toContain("The server will refuse it");
        return r;
      },
      null,
    ],
  ];

  it.each(cases)("refuses %s by Enter in a field and by a click, with no request", async (_name, setup, wrong) => {
    localStorage.setItem("brt.newRun.repo", "solar");
    setup();
    expect(start().disabled).toBe(true);
    expect(screen.getByTestId("start-blocked").textContent).not.toBe("");
    pressEnter(document.getElementById("new-run-model") as HTMLElement);
    start().click();
    fireEvent.click(start());
    await new Promise((r) => setTimeout(r, 30));
    expect(sent).toHaveLength(0);
    if (wrong !== null) expect(document.activeElement?.id).toBe(wrong);
  });
});

describe("the preset of the run", () => {
  const m = machine({ id: "m", hostname: "m", repos: ["solar", "web"], capabilities: ["ticket"] });
  const own: Preset = { id: "own-a1b2", name: "Own", review: true, fix_rounds: 1, review_rounds: 1, max_cost_usd: 8, model: "haiku", review_instructions: "x" };
  const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [], default_preset: "quick" };
  const settings: Settings = { version: 0, repo_limits: {}, templates: [], projects: [alpha], presets: [own] };
  const tpl: RunTemplate = { id: "t1", name: "plain", kind: "ticket", repo: "solar", labels: [], limits: {}, priority: 0 };
  const sent: Record<string, unknown>[] = [];
  beforeEach(() => {
    sent.length = 0;
    resetProjectFocus();
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      if (init.body !== undefined) sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const select = () => screen.getByLabelText("Preset") as HTMLSelectElement;
  const pick = (value: string) => fireEvent.change(select(), { target: { value } });
  const first = () => select().options[0]?.textContent;
  const hint = () => document.getElementById("preset-hint")?.textContent;
  const repo = (value: string) => fireEvent.change(screen.getByLabelText("Repository"), { target: { value } });
  const template = (id: string) => fireEvent.change(screen.getByLabelText("Template"), { target: { value: id } });
  const button = () => screen.getByRole("button", { name: /^Start/ }) as HTMLButtonElement;
  const start = async () => {
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    sent.length = 0;
    fireEvent.click(button());
    await waitFor(() => expect(sent.some((b) => b.kind === "ticket")).toBe(true));
    return sent.find((b) => b.kind === "ticket");
  };

  it("follows the default of the project until the person chooses", async () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    expect(first()).toBe("Default of Alpha: Quick");
    expect(hint()).toBe("No review: a person must approve. For failed gates at most 3 fix rounds.");
    repo("web");
    expect(first()).toBe("Default: Full");
    pick("own-a1b2");
    repo("solar");
    expect(select().value).toBe("own-a1b2");
    expect(hint()).toContain("With cost limit $8, model haiku, instructions for the reviewer. It gives the reviewer instructions: a person must approve.");
    expect(screen.getByTestId("run-facts").textContent).toContain("$8, from the preset");
    // The server fills in the values of the preset.
    const body = await start();
    expect(body).toMatchObject({ preset: "own-a1b2", limits: {} });
    expect(body).not.toHaveProperty("model");
  });

  it("sends the default of the project, and nothing for Full, also when the person picks it against the default", async () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    expect(await start()).toMatchObject({ preset: "quick" });
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    pick("full");
    expect(await start()).not.toHaveProperty("preset");
  });

  it("a default that names no preset now is Full, and the form says so", () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    renderWithFeed(<NewRunPage />, { machines: [m], settings: { ...settings, projects: [{ ...alpha, default_preset: "gone" }] } });
    expect(first()).toBe("Default: Full");
    expect(screen.getByTestId("preset-field").textContent).toContain("cannot be found, so “Full” is used");
  });

  it("a template without a preset works as before, one with a preset sets it, and one with a deleted preset waits", () => {
    const templates = [tpl, { ...tpl, id: "t2", preset: own.id }, { ...tpl, id: "t3", preset: "gone" }];
    renderWithFeed(<NewRunPage />, { machines: [m], settings: { ...settings, templates } });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    template("t2");
    expect(select().value).toBe(own.id);
    template("t1");
    expect(select().value).toBe("");
    template("t3");
    expect(hint()).toContain("was deleted");
    expect(button().disabled).toBe(true);
    pick("");
    expect(button().disabled).toBe(false);
    // Read-only by the person's own choice stays when a template has no preset.
    pick("verify");
    template("t1");
    expect(select().value).toBe("verify");
  });

  it("saves only a preset that the person chose with a template", async () => {
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    const saveAs = async (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(dialog.querySelector("input") as HTMLInputElement, { target: { value: name } });
      sent.length = 0;
      fireEvent.click([...dialog.querySelectorAll("button")].find((b) => /^Save/.test(b.textContent ?? "")) as HTMLButtonElement);
      await waitFor(() => expect(sent).toHaveLength(1));
      return (sent[0]?.templates as RunTemplate[]).at(-1);
    };
    expect(await saveAs("one")).not.toHaveProperty("preset");
    cleanup();
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    pick(own.id);
    expect(await saveAs("two")).toMatchObject({ preset: own.id });
  });

  it("read-only is kept when the kind changes, and a prompt run has no preset", () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    pick("verify");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(screen.queryByLabelText("Preset")).toBeNull();
    const box = screen.getByLabelText(/Verify only/);
    expect(box.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("radio", { name: "Ticket" }));
    expect(select().value).toBe("");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    fireEvent.click(screen.getByLabelText(/Verify only/));
    fireEvent.click(screen.getByRole("radio", { name: "Ticket" }));
    expect(select().value).toBe("verify");
  });
});

describe("the project of the run", () => {
  const m = machine({ id: "m", hostname: "m", repos: ["photobook", "solar", "web"] });
  const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: [] };
  const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "violet", repos: ["solar"], workspaces: [] };
  const settings: Settings = { version: 0, repo_limits: {}, templates: [], projects: [alpha, beta] };
  const sent: Record<string, unknown>[] = [];
  beforeEach(() => {
    sent.length = 0;
    resetProjectFocus();
    window.location.hash = "#/new";
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      sent.push(body);
      if (String(url).endsWith("/api/settings")) return new Response(JSON.stringify({ ...settings, ...body, version: 1 }), { status: 200 });
      return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const target = () => screen.getByLabelText("Repository") as HTMLSelectElement;
  const project = () => screen.queryByLabelText("Project") as HTMLSelectElement | null;
  const start = () => screen.getByRole("button", { name: /^Start/ }) as HTMLButtonElement;
  const startPrompt = async () => {
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "list the TODOs" } });
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    return sent[0];
  };

  it("shows nothing of projects without any project", async () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    renderWithFeed(<NewRunPage />, { machines: [m], settings: { ...settings, projects: [] } });
    expect(project()).toBeNull();
    expect(screen.queryByTestId("run-project")).toBeNull();
    expect(await startPrompt()).not.toHaveProperty("project");
  });

  it("a follow-up run is for the project of its run first, whatever the focus", async () => {
    const link = followUpHref({ repo: "solar", ticket: { number: 12 }, project: beta.id });
    expect(link).toBe("#/new?ticket=12&ticket_repo=solar&ticket_project=beta-x1y2");
    for (const focus of ["", `&project=${alpha.id}`]) {
      window.location.hash = `${link}${focus}`;
      renderWithFeed(<NewRunPage />, { machines: [m], settings });
      expect(project()?.value).toBe(beta.id);
      fireEvent.change(project() as HTMLSelectElement, { target: { value: alpha.id } });
      expect(project()?.value).toBe(alpha.id);
      cleanup();
      resetProjectFocus();
    }
  });

  it("a follow-up run of a deleted project, or for a repo its project does not hold, falls back to the default", () => {
    for (const [repo, id] of [["solar", "gone-1"], ["web", beta.id]] as const) {
      window.location.hash = followUpHref({ repo, ticket: { number: 12 }, project: id });
      renderWithFeed(<NewRunPage />, { machines: [m], settings });
      expect(target().value).toBe(repo);
      expect(screen.getByTestId("run-project").textContent).toContain("Alpha");
      cleanup();
    }
  });

  it("does not ask for a repo in one project and names it in the summary", async () => {
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    fireEvent.change(target(), { target: { value: "web" } });
    expect(project()).toBeNull();
    expect(screen.getByTestId("run-project").textContent).toBe("Alpha");
    expect(await startPrompt()).not.toHaveProperty("project");
  });

  it("asks for a repo in several projects, with the first in Settings order, and sends the choice", async () => {
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    fireEvent.change(target(), { target: { value: "solar" } });
    expect([...(project()?.options ?? [])].map((o) => o.textContent)).toEqual(["Alpha", "Beta"]);
    expect(project()?.value).toBe(alpha.id);
    fireEvent.change(project() as HTMLSelectElement, { target: { value: beta.id } });
    expect(screen.getByTestId("run-project").textContent).toBe("Beta");
    expect(await startPrompt()).toMatchObject({ repo: "solar", project: beta.id });
  });

  it("preselects the focused project and offers its repos first", () => {
    window.location.hash = `#/new?project=${beta.id}`;
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    expect(target().value).toBe("solar");
    expect([...target().querySelectorAll("optgroup")].map((g) => g.label)).toEqual(["In Beta", "Other repositories"]);
    expect(project()?.value).toBe(beta.id);
  });

  it("keeps the person's choice when the repo changes, says when it does not hold the new repo, and blocks the start", async () => {
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    fireEvent.change(target(), { target: { value: "solar" } });
    fireEvent.change(project() as HTMLSelectElement, { target: { value: beta.id } });
    fireEvent.change(target(), { target: { value: "web" } });
    expect(project()?.value).toBe(beta.id);
    expect(project()?.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/does not hold/, { selector: "#project-hint" }).textContent).toContain("Beta does not hold web");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "x" } });
    expect(start().disabled).toBe(true);
    expect(screen.getByTestId("start-blocked").textContent).toBe("Pick the project of this run.");
    fireEvent.change(project() as HTMLSelectElement, { target: { value: alpha.id } });
    expect(project()).not.toBeNull();
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ repo: "web", project: alpha.id });
  });

  it("treats a chosen No project as no choice when the next target is in a project", async () => {
    renderWithFeed(<NewRunPage />, { machines: [m], settings });
    fireEvent.change(target(), { target: { value: "solar" } });
    fireEvent.change(project() as HTMLSelectElement, { target: { value: beta.id } });
    fireEvent.change(target(), { target: { value: "photobook" } });
    expect([...(project()?.options ?? [])].map((o) => o.textContent)).toContain("No project (Other)");
    fireEvent.change(project() as HTMLSelectElement, { target: { value: NO_PROJECT } });
    expect(screen.getByTestId("run-project").textContent).toBe("Other (in no project)");
    fireEvent.change(target(), { target: { value: "web" } });
    expect(screen.queryByText(/deleted/)).toBeNull();
    expect(project()).toBeNull();
    expect(screen.getByTestId("run-project").textContent).toBe("Alpha");
    expect(await startPrompt()).not.toHaveProperty("project");
  });

  it("puts a workspace run whose picked repo is in a project in Other unless the person picks that project", async () => {
    const ws = machine({ id: "w", hostname: "w", repos: ["HelpDesk", "web"], workspace_repos: ["HelpDesk", "web"], capabilities: ["ticket", "workspace", "workspace_pick"], workspace: "work" });
    const tpl: RunTemplate = { id: "t2", name: "work", kind: "ticket", repo: "HelpDesk", workspace: "work", picked_repos: ["web"], labels: [], limits: {}, priority: 0 };
    renderWithFeed(<NewRunPage />, { machines: [ws], settings: { ...settings, templates: [tpl] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t2" } });
    expect([...(project()?.options ?? [])].map((o) => o.textContent)).toEqual(["Alpha", "No project (Other)"]);
    expect(project()?.value).toBe(NO_PROJECT);
    expect(screen.getByTestId("run-project").textContent).toBe("Other (in no project)");
    fireEvent.change(project() as HTMLSelectElement, { target: { value: alpha.id } });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "1" } });
    fireEvent.click(start());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ workspace: "work", picked_repos: ["web"], project: alpha.id });
  });

  it("takes the project of a template and saves the choice into a new template", async () => {
    const tpl: RunTemplate = { id: "t1", name: "on solar", kind: "prompt", repo: "solar", prompt: "p", project: beta.id, labels: [], limits: {}, priority: 0 };
    renderWithFeed(<NewRunPage />, { machines: [m], settings: { ...settings, templates: [tpl] } });
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "t1" } });
    expect(project()?.value).toBe(beta.id);
    fireEvent.click(screen.getByRole("button", { name: /Save as template/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "again" } });
    fireEvent.click(screen.getByRole("button", { name: /Save template/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect((sent[0]?.templates as RunTemplate[]).find((t) => t.name === "again")).toMatchObject({ repo: "solar", project: beta.id });
  });
});

describe("leaving the page with typed text", () => {
  beforeEach(() => window.history.replaceState(null, "", "#/new"));

  const asks = () => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const tpl: RunTemplate = { id: "t1", name: "nightly", kind: "prompt", repo: "solar", labels: ["gpu"], limits: { max_cost_usd: 2 }, priority: 3, prompt: "check the build" };
  const page = () => renderWithFeed(<NewRunPage />, { machines: [machine()], settings: { repo_limits: {}, templates: [tpl] } });

  it("asks before a navigation, and stays or drops the text as told", async () => {
    page();
    expect(asks()).toBe(false);
    type("Issue number or key", "12");
    expect(asks()).toBe(true);
    act(() => navigate("#/board"));
    fireEvent.click(await screen.findByRole("button", { name: "Stay on New run" }));
    expect(window.location.hash).toBe("#/new");
    expect((screen.getByLabelText("Issue number or key") as HTMLInputElement).value).toBe("12");
    act(() => navigate("#/board"));
    fireEvent.click(await screen.findByRole("button", { name: "Drop the text" }));
    await waitFor(() => expect(window.location.hash).toBe("#/board"));
  });

  it.each([
    ["Instructions", "keep the API"],
    ["Model (optional)", "haiku"],
    ["Max cost in USD", "5"],
    ["Priority", "2"],
    ["Machine labels (optional)", "gpu"],
  ])("counts text in %s", (label, value) => {
    page();
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    type(label, value);
    expect(asks()).toBe(true);
    // The default limit stands in the cost field.
    type(label, label === "Priority" ? "0" : label === "Max cost in USD" ? "10" : "");
    expect(asks()).toBe(false);
  });

  it("counts a prompt, and a label once it is added", () => {
    page();
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    type("Prompt", "fix the flaky test");
    expect(asks()).toBe(true);
    type("Prompt", "");
    expect(asks()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    type("Machine labels (optional)", "linux");
    fireEvent.blur(screen.getByLabelText("Machine labels (optional)"));
    expect(screen.getByRole("button", { name: "Remove label linux" })).toBeTruthy();
    expect(asks()).toBe(true);
  });

  it("does not ask for what a template filled in, only for a change to it", () => {
    page();
    type("Template", "t1");
    expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe("check the build");
    expect(asks()).toBe(false);
    type("Prompt", "check the build twice");
    expect(asks()).toBe(true);
  });

  it.each([
    ["a prompt", false],
    ["a prompt and an issue number", true],
  ])("after Save as template, with %s typed, asks only for what the template does not hold", async (_name, issueTyped) => {
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => new Response(String(init.body ?? "{}"), { status: 200 }));
    page();
    // A number is not held by any template.
    if (issueTyped) type("Issue number or key", "12");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    type("Prompt", " fix the flaky test ");
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    type("Model (optional)", "haiku");
    type("Priority", "2");
    expect(asks()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save as template" }));
    type("Name", "flaky");
    fireEvent.click(screen.getByRole("button", { name: "Save template" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save template" })).toBeNull());
    expect(asks()).toBe(issueTyped);
    vi.unstubAllGlobals();
  });

  it("moves the focus to the page when the run starts while the question is open", async () => {
    let answer: (r: Response) => void = () => undefined;
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (answer = resolve)));
    function App() {
      const route = useRoute();
      return (
        <>
          <button type="button" data-testid="project-switcher">
            Project
          </button>
          <main id="page" tabIndex={-1}>
            {route.page === "new" && <NewRunPage />}
          </main>
        </>
      );
    }
    renderWithFeed(<App />, { machines: [machine()] });
    type("Issue number or key", "12");
    fireEvent.click(screen.getByRole("button", { name: /^Start/ }));
    // What asked is gone before the question closes, as a field of the unmounted form is.
    screen.getByLabelText("Issue number or key").focus();
    act(() => navigate("#/board"));
    await screen.findByRole("alertdialog");
    await act(async () => answer(new Response(JSON.stringify(run({ id: "run-9" })), { status: 201 })));
    await waitFor(() => expect(window.location.hash).toBe("#/runs/run-9"));
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("page")));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("opens the started run without asking", async () => {
    const started = run({ id: "run-9" });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(started), { status: 201 }));
    page();
    type("Issue number or key", "12");
    fireEvent.click(screen.getByRole("button", { name: /^Start/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/runs/run-9"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe("a follow-up run", () => {
  afterEach(() => {
    window.location.hash = "";
  });

  it("fills in the repo and the ticket of the link, and leaves the remembered kind and the leave question alone", () => {
    localStorage.setItem("brt.newrun.kind", "prompt");
    window.location.hash = followUpHref({ repo: "web", ticket: { number: 12, key: "SOL-12" } });
    const machines = [machine({ repos: ["solar", "web"] })];
    renderWithFeed(<NewRunPage />, { machines });
    expect((screen.getByLabelText("Issue number or key") as HTMLInputElement).value).toBe("SOL-12");
    expect((document.getElementById("new-run-repo") as HTMLSelectElement).value).toBe("web");
    expect(localStorage.getItem("brt.newrun.kind")).toBe("prompt");
    act(() => navigate("#/board"));
    expect(window.location.hash).toBe("#/board");
  });
});

describe("the repository of a new form", () => {
  const two = machine({ id: "a", repos: ["atlas", "solar"] });
  const target = () => screen.getByLabelText("Repository") as HTMLSelectElement;

  it("is not the first by name: the person picks it, and no warning stands before", () => {
    renderWithFeed(<NewRunPage />, { machines: [two] });
    expect(target().value).toBe("");
    expect(screen.queryByTestId("safety-warnings")).toBeNull();
    expect(screen.queryByTestId("placement")).toBeNull();
    expect(screen.getByTestId("start-blocked").textContent).toBe("Choose a repository.");
  });

  it("has the focus while it is empty, else the issue has it, and never takes it from a field in use", () => {
    // The link that opened the page has the focus.
    const link = document.body.appendChild(document.createElement("button"));
    link.focus();
    renderWithFeed(<NewRunPage />, { machines: [two] });
    expect(document.activeElement).toBe(target());
    link.remove();
    cleanup();
    localStorage.setItem("brt.newRun.repo", "solar");
    renderWithFeed(<NewRunPage />, { machines: [two] });
    expect(document.activeElement).toBe(screen.getByLabelText("Issue number or key"));
    cleanup();
    localStorage.clear();
    const { socket } = renderWithFeed(<NewRunPage />, { machines: [] });
    act(() => socket.receive({ type: "machine", machine: two }));
    expect(document.activeElement).toBe(target());
    cleanup();
    const later = renderWithFeed(<NewRunPage />, { machines: [] });
    fireEvent.click(screen.getByRole("radio", { name: /Prompt/ }));
    const other = screen.getByRole("radio", { name: /Prompt/ });
    other.focus();
    act(() => later.socket.receive({ type: "machine", machine: two }));
    expect(document.activeElement).toBe(other);
  });

  it("is the one of the last run, while a machine still has it", () => {
    localStorage.setItem("brt.newRun.repo", "solar");
    renderWithFeed(<NewRunPage />, { machines: [two] });
    expect(target().value).toBe("solar");
    cleanup();
    localStorage.setItem("brt.newRun.repo", "gone");
    renderWithFeed(<NewRunPage />, { machines: [two] });
    expect(target().value).toBe("");
  });

  it("is the only one, when there is one", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "a", repos: ["solar"] })] });
    expect(target().value).toBe("solar");
  });
});

describe("approve a plan first", () => {
  const box = () => screen.queryByRole("checkbox", { name: /Approve a plan first/ });
  const planner = () => machine({ capabilities: ["ticket", "plan_step"] });

  it("is off, and once on the summary says that the run waits two times", () => {
    renderWithFeed(<NewRunPage />, { machines: [planner()] });
    expect(box()?.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText("You approve it first")).toBeNull();
    fireEvent.click(box() as HTMLElement);
    expect(screen.getByText("You approve it first")).toBeTruthy();
    expect(screen.getByTestId("auto-delivery-line").textContent).toBe("The run waits for you two times: for the plan, and for the change. It is not delivered automatically.");
    expect(screen.queryByTestId("plan-older-worker")).toBeNull();
  });

  it("says that no worker of the repo can run it yet", () => {
    renderWithFeed(<NewRunPage />, { machines: [machine()] });
    expect(screen.getByTestId("plan-older-worker").textContent).toContain("Update the worker");
  });

  it("is not offered to a prompt run", () => {
    renderWithFeed(<NewRunPage />, { machines: [planner()] });
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(box()).toBeNull();
  });
});

describe("a template and the plan box", () => {
  const tpl = (over: Partial<RunTemplate>): RunTemplate => ({ id: "t1", name: "plain", kind: "ticket", repo: "solar", labels: [], limits: {}, priority: 0, ...over });
  const planned: Preset = { id: "careful", name: "Careful", review: true, fix_rounds: 3, review_rounds: 1, plan: true };
  const box = () => screen.getByRole("checkbox", { name: /Approve a plan first/ });
  const show = (templates: RunTemplate[]) => renderWithFeed(<NewRunPage />, { machines: [machine({ capabilities: ["ticket", "plan_step"] })], settings: { repo_limits: {}, templates, presets: [planned] } });
  const take = (id: string) => fireEvent.change(screen.getByLabelText("Template"), { target: { value: id } });
  const ticked = () => box().getAttribute("aria-checked");

  it("fills the box with what the template says, and leaves it to the preset when it says nothing", () => {
    show([tpl({ id: "silent", preset: "careful" }), tpl({ id: "off", preset: "careful", plan: false }), tpl({ id: "on", plan: true }), tpl({ id: "plain" })]);
    for (const [id, expected] of [["silent", "true"], ["off", "false"], ["on", "true"], ["plain", "false"]] as const) {
      take(id);
      expect([id, ticked()]).toEqual([id, expected]);
    }
  });

  it("lets the person have the last word over the preset, and sends false for it", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (url === "/api/runs") sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(run({ id: "new" })), { status: 201 });
    });
    show([]);
    fireEvent.change(screen.getByLabelText("Preset"), { target: { value: "careful" } });
    expect(ticked()).toBe("true");
    expect(screen.getByText(/The preset ticked this box/)).toBeTruthy();
    fireEvent.click(box());
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ preset: "careful", plan: false });
    vi.unstubAllGlobals();
  });
});

describe("the fact about the ticket at the plan box", () => {
  const show = async (result: object) => {
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(url === "/api/tickets/lookup" ? result : {}), { status: 200 }));
    renderWithFeed(<NewRunPage />, { machines: [machine({ capabilities: ["ticket", "plan_step"] })] });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    await screen.findByTestId("ticket-lookup-machine");
  };
  afterEach(() => vi.unstubAllGlobals());

  it("says the length and the list, and ticks nothing", async () => {
    await show({ status: "found", title: "Discounts", machine_id: "atlas", body_chars: 55, body_list: false });
    expect(screen.getByTestId("plan-ticket-fact").textContent).toBe("This ticket has 55 characters and no list.");
    expect(screen.getByRole("checkbox", { name: /Approve a plan first/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("leaves out a fact that the worker is not sure of", async () => {
    await show({ status: "found", title: "Discounts", machine_id: "atlas", body_chars: 55 });
    expect(screen.getByTestId("plan-ticket-fact").textContent).toBe("This ticket has 55 characters.");
  });

  it("says nothing with a worker that does not report it", async () => {
    await show({ status: "found", title: "Discounts", machine_id: "atlas" });
    expect(screen.queryByTestId("plan-ticket-fact")).toBeNull();
  });
});
