// @vitest-environment jsdom
import type { Project, Run, Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFY_KEY } from "../../notify.ts";
import { MUTE_KEY } from "../../projects/mute.ts";
import { machine, run } from "../../testing/fixtures.ts";
import { settleHistory as settle } from "../../testing/history.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { BoardPage } from "../board/Board.tsx";
import { TopBar } from "./TopBar.tsx";
import { resetProjectFocus, useProjectFocusSync } from "./useProjectFocus.ts";
import { forgetRunFilter } from "../shared/useRunFilter.ts";

const project = (id: string, name: string, colour: string, repos: string[]): Project => ({ id, name, colour, repos, workspaces: [] });
const projects = [project("alpha", "Alpha", "blue", ["solar"]), project("beta", "Beta", "rose", ["web"])];
const settings = (list?: Project[]): Settings => ({ version: 1, repo_limits: {}, ...(list ? { projects: list } : {}) }) as Settings;
const runs: Run[] = [
  run({ id: "a1", repo: "solar", prompt: "Alpha works" }),
  run({ id: "a2", repo: "solar", prompt: "Alpha waits", state: "to_evaluate" }),
  run({ id: "b1", repo: "web", prompt: "Beta waits", state: "needs_attention" }),
  run({ id: "b2", repo: "web", prompt: "Beta asks", state: "needs_input" }),
  run({ id: "o1", repo: "dotfiles", prompt: "Other works" }),
];

function Shell({ board = false }: { board?: boolean }) {
  useProjectFocusSync();
  return (
    <>
      <TopBar route={{ page: "board" }} current="board" />
      {board && <BoardPage />}
    </>
  );
}

// The runs panel lies over the page, so the page behind it is hidden from the accessibility tree while it is open.
const runList = () => {
  if (!screen.queryByTestId("run-list")) fireEvent.click(screen.getByRole("button", { name: "Runs" }));
  return within(screen.getByTestId("run-list"));
};
const boardCount = () => /\d+/.exec(screen.getByRole("link", { name: /^Board/, hidden: true }).textContent ?? "")?.[0] ?? "0";

