// @vitest-environment jsdom
import type { Project, Settings } from "@brt/protocol";
import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT_KEY } from "../../projects/focus.ts";
import { navigate } from "../../route.ts";
import { run } from "../../testing/fixtures.ts";
import { settleHistory as settle } from "../../testing/history.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { forgetRunFilter, useRunFilter } from "../shared/useRunFilter.ts";
import { MissingFocusNote, RunProject } from "./ProjectSwitcher.tsx";
import { resetProjectFocus, switchFocus, useProjectFocus, useProjectFocusSync } from "./useProjectFocus.ts";

const project = (id: string, name: string, repos: string[]): Project => ({ id, name, colour: "blue", repos, workspaces: [] });
const projects = [project("alpha", "Alpha", ["solar"]), project("beta", "Beta", ["web"])];
const settings = (list: Project[] | undefined): Settings => ({ version: 1, repo_limits: {}, ...(list ? { projects: list } : {}) }) as Settings;

function Probe() {
  useProjectFocusSync();
  const { focus, missing } = useProjectFocus();
  const [filter] = useRunFilter();
  return (
    <p data-testid="probe" data-focus={focus} data-missing={missing ?? ""} data-repo={filter.repo ?? ""}>
      {focus}
    </p>
  );
}

const focusShown = () => screen.getByTestId("probe").dataset.focus;
const param = () => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("project");
const back = async () => {
  window.history.back();
  await settle();
};
const go = async (href: string) => {
  navigate(href);
  await settle();
};

beforeEach(() => {
  localStorage.clear();
  resetProjectFocus(null);
  forgetRunFilter();
  window.history.replaceState(null, "", "#/board");
});
afterEach(cleanup);

describe("project focus", () => {
  it("shows nothing and writes nothing without projects", async () => {
    renderWithFeed(<Probe />, { settings: settings(undefined) });
    await settle();
    expect(window.location.hash).toBe("#/board");
    expect(focusShown()).toBe("all");
    expect(localStorage.getItem(PROJECT_KEY)).toBeNull();
  });

  it("writes the focus into an entry without project=, and Back after the first switch restores it", async () => {
    renderWithFeed(<Probe />, { settings: settings(projects) });
    await settle();
    expect(window.location.hash).toBe("#/board?project=all");
    await act(async () => switchFocus("alpha"));
    await settle();
    expect(focusShown()).toBe("alpha");
    expect(localStorage.getItem(PROJECT_KEY)).toBe("alpha");
    await act(async () => switchFocus("beta"));
    await settle();
    await back();
    expect(focusShown()).toBe("alpha");
    await back();
    expect(focusShown()).toBe("all");
    expect(param()).toBe("all");
    window.history.forward();
    await settle();
    expect(focusShown()).toBe("alpha");
  });

  it("writes the focus into the entry before the first switch also when the sync has not run", async () => {
    const view = renderWithFeed(<p />, { settings: settings(projects) });
    resetProjectFocus("beta");
    window.history.replaceState(null, "", "#/fleet");
    await act(async () => switchFocus("alpha"));
    await settle();
    expect(param()).toBe("alpha");
    view.unmount();
    renderWithFeed(<Probe />, { settings: settings(projects) });
    await back();
    expect(window.location.hash).toBe("#/fleet?project=beta");
    expect(focusShown()).toBe("beta");
  });

  it("keeps the focus for a link that drops project=, with the run filter", async () => {
    window.history.replaceState(null, "", "#/board?project=beta&repo=web");
    renderWithFeed(<Probe />, { settings: settings(projects) });
    await settle();
    await go("#/fleet");
    expect(param()).toBe("beta");
    expect(screen.getByTestId("probe").dataset.repo).toBe("web");
    await back();
    expect(focusShown()).toBe("beta");
  });

  it("opens a deep link to a run of another project without moving the focus, and names the run's project", async () => {
    localStorage.setItem(PROJECT_KEY, "alpha");
    resetProjectFocus("alpha");
    window.history.replaceState(null, "", "#/runs/w1");
    const r = run({ id: "w1", repo: "web" });
    renderWithFeed(
      <>
        <Probe />
        <RunProject run={r} />
      </>,
      { runs: [r], settings: settings(projects) },
    );
    await settle();
    expect(focusShown()).toBe("alpha");
    expect(window.location.hash).toBe("#/runs/w1?project=alpha");
    const link = screen.getByTestId("run-project-link");
    expect(link.textContent).toBe("In project Beta");
    await act(async () => link.click());
    await settle();
    expect(focusShown()).toBe("beta");
    expect(window.location.hash).toBe("#/runs/w1?project=beta");
    await back();
    expect(focusShown()).toBe("alpha");
  });

  it("falls back to All projects for an id that names no project, and says so", async () => {
    window.history.replaceState(null, "", "#/board?project=gone-1");
    renderWithFeed(<Probe />, { settings: settings(projects) });
    await settle();
    expect(focusShown()).toBe("all");
    expect(param()).toBe("all");
    expect(screen.getByTestId("probe").dataset.missing).toBe("gone-1");
  });

  it("keeps the remembered focus when a link names an unknown project", async () => {
    localStorage.setItem(PROJECT_KEY, "beta");
    resetProjectFocus("beta");
    window.history.replaceState(null, "", "#/board?project=zzz-1");
    renderWithFeed(<Probe />, { settings: settings(projects) });
    await settle();
    expect(focusShown()).toBe("all");
    expect(localStorage.getItem(PROJECT_KEY)).toBe("beta");
  });

  it("names a project deleted while the page is open, and forgets the focus when the last project is gone", async () => {
    localStorage.setItem(PROJECT_KEY, "beta");
    resetProjectFocus("beta");
    window.history.replaceState(null, "", "#/board?project=beta");
    const view = renderWithFeed(
      <>
        <Probe />
        <MissingFocusNote />
      </>,
      { settings: settings(projects) },
    );
    await settle();
    act(() => view.socket.receive({ type: "settings", settings: settings([projects[0] as Project]) }));
    await settle();
    expect(focusShown()).toBe("all");
    expect(screen.getByTestId("project-missing").textContent).toContain("The project Beta does not exist");
    expect(localStorage.getItem(PROJECT_KEY)).toBe("all");
    act(() => view.socket.receive({ type: "settings", settings: settings([]) }));
    await settle();
    expect(window.location.hash).toBe("#/board");
    expect(localStorage.getItem(PROJECT_KEY)).toBeNull();
    expect(screen.queryByTestId("project-missing")).toBeNull();
  });

  it("opens the remembered focus on a bare hash, and All projects for a remembered project that was deleted", async () => {
    resetProjectFocus("beta");
    window.history.replaceState(null, "", "#/");
    const view = renderWithFeed(<Probe />, { settings: settings(projects) });
    await settle();
    expect(window.location.hash).toBe("#/?project=beta");
    view.unmount();
    resetProjectFocus("deleted-9");
    window.history.replaceState(null, "", "#/");
    renderWithFeed(<Probe />, { settings: settings(projects) });
    await settle();
    expect(focusShown()).toBe("all");
    expect(screen.getByTestId("probe").dataset.missing).toBe("deleted-9");
  });
});
