// @vitest-environment jsdom
import { BUILTIN_PROTECTED_PATHS, type AutoDeliveryRepo, type AutoDeliverySettings, type BindingCandidate, type Run, type Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { AuthContext } from "../shared/useAuth.ts";
import AutoDeliverySection from "./Section.tsx";


type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let reply: (call: Call) => { status: number; body?: unknown };
let hold: Promise<void> | null = null;

const at = "2026-12-20T10:00:00.000Z";
const project = { forge: "github" as const, host: "github.com", path: "acmeco/solar" };
const hostile = "<img src=x onerror=alert(1)> Bob";
const solar = (over: Partial<AutoDeliveryRepo> = {}): AutoDeliveryRepo => ({
  enabled: true,
  max_changed_lines: 400,
  max_files: 15,
  protected_paths: ["pyproject.toml", "docs/<b>x</b>.md"],
  merge_method: "squash",
  changed_at: at,
  changed_by: { login: "3f9a0c21", name: hostile },
  binding: { project, machines: [{ id: "m1", enrolled_at: at }] },
  ...over,
});
const candidate = (over: Partial<BindingCandidate> = {}): BindingCandidate => ({
  scope: "repo",
  name: "web",
  machines: [
    { id: "m1", hostname: "atlas", enrolled_at: at, bindable: true, project: { ...project, path: "acmeco/web" } },
    { id: "m2", hostname: "<b>orion</b>", enrolled_at: at, bindable: false, reason: "origin_pushes_elsewhere" },
    { id: "m3", hostname: "kestrel", enrolled_at: at, bindable: false, reason: "shared_token" },
  ],
  bind: { project: { ...project, path: "acmeco/web" }, machines: [{ id: "m1", enrolled_at: at }] },
  ...over,
});
const state = (auto: AutoDeliverySettings) => ({ auto_delivery: auto, builtin_protected_paths: [...BUILTIN_PROTECTED_PATHS], login_required: true });

const machines = [machine({ id: "m1", hostname: "atlas", repos: ["solar", "web"] }), machine({ id: "m2", hostname: "<b>orion</b>", repos: ["solar", "web"] })];

function show(auto: AutoDeliverySettings, loginRequired = true) {
  const settings: Settings = { repo_limits: {}, templates: [], auto_delivery: auto };
  return renderWithFeed(
    <AuthContext.Provider value={{ required: loginRequired, logout: async () => undefined }}>
      <AutoDeliverySection />
    </AuthContext.Provider>,
    { machines, settings },
  );
}

beforeEach(() => {
  calls = [];
  hold = null;
  reply = (call) => (call.url.endsWith("/binding") ? { status: 200, body: candidate() } : call.url.startsWith("/api/auto-delivery/log") ? { status: 200, body: { entries: [], next_before: null } } : { status: 200, body: state({ repos: {}, workspaces: {} }) });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const { status, body } = reply(call);
    if (hold) await hold;
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const text = (el: Element) => (el.textContent ?? "").replace(/[\u2068\u2069]/g, "");
// A read of the protection is a POST that changes no setting.
const writes = () => calls.filter((c) => c.method !== "GET" && !c.url.endsWith("/protection"));
const row = (key: string) => screen.getByTestId(`auto-row-${key}`);

async function openSwitchOn(name: string) {
  fireEvent.click(screen.getByRole("switch", { name: `Automatic delivery for repo ${name}` }));
  const dialog = await screen.findByTestId("switch-on-dialog");
  await within(dialog).findByTestId("binding-shown");
  return dialog;
}

describe("the automatic delivery section", () => {
  it("says shadow mode first, and shows each state in words", () => {
    const unbound = solar();
    delete unbound.binding;
    show({ repos: { solar: solar(), web: unbound }, workspaces: {} });
    expect(screen.getByTestId("shadow-note").textContent).toContain("Shadow mode: the server records what it would decide. Every run still waits for you.");
    expect(text(within(row("repo:solar")).getByTestId("row-state"))).toMatch(/^On since .*, by shared login 3f9a0c21, typed “<img src=x onerror=alert\(1\)> Bob”, not checked$/);
    expect(text(within(row("repo:solar")).getByTestId("row-binding"))).toBe("Bound to github.com/acmeco/solar on atlas (m1).");
    expect(within(row("repo:web")).getByTestId("row-state").textContent).toContain("not bound to a forge project and machines: counts as off");
    expect(within(row("repo:web")).getByRole("button", { name: "Bind…" })).toBeTruthy();
    expect(within(row("repo:solar")).getByTestId("row-protection").textContent).toContain("Not known whether the default branch is protected with a required check: the runner of this machine has not answered yet.");
    expect(within(row("repo:web")).queryByTestId("row-protection")).toBeNull();
    // Hostile text from a person or a runner is text, never markup.
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("b")).toBeNull();
  });

  it("puts rows that are on first, counts them, and keeps a row that is off on one line", () => {
    show({ repos: { web: solar() }, workspaces: {} });
    expect(screen.getByTestId("auto-count").textContent).toBe("1 on · 1 off");
    const rows = within(screen.getByRole("list", { name: "Automatic delivery per repo and workspace" })).getAllByRole("listitem").filter((li) => li.dataset.testid?.startsWith("auto-row-"));
    expect(rows.map((r) => r.dataset.testid)).toEqual(["auto-row-repo:web", "auto-row-repo:solar"]);
    const off = row("repo:solar");
    expect(off.dataset.state).toBe("off");
    expect(within(off).queryByTestId("row-state")).toBeNull();
    expect(within(off).queryByText("Changed lines at most")).toBeNull();
    fireEvent.click(within(off).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    expect(within(off).getByLabelText("Changed lines at most")).toBeTruthy();
  });

  it("cuts and isolates a hostile hostname, so the machine id next to it stays as it is", () => {
    const hostile = `${"\u202E".repeat(3)}${"x".repeat(5038)}`;
    renderWithFeed(
      <AuthContext.Provider value={{ required: true, logout: async () => undefined }}>
        <AutoDeliverySection />
      </AuthContext.Provider>,
      { machines: [machine({ id: "m1", hostname: hostile, repos: ["solar"] })], settings: { repo_limits: {}, templates: [], auto_delivery: { repos: { solar: solar() }, workspaces: {} } } },
    );
    const binding = within(row("repo:solar")).getByTestId("row-binding");
    const host = binding.querySelectorAll("bdi")[1] as HTMLElement;
    expect(host.textContent).toBe(`${"x".repeat(39)}…`);
    expect(within(binding).getByTestId("machine-id").textContent).toBe("(m1)");
    expect(binding.textContent).not.toContain("\u202E");
    fireEvent.click(within(binding).getByRole("button", { name: "Show all 5038 characters" }));
    expect(binding.textContent).toContain("x".repeat(5038));
  });

  it("says why switching on is refused without login, and still lets a person switch off and stop", () => {
    show({ repos: { solar: solar() }, workspaces: {} }, false);
    expect(screen.getByText(/This server runs without login \(BRT_AUTH=off\)/)).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Automatic delivery for repo web" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("switch", { name: "Automatic delivery for repo solar" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("stop-all") as HTMLButtonElement).disabled).toBe(false);
    expect(within(row("repo:solar")).getByTestId("row-state").textContent).toContain("counts as off while the server runs without login");
  });

  it("asks a user for no name, and shows the id next to the name of a user", async () => {
    const ana = { ...solar(), changed_by: { login: "3f9a0c21", name: "Ana", user: "ana" } };
    renderWithFeed(
      <AuthContext.Provider value={{ required: true, user: { id: "ana", name: "Ana" }, logout: async () => undefined }}>
        <AutoDeliverySection />
      </AuthContext.Provider>,
      { machines: [machine({ id: "m1", repos: ["solar", "web"] })], settings: { repo_limits: {}, templates: [], auto_delivery: { repos: { solar: ana }, workspaces: {} } } },
    );
    expect(text(within(row("repo:solar")).getByTestId("row-state"))).toMatch(/^On since .*, by Ana \(user ana\)$/);
    const dialog = await openSwitchOn("web");
    expect(within(dialog).queryByTestId("person-name")).toBeNull();
    expect(dialog.textContent).toContain("The log names you as Ana (user ana), from your login.");
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "web" } });
    fireEvent.click(within(dialog).getByTestId("deliberate-confirm"));
    await waitFor(() => expect(writes()).toMatchObject([{ body: { confirm: "web", name: "Ana" } }]));
  });

  it("switches on only after the binding is shown, the name typed again and a name given, and sends exactly what was shown", async () => {
    show({ repos: {}, workspaces: {} });
    const dialog = await openSwitchOn("web");
    expect(text(within(dialog).getByTestId("bound-project"))).toBe("github.com/acmeco/web");
    expect(within(dialog).getByText(/Its git pushes origin to another address than it fetches from/)).toBeTruthy();
    expect(within(dialog).getByText(/It connects with the shared runner token/)).toBeTruthy();
    expect(within(dialog).getByText(/At most 400 changed lines and 15 files\./)).toBeTruthy();
    expect(within(dialog).getByText(/gates file of each worker is the duty of its operator/)).toBeTruthy();
    expect(dialog.querySelector("b")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Cancel");
    const confirm = within(dialog).getByTestId("deliberate-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByTestId("person-name"), { target: { value: "Dana" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "we" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "web" } });
    fireEvent.keyDown(within(dialog).getByTestId("confirm-name"), { key: "Enter" });
    expect(writes()).toHaveLength(0);
    expect(confirm.disabled).toBe(false);
    let release: () => void = () => undefined;
    hold = new Promise((r) => (release = r));
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await act(async () => release());
    await waitFor(() => expect(screen.queryByTestId("switch-on-dialog")).toBeNull());
    expect(writes()).toEqual([
      {
        url: "/api/auto-delivery/repos/web/enabled",
        method: "PUT",
        body: { enabled: true, confirm: "web", name: "Dana", if_changed_at: null, bind: candidate().bind },
      },
    ]);
  });

  it("cannot switch on when nothing can be bound", async () => {
    reply = (call) => (call.url.endsWith("/binding") ? { status: 200, body: candidate({ bind: null, problem: "the machines report different forge projects for the repo web" }) } : { status: 200, body: state({ repos: {}, workspaces: {} }) });
    show({ repos: {}, workspaces: {} });
    const dialog = await openSwitchOn("web");
    expect(text(within(dialog).getByTestId("binding-problem"))).toContain("the machines report different forge projects");
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "web" } });
    fireEvent.change(within(dialog).getByTestId("person-name"), { target: { value: "Dana" } });
    expect((within(dialog).getByTestId("deliberate-confirm") as HTMLButtonElement).disabled).toBe(true);
  });

  it("on a 409 shows what changed, reads the binding again and does not try again by itself", async () => {
    let reads = 0;
    reply = (call) => {
      if (call.url.endsWith("/binding")) {
        reads += 1;
        return { status: 200, body: reads === 1 ? candidate() : candidate({ bind: { project: { ...project, path: "acmeco/web" }, machines: [{ id: "m1", enrolled_at: at }, { id: "m4", enrolled_at: at }] } }) };
      }
      return { status: 409, body: { error: "the forge project or the machines that would be bound changed since you read them; reload, check them and try again" } };
    };
    show({ repos: {}, workspaces: {} });
    const dialog = await openSwitchOn("web");
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "web" } });
    fireEvent.change(within(dialog).getByTestId("person-name"), { target: { value: "Dana" } });
    fireEvent.click(within(dialog).getByTestId("deliberate-confirm"));
    expect(await within(dialog).findByTestId("binding-changes")).toBeTruthy();
    expect(text(within(dialog).getByTestId("binding-changes"))).toContain("machine m4 can be bound now");
    expect(writes()).toHaveLength(1);
    expect(reads).toBe(2);
    // The repo name is typed again against what is shown now; the person's own name stays.
    expect((within(dialog).getByTestId("confirm-name") as HTMLInputElement).value).toBe("");
    expect((within(dialog).getByTestId("person-name") as HTMLInputElement).value).toBe("Dana");
    expect((within(dialog).getByTestId("deliberate-confirm") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "web" } });
    fireEvent.click(within(dialog).getByTestId("deliberate-confirm"));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect((writes()[1]?.body as { bind: unknown }).bind).toEqual({ project: { ...project, path: "acmeco/web" }, machines: [{ id: "m1", enrolled_at: at }, { id: "m4", enrolled_at: at }] });
  });

  it("switches off with one click and nothing else", async () => {
    show({ repos: { solar: solar() }, workspaces: {} });
    fireEvent.click(screen.getByRole("switch", { name: "Automatic delivery for repo solar" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({ url: "/api/auto-delivery/repos/solar/enabled", method: "PUT", body: { enabled: false } });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("lowers a limit at once and asks before raising one", async () => {
    reply = () => ({ status: 200, body: state({ repos: { solar: solar() }, workspaces: {} }) });
    show({ repos: { solar: solar() }, workspaces: {} });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    const lines = within(row("repo:solar")).getByLabelText("Changed lines at most");
    fireEvent.change(lines, { target: { value: "300" } });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Save the limit" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({ url: "/api/auto-delivery/repos/solar/condition", method: "PUT", body: { max_changed_lines: 300, if_changed_at: at } });
    fireEvent.change(lines, { target: { value: "900" } });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Save the limit" }));
    const dialog = await screen.findByTestId("loosen-dialog");
    expect(writes()).toHaveLength(1);
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "solar" } });
    fireEvent.change(within(dialog).getByTestId("person-name"), { target: { value: "Dana" } });
    fireEvent.click(within(dialog).getByTestId("deliberate-confirm"));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.body).toEqual({ max_changed_lines: 900, if_changed_at: at, confirm: "solar", name: "Dana" });
  });

  it("adds a protected path at once, asks before removing one, and shows the built-in list as fixed", async () => {
    reply = () => ({ status: 200, body: state({ repos: { solar: solar() }, workspaces: {} }) });
    show({ repos: { solar: solar() }, workspaces: {} });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    expect(within(row("repo:solar")).getByText("docs/<b>x</b>.md")).toBeTruthy();
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: `${BUILTIN_PROTECTED_PATHS.length} built-in paths, always protected` }));
    const builtin = within(row("repo:solar")).getByRole("list", { name: "Built-in protected paths" });
    expect(builtin.textContent).toContain(".github/**");
    expect(builtin.querySelectorAll("button, input")).toHaveLength(0);
    fireEvent.change(within(row("repo:solar")).getByLabelText("Add a path"), { target: { value: "package.json" } });
    fireEvent.keyDown(within(row("repo:solar")).getByLabelText("Add a path"), { key: "Enter" });
    expect(writes()).toHaveLength(0);
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.body).toEqual({ protected_paths: ["pyproject.toml", "docs/<b>x</b>.md", "package.json"], if_changed_at: at });
    const remove = within(row("repo:solar")).getByRole("button", { name: "Remove the protected path pyproject.toml" }) as HTMLButtonElement;
    await waitFor(() => expect(remove.disabled).toBe(false));
    fireEvent.click(remove);
    expect(await screen.findByTestId("loosen-dialog")).toBeTruthy();
    expect(writes()).toHaveLength(1);
  });

  it("removes a machine with one click", async () => {
    show({ repos: { solar: solar() }, workspaces: {} });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Remove machine m1 from solar" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ url: "/api/auto-delivery/repos/solar/machines/m1", method: "DELETE" });
  });

  it("adds a machine only as listed and bindable, with the name typed again", async () => {
    reply = (call) =>
      call.url.endsWith("/binding")
        ? {
            status: 200,
            body: candidate({
              name: "solar",
              machines: [
                { id: "m1", hostname: "atlas", enrolled_at: at, bindable: true, project },
                { id: "m4", hostname: "vega", enrolled_at: "2026-12-02T00:00:00.000Z", bindable: true, project },
                { id: "m5", hostname: "lynx", enrolled_at: at, bindable: true, project: { ...project, path: "acmeco/other" } },
                { id: "m2", hostname: "orion", enrolled_at: at, bindable: false, reason: "origin_pushes_elsewhere" },
              ],
            }),
          }
        : { status: 200, body: state({ repos: { solar: solar() }, workspaces: {} }) };
    show({ repos: { solar: solar() }, workspaces: {} });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Add a machine…" }));
    const dialog = await screen.findByTestId("add-machine-dialog");
    const pick = await within(dialog).findByTestId("pick-machine");
    expect(within(pick).getAllByRole("radio").map((b) => b.textContent)).toEqual(["vega (m4)"]);
    fireEvent.click(within(pick).getByRole("radio"));
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "solar" } });
    fireEvent.change(within(dialog).getByTestId("person-name"), { target: { value: "Dana" } });
    fireEvent.click(within(dialog).getByTestId("deliberate-confirm"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      url: "/api/auto-delivery/repos/solar/machines",
      method: "POST",
      body: { machine: { id: "m4", enrolled_at: "2026-12-02T00:00:00.000Z" }, confirm: "solar", name: "Dana", if_changed_at: at },
    });
  });

  it("stops with one request on a double click, and starts again only with the word and a name", async () => {
    reply = () => ({ status: 200, body: state({ repos: {}, workspaces: {}, stopped: { at, by: { login: "3f9a0c21" } } }) });
    const view = show({ repos: { solar: solar() }, workspaces: {} });
    let release: () => void = () => undefined;
    hold = new Promise((r) => (release = r));
    fireEvent.click(screen.getByTestId("stop-all"));
    fireEvent.click(screen.getByTestId("stop-all"));
    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId("stop-row").textContent).toContain("All automatic delivery is stopped"));
    expect(writes()).toEqual([{ url: "/api/auto-delivery/stop", method: "POST", body: {} }]);
    hold = null;
    fireEvent.click(screen.getByTestId("release"));
    const dialog = await screen.findByTestId("release-dialog");
    fireEvent.change(within(dialog).getByTestId("confirm-name"), { target: { value: "start" } });
    fireEvent.change(within(dialog).getByTestId("person-name"), { target: { value: "Dana" } });
    fireEvent.click(within(dialog).getByTestId("deliberate-confirm"));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual({ url: "/api/auto-delivery/release", method: "POST", body: { confirm: "start", name: "Dana", if_stopped_at: at } });
    void view;
  });

  it("says a stop by the server cannot be released here", () => {
    show({ repos: {}, workspaces: {}, stopped: { at, by: { env: "BRT_AUTO_DELIVERY" } } });
    expect(screen.getByTestId("stop-row").textContent).toContain("Only the operator can start it again");
    expect(screen.queryByTestId("release")).toBeNull();
  });

  it("says when the server changed the merge method, and keeping it is one request without confirmation", async () => {
    const moved = solar({ merge_method: "merge", merge_method_changed_by_server: { at, from: "squash", reason: "the default changed" } });
    reply = () => ({ status: 200, body: state({ repos: { solar: solar({ merge_method: "merge" }) }, workspaces: {} }) });
    show({ repos: { solar: moved }, workspaces: {} });
    expect(text(within(row("repo:solar")).getByTestId("row-merge-method-moved"))).toBe("Merge method changed by the server from squash to merge: the default changed. Open the conditions to check it.");
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    const note = within(row("repo:solar")).getByTestId("merge-method-moved");
    expect(text(note)).toContain("Changed by the server from squash to merge");
    expect(text(note)).toContain("If you chose squash before, choose it again.");
    fireEvent.click(within(note).getByRole("button", { name: "Keep merge" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({ url: "/api/auto-delivery/repos/solar/condition", method: "PUT", body: { merge_method: "merge", if_changed_at: at } });
    await waitFor(() => expect(within(row("repo:solar")).queryByTestId("merge-method-moved")).toBeNull());
    expect(within(row("repo:solar")).queryByTestId("row-merge-method-moved")).toBeNull();
  });

  it("asks before another merge method, also on an entry the server moved", async () => {
    show({ repos: { solar: solar({ merge_method: "merge", merge_method_changed_by_server: { at, from: "squash", reason: "x" } }) }, workspaces: {} });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    fireEvent.change(within(row("repo:solar")).getByLabelText("Merge method of solar"), { target: { value: "squash" } });
    await screen.findByTestId("loosen-dialog");
    expect(writes()).toEqual([]);
  });

  it("shows a line of the server as the orchestrator, with its reason, from a log that a person's page did not know before", async () => {
    reply = (call) =>
      call.url.startsWith("/api/auto-delivery/log")
        ? { status: 200, body: { entries: [{ seq: 3, at, actor: { login: "orchestrator" }, scope: "repo", name: "solar", field: "merge_method", old_value: "squash", new_value: "merge", reason: "the default <b>changed</b>" }, { seq: 2, at, actor: { login: "a-future-actor" }, scope: "repo", name: "solar", field: "max_files", old_value: 15, new_value: 5 }], next_before: null } }
        : { status: 200, body: state({ repos: {}, workspaces: {} }) };
    show({ repos: { solar: solar() }, workspaces: {} });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    const log = await screen.findByTestId("auto-log");
    expect(text(log)).toContain("Merge method: squash → merge");
    expect(text(log)).toContain("by the server (orchestrator)");
    expect(text(log)).toContain("Why: the default <b>changed</b>");
    expect(log.textContent).toContain("Why: \u2068the default <b>changed</b>\u2069");
    expect(text(log)).toContain("by login a-future-actor");
    expect(log.querySelector("b")).toBeNull();
  });

  it("shows the log with the typed name as text and says it is not verified", async () => {
    reply = (call) =>
      call.url.startsWith("/api/auto-delivery/log")
        ? { status: 200, body: { entries: [{ seq: 2, at, actor: { login: "77be14d0", name: hostile }, scope: "repo", name: "solar", field: "max_changed_lines", old_value: 400, new_value: 600 }, { seq: 1, at, actor: { login: "77be14d0" }, scope: "repo", name: "solar", field: "a_new_field", old_value: null, new_value: { x: 1 } }], next_before: null } }
        : { status: 200, body: state({ repos: {}, workspaces: {} }) };
    show({ repos: { solar: solar() }, workspaces: {} });
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: "Conditions, deliveries, machines and log" }));
    const log = await screen.findByTestId("auto-log");
    const logText = text(log);
    expect(calls.some((c) => c.url === "/api/auto-delivery/log?repo=solar&limit=50")).toBe(true);
    expect(logText).toContain("Line limit: 400 → 600");
    expect(logText).toContain(`by shared login 77be14d0, typed “${hostile}”, not checked`);
    expect(logText).toContain('a_new_field: no entry → {"x":1}');
    expect(within(row("repo:solar")).getByText(/Nobody checks that name/)).toBeTruthy();
    expect(log.querySelector("img")).toBeNull();
  });
});
describe("the protection of the default branch", () => {
  const claim = (state: "protected" | "unprotected" | "unknown", over: Record<string, unknown> = {}) => ({
    state,
    required_checks: state === "protected" ? ["ci", "<b>lint</b>"] : [],
    ...(state === "unprotected" ? { reason: "no_required_check" } : state === "unknown" ? { reason: "rules_unreadable", detail: "Upgrade to <img src=x onerror=alert(1)> GitHub Pro (HTTP 403)" } : {}),
    branch: "main",
    read_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    machine_id: "m1",
    enrolled_at: at,
    project,
    ...over,
  });
  const line = () => within(row("repo:solar")).getByTestId("row-protection");

  it("protected: one quiet line with the checks; who said it and how old is one step away", async () => {
    show({ repos: { solar: solar({ protection: [claim("protected")] }) }, workspaces: {} });
    expect(line().dataset.protection).toBe("protected");
    expect(text(line())).toBe("Protected on the forge with a required check: ci, <b>lint</b>.Who said it");
    expect(text(line())).not.toContain("No independent check");
    expect(document.querySelector("b")).toBeNull();
    fireEvent.click(within(line()).getByTestId("protection-details"));
    const details = await screen.findByTestId("protection-details-content");
    expect(text(details)).toContain("Said by the runner of atlas (m1), 3 h ago, branch main.");
  });

  it("not protected: the permanent warning, never folded behind a disclosure", () => {
    show({ repos: { solar: solar({ protection: [claim("unprotected")] }) }, workspaces: {} });
    expect(line().dataset.protection).toBe("unprotected");
    expect(text(line())).toContain("Not protected on the forge with a required check: the forge lists no required check for the default branch.");
    expect(text(line())).toContain("No independent check: the runner's word is the only check before a merge.");
    expect(line().closest("details")).toBeNull();
    expect(line().closest("[hidden]")).toBeNull();
  });

  it("not known: the reason in words, the forge's text as text, who said it and how old; never 'protected'", () => {
    show({ repos: { solar: solar({ protection: [claim("unknown")] }) }, workspaces: {} });
    expect(line().dataset.protection).toBe("unknown");
    expect(text(line())).toContain("Not known whether the default branch is protected with a required check: the branch rules could not be read (the forge said: Upgrade to <img src=x onerror=alert(1)> GitHub Pro (HTTP 403)).");
    expect(text(line())).toContain("No independent check");
    expect(text(line())).not.toMatch(/^Protected/);
    expect(document.querySelector("img")).toBeNull();
  });

  it("an old 'protected' is not known; an older runner and machines that disagree are each said", () => {
    const old = claim("protected", { read_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString() });
    const two = { project, machines: [{ id: "m1", enrolled_at: at }, { id: "m2", enrolled_at: at }] };
    show({ repos: { solar: solar({ protection: [old] }), web: solar({ binding: two, protection: [claim("protected"), claim("unknown", { machine_id: "m2", reason: "too_old", detail: undefined, by_server: true })] }) }, workspaces: {} });
    expect(line().dataset.protection).toBe("unknown");
    expect(text(line())).toContain("Not known whether the default branch is protected with a required check: the answer is older than a day: check again.");
    expect(text(line())).toContain("No independent check");
    expect(text(line())).toContain("3 days ago, branch main. This answer is old: check again.");
    const web = within(row("repo:web")).getByTestId("row-protection");
    expect(web.dataset.protection).toBe("unknown");
    expect(text(web)).toContain("the runner of this machine is too old to read it");
    expect(text(web)).toContain("Asked the runner of");
    expect(text(within(web).getByTestId("protection-machines"))).toContain("The bound machines do not agree. The strict answer counts.");
    expect(text(within(web).getByTestId("protection-machines"))).toMatch(/atlas \(m1\): protected.*\(m2\): not known \(the runner of this machine is too old to read it\)/);
  });

  it("A and B bound, only A answered: not known, and B is listed as not answered", () => {
    const two = { project, machines: [{ id: "m1", enrolled_at: at }, { id: "m2", enrolled_at: at }] };
    show({ repos: { solar: solar({ binding: two, protection: [claim("protected")] }) }, workspaces: {} });
    expect(line().dataset.protection).toBe("unknown");
    expect(text(line())).toContain("Not known whether the default branch is protected with a required check: the runner of this machine has not answered yet.");
    expect(text(within(line()).getByTestId("protection-machines"))).toMatch(/atlas \(m1\): protected, 3 h ago.*\(m2\): not known \(the runner of this machine has not answered yet\)/);
  });

  it("a claim of a machine that is not bound is not shown", () => {
    show({ repos: { solar: solar({ protection: [claim("protected", { machine_id: "m9" })] }) }, workspaces: {} });
    expect(line().dataset.protection).toBe("unknown");
    expect(text(line())).toContain("the runner of this machine has not answered yet");
  });

  it("Check now is one request that reads; the answer becomes the line", async () => {
    show({ repos: { solar: solar() }, workspaces: {} });
    reply = (call) =>
      call.url.endsWith("/protection")
        ? { status: 200, body: { stored: true, claims: [claim("protected")], state: state({ repos: { solar: solar({ protection: [claim("protected", { read_at: new Date().toISOString() })] }) }, workspaces: {} }) } }
        : { status: 200, body: state({ repos: {}, workspaces: {} }) };
    fireEvent.click(within(row("repo:solar")).getByTestId("protection-check"));
    fireEvent.click(within(row("repo:solar")).getByTestId("protection-check"));
    await waitFor(() => expect(line().dataset.protection).toBe("protected"));
    expect(calls.filter((c) => c.url.endsWith("/protection"))).toEqual([{ url: "/api/auto-delivery/repos/solar/protection", method: "POST", body: {} }]);
    expect(writes()).toEqual([]);
    // The server reads once a minute: the button counts down from the answer just stored.
    const button = within(row("repo:solar")).getByTestId("protection-check") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(text(button)).toMatch(/^Check again in \d+ s$/);
  });

  it("the confirmation of switching on asks once and shows the answer of the runner", async () => {
    show({ repos: {}, workspaces: {} });
    reply = (call) =>
      call.url.endsWith("/binding")
        ? { status: 200, body: candidate() }
        : call.url.endsWith("/protection")
          ? { status: 200, body: { stored: false, claims: [claim("unknown")], state: state({ repos: {}, workspaces: {} }) } }
          : { status: 200, body: state({ repos: {}, workspaces: {} }) };
    const dialog = await openSwitchOn("web");
    const shown = await within(dialog).findByTestId("row-protection");
    expect(shown.dataset.protection).toBe("unknown");
    expect(text(shown)).toContain("the branch rules could not be read");
    expect(calls.filter((c) => c.url.endsWith("/protection"))).toHaveLength(1);
  });
});

