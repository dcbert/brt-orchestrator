// @vitest-environment jsdom
import type { Project, Run, Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { settleHistory as settle } from "../../testing/history.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { NeedsYouPage } from "./NeedsYou.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import { StatusLine } from "./StatusLine.tsx";
import { resetProjectFocus, useProjectFocus, useProjectFocusSync } from "./useProjectFocus.ts";

const project = (id: string, name: string, colour: string, repos: string[]): Project => ({ id, name, colour, repos, workspaces: [] });
const projects = [project("alpha", "Alpha", "blue", ["solar"]), project("beta", "Beta", "rose", ["web"])];
const settings = (list?: Project[]): Settings => ({ version: 1, repo_limits: {}, ...(list ? { projects: list } : {}) }) as Settings;
const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;
const runs: Run[] = [
  run({ id: "a1", repo: "solar", prompt: "Alpha works" }),
  run({ id: "a2", repo: "solar", prompt: "Alpha waits", state: "to_evaluate", updated_at: at(30) }),
  run({ id: "b1", repo: "web", prompt: "Beta stopped", state: "needs_attention", attention_reason: "The runner went away.", updated_at: at(20) }),
  run({ id: "b2", repo: "web", prompt: "Beta asks", state: "needs_input", updated_at: at(10) }),
  run({ id: "o1", repo: "dotfiles", prompt: "Other waits", state: "to_evaluate", updated_at: at(5) }),
];

function FocusName() {
  return <span data-testid="focus">{useProjectFocus().focus}</span>;
}

function Shell() {
  useProjectFocusSync();
  return (
    <>
      <ProjectSwitcher />
      <FocusName />
      <NeedsYouPage />
      <StatusLine />
    </>
  );
}

const rowIds = () => [...document.querySelectorAll<HTMLElement>("li[data-run-id]")].map((li) => li.dataset.runId);
const link = (id: string) => document.querySelector<HTMLAnchorElement>(`li[data-run-id="${id}"] a`) as HTMLAnchorElement;

beforeEach(() => {
  localStorage.clear();
  resetProjectFocus(null);
  window.history.replaceState(null, "", "#/needs-you?project=alpha");
});
afterEach(cleanup);

describe("Needs you list", () => {
  it("lists every waiting run by project, Other last, with the why line and the wait, in a region named with the count", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    expect(screen.getByRole("region", { name: "Runs that need you: 4" })).toBeTruthy();
    const groups = screen.getAllByTestId("needs-you-group");
    expect(groups.map((g) => g.dataset.group)).toEqual(["alpha", "beta", "other"]);
    expect(groups.map((g) => within(g).getByRole("heading").textContent)).toEqual(["Alpha1 needs you, in focus", "Beta2 need you", "Other1 needs you"]);
    expect(screen.getByRole("region", { name: /^Beta/ })).toBeTruthy();
    expect(rowIds()).toEqual(["a2", "b1", "b2", "o1"]);
    expect(within(link("b1")).getByTestId("needs-you-why").textContent).toBe("The runner went away.");
    expect(within(link("b2")).getByTestId("needs-you-why").textContent).toBe("Plan to approve.");
    expect(link("b2").querySelector("time")?.getAttribute("dateTime")).toBe(at(10));
    expect(link("b2").textContent).toContain("Waits since");
    expect(document.querySelector("[title]")).toBeNull();
  });

  it("orders what stopped before what asks or is ready, and by waits_since in each, so a usage update of a waiting run moves neither its wait nor its place", async () => {
    const base = Date.now();
    const ago = (hours: number) => new Date(base - hours * 3_600_000 - 30_000).toISOString();
    const waiting: Run[] = [
      run({ id: "b1", repo: "web", prompt: "Beta stopped", state: "needs_attention", waits_since: ago(3), updated_at: ago(2) }),
      run({ id: "b2", repo: "web", prompt: "Beta asks", state: "needs_input", waits_since: ago(5), updated_at: ago(1) }),
      run({ id: "b3", repo: "web", prompt: "Beta old", state: "to_evaluate", updated_at: ago(4) }),
    ];
    const time = (id: string) => {
      const t = link(id).querySelector("time");
      return [t?.getAttribute("dateTime"), t?.textContent];
    };
    const { socket } = renderWithFeed(<Shell />, { runs: waiting, machines: [machine()], settings: settings(projects) });
    await settle();
    expect(rowIds()).toEqual(["b1", "b2", "b3"]);
    expect(time("b2")).toEqual([ago(5), "5h ago"]);
    expect(time("b3")).toEqual([ago(4), "4h ago"]);
    const now = new Date().toISOString();
    act(() => {
      socket.receive({ type: "run", run: { ...(waiting[1] as Run), usage: { input_tokens: 9, output_tokens: 9, cache_read_tokens: 0, cache_creation_tokens: 0 }, updated_at: now } });
      socket.receive({ type: "run", run: { ...(waiting[0] as Run), pr_checked_at: now, updated_at: now } });
    });
    await settle();
    expect(rowIds()).toEqual(["b1", "b2", "b3"]);
    expect(time("b2")).toEqual([ago(5), "5h ago"]);
    expect(time("b1")).toEqual([ago(3), "3h ago"]);
  });

  it("opens a run in the run's project: the focus moves as a navigation and Back returns to the list and the old focus", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    expect(link("b2").getAttribute("href")).toBe("#/runs/b2?project=beta");
    fireEvent.click(link("b2"));
    await settle();
    expect(window.location.hash).toBe("#/runs/b2?project=beta");
    expect(screen.getByTestId("focus").textContent).toBe("beta");
    expect(localStorage.getItem("brt.project")).toBe("beta");
    window.history.back();
    await settle();
    expect(window.location.hash).toBe("#/needs-you?project=alpha");
    expect(screen.getByTestId("focus").textContent).toBe("alpha");
  });

  it("opens a run of Other in Other", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    fireEvent.click(link("o1"));
    await settle();
    expect(window.location.hash).toBe("#/runs/o1?tab=evaluate&project=other");
    expect(screen.getByTestId("focus").textContent).toBe("other");
  });

  it("does not move a row under the pointer or the keyboard: arrivals wait, a run that left stays until the person leaves", async () => {
    const { socket } = renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    const region = screen.getByTestId("needs-you-list");
    link("a2").focus();
    fireEvent.keyDown(link("a2"), { key: "ArrowDown" });
    fireEvent.keyDown(link("b1"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(link("b2"));
    fireEvent.pointerEnter(region);
    act(() => {
      socket.receive({ type: "run", run: run({ id: "a0", repo: "solar", prompt: "Alpha new", state: "needs_input", updated_at: at(1) }) });
      socket.receive({ type: "run", run: run({ id: "b2", repo: "web", prompt: "Beta asks", state: "running" }) });
    });
    await settle();
    expect(rowIds()).toEqual(["a2", "b1", "b2", "o1"]);
    expect(document.activeElement).toBe(link("b2"));
    expect(within(link("b2")).getByTestId("needs-you-why").textContent).toBe("No longer needs you");
    expect(screen.getByTestId("needs-you-held").textContent).toContain("1 more run needs you");
    expect(screen.getByRole("status").textContent).toContain("1 more run needs you");
    expect(screen.getByRole("region", { name: "Runs that need you: 4" })).toBeTruthy();

    fireEvent.pointerLeave(region);
    await settle();
    // The keyboard focus is still in the list.
    expect(rowIds()).toEqual(["a2", "b1", "b2", "o1"]);
    act(() => link("b2").blur());
    await settle();
    expect(rowIds()).toEqual(["a0", "a2", "b1", "o1"]);
    expect(screen.queryByTestId("needs-you-held")).toBeNull();
  });

  it("is reached from the switcher and from the status line, and keeps the focus", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    expect(screen.getByRole("link", { name: /need you in other projects/ }).getAttribute("href")).toBe("#/needs-you");
    window.history.replaceState(null, "", "#/board?project=alpha");
    const trigger = screen.getByTestId("project-switcher");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const menu = within(await screen.findByRole("menu"));
    fireEvent.click(menu.getByRole("menuitem", { name: /Needs you everywhere/ }));
    await settle();
    expect(window.location.hash).toBe("#/needs-you?project=alpha");
    expect(screen.getByTestId("focus").textContent).toBe("alpha");
  });

  it("cleans and isolates a reason that a runner or a gate wrote; the server's note is an element of its own", async () => {
    const hostile = "\u202Eevil gate text\u200B <b>bold</b> <script>x</script>";
    const note = "The session changed files after the last gate round. Those changes are not in the tree that would be delivered.";
    renderWithFeed(<Shell />, { runs: [run({ id: "h", repo: "web", state: "needs_attention", attention_reason: `${hostile}. ${note}`, updated_at: at(1) })], machines: [machine()], settings: settings(projects) });
    await settle();
    const reason = within(link("h")).getByTestId("needs-you-reason");
    expect(reason.tagName).toBe("BDI");
    expect(reason.textContent).toBe("evil gate text <b>bold</b> <script>x</script>");
    expect(link("h").querySelector("b, script")).toBeNull();
    const own = within(link("h")).getByTestId("needs-you-note");
    expect(own.tagName).toBe("BDI");
    expect(own.textContent).toBe("Changes after the last gate round are not in the delivery.");
    expect(reason.contains(own)).toBe(false);
  });

  it("applies held changes with Show changes and keeps the keyboard on the same run", async () => {
    const { socket } = renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    link("a2").focus();
    fireEvent.keyDown(link("a2"), { key: "ArrowDown" });
    fireEvent.keyDown(link("b1"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(link("b2"));
    act(() => {
      socket.receive({ type: "run", run: run({ id: "a0", repo: "solar", prompt: "Alpha new", state: "needs_input", updated_at: at(1) }) });
      socket.receive({ type: "run", run: run({ id: "a2", repo: "solar", prompt: "Alpha waits", state: "running" }) });
    });
    await settle();
    expect(rowIds()).toEqual(["a2", "b1", "b2", "o1"]);
    const held = screen.getByTestId("needs-you-held");
    expect(held.textContent).toContain("1 more run needs you, 1 no longer does.");
    fireEvent.click(within(held).getByRole("button", { name: "Show changes" }));
    await settle();
    expect(rowIds()).toEqual(["a0", "b1", "b2", "o1"]);
    expect(document.activeElement).toBe(link("b2"));
    expect(screen.queryByTestId("needs-you-held")).toBeNull();
  });

  it("regroups at once when a held group's project is deleted, and opens its runs in their project of now", async () => {
    const { socket } = renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    fireEvent.pointerEnter(screen.getByTestId("needs-you-list"));
    act(() => socket.receive({ type: "settings", settings: { ...settings([projects[0] as Project]), version: 2 } }));
    await settle();
    expect(screen.getAllByTestId("needs-you-group").map((g) => g.dataset.group)).toEqual(["alpha", "other"]);
    expect(link("b2").getAttribute("href")).toBe("#/runs/b2?project=other");
    fireEvent.click(link("b2"));
    await settle();
    expect(window.location.hash).toBe("#/runs/b2?project=other");
    expect(screen.queryByText(/does not exist/)).toBeNull();
  });

  it("says when nothing waits", async () => {
    renderWithFeed(<Shell />, { runs: [runs[0] as Run], machines: [machine()], settings: settings(projects) });
    await settle();
    expect(screen.getByText("Nothing needs you.")).toBeTruthy();
    expect(screen.queryByTestId("needs-you-list")).toBeNull();
  });

  it("without projects is one list with plain links", async () => {
    window.history.replaceState(null, "", "#/needs-you");
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings() });
    await settle();
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
    expect(rowIds()).toEqual(["b1", "b2", "o1", "a2"]);
    expect(link("b2").getAttribute("href")).toBe("#/runs/b2");
  });
});
