// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import type { FeedActivity, Run } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFeedStore, type RunActivity } from "../../feed/store.ts";
import { CALM_KEY, LIGHT_EVERY_MS, LIGHT_MS, MAX_LIGHTS, litCount, setCalm } from "../../motion.ts";
import { fakeNetwork, machine, run, stored } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import type * as ActivityText from "./activity-text.ts";
import { activityText, NO_ACTIVITY } from "./activity-text.ts";
import { BoardPage } from "../board/Board.tsx";
import { RunView } from "./RunView.tsx";
import { forgetRunFilter } from "../shared/useRunFilter.ts";

const renders = vi.hoisted(() => new Map<string, number>());
vi.mock("./activity-text.ts", async (original) => {
  const m = await original<typeof ActivityText>();
  return {
    ...m,
    activityParts: (...args: Parameters<typeof m.activityParts>) => {
      const key = args[0]?.tool ?? "none";
      renders.set(key, (renders.get(key) ?? 0) + 1);
      return m.activityParts(...args);
    },
  };
});

const T0 = Date.parse("2026-12-13T10:00:30.000Z");

const ticket = (id: string, over: Partial<Run> = {}) => run({ id, kind: "ticket", prompt: undefined, ticket: { number: 7 }, ticket_title: `Ticket ${id}`, stage: "implement", fix_rounds: 0, ...over });
const activity = (runId: string, tool = "Edit", target: string | null = "cli.py", over: Partial<FeedActivity> = {}): FeedActivity => ({
  type: "activity",
  run_id: runId,
  at: new Date(Date.now()).toISOString(),
  tool,
  ...(target ? { target } : {}),
  ...over,
});

const cardOf = (id: string) => {
  const el = document.querySelector<HTMLElement>(`[data-run-id="${id}"]`);
  if (!el) throw new Error(`no card ${id}`);
  return el;
};
const lit = (id: string) => cardOf(id).querySelector("[data-testid=card-stage-name]")?.hasAttribute("data-light") === true;
const line = (id: string) => cardOf(id).querySelector("[data-testid=card-activity]");

function reduceMotion(on: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: on && query.includes("reduce"), addEventListener: () => {}, removeEventListener: () => {} }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
  forgetRunFilter();
  localStorage.removeItem(CALM_KEY);
  setCalm(false);
  renders.clear();
  window.location.hash = "#/board";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setCalm(false);
});

describe("the feed store", () => {
  it("keeps the activities of the snapshot as history and marks a live one as heard", () => {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x", ...net, now: () => 1234 });
    store.start();
    const socket = net.sockets[0];
    socket?.open();
    socket?.receive({ type: "run", run: ticket("a") });
    socket?.receive(activity("a", "Read", "old.ts"));
    socket?.receive({ type: "ready" });
    expect(store.getState().activity.a).toMatchObject({ tool: "Read", target: "old.ts", heard: 0 });
    vi.advanceTimersByTime(1000);
    socket?.receive(activity("a"));
    expect(store.getState().activity.a).toMatchObject({ tool: "Edit", heard: 1234 });

    // A new snapshot replaces the list: an activity it does not name is gone, and the replay is not news.
    socket?.drop();
    expect(store.getState().status).toBe("reconnecting");
    net.runTimers();
    net.sockets[1]?.open();
    net.sockets[1]?.receive({ type: "run", run: ticket("b") });
    net.sockets[1]?.receive(activity("b", "Grep", null));
    net.sockets[1]?.receive({ type: "ready" });
    expect(store.getState().activity).toEqual({ b: { at: expect.any(String), tool: "Grep", heard: 0 } });

    net.sockets[1]?.receive({ type: "run", run: ticket("b", { state: "to_evaluate" }) });
    expect(store.getState().activity).toEqual({});
  });
});

describe("an activity frame of a newer server", () => {
  it("is cut to the limits, keeps the known fields, and a frame that still does not fit is dropped without an error", () => {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x", ...net });
    store.start();
    const socket = net.sockets[0];
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    socket?.open();
    socket?.receive({ type: "run", run: ticket("a") });
    socket?.receive({ type: "ready" });
    socket?.receive({ ...activity("a", "x".repeat(300), "y".repeat(300)), extra: { future: 1 } } as unknown as FeedActivity);
    expect(store.getState().activity.a).toMatchObject({ tool: "x".repeat(64), target: "y".repeat(80) });
    expect(store.getState().activity.a).not.toHaveProperty("extra");
    socket?.receive({ type: "activity", run_id: "a", at: "not a time", tool: "Edit" } as unknown as FeedActivity);
    expect(store.getState().activity.a?.tool).toBe("x".repeat(64));
    expect(store.getState().errors).toEqual([]);
    expect(debug).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });
});