beforeEach(() => {
  localStorage.clear();
  resetProjectFocus(null);
  forgetRunFilter();
  window.history.replaceState(null, "", "#/board");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("project switcher", () => {
  it("is not there without projects: every run is listed", async () => {
    localStorage.setItem(MUTE_KEY, JSON.stringify(["alpha"]));
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings() });
    await settle();
    expect(screen.queryByTestId("project-switcher")).toBeNull();
    expect(screen.getByRole("link", { name: "BRT Orchestrator, home" })).toBeTruthy();
    expect(runList().getAllByRole("listitem")).toHaveLength(5);
    expect(window.location.hash).toBe("#/board");
  });

  it("lists everywhere, all projects, each project with its needs-you count and Other, and moves the focus", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    const trigger = screen.getByTestId("project-switcher");
    expect(trigger.textContent).toContain("All projects");
    expect(boardCount()).toBe("3");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: /Needs you everywhere/ }).textContent).toContain("3");
    const radios = menu.getAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent)).toEqual(["All projects", "Alpha1 needs you", "Beta2 need you", "Other"]);
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(menu.getByRole("menuitemradio", { name: /Beta/ }));
    await settle();
    expect(window.location.hash).toBe("#/board?project=beta");
    expect(screen.getByTestId("project-switcher").textContent).toContain("Beta");
    expect(runList().getAllByRole("listitem")).toHaveLength(2);
    expect(boardCount()).toBe("2");
  });

  const openMenu = async () => {
    const trigger = screen.getByTestId("project-switcher");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    return within(await screen.findByRole("menu"));
  };
  const openMute = async () => {
    const menu = await openMenu();
    fireEvent.click(menu.getByRole("menuitem", { name: /Mute notifications/ }));
    await settle();
    return within(await screen.findByRole("dialog", { name: "Mute notifications" }));
  };

  it("mutes a project in a dialog with a check box per project; the row says so, every count stays, focus goes back to the switcher", async () => {
    localStorage.setItem(NOTIFY_KEY, "1");
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    const dialog = await openMute();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(dialog.queryByTestId("mute-notify-off")).toBeNull();
    const boxes = dialog.getAllByRole("checkbox");
    expect(boxes.map((b) => [b.getAttribute("aria-checked"), b.getAttribute("data-slot")])).toEqual([
      ["false", "checkbox"],
      ["false", "checkbox"],
    ]);
    fireEvent.click(dialog.getByRole("checkbox", { name: "Beta" }));
    await settle();
    expect(localStorage.getItem(MUTE_KEY)).toBe(JSON.stringify(["beta"]));
    // A toggle keeps the dialog open.
    expect(dialog.getByRole("checkbox", { name: "Beta" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(dialog.getByRole("button", { name: "Done" }));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("project-switcher"));
    expect(boardCount()).toBe("3");
    const menu = await openMenu();
    const radios = menu.getAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent)).toEqual(["All projects", "Alpha1 needs you", "Beta, notifications muted2 need you", "Other"]);
    expect(radios[2]?.querySelector("[data-slot=project-muted]")).not.toBeNull();
    expect(menu.getByRole("menuitem", { name: /Needs you everywhere/ }).textContent).toContain("3");
  });

  it("on a narrow screen holds each project once in the menu: a tap switches and never mutes, typeahead stays in the projects", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    let menu = await openMenu();
    expect(menu.getAllByText("Alpha")).toHaveLength(1);
    expect(menu.getAllByText("Beta")).toHaveLength(1);
    expect(menu.queryAllByRole("menuitemcheckbox")).toEqual([]);
    fireEvent.keyDown(document.activeElement as Element, { key: "b" });
    await settle();
    expect(document.activeElement?.textContent).toMatch(/^Beta/);
    expect(document.activeElement?.getAttribute("role")).toBe("menuitemradio");
    fireEvent.click(menu.getByRole("menuitemradio", { name: /Beta/ }));
    await settle();
    expect(window.location.hash).toBe("#/board?project=beta");
    expect(localStorage.getItem(MUTE_KEY)).toBeNull();
    menu = await openMenu();
    expect(menu.getByRole("menuitem", { name: /Mute notifications/ })).toBeTruthy();
  });

  it("follows a mute changed in another tab", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    const dialog = await openMute();
    localStorage.setItem(MUTE_KEY, JSON.stringify(["alpha"]));
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: MUTE_KEY })));
    expect(dialog.getByRole("checkbox", { name: "Alpha" }).getAttribute("aria-checked")).toBe("true");
  });

  it("says when browser notifications are off in this browser, with a link to Settings", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    const dialog = await openMute();
    expect(dialog.getByTestId("mute-notify-off").textContent).toBe("Browser notifications are off in this browser. Turn them on in Settings, Browser notifications.");
    expect(dialog.getByRole("link", { name: "Settings, Browser notifications" }).getAttribute("href")).toBe("#/settings");
  });

  it("says so and keeps the box unchecked when the browser's storage is blocked", async () => {
    renderWithFeed(<Shell />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    const dialog = await openMute();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    fireEvent.click(dialog.getByRole("checkbox", { name: "Alpha" }));
    await settle();
    expect(dialog.getByRole("alert").textContent).toContain("The mute could not be saved in this browser");
    expect(dialog.getByRole("checkbox", { name: "Alpha" }).getAttribute("aria-checked")).toBe("false");
  });

  it("hides Other when it has no run", async () => {
    renderWithFeed(<Shell />, { runs: runs.filter((r) => r.repo !== "dotfiles"), settings: settings(projects) });
    await settle();
    const trigger = screen.getByTestId("project-switcher");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const menu = within(await screen.findByRole("menu"));
    expect(menu.queryByRole("menuitemradio", { name: "Other" })).toBeNull();
  });

  it("names the project on each card and row with All projects, and on none with a project in focus", async () => {
    renderWithFeed(<Shell board />, { runs, machines: [machine()], settings: settings(projects) });
    await settle();
    const card = (id: string) => document.querySelector(`article[data-run-id="${id}"]`) as HTMLElement;
    expect(card("b1").querySelector("[data-slot=card-project]")?.textContent).toContain("Beta");
    expect(card("o1").querySelector("[data-slot=card-project]")?.textContent).toContain("Other");
    const row = runList().getByText("Beta waits").closest("li") as HTMLElement;
    expect(within(row).getByText("Beta").tagName).toBe("BDI");
    expect(row.textContent).toContain("In Beta");
    const counts = () => Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-column]")].map((c) => [c.dataset.column, within(c).getByTestId("column-count").textContent]));
    expect(counts()).toEqual({ working: "2", needs_you: "3", delivered: "0" });

    act(() => window.history.pushState(null, "", "#/board?project=alpha"));
    act(() => void window.dispatchEvent(new HashChangeEvent("hashchange")));
    await settle();
    expect(card("b1")).toBeNull();
    expect(card("a1").querySelector("[data-slot=card-project]")).toBeNull();
    expect(counts()).toEqual({ working: "1", needs_you: "1", delivered: "0" });
    expect(runList().getByText("Alpha works").closest("li")?.textContent).not.toContain("In Alpha");
  });

  it("says that a queue position is in the whole queue while a project is in focus", async () => {
    const queued = [run({ id: "q1", repo: "web", prompt: "Web first", state: "queued", machine_id: null, created_at: "2026-12-13T09:00:00.000Z" }), run({ id: "q2", repo: "solar", prompt: "Alpha second", state: "queued", machine_id: null })];
    window.history.replaceState(null, "", "#/board?project=alpha");
    renderWithFeed(<Shell board />, { runs: queued, machines: [machine()], settings: settings(projects) });
    await settle();
    const card = document.querySelector('article[data-run-id="q2"]') as HTMLElement;
    expect(card.textContent).toContain("#2 overall in the whole queue");
    expect(runList().getByText("Alpha second").closest("li")?.textContent).toContain("#2 overall in the whole queue");
    cleanup();
    window.history.replaceState(null, "", "#/board?project=all");
    renderWithFeed(<Shell board />, { runs: queued, machines: [machine()], settings: settings(projects) });
    await settle();
    expect((document.querySelector('article[data-run-id="q2"]') as HTMLElement).textContent).not.toContain("whole queue");
  });
});
