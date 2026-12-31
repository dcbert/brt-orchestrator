// @vitest-environment jsdom
import { applySettingsUpdate, maskSettings, type AutoDeliverySettings, type Project, type Settings, type SettingsUpdate } from "@brt/protocol";
import { cleanup, configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { AuthContext } from "../shared/useAuth.ts";
import { SettingsPage } from "./Settings.tsx";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let stored: Settings;
let refuse: ((call: Call) => { status: number; body: unknown } | undefined) | undefined;

const at = "2026-12-20T10:00:00.000Z";
const by = { login: "3f9a0c21", name: "Ann" };
const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: [] };
const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "violet", repos: ["web"], workspaces: [] };
const solar = { enabled: true, max_changed_lines: 400, max_files: 15, protected_paths: [], merge_method: "merge" as const, changed_at: at, changed_by: by, binding: { project: { forge: "github" as const, host: "github.com", path: "a/solar" }, machines: [{ id: "m1", enrolled_at: at }] } };
const on = (repos: string[]) => ({ enabled: true, changed_at: at, changed_by: by, binding: { repos, workspaces: [] } });
const machines = [machine({ id: "m1", repos: ["solar", "web"] })];

function show(projects: Project[], delivery: AutoDeliverySettings["projects"] = {}) {
  stored = { repo_limits: {}, templates: [], version: 3, projects, auto_delivery: { repos: { solar }, workspaces: {}, projects: delivery } };
  return renderWithFeed(
    <AuthContext.Provider value={{ required: true, logout: async () => undefined }}>
      <SettingsPage />
    </AuthContext.Provider>,
    { machines, settings: stored },
  );
}

const answer = (call: Call): { status: number; body: unknown } => {
  const refused = refuse?.(call);
  if (refused !== undefined) return refused;
  const project = stored.projects?.find((p) => call.url.includes(p.id));
  const next = (projects: Project[]) => {
    stored = { ...stored, projects, version: (stored.version ?? 0) + 1 };
    return { status: 200, body: maskSettings(stored) };
  };
  if (call.url.startsWith("/api/projects/") && project !== undefined) {
    if (call.method === "DELETE") return next((stored.projects ?? []).filter((p) => p !== project));
    const { repo } = call.body as { repo: string };
    return next((stored.projects ?? []).map((p) => (p === project ? { ...p, repos: p.repos.filter((r) => r !== repo) } : p)));
  }
  if (call.url.endsWith("/binding") && project !== undefined) return { status: 200, body: { scope: "project", id: project.id, name: project.name, bind: { repos: project.repos, workspaces: project.workspaces } } };
  if (call.url.endsWith("/enabled") && project !== undefined) {
    const auto = { ...stored.auto_delivery, projects: { [project.id]: on(project.repos) } } as AutoDeliverySettings;
    stored = { ...stored, auto_delivery: auto };
    return { status: 200, body: { auto_delivery: auto, builtin_protected_paths: [], login_required: true } };
  }
  if (call.url === "/api/settings" && call.method === "PUT") {
    stored = applySettingsUpdate(stored, call.body as SettingsUpdate);
    return { status: 200, body: maskSettings(stored) };
  }
  return { status: 200, body: { entries: [], next_before: null } };
};

// The page shows one section at a time; these tests read every section.
configure({ defaultHidden: true });