describe("the stage light", () => {
  it("passes when a call starts, not when it ends, and not for a late call", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a")] });
    const started = activity("a");
    act(() => socket.receive(started));
    act(() => vi.advanceTimersByTime(LIGHT_EVERY_MS));
    expect(lit("a")).toBe(false);
    act(() => socket.receive({ ...started, ended_at: new Date(Date.now()).toISOString() }));
    act(() => vi.advanceTimersByTime(0));
    expect(lit("a")).toBe(false);
    expect(line("a")?.textContent).toBe("Last activity: Edited cli.py");
    act(() => socket.receive(activity("a", "Read", "old.ts", { late: true, at: new Date(Date.now() - 3 * 60_000).toISOString() })));
    act(() => vi.advanceTimersByTime(LIGHT_EVERY_MS));
    expect(lit("a")).toBe(false);
    expect(line("a")?.textContent).toBe("Last activity: Reading old.ts, 2m");
  });

  it("passes once on the current stage when a working run reports an activity on a live feed", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a"), ticket("b")] });
    expect(lit("a")).toBe(false);
    act(() => socket.receive(activity("a")));
    act(() => vi.advanceTimersByTime(0));
    expect(lit("a")).toBe(true);
    expect(lit("b")).toBe(false);
    act(() => vi.advanceTimersByTime(LIGHT_MS));
    expect(lit("a")).toBe(false);
    // Nothing moves until the next activity.
    act(() => vi.advanceTimersByTime(10 * LIGHT_EVERY_MS));
    expect(lit("a")).toBe(false);
  });

  it("does not pass for history: the snapshot after a reconnect replays an activity", () => {
    const { socket, net } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a")] });
    act(() => {
      socket.drop();
      net.runTimers();
      const next = net.sockets[1];
      next?.open();
      next?.receive({ type: "run", run: ticket("a") });
      next?.receive(activity("a"));
      next?.receive({ type: "ready" });
    });
    act(() => vi.advanceTimersByTime(LIGHT_EVERY_MS));
    expect(lit("a")).toBe(false);
    expect(line("a")?.textContent).toContain("Editing cli.py");
  });

  it("stops when the feed is cut, and the activity line shows its age instead", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a")] });
    act(() => socket.receive(activity("a")));
    act(() => vi.advanceTimersByTime(0));
    expect(lit("a")).toBe(true);
    act(() => socket.drop());
    expect(lit("a")).toBe(false);
    expect(litCount()).toBe(0);
    expect(line("a")?.textContent).toMatch(/Editing cli\.py, started just now$/);
    act(() => socket.receive(activity("a")));
    act(() => vi.advanceTimersByTime(LIGHT_EVERY_MS));
    expect(lit("a")).toBe(false);
  });

  it("is never on a run that needs a person or is queued", () => {
    const { socket } = renderWithFeed(<BoardPage />, {
      machines: [machine()],
      runs: [ticket("w", { state: "needs_input" }), ticket("e", { state: "to_evaluate", stage: "evaluate" }), ticket("q", { state: "queued", machine_id: null })],
    });
    act(() => {
      for (const id of ["w", "e", "q"]) socket.receive(activity(id));
    });
    act(() => vi.advanceTimersByTime(LIGHT_EVERY_MS));
    expect(document.querySelectorAll("[data-light]")).toHaveLength(0);
    expect(document.querySelectorAll("[data-testid=card-activity]")).toHaveLength(0);
  });

  it("passes at most once per 2.5 s on one stage, with one more pass at the end of a burst", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a")] });
    let passes = 0;
    let was = false;
    for (let t = 0; t < 2000; t += 100) {
      act(() => socket.receive(activity("a", t % 200 === 0 ? "Read" : "Edit")));
      act(() => vi.advanceTimersByTime(100));
      if (lit("a") && !was) passes += 1;
      was = lit("a");
    }
    for (let t = 0; t < 6000; t += 100) {
      act(() => vi.advanceTimersByTime(100));
      if (lit("a") && !was) passes += 1;
      was = lit("a");
    }
    expect(passes).toBe(2);
  });

  it(`lights at most ${MAX_LIGHTS} stages at once`, () => {
    const ids = Array.from({ length: 10 }, (_, i) => `r${i}`);
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine({ capacity: 10 })], runs: ids.map((id) => ticket(id)) });
    act(() => {
      for (const id of ids) socket.receive(activity(id));
    });
    act(() => vi.advanceTimersByTime(0));
    expect(document.querySelectorAll("[data-light]")).toHaveLength(MAX_LIGHTS);
    act(() => vi.advanceTimersByTime(LIGHT_MS));
    expect(litCount()).toBe(0);
  });

  it("gives the same words and no light with reduced motion or calm mode", () => {
    for (const mode of ["reduced", "calm"] as const) {
      if (mode === "reduced") reduceMotion(true);
      else setCalm(true);
      const { socket, unmount } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a")] });
      act(() => socket.receive(activity("a")));
      act(() => vi.advanceTimersByTime(LIGHT_EVERY_MS));
      expect(lit("a")).toBe(false);
      expect(cardOf("a").querySelector("[data-testid=card-stage]")?.textContent).toBe("Build");
      expect(line("a")?.textContent).toBe("Last activity: Editing cli.py");
      if (mode === "calm") expect(document.documentElement.hasAttribute("data-calm")).toBe(true);
      unmount();
      reduceMotion(false);
      setCalm(false);
    }
  });

  it("passes on the station of the run page where the run works, and on no other", () => {
    window.location.hash = "#/runs/r1";
    const { socket } = renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [ticket("r1")] });
    act(() => {
      socket.receive({ type: "event", event: stored(1, { type: "stage.started", stage: "prepare" }) });
      socket.receive({ type: "event", event: stored(2, { type: "stage.ended", stage: "prepare", outcome: "passed" }) });
      socket.receive({ type: "event", event: stored(3, { type: "stage.started", stage: "implement" }) });
    });
    act(() => socket.receive(activity("r1")));
    act(() => vi.advanceTimersByTime(0));
    const lights = [...document.querySelectorAll("[data-light]")];
    expect(lights.map((el) => el.getAttribute("data-testid"))).toEqual(["station-build"]);
    expect(lights[0]?.closest("[role=tab]")?.getAttribute("aria-current")).toBe("step");
  });

  it("does not pass on the small line: its hidden name would take room and move the page at each tool call", () => {
    window.location.hash = "#/runs/r1";
    const { socket } = renderWithFeed(<RunView runId="r1" tab="evaluate" />, { machines: [machine()], runs: [ticket("r1")] });
    act(() => {
      socket.receive({ type: "event", event: stored(1, { type: "stage.started", stage: "implement" }) });
    });
    act(() => socket.receive(activity("r1")));
    act(() => vi.advanceTimersByTime(0));
    const name = document.querySelector("[data-testid=station-build]");
    expect(name?.className).toBe("sr-only");
    expect(name?.hasAttribute("data-light")).toBe(false);
  });
});

