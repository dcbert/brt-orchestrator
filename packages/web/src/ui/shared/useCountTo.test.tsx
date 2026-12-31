// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { Run, Usage } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCalm } from "../../motion.ts";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { RunView } from "../run/RunView.tsx";

let frames: FrameRequestCallback[] = [];
let clock = 0;
const flushFrames = (ms: number) => {
  clock += ms;
  const due = frames.splice(0);
  for (const f of due) f(clock);
};

beforeEach(() => {
  frames = [];
  clock = 0;
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
  window.location.hash = "#/runs/r1";
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setCalm(false);
});

const usage = (cost: number, over: Partial<Usage> = {}): Usage => ({ input_tokens: 10_000, output_tokens: 2_000, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost, ...over });
const working = (u: Usage, over: Partial<Run> = {}) => run({ usage: u, ...over });
const costText = () => within(screen.getByTestId("live-numbers")).getByText("Cost").nextElementSibling?.textContent ?? "";
const counting = () => screen.queryAllByTestId("counting").length > 0;

function open(u: Usage) {
  const view = renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [working(u)] });
  frames = [];
  return view;
}

describe("useCountTo in the run header", () => {
  it("does not count on the first paint", () => {
    open(usage(0.4));
    expect(counting()).toBe(false);
    expect(costText()).toBe("~$0.40 estimate");
    expect(frames).toHaveLength(0);
  });

  it("counts to exactly the new figure with every mark in place, then stops", () => {
    const { socket } = open(usage(0.4, { incomplete: true }));
    act(() => socket.receive({ type: "run", run: working(usage(1.0, { incomplete: true })) }));
    expect(counting()).toBe(true);
    const seen = new Set<string>();
    for (let i = 0; i < 60 && frames.length > 0; i++) {
      act(() => flushFrames(16));
      const text = costText();
      expect(text).toMatch(/^at least ~\$\d\.\d\d/);
      expect(text).toContain("estimate");
      const shown = screen.queryByTestId("counting")?.querySelector("[aria-hidden]")?.textContent;
      if (shown) seen.add(shown);
    }
    expect(counting()).toBe(false);
    expect(frames).toHaveLength(0);
    expect(costText()).toBe("at least ~$1.00 estimate");
    expect([...seen].every((s) => /^\$\d\.\d\d$/.test(s))).toBe(true);
    expect(seen.size).toBeGreaterThan(3);
  });

  it("gives screen readers the final figure only, without a live region", () => {
    const { socket } = open(usage(0.4));
    act(() => socket.receive({ type: "run", run: working(usage(0.9)) }));
    const count = screen.getByTestId("counting");
    expect(count.querySelector("[aria-hidden=true]")).not.toBeNull();
    expect(count.querySelector(".sr-only")?.textContent).toBe("$0.90");
    expect(count.getAttribute("data-final")).toBe("$0.90");
    expect(count.closest("[aria-live]")).toBeNull();
  });

  it("changes at once when the figure falls, in calm mode, and in a snapshot after a reconnect", () => {
    const { socket, net } = open(usage(0.8));
    act(() => socket.receive({ type: "run", run: working(usage(0.5)) }));
    expect(counting()).toBe(false);
    expect(costText()).toBe("~$0.50 estimate");

    act(() => setCalm(true));
    act(() => socket.receive({ type: "run", run: working(usage(0.7)) }));
    expect(counting()).toBe(false);
    expect(costText()).toBe("~$0.70 estimate");
    act(() => setCalm(false));

    act(() => {
      socket.drop();
      net.runTimers();
      const next = net.sockets[1];
      next?.open();
      next?.receive({ type: "run", run: working(usage(2.0)) });
      next?.receive({ type: "ready" });
    });
    expect(counting()).toBe(false);
    expect(costText()).toBe("~$2.00 estimate");
  });

  it("shows the tokens of the newest frame in the details, in their usual format", async () => {
    const { socket } = open(usage(0.4));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const tokens = within(await screen.findByRole("dialog", { name: "Details of the run" }));
    expect(tokens.getByText("Tokens").nextElementSibling?.textContent).toBe("12.0k");
    act(() => socket.receive({ type: "run", run: working(usage(0.4, { input_tokens: 30_000 })) }));
    expect(tokens.getByText("Tokens").nextElementSibling?.textContent).toBe("32.0k");
  });
});
