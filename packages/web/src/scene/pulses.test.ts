import { describe, expect, it } from "vitest";
import type { GraphPulse, PulseClass } from "../graph/model.ts";
import { createPulseScheduler, pulseDirection, schedulePulses } from "./pulses.ts";

const pulse = (cursor: number, nodeId: string, kind: PulseClass = "read", parent: string | null = "main"): GraphPulse => ({
  cursor,
  nodeId,
  linkId: parent === null ? null : `${parent}>${nodeId}`,
  kind,
  ts: "2026-12-13T09:00:00Z",
});

describe("schedulePulses", () => {
  it("does not replay the window that existed on mount", () => {
    const s = createPulseScheduler(3);
    const window = [pulse(1, "a"), pulse(2, "b"), pulse(3, "c")];
    expect(schedulePulses(s, window, 3, 0)).toEqual([]);
  });

  it("starts only pulses newer than the last one animated, once", () => {
    const s = createPulseScheduler(2);
    const window = [pulse(1, "a"), pulse(2, "b"), pulse(3, "c"), pulse(4, "d")];
    expect(schedulePulses(s, window, 4, 1000).map((p) => p.cursor)).toEqual([3, 4]);
    expect(schedulePulses(s, window, 4, 1016)).toEqual([]);
    expect(s.lastCursor).toBe(4);
  });

  it("keeps one pulse per link per slot, the newest", () => {
    const s = createPulseScheduler(0);
    const burst = [pulse(1, "a", "read"), pulse(2, "a", "shell"), pulse(3, "a", "edit"), pulse(4, "b")];
    const out = schedulePulses(s, burst, 4, 0, { slotMs: 100, maxNew: 64 });
    expect(out.map((p) => [p.cursor, p.kind])).toEqual([
      [3, "edit"],
      [4, "read"],
    ]);
    // Still inside the slot of link main>a: dropped.
    expect(schedulePulses(s, [pulse(5, "a")], 5, 50, { slotMs: 100, maxNew: 64 })).toEqual([]);
    expect(schedulePulses(s, [pulse(6, "a")], 6, 120, { slotMs: 100, maxNew: 64 })).toHaveLength(1);
  });

  it("caps the number of new pulses per call", () => {
    const s = createPulseScheduler(0);
    const many = Array.from({ length: 50 }, (_, i) => pulse(i + 1, `n${i}`));
    const out = schedulePulses(s, many, 50, 0, { slotMs: 100, maxNew: 10 });
    expect(out.map((p) => p.cursor)).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
  });

  it("follows the graph back in time without animating", () => {
    const s = createPulseScheduler(10);
    expect(schedulePulses(s, [pulse(4, "a")], 4, 0)).toEqual([]);
    expect(s.lastCursor).toBe(4);
    expect(schedulePulses(s, [pulse(4, "a"), pulse(5, "a")], 5, 10).map((p) => p.cursor)).toEqual([5]);
  });

  it("sends results to the parent, spawns away from it, and flashes nodes without a link", () => {
    expect(pulseDirection(pulse(1, "a", "read"))).toBe("in");
    expect(pulseDirection(pulse(1, "a", "spawn"))).toBe("out");
    expect(pulseDirection(pulse(1, "main", "shell", null))).toBe("flash");
  });
});
