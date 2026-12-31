// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import type { FeedActivity, Run, Usage } from "@brt/protocol";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedProvider } from "../../feed/react.tsx";
import { createFeedStore } from "../../feed/store.ts";
import { setCalm } from "../../motion.ts";
import { fakeNetwork, machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { FleetPage } from "../fleet/Fleet.tsx";
import { StatusLine } from "./StatusLine.tsx";

let frames: FrameRequestCallback[] = [];
let clock = 0;
const flushFrames = (ms: number) => {
  clock += ms;
  for (const f of frames.splice(0)) f(clock);
};

beforeEach(() => {
  frames = [];
  clock = 0;
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setCalm(false);
});

const usage = (cost: number, over: Partial<Usage> = {}): Usage => ({ input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost, ...over });
const fleet = [machine({ id: "m1", hostname: "atlas", capacity: 3 }), machine({ id: "m2", hostname: "vega", capacity: 2 })];
const busy: Run[] = [
  run({ id: "a", usage: usage(0.5) }),
  run({ id: "b", usage: usage(0.9) }),
  run({ id: "e", state: "to_evaluate", machine_id: "m2" }),
  run({ id: "q", state: "queued", machine_id: null }),
];
const region = () => screen.getByRole("region", { name: "System status" });
const lineText = () => [...region().querySelectorAll("[data-part]")].map((p) => p.textContent).join("·");

function renderLine(runs: Run[] = busy, machines = fleet) {
  let renders = 0;
  const view = renderWithFeed(
    <Profiler id="line" onRender={() => (renders += 1)}>
      <StatusLine />
    </Profiler>,
    { runs, machines },
  );
  frames = [];
  return { ...view, renders: () => renders };
}

describe("StatusLine", () => {
  it("shows each part from the feed, in order, with links to the Board, the run and Fleet", () => {
    renderLine([...busy.filter((r) => r.id !== "e"), run({ id: "e", state: "to_evaluate", machine_id: "m2" })]);
    expect(lineText()).toBe("2 runs working·1 needs you·1 queued·2 of 5 slots in use·~$1.40 est. in working runs, open turns not counted yet");
    const links = within(region()).getAllByRole("link");
    expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["2 runs working", "#/board"],
      ["1 needs you", "#/runs/e"],
      ["1 queued", "#/board"],
      ["2 of 5 slots in use", "#/fleet"],
    ]);
  });

  it("is a labelled region with no live region in it", () => {
    renderLine();
    expect(region().tagName).toBe("SECTION");
    expect(region().closest("[aria-live]")).toBeNull();
    expect(region().querySelector("[aria-live], [role=status], [role=alert], [role=log]")).toBeNull();
  });

  it("is calm and true when the system is empty", () => {
    renderLine([], []);
    expect(lineText()).toBe("Nothing is running·No machine yet");
    expect(region().querySelector(".brt-pulse")).toBeNull();
  });

  it("is not shown before the first connection", () => {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x/api/feed", ...net });
    store.start();
    render(
      <FeedProvider store={store}>
        <StatusLine />
      </FeedProvider>,
    );
    expect(screen.queryByRole("region", { name: "System status" })).toBeNull();
    act(() => net.sockets[0]?.open());
    expect(screen.queryByRole("region", { name: "System status" })).toBeNull();
    act(() => net.sockets[0]?.receive({ type: "ready" }));
    expect(lineText()).toBe("Nothing is running·No machine yet");
  });

  it("says it is reconnecting, with the time of the last frame, mutes every part and stops; after the snapshot it is live again", () => {
    let wall = new Date(2026, 11, 13, 14, 2, 30).getTime();
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    const { socket, net, store } = renderLine();
    // The last frame arrived at 14:02; the drop is noticed at 14:09. The line is as of the last frame.
    wall = new Date(2026, 11, 13, 14, 9, 0).getTime();
    act(() => socket.drop());
    expect(lineText()).toMatch(/^Reconnecting\. As of 14:02:·2 runs working·1 needs you/);
    expect(region().hasAttribute("data-stale")).toBe(true);
    expect(region().querySelector(".brt-pulse")).toBeNull();
    expect(region().querySelector(".text-need")).toBeNull();
    expect(region().querySelectorAll("span.bg-works, span.bg-need")).toHaveLength(0);

    // A higher cost that arrives in the snapshot of the new connection does not count up.
    act(() => net.runTimers());
    const next = net.sockets[1];
    if (!next) throw new Error("no second socket");
    act(() => {
      next.open();
      for (const m of fleet) next.receive({ type: "machine", machine: m });
      for (const r of busy) next.receive({ type: "run", run: r.id === "a" ? { ...r, usage: usage(2.5) } : r });
    });
    expect(store.getState().status).toBe("live");
    expect(lineText()).toMatch(/^Reconnecting\. As of 14:02:/);
    act(() => next.receive({ type: "ready" }));
    expect(lineText()).toBe("2 runs working·1 needs you·1 queued·2 of 5 slots in use·~$3.40 est. in working runs, open turns not counted yet");
    expect(region().hasAttribute("data-stale")).toBe(false);
    expect(screen.queryByTestId("counting")).toBeNull();
    expect(frames).toHaveLength(0);
  });

  it("keeps ~ and est. next to the cost at every frame of a count, and says at least for an incomplete usage", () => {
    const { socket } = renderLine();
    act(() => socket.receive({ type: "run", run: run({ id: "a", usage: usage(1.5, { incomplete: true }) }) }));
    expect(screen.getByTestId("counting")).toBeTruthy();
    const seen: string[] = [];
    for (let i = 0; i < 60 && frames.length > 0; i++) {
      act(() => flushFrames(16));
      const shown = region().querySelector("[data-part=cost]")?.textContent ?? "";
      seen.push(shown);
    }
    expect(seen.length).toBeGreaterThan(3);
    for (const s of seen) expect(s).toMatch(/^at least ~\$\d+\.\d{2}(\$\d+\.\d{2})? est\. in working runs, open turns not counted yet$/);
    expect(region().querySelector("[data-part=cost]")?.textContent).toBe("at least ~$2.40 est. in working runs, open turns not counted yet");
    expect(screen.queryByTestId("counting")).toBeNull();
  });

  it("changes the cost at once in calm mode", () => {
    setCalm(true);
    const { socket } = renderLine();
    act(() => socket.receive({ type: "run", run: run({ id: "a", usage: usage(1.5) }) }));
    expect(screen.queryByTestId("counting")).toBeNull();
    expect(region().querySelector("[data-part=cost]")?.textContent).toBe("~$2.40 est. in working runs, open turns not counted yet");
    expect(lineText().startsWith("2 runs working·1 needs you")).toBe(true);
  });

  it("does not render for a run frame that changes no count, nor for an activity frame", () => {
    const { socket, renders } = renderLine();
    const before = renders();
    const html = region().innerHTML;
    act(() => socket.receive({ type: "run", run: { ...busy[0], updated_at: "2026-12-13T10:09:00.000Z" } as Run }));
    act(() => socket.receive({ type: "activity", run_id: "a", at: new Date().toISOString(), tool: "Edit", target: "cli.py" } satisfies FeedActivity));
    act(() => socket.receive({ type: "machine", machine: { ...fleet[0], last_seen: "2026-12-13T10:09:00.000Z" } as never }));
    expect(renders()).toBe(before);
    expect(region().innerHTML).toBe(html);
    act(() => socket.receive({ type: "run", run: run({ id: "c" }) }));
    expect(renders()).toBeGreaterThan(before);
    expect(lineText().startsWith("3 runs working")).toBe(true);
  });

  it("gives the same slots in use as the Fleet page", () => {
    vi.stubGlobal("fetch", async () => new Response("[]", { status: 200 }));
    const machines = [...fleet, machine({ id: "m3", hostname: "kestrel", capacity: 1, draining: true }), machine({ id: "m4", hostname: "forge", capacity: 4, online: false })];
    renderWithFeed(
      <>
        <FleetPage />
        <StatusLine />
      </>,
      { runs: busy, machines },
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Fleet: 2 of 6 slots in use");
    expect(region().querySelector("[data-part=slots]")?.textContent).toBe("2 of 6 slots in use, 1 draining");
  });

  it("wraps instead of cutting: every part stays, at any width", () => {
    renderLine();
    expect(region().className.split(" ")).toContain("flex-wrap");
    expect(region().className).not.toMatch(/overflow-hidden|whitespace-nowrap/);
    expect([...region().querySelectorAll("[data-part]")].map((p) => p.getAttribute("data-part"))).toEqual(["working", "needs", "queued", "slots", "cost"]);
    expect(region().querySelector("[inert]")).toBeNull();
  });
});