describe("the automatic deliveries in Settings", () => {
  const auto = (id: string, over: Partial<Run> = {}) => run({ id, kind: "ticket", ticket: { number: 7 }, state: "delivered", delivered_by: "auto", ...over });
  const look = { at, actor: { login: "3f9a0c21", name: "Ada" }, note: "Read it" };
  const open = (runs: Run[]) =>
    renderWithFeed(
      <AuthContext.Provider value={{ required: true, logout: async () => undefined }}>
        <AutoDeliverySection />
      </AuthContext.Provider>,
      { machines, runs, settings: { repo_limits: {}, templates: [], auto_delivery: { repos: { solar: solar() }, workspaces: {} } } },
    );

  it("counts the ones nobody looked at, over every project, with a link to them on the Board", () => {
    open([auto("a1"), auto("a2", { looked_at: look }), auto("a3", { repo: "web" }), run({ id: "p", state: "delivered" })]);
    const line = screen.getByTestId("not-looked-at");
    expect(line.textContent).toContain("Not looked at yet: 2");
    expect(within(line).getByRole("link").getAttribute("href")).toBe("#/board?automatic=open&project=all");
  });

  it("links to all of them when a person looked at every one", () => {
    open([auto("a1", { looked_at: look })]);
    const link = within(screen.getByTestId("not-looked-at")).getByRole("link");
    expect(link.textContent).toBe("Show all of them on the Board");
    expect(link.getAttribute("href")).toBe("#/board?automatic=all&project=all");
  });

  it("reads the list of a repo again after a mark", async () => {
    const usual = reply;
    reply = (call) => (call.url.endsWith("/deliveries") ? { status: 200, body: { deliveries: [], not_looked_at: 1 } } : usual(call));
    const { socket } = open([auto("a1")]);
    const reads = () => calls.filter((c) => c.url.endsWith("/deliveries")).length;
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: /^Conditions, deliveries, machines and log/ }));
    await waitFor(() => expect(reads()).toBe(1));
    act(() => socket.receive({ type: "run", run: auto("a1", { looked_at: look }) }));
    await waitFor(() => expect(reads()).toBe(2));
  });

  it("says nothing before the first one", () => {
    open([run({ id: "p", state: "delivered" })]);
    expect(screen.queryByTestId("not-looked-at")).toBeNull();
  });

  it("says of an entry what is not usual: the run was stopped, an earlier change, another branch", async () => {
    const usual = reply;
    const of = (run_id: string, over: object) => ({ run_id, ticket: { number: 7 }, ticket_title: "Fix", merged_at: at, ...over });
    reply = (call) => (call.url === "/api/auto-delivery/repos/solar/deliveries" ? { status: 200, body: { deliveries: [of("a1", { state: "discarded" }), of("a2", { state: "delivered", earlier: true }), of("a3", { state: "needs_attention", on_default: "unknown", other_base: "next" }), of("a4", { state: "needs_attention", on_default: "unknown" }), of("a5", {})], not_looked_at: 5 } } : usual(call));
    open([auto("a1")]);
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: /^Conditions, deliveries, machines and log/ }));
    await screen.findByTestId("auto-delivery-a1");
    const said = (id: string) => screen.queryByTestId(`delivery-run-${id}`)?.textContent;
    expect(said("a1")).toBe("The run was stopped.");
    expect(said("a2")).toBe("State of the run: Delivered. BRT merged an earlier change of the run.");
    expect(said("a3")).toMatch(/^State of the run: Needs attention\. Merged into another branch, not the base branch that the run started from: .*next/);
    expect(said("a4")).toContain("not known whether it is on the default branch");
    expect(said("a5")).toBeUndefined();
    const marked = (id: string) => screen.getByTestId(`delivery-run-${id}`).querySelector("[data-slot=mark]") !== null;
    expect(["a1", "a2", "a3", "a4"].map(marked)).toEqual([false, false, true, true]);
  });

  it("reads the list again when a stopped run turns out to be merged", async () => {
    const usual = reply;
    reply = (call) => (call.url.endsWith("/deliveries") ? { status: 200, body: { deliveries: [], not_looked_at: 1 } } : usual(call));
    const stopped = run({ id: "s", kind: "ticket", repo: "solar", state: "discarded" });
    const { socket } = open([auto("a1"), stopped]);
    const reads = () => calls.filter((c) => c.url.endsWith("/deliveries")).length;
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: /^Conditions, deliveries, machines and log/ }));
    await waitFor(() => expect(reads()).toBe(1));
    act(() => socket.receive({ type: "run", run: { ...stopped, merge: { state: "merged", delivered_commit: "c".repeat(40), method: "merge", since: at } } }));
    await waitFor(() => expect(reads()).toBe(2));
    expect(screen.getByTestId("not-looked-at").textContent).toContain("2");
  });

  it("lists the last ones of a repo with time, ticket, size, links and the mark", async () => {
    const entry = { ticket: { number: 7 }, ticket_title: hostile, forge: "github", pr_url: "https://github.com/acmeco/solar/pull/9", merged_at: at, changed_lines: 1, files: 2 };
    const usual = reply;
    reply = (call) => (call.url === "/api/auto-delivery/repos/solar/deliveries" ? { status: 200, body: { deliveries: [{ run_id: "a1", ...entry }, { run_id: "a2", ...entry, looked_at: look }], not_looked_at: 1 } } : usual(call));
    open([auto("a1"), auto("a2", { looked_at: look })]);
    fireEvent.click(within(row("repo:solar")).getByRole("button", { name: /^Conditions, deliveries, machines and log/ }));
    const first = await screen.findByTestId("auto-delivery-a1");
    expect(text(first)).toContain(`#7 ${hostile}`);
    expect(first.textContent).toContain("1 changed line, 2 files");
    expect(first.textContent).toContain("Not looked at yet");
    expect(within(first).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["#/runs/a1?tab=evaluate", entry.pr_url]);
    expect(text(screen.getByTestId("auto-delivery-a2"))).toMatch(/Looked at .* by shared login 3f9a0c21, typed “Ada”, not checked: Read it/);
    expect(document.querySelector("img")).toBeNull();
  });
});
