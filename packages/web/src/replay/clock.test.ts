import type { Event, StoredEvent } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { stored } from "../testing/fixtures.ts";
import { advance, buildTimeline, cursorAt, EMPTY_TIMELINE, fraction, timeOfCursor } from "./clock.ts";

const T0 = Date.parse("2026-12-13T10:00:00.000Z");
const at = (cursor: number, sec: number, event: Event = { type: "log", level: "info", message: "" }, agent: string | null = null): StoredEvent => {
  const e = stored(cursor, event, { agent_id: agent });
  return { ...e, envelope: { ...e.envelope, ts: new Date(T0 + sec * 1000).toISOString() } };
};
const turnEnd: Event = { type: "turn.ended", outcome: "success" };

describe("replay clock", () => {
  const events = [at(3, 0), at(5, 2), at(9, 2, turnEnd), at(10, 1), at(12, 10, turnEnd, "a1"), at(14, 70, turnEnd)];
  const tl = buildTimeline([...events].reverse());

  it("builds a monotonic timeline in cursor order with turn-end marks of the main agent", () => {
    expect(tl.cursors).toEqual([3, 5, 9, 10, 12, 14]);
    expect(tl.times.map((t) => (t - T0) / 1000)).toEqual([0, 2, 2, 2, 10, 70]);
    expect(tl.start).toBe(T0);
    expect(tl.end).toBe(T0 + 70_000);
    expect(tl.turnEnds.map((t) => (t - T0) / 1000)).toEqual([2, 70]);
  });

  it("maps a time to the newest cursor at or before it", () => {
    expect(cursorAt(tl, T0 - 1)).toBe(0);
    expect(cursorAt(tl, T0)).toBe(3);
    expect(cursorAt(tl, T0 + 1999)).toBe(3);
    expect(cursorAt(tl, T0 + 2000)).toBe(10);
    expect(cursorAt(tl, T0 + 69_000)).toBe(12);
    expect(cursorAt(tl, T0 + 999_000)).toBe(14);
    expect(timeOfCursor(tl, 12)).toBe(T0 + 10_000);
    expect(timeOfCursor(tl, 11)).toBe(T0 + 2000);
  });

  it("advances by wall time times speed, jumps long quiet stretches and stops at the end", () => {
    expect(advance(tl, T0, 500, 4)).toBe(T0 + 2000);
    // From 10 s the next event is 60 s away: at 1x the viewer would wait a minute, so the clock jumps.
    expect(advance(tl, T0 + 10_000, 100, 1, 1500)).toBe(T0 + 70_000 - 1500 + 100);
    expect(advance(tl, T0 + 10_000, 100, 60, 1500)).toBe(T0 + 16_000);
    expect(advance(tl, T0 + 69_000, 10_000, 1)).toBe(tl.end);
  });

  it("handles an empty and a one-instant timeline", () => {
    expect(buildTimeline([])).toBe(EMPTY_TIMELINE);
    expect(cursorAt(EMPTY_TIMELINE, 5)).toBe(0);
    expect(advance(EMPTY_TIMELINE, 0, 100, 1)).toBe(0);
    const one = buildTimeline([at(1, 0), at(2, 0)]);
    expect(fraction(one, one.start)).toBe(1);
    expect(fraction(tl, T0 + 35_000)).toBeCloseTo(0.5);
    expect(fraction(tl, T0 - 5)).toBe(0);
  });
});
