// @vitest-environment jsdom
import type { Settings } from "@brt/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { AuthContext } from "./ui/shared/useAuth.ts";
import { LANDING_KEY } from "./landing.ts";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { FeedProvider } from "./feed/react.tsx";
import { createFeedStore } from "./feed/store.ts";
import { fakeNetwork, machine, run } from "./testing/fixtures.ts";
import { settleHistory } from "./testing/history.ts";
import { renderWithFeed } from "./testing/render.tsx";
import { forgetRunFilter } from "./ui/shared/useRunFilter.ts";

const flags = vi.hoisted(() => ({ webgl: true, reducedMotion: false, sceneFails: false }));

vi.mock("./scene/webgl.ts", () => ({
  webglAvailable: () => flags.webgl,
  prefersReducedMotion: () => flags.reducedMotion,
}));

vi.mock("./scene/fleet/FleetScenePage.tsx", () => ({
  default: () => {
    if (flags.sceneFails) throw new Error("WebGL context lost");
    return <p>fleet scene</p>;
  },
}));

beforeEach(async () => {
  flags.webgl = true;
  flags.reducedMotion = false;
  flags.sceneFails = false;
  localStorage.clear();
  forgetRunFilter();
  window.location.hash = "#/";
  vi.stubGlobal("fetch", async () => new Response("[]", { status: 200 }));
  // jsdom fires hashchange as a later task. Without this wait, the event of this reset (or of a hash an earlier test
  // set) arrives in the middle of the next test, where the runs panel takes it for a link that was followed.
  await settleHistory();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const showsBoard = () => document.querySelector("[data-testid=board]") !== null;

describe("landing page", () => {
  it("is the board without a stored choice, also when WebGL works", () => {
    renderWithFeed(<App />, { runs: [run()] });
    expect(showsBoard()).toBe(true);
    expect(screen.queryByText("fleet scene")).toBeNull();
  });

  it("is the fleet scene when the person chose it and WebGL works", async () => {
    localStorage.setItem(LANDING_KEY, "scene");
    renderWithFeed(<App />, { runs: [run()] });
    expect(await screen.findByText("fleet scene")).toBeTruthy();
    const pages = within(screen.getByRole("navigation", { name: "Pages" }));
    expect(pages.getByRole("link", { name: "Board" }).getAttribute("href")).toBe("#/board");
    expect(pages.getByRole("link", { name: "Scene" }).getAttribute("aria-current")).toBe("page");
  });

  it("is the board without WebGL, also when the scene was chosen", () => {
    flags.webgl = false;
    localStorage.setItem(LANDING_KEY, "scene");
    renderWithFeed(<App />, { runs: [run()] });
    expect(showsBoard()).toBe(true);
  });

  it("follows the stored choice and remembers the last page opened", () => {
    localStorage.setItem(LANDING_KEY, "board");
    renderWithFeed(<App />, { runs: [run()] });
    expect(showsBoard()).toBe(true);
    cleanup();
    window.location.hash = "#/scene";
    renderWithFeed(<App />, { runs: [run()] });
    expect(localStorage.getItem(LANDING_KEY)).toBe("scene");
  });

  it("falls back to the board when the scene fails", async () => {
    flags.sceneFails = true;
    localStorage.setItem(LANDING_KEY, "scene");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    renderWithFeed(<App />, { runs: [run()] });
    expect(await screen.findByText(/The 3D scene stopped with an error: WebGL context lost/)).toBeTruthy();
    expect(showsBoard()).toBe(true);
  });
});

describe("app shell", () => {
  const openRuns = () => {
    fireEvent.click(screen.getByRole("button", { name: "Runs" }));
    return within(screen.getByRole("dialog", { name: "Runs" }));
  };

  it("moves the focus past the top bar to the page", () => {
    renderWithFeed(<App />, { runs: [run()] });
    fireEvent.click(screen.getByRole("button", { name: "Skip to the page" }));
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  it("names each page in the top bar, marks the open one and says how many runs need the person", () => {
    window.location.hash = "#/fleet";
    renderWithFeed(<App />, { runs: [run({ state: "to_evaluate" })], machines: [machine()] });
    const pages = within(screen.getByRole("navigation", { name: "Pages" }));
    expect(pages.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["#/board", "#/scene", "#/fleet", "#/memory", "#/settings"]);
    expect(pages.getByRole("link", { name: /^Board/ }).textContent).toBe("Board1 needs you");
    expect(pages.getByRole("link", { name: /^Fleet/ }).textContent).toContain("1 of 1 online");
    expect(pages.getAllByRole("link").filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.getAttribute("href"))).toEqual(["#/fleet"]);
    expect(within(document.querySelector("[data-slot=topbar]") as HTMLElement).getByRole("link", { name: "New run" }).getAttribute("href")).toBe("#/new");
  });

  it("shows no count while no run waits", () => {
    renderWithFeed(<App />, { runs: [run()] });
    expect(within(screen.getByRole("navigation", { name: "Pages" })).getByRole("link", { name: "Board" }).textContent).toBe("Board");
  });

  it("opens the runs and what the system does over the page, and gives the focus back on Escape", async () => {
    renderWithFeed(<App />, { runs: [run(), run({ id: "r2", state: "to_evaluate", prompt: "Review me" })] });
    expect(screen.queryByTestId("run-list")).toBeNull();
    const button = screen.getByRole("button", { name: "Runs" });
    button.focus();
    const panel = openRuns();
    expect(panel.getByText("Review me")).toBeTruthy();
    const line = panel.getByRole("region", { name: "System status" });
    expect(line.textContent).toContain("1 run working");
    expect(line.textContent).toContain("1 needs you");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(button));
  });

  it("moves the focus to the page after a run is opened from the runs panel", async () => {
    renderWithFeed(<App />, { runs: [run({ id: "r9", state: "to_evaluate", prompt: "Review me" })] });
    const link = openRuns().getByText("Review me").closest("a");
    if (!link) throw new Error("no link");
    act(() => {
      window.location.hash = link.getAttribute("href") ?? "";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
  });

  it("closes the runs panel on a link to the page that is open already", async () => {
    window.location.hash = "#/runs/r9";
    renderWithFeed(<App />, { runs: [run({ id: "r9", prompt: "Review me" })] });
    const row = openRuns().getByText("Review me").closest("a");
    expect(row?.getAttribute("aria-current")).toBe("page");
    fireEvent.click(row as Element);
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says on every page that the connection is lost, with the time of the last frame", () => {
    const { socket } = renderWithFeed(<App />, { runs: [run()] });
    const state = screen.getByTestId("connection");
    expect(state.textContent).toBe("Live");
    expect(state.className).toContain("sr-only");
    act(() => socket.drop());
    expect(state.textContent).toMatch(/^Reconnecting, as of \d\d:\d\d$/);
    expect(state.className).not.toContain("sr-only");
    expect(state.getAttribute("role")).toBe("status");
  });

  const at = "2026-12-20T10:00:00.000Z";
  const automatic: Settings = {
    repo_limits: {},
    templates: [],
    auto_delivery: {
      repos: {
        solar: {
          enabled: true,
          max_changed_lines: 400,
          max_files: 15,
          protected_paths: [],
          merge_method: "squash",
          changed_at: at,
          changed_by: { login: "3f9a0c21", name: "Ann" },
          binding: { project: { forge: "github", host: "github.com", path: "acmeco/solar" }, machines: [{ id: "m1", enrolled_at: at }] },
        },
      },
      workspaces: {},
    },
  };

  // The server merges only with a login.
  const signedIn = (
    <AuthContext.Provider value={{ required: true, logout: async () => undefined }}>
      <App />
    </AuthContext.Provider>
  );

  it.each(["#/board", "#/scene", "#/fleet", "#/memory", "#/settings", "#/new", "#/needs-you", "#/runs/r1", "#/runs/r1?tab=graph"])("has the stop of all automatic deliveries one click away on %s", async (hash) => {
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST") posts.push(url);
      return new Response("[]", { status: 200 });
    });
    window.location.hash = hash;
    renderWithFeed(signedIn, { runs: [run()], settings: automatic, mode: "on" });
    const stop = screen.getByRole("button", { name: "Stop all automatic deliveries" });
    expect(screen.getByRole("main").contains(stop)).toBe(false);
    expect(stop.closest("[hidden], [inert], [data-state=closed]")).toBeNull();
    await act(async () => void fireEvent.click(stop));
    expect(posts).toEqual(["/api/auto-delivery/stop"]);
  });

  it("keeps the stop at hand while the runs panel lies over the page", () => {
    renderWithFeed(signedIn, { runs: [run()], settings: automatic, mode: "on" });
    expect(openRuns().getByRole("button", { name: "Stop all automatic deliveries" })).toBeTruthy();
  });
});

describe("the stale feed flag", () => {
  it("is not set during the first connect, only after a connection was lost", () => {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x/api/feed", ...net });
    store.start();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FeedProvider store={store}>
          <TooltipProvider>
            <App />
          </TooltipProvider>
        </FeedProvider>
      </QueryClientProvider>,
    );
    const stale = () => document.documentElement.hasAttribute("data-feed-stale");
    expect(stale()).toBe(false);
    act(() => {
      net.sockets[0]?.open();
      net.sockets[0]?.receive({ type: "ready" });
    });
    expect(stale()).toBe(false);
    act(() => net.sockets[0]?.drop());
    expect(stale()).toBe(true);
    act(() => {
      net.runTimers();
      net.sockets[1]?.open();
    });
    expect(stale()).toBe(false);
  });
});
