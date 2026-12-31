// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFY_KEY, NOTIFY_MINE_KEY } from "../../notify.ts";
import { MUTE_KEY } from "../../projects/mute.ts";
import { run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import type { Settings } from "@brt/protocol";
import { AuthContext } from "../shared/useAuth.ts";
import { useBrowserNotifications, useDocumentTitle, type ShowNote } from "./useAttention.ts";
import { resetProjectFocus, useProjectFocusSync } from "./useProjectFocus.ts";

const projects = { version: 1, repo_limits: {}, templates: [], projects: [{ id: "alpha", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] }] } as Settings;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function Title() {
  useDocumentTitle();
  return null;
}

function Notes({ show }: { show: ShowNote }) {
  useBrowserNotifications(show);
  return null;
}

describe("document title", () => {
  it("counts the runs that need the user", () => {
    const { socket } = renderWithFeed(<Title />, { runs: [run({ id: "a", state: "to_evaluate" }), run({ id: "b", state: "needs_attention" }), run({ id: "c" })] });
    expect(document.title).toBe("(2) BRT Orchestrator");
    act(() => {
      socket.receive({ type: "run", run: run({ id: "a", state: "delivered" }) });
      socket.receive({ type: "run", run: run({ id: "b", state: "running" }) });
    });
    expect(document.title).toBe("BRT Orchestrator");
  });

  it("counts every run that needs the user, whatever project is in focus", async () => {
    resetProjectFocus(null);
    window.history.replaceState(null, "", "#/board?project=alpha");
    function Focused() {
      useProjectFocusSync();
      useDocumentTitle();
      return null;
    }
    renderWithFeed(<Focused />, { runs: [run({ id: "a", repo: "web", state: "to_evaluate" }), run({ id: "b", repo: "web", state: "needs_attention" })], settings: projects });
    await act(() => new Promise((r) => setTimeout(r, 10)));
    expect(window.location.hash).toBe("#/board?project=alpha");
    expect(document.title).toBe("(2) BRT Orchestrator");
  });
});

describe("browser notifications", () => {
  beforeEach(() => {
    vi.stubGlobal("Notification", { permission: "granted" });
    localStorage.setItem(NOTIFY_KEY, "1");
  });

  it("notifies a run of another project than the one in focus", async () => {
    resetProjectFocus(null);
    window.history.replaceState(null, "", "#/board?project=alpha");
    const show = vi.fn<ShowNote>();
    function Focused() {
      useProjectFocusSync();
      useBrowserNotifications(show);
      return null;
    }
    const { socket } = renderWithFeed(<Focused />, { runs: [run({ id: "w", repo: "web" })], settings: projects });
    await act(() => new Promise((r) => setTimeout(r, 10)));
    act(() => socket.receive({ type: "run", run: run({ id: "w", repo: "web", state: "to_evaluate" }) }));
    expect(window.location.hash).toBe("#/board?project=alpha");
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("shows one note per live change and none for the replay after a reconnect", () => {
    const show = vi.fn<ShowNote>();
    const { socket, net } = renderWithFeed(<Notes show={show} />, { runs: [run({ state: "to_evaluate" })] });
    expect(show).not.toHaveBeenCalled();
    act(() => socket.receive({ type: "run", run: run({ state: "running" }) }));
    act(() => socket.receive({ type: "run", run: run({ state: "needs_attention", attention_reason: "turn ended with an error" }) }));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith("Needs attention: list the test files", "turn ended with an error", "r1");

    act(() => {
      socket.drop();
      net.runTimers();
    });
    const again = net.sockets[1];
    if (!again) throw new Error("no reconnect");
    act(() => {
      again.open();
      again.receive({ type: "run", run: run({ state: "failed", attention_reason: "changed while away" }) });
      again.receive({ type: "ready" });
    });
    expect(show).toHaveBeenCalledTimes(1);
    act(() => again.receive({ type: "run", run: run({ state: "delivered" }) }));
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("gives no note for a muted project and still counts its run in the title; a mute of a deleted project is ignored", async () => {
    localStorage.setItem(MUTE_KEY, JSON.stringify(["alpha"]));
    const show = vi.fn<ShowNote>();
    function Both() {
      useBrowserNotifications(show);
      useDocumentTitle();
      return null;
    }
    const { socket } = renderWithFeed(<Both />, { runs: [run({ id: "a", repo: "solar" }), run({ id: "w", repo: "web" })], settings: projects });
    act(() => socket.receive({ type: "run", run: run({ id: "a", repo: "solar", state: "to_evaluate" }) }));
    expect(show).not.toHaveBeenCalled();
    expect(document.title).toBe("(1) BRT Orchestrator");
    act(() => socket.receive({ type: "run", run: run({ id: "w", repo: "web", state: "needs_attention" }) }));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[2]).toBe("w");
    expect(document.title).toBe("(2) BRT Orchestrator");
    // Alpha deleted: its stored mute names no project, so the run is in Other and notifies.
    act(() => socket.receive({ type: "settings", settings: { ...projects, projects: [] } }));
    act(() => socket.receive({ type: "run", run: run({ id: "a", repo: "solar", state: "failed" }) }));
    expect(show).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(MUTE_KEY)).toBe(JSON.stringify(["alpha"]));
  });

  it("counts the same runs for every user, also with notes only for the own runs", () => {
    localStorage.setItem(NOTIFY_MINE_KEY, "1");
    const show = vi.fn<ShowNote>();
    const start = [run({ id: "a" }), run({ id: "b", started_by: { login: "aaaaaaaa", user: "ana", name: "Ana" } })];
    const titles = [undefined, { id: "ana", name: "Ana" }, { id: "ben", name: "Ben" }].map((user) => {
      const { socket, unmount } = renderWithFeed(
        <AuthContext.Provider value={{ required: true, user, logout: async () => undefined }}>
          <Title />
          <Notes show={show} />
        </AuthContext.Provider>,
        { runs: start },
      );
      act(() => start.forEach((r) => socket.receive({ type: "run", run: { ...r, state: "to_evaluate" } })));
      const got = [document.title, show.mock.calls.map((c) => c[2])];
      show.mockClear();
      unmount();
      return got;
    });
    expect(titles).toEqual([["(2) BRT Orchestrator", ["a", "b"]], ["(2) BRT Orchestrator", ["b"]], ["(2) BRT Orchestrator", []]]);
  });

  it("stays quiet when the user did not turn it on", () => {
    localStorage.removeItem(NOTIFY_KEY);
    const show = vi.fn<ShowNote>();
    const { socket } = renderWithFeed(<Notes show={show} />, { runs: [run()] });
    act(() => socket.receive({ type: "run", run: run({ state: "failed" }) }));
    expect(show).not.toHaveBeenCalled();
  });
});
