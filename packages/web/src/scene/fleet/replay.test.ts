import type { StoredEvent } from "@brt/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { covers } from "./Scrubber.tsx";
import { replayFleet } from "./model.ts";
import { buildReplayIndex, countAt, fetchEventsPage, loadEvents, replayStateAt, replayStateAtCursor, type FetchPage } from "./replay.ts";
import { createFleetSample } from "./sample.ts";

const sample = createFleetSample({ machines: 5, runs: 30, needs: 4, historyMs: 40 * 60_000, seed: 3 });
const events = sample.events();

describe("replay index", () => {
  const index = buildReplayIndex(events, 250);
  const all = index.machines.map((id) => ({ id, name: id }));

  it("gives the same state at a cursor as a full replay", () => {
    const n = events.length;
    for (const i of [0, 1, 249, 250, 251, Math.floor(n / 3), Math.floor(n / 2), n - 1]) {
      const cursor = events[i]?.cursor ?? 0;
      expect(replayStateAtCursor(index, cursor)).toEqual(replayFleet(events, { cursor }, all));
    }
  });

  it("gives the same state at a time as a full replay", () => {
    for (const f of [0.1, 0.5, 0.9]) {
      const t = index.start + (index.end - index.start) * f;
      expect(replayStateAt(index, t)).toEqual(replayFleet(events, { time: t }, all));
    }
  });

  it("does not change the snapshots when a state is read", () => {
    const copy = JSON.stringify(index.snapshots);
    replayStateAt(index, index.end);
    replayStateAt(index, index.start + 1000);
    expect(JSON.stringify(index.snapshots)).toBe(copy);
  });

  it("marks when runs started to need the human and when they were delivered", () => {
    const needs = index.ticks.filter((t) => t.kind === "needs");
    const delivered = index.ticks.filter((t) => t.kind === "delivered");
    const runs = sample.runs();
    expect(delivered.length).toBe(runs.filter((r) => r.state === "delivered").length);
    expect(needs.length).toBeGreaterThanOrEqual(runs.filter((r) => r.state === "to_evaluate" || r.state === "needs_attention").length);
    expect(index.ticks.every((t, i) => i === 0 || t.time >= (index.ticks[i - 1]?.time ?? 0))).toBe(true);
  });

  it("finds the events at or before a time", () => {
    expect(countAt(index, index.start - 1)).toBe(0);
    expect(countAt(index, index.end)).toBe(events.length);
  });

  it("keeps every machine of the history and the names it is given", () => {
    const early = replayStateAt(index, index.start - 1, [{ id: "m01", name: "atlas" }]);
    expect(early.platforms.map((p) => p.id).sort()).toEqual([...index.machines].sort());
    expect(early.clusters).toEqual([]);
    expect(early.platforms.find((p) => p.id === "m01")?.name).toBe("atlas");
  });
});

describe("loadEvents", () => {
  const pager =
    (all: readonly StoredEvent[], calls: number[]): FetchPage =>
    async (after, limit) => {
      calls.push(after);
      return all.filter((e) => e.cursor > after).slice(0, limit);
    };

  it("reads pages after the last cursor until a short page", async () => {
    const calls: number[] = [];
    const seen: number[] = [];
    const out = await loadEvents(0, (n) => seen.push(n), new AbortController().signal, pager(events, calls));
    expect(out.map((e) => e.cursor)).toEqual(events.map((e) => e.cursor));
    expect(calls.length).toBe(Math.floor(events.length / 2000) + 1);
    expect(seen.at(-1)).toBe(events.length);
  });

  it("keeps only the newest events above the limit", async () => {
    const max = 2500;
    const out = await loadEvents(0, () => undefined, new AbortController().signal, pager(events, []), max);
    expect(events.length).toBeGreaterThan(max);
    expect(out.map((e) => e.cursor)).toEqual(events.slice(-max).map((e) => e.cursor));
  });

  it("drops entries that are not stored events and stops when the cursor does not move", async () => {
    const junk = [{ cursor: "x" }, null, events[0]];
    const out = await loadEvents(0, () => undefined, new AbortController().signal, async () => junk);
    expect(out).toHaveLength(1);
    const stuck = Array.from({ length: 2000 }, () => ({ nope: true }));
    await expect(loadEvents(0, () => undefined, new AbortController().signal, async () => stuck)).rejects.toThrow("did not move forward");
    await expect(loadEvents(0, () => undefined, new AbortController().signal, async () => ({}))).rejects.toThrow("not a list");
  });
});

describe("time window", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("passes since to every page", async () => {
    const seen: (number | undefined)[] = [];
    const page: FetchPage = async (after, limit, _signal, since) => {
      seen.push(since);
      return events.filter((e) => e.cursor > after).slice(0, limit);
    };
    await loadEvents(0, () => undefined, new AbortController().signal, page, undefined, 1234);
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen)).toEqual(new Set([1234]));
  });

  it("asks the server for the window with carry=state, and without one for the old query", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return { status: 200, ok: true, json: async () => [] };
    });
    await fetchEventsPage(5, 100, new AbortController().signal);
    await fetchEventsPage(5, 100, new AbortController().signal, Date.parse("2026-03-01T12:00:00Z"));
    expect(urls[0]).toBe("/api/events?after=5&limit=100");
    expect(urls[1]).toBe("/api/events?after=5&limit=100&since=2026-03-01T12%3A00%3A00.000Z&carry=state");
  });

  it("knows when the loaded window covers a range", () => {
    expect(covers(null, 100)).toBe(true);
    expect(covers(null, null)).toBe(true);
    expect(covers(100, 200)).toBe(true);
    expect(covers(300, 200)).toBe(false);
    expect(covers(100, null)).toBe(false);
  });
});