describe("the activity line", () => {
  it("renders only the line of the run whose activity arrived", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a"), ticket("b"), run({ id: "p" })] });
    act(() => socket.receive(activity("b", "Grep", null)));
    renders.clear();
    const before = cardOf("b");
    act(() => vi.advanceTimersByTime(1000));
    renders.clear();
    act(() => socket.receive(activity("a", "Read", "model.ts")));
    expect(renders.get("Read")).toBe(1);
    expect(renders.get("Grep")).toBeUndefined();
    expect(renders.get("none")).toBeUndefined();
    expect(cardOf("b")).toBe(before);
    expect(line("a")?.textContent).toBe("Last activity: Reading model.ts");
  });

  it("has the same one-line box with and without an activity, on ticket and prompt runs", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a"), run({ id: "p" })] });
    const shape = (id: string) => {
      const el = line(id);
      return { cls: el?.className, children: el?.children.length };
    };
    const empty = { a: shape("a"), p: shape("p") };
    expect(line("a")?.textContent).toBe(`Last activity: ${NO_ACTIVITY}`);
    expect(line("a")?.className).toContain("h-5");
    act(() => {
      socket.receive(activity("a"));
      socket.receive(activity("p", "Bash", null));
    });
    expect({ a: shape("a"), p: shape("p") }).toEqual(empty);
    expect(line("p")?.textContent).toBe("Last activity: Running a command");
  });

  it("shows a file name with markup as text", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a")] });
    act(() => socket.receive(activity("a", "Edit", "<b>bold</b>.ts")));
    expect(line("a")?.textContent).toBe("Last activity: Editing <b>bold</b>.ts");
    expect(line("a")?.querySelector("b")).toBeNull();
  });

  it("says present tense while a call is open, past tense once it ended, and a neutral form when its end is not known", () => {
    const at = new Date(T0).toISOString();
    const a = (tool: string, target?: string, over: Partial<RunActivity> = {}): RunActivity => ({ at, tool, heard: 1, ...(target ? { target } : {}), ...over });
    const ended = { ended_at: new Date(T0 + 5_000).toISOString() };
    expect(activityText(a("Edit", "cli.py"), T0)).toBe("Editing cli.py");
    expect(activityText(a("Read", "model.ts"), T0)).toBe("Reading model.ts");
    expect(activityText(a("Grep"), T0)).toBe("Searching");
    expect(activityText(a("Bash"), T0 + 10 * 60_000)).toBe("Running a command, 10m");
    expect(activityText(a("Agent"), T0)).toBe("Running a subagent");
    expect(activityText(a("WebFetch"), T0)).toBe("Reading the web");
    expect(activityText(a("mcp__linear__get_issue"), T0)).toBe("Using mcp__linear__get_issue");
    expect(activityText(a("Edit", "cli.py", ended), T0 + 10_000)).toBe("Edited cli.py");
    expect(activityText(a("Edit", "cli.py", ended), T0 + 5_000 + 2 * 60_000)).toBe("Edited cli.py, 2m ago");
    expect(activityText(a("Bash", undefined, ended), T0 + 5_000 + 3 * 60_000)).toBe("Ran a command, 3m ago");
    expect(activityText(a("Edit", undefined, ended), T0 + 6_000)).toBe("Edited a file");
    expect(activityText(a("Edit", "cli.py", { ...ended, end_unknown: true }), T0 + 2 * 60_000)).toBe("Last action: edit cli.py, 2m ago");
    expect(activityText(a("Bash"), T0 + 12_000, true)).toBe("Running a command, started 12s ago");
    expect(activityText(a("Bash", undefined, ended), T0 + 17_000, true)).toBe("Ran a command, 12s ago");
    expect(activityText(undefined, T0)).toBe(NO_ACTIVITY);
  });

  it("cuts only the file name, and leaves the time out as a whole when it does not fit", () => {
    const { socket } = renderWithFeed(<BoardPage />, { machines: [machine()], runs: [ticket("a")] });
    act(() => socket.receive(activity("a", "Edit", `${"long".repeat(18)}.ts`, { at: new Date(T0 - 130_000).toISOString(), ended_at: new Date(T0 - 125_000).toISOString() })));
    const el = line("a");
    const inner = el?.lastElementChild;
    const [words, tail] = [...(inner?.children ?? [])];
    const [lead, target] = [...(words?.children ?? [])];
    // One line high: the time wraps to a second line, which is not shown.
    expect(inner?.className.split(" ")).toEqual(expect.arrayContaining(["h-5", "flex-wrap", "overflow-hidden"]));
    expect(lead?.className).toContain("shrink-0");
    expect(target?.className).toContain("truncate");
    expect(target?.className).toContain("min-w-0");
    expect(tail?.className).toContain("shrink-0");
    expect(el?.className).toContain("whitespace-nowrap");
    expect(tail?.textContent).toBe(", 2m ago");
  });
});

describe("the activity line in the run header", () => {
  const LONG = "Find why the dashboard of the GPU probe shows a wrong temperature for every second card when the machine has more than four cards and fix the report header too";

  it.each([
    ["a prompt run", run({ id: "p1", prompt: LONG }), "Build"],
    ["a ticket run", ticket("p1", { ticket_title: LONG, stage: "gates" }), "Check"],
  ])("never competes with the title: %s says it under the station where it works", (_, r, station) => {
    window.location.hash = "#/runs/p1";
    const { socket } = renderWithFeed(<RunView runId="p1" />, { machines: [machine()], runs: [r] });
    act(() => socket.receive(activity("p1", "Grep", null)));
    const lines = document.querySelectorAll("[data-testid=header-activity]");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toBe("Last activity: Searching");
    expect(lines[0]?.closest("[role=tab]")?.textContent).toMatch(new RegExp(`^${station}: working`));
    expect(lines[0]?.className.split(" ")).toEqual(expect.arrayContaining(["h-5", "min-w-0", "overflow-hidden"]));
    expect(document.querySelector("h1")?.parentElement?.querySelector("[data-testid=header-activity]")).toBeNull();
  });
});