beforeEach(() => {
  calls = [];
  refuse = undefined;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const { status, body } = answer(call);
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const writes = () => calls.filter((c) => c.method !== "GET");
const saveButton = () => screen.getByRole("button", { name: "Save settings" }) as HTMLButtonElement;
const apply = () => fireEvent.click(screen.getByRole("button", { name: "Apply" }));
async function edit(name: string) {
  fireEvent.click(screen.getByRole("button", { name: `Edit the project ${name}` }));
  return within(await screen.findByRole("dialog"));
}
async function remove(name: string) {
  const trigger = screen.getByRole("button", { name: `Actions for ${name}` });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Delete" }));
}
async function confirm(testId: string, typed: string, extra?: string) {
  const dialog = within(await screen.findByTestId(testId, {}, { timeout: 5_000 }));
  if (extra !== undefined) expect(await dialog.findByText(extra)).toBeTruthy();
  const button = dialog.getByTestId("deliberate-confirm") as HTMLButtonElement;
  fireEvent.change(dialog.getByTestId("person-name"), { target: { value: "Ada" } });
  expect(button.disabled).toBe(true);
  fireEvent.change(dialog.getByTestId("confirm-name"), { target: { value: typed } });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  return dialog;
}

describe("a project that does not let its members through", () => {
  it("says so while the person picks the member, before anything is saved, and on the project's line", async () => {
    show([beta]);
    expect(screen.queryByTestId("project-holds")).toBeNull();
    const dialog = await edit("Beta");
    expect(dialog.queryByTestId("project-holds-warning")).toBeNull();
    fireEvent.click(dialog.getByRole("checkbox", { name: "solar" }));
    expect(dialog.getByTestId("project-holds-warning").textContent).toBe("Automatic delivery is on for solar. Runs started for the project Beta, or for no project, wait for a person until the project's own switch is on too.");
    apply();
    expect(screen.getByTestId("project-holds").textContent).toBe("Automatic delivery is on for solar, but its runs started for this project, or for no project, wait for a person.");
    expect(writes()).toEqual([]);
    fireEvent.click(saveButton());
    await screen.findByText("Saved.");
  });

  it("is named in the row of the repo, and switched on with the members shown", async () => {
    show([alpha]);
    expect((await screen.findByTestId("row-held")).textContent).toContain("The project Alpha does not allow it");
    fireEvent.click(screen.getByRole("switch", { name: "Automatic delivery for project Alpha" }));
    await confirm("switch-on-dialog", "Alpha", "Members that will count");
    await waitFor(() => expect(screen.queryByTestId("row-held")).toBeNull());
    expect(writes()).toEqual([{ url: `/api/auto-delivery/projects/${alpha.id}/enabled`, method: "PUT", body: { enabled: true, confirm: "Alpha", name: "Ada", if_changed_at: null, bind: { repos: ["solar", "web"], workspaces: [] } } }]);
  });

  it("names the other project of the repo that is on: a run started for it does not wait", async () => {
    const tools: Project = { id: "tools-0000", name: "Tools", colour: "teal", repos: ["solar"], workspaces: [] };
    show([alpha, tools], { [tools.id]: on(["solar"]) });
    const other = "Runs of solar started for the project Tools follow that project, which is on.";
    expect((await screen.findByTestId("row-held")).textContent).toBe("The project Alpha does not allow it: runs started for it, or for no project, wait for a person. Runs started for the project Tools follow that project, which is on. See Projects below.");
    expect(within(screen.getByTestId(`auto-row-project:${alpha.id}`)).getByTestId("row-state").textContent).toBe(`Runs of its members started for this project, or for no project, wait for a person. ${other}`);
    expect(screen.getAllByTestId("project-holds").map((n) => n.textContent)).toEqual([`Automatic delivery is on for solar, but its runs started for this project, or for no project, wait for a person. ${other}`]);
    const dialog = await edit("Alpha");
    expect(dialog.getByTestId("project-holds-warning").textContent).toBe(`Automatic delivery is on for solar. Runs started for the project Alpha, or for no project, wait for a person until the project's own switch is on too. ${other}`);
  });

  it("asks again for a member that joined later", async () => {
    show([alpha], { [alpha.id]: on(["web"]) });
    expect((await screen.findByTestId("row-unbound")).textContent).toContain("Not confirmed: solar");
    fireEvent.click(screen.getByRole("button", { name: "Confirm members…" }));
    await confirm("switch-on-dialog", "Alpha");
    await waitFor(() => expect(screen.queryByTestId("row-unbound")).toBeNull());
  });
});

describe("a change of a project that can make delivery less strict", () => {
  it("does not save with the form: the removal needs its own confirmation, and other changes stay", async () => {
    show([alpha, beta]);
    fireEvent.change(await screen.findByLabelText("Limit for web"), { target: { value: "2" } });
    const dialog = await edit("Alpha");
    fireEvent.click(dialog.getByRole("checkbox", { name: "solar" }));
    expect(dialog.getByTestId("project-leaving-warning").textContent).toContain("Automatic delivery is on for solar");
    apply();
    expect(saveButton().disabled).toBe(true);
    const list = within(screen.getByTestId("guarded-changes"));
    fireEvent.click(list.getByRole("button", { name: "Confirm…" }));
    await confirm("guarded-change-dialog", "solar");
    await waitFor(() => expect(screen.queryByTestId("guarded-changes")).toBeNull());
    expect(writes()).toEqual([{ url: `/api/projects/${alpha.id}/members/remove`, method: "POST", body: { repo: "solar", confirm: "solar", name: "Ada", version: 3 } }]);
    expect(screen.getByTestId("changes").textContent).toBe("Changed: limit of web. Save sends all settings at once.");
    fireEvent.click(saveButton());
    await screen.findByText("Saved.");
    expect(calls.findLast((c) => c.url === "/api/settings")?.body).toMatchObject({ version: 4, repo_limits: { web: 2 }, projects: [{ id: alpha.id, repos: ["web"] }, { id: beta.id }] });
  });

  it("can be taken back, which leaves nothing to save", async () => {
    show([alpha]);
    fireEvent.click((await edit("Alpha")).getByRole("checkbox", { name: "solar" }));
    apply();
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.queryByTestId("guarded-changes")).toBeNull();
    expect(screen.queryByTestId("save-bar")).toBeNull();
  });

  it("asks for the name of a project before it is deleted, and only then", async () => {
    show([alpha, beta]);
    await remove("Alpha");
    await confirm("guarded-change-dialog", "Alpha");
    await waitFor(() => expect(screen.getAllByTestId("project-row")).toHaveLength(1));
    expect(writes()).toEqual([{ url: `/api/projects/${alpha.id}`, method: "DELETE", body: { confirm: "Alpha", name: "Ada", version: 3 } }]);
    expect(screen.queryByTestId("save-bar")).toBeNull();
    await remove("Beta");
    expect(await screen.findByRole("button", { name: "Delete project" })).toBeTruthy();
  });

  it("shows the server's words when a repo was switched on in between, without calling the form outdated", async () => {
    show([beta]);
    const error = "Removing web from the project Beta can make delivery less strict, because automatic delivery is on for web. Remove it in Settings, Projects, with a confirmation.";
    refuse = (call) => (call.method === "PUT" ? { status: 409, body: { error, code: "project_guard" } } : undefined);
    fireEvent.click((await edit("Beta")).getByRole("checkbox", { name: "web" }));
    apply();
    fireEvent.click(saveButton());
    expect((await within(screen.getByTestId("save-bar")).findByRole("alert")).textContent).toContain(error);
    expect(screen.queryByRole("button", { name: "Reload settings" })).toBeNull();
  });

  it("keeps the dialog open with the reason when the settings changed in between", async () => {
    show([alpha]);
    refuse = (call) => (call.method === "DELETE" ? { status: 409, body: { error: "another save changed the settings first" } } : undefined);
    await remove("Alpha");
    const dialog = await confirm("guarded-change-dialog", "Alpha");
    expect((await dialog.findByRole("alert")).textContent).toContain("Reload the settings, then make the change again.");
    expect(screen.getAllByTestId("project-row")).toHaveLength(1);
  });
});
