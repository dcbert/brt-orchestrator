// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScrubberBar, useReplay } from "./Scrubber.tsx";
import type { FetchPage } from "./replay.ts";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");
const HOUR = 3_600_000;

const stored = (cursor: number, at: number) => ({
  cursor,
  envelope: { v: 1, origin: "runner", machine_id: "m1", run_id: "r1", session_id: null, agent_id: null, seq: cursor, ts: new Date(at).toISOString(), event: { type: "log", level: "info", message: "x" } },
});

type Call = { after: number; since: number | undefined };

function pager(calls: Call[], gate?: { release: () => void; wait: Promise<void> }): FetchPage {
  return async (after, _limit, _signal, since) => {
    calls.push({ after, since });
    if (gate) await gate.wait;
    return [stored(after + 1, NOW - 30 * 60_000)];
  };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: NOW }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const opened = async (fetchPage: FetchPage) => {
  const hook = renderHook(() => useReplay(fetchPage));
  act(() => hook.result.current.enter());
  await waitFor(() => expect(hook.result.current.index).not.toBeNull());
  await waitFor(() => expect(hook.result.current.loading).toBeNull());
  return hook;
};

describe("useReplay window", () => {
  it("asks for the selected range and counts the window back from now", async () => {
    const calls: Call[] = [];
    const { result } = await opened(pager(calls));
    expect(calls).toEqual([{ after: 0, since: NOW - 6 * HOUR }]);
    expect(result.current.window).toEqual([NOW - 6 * HOUR, NOW]);
    expect(result.current.t).toBe(NOW);
  });

  it("loads again with the wider since when a wider range is chosen, and not for a narrower one", async () => {
    const calls: Call[] = [];
    const { result } = await opened(pager(calls));
    act(() => result.current.setRange("1h"));
    expect(calls).toHaveLength(1);
    expect(result.current.window).toEqual([NOW - HOUR, NOW]);
    act(() => result.current.setRange("24h"));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ after: 0, since: NOW - 24 * HOUR });
    await waitFor(() => expect(result.current.loading).toBeNull());
    act(() => result.current.setRange("all"));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]).toEqual({ after: 0, since: undefined });
  });

  it("reads only newer events when the replay opens again with the window covered", async () => {
    const calls: Call[] = [];
    const fetchPage = pager(calls);
    const { result } = await opened(fetchPage);
    act(() => result.current.leave());
    act(() => result.current.enter());
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ after: 1, since: NOW - 6 * HOUR });
  });

  it("restarts the first load with the wider since when the range changes during it", async () => {
    const calls: Call[] = [];
    let release = (): void => {};
    const wait = new Promise<void>((r) => (release = r));
    const fetchPage = pager(calls, { release, wait });
    const hook = renderHook(() => useReplay(fetchPage));
    act(() => hook.result.current.enter());
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => hook.result.current.setRange("24h"));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ after: 0, since: NOW - 24 * HOUR });
    release();
    await waitFor(() => expect(hook.result.current.index).not.toBeNull());
    expect(hook.result.current.window).toEqual([NOW - 24 * HOUR, NOW]);
  });
});

describe("ScrubberBar with an empty window", () => {
  it("keeps the range buttons and tells which range is empty", async () => {
    const calls: Call[] = [];
    const fetchPage: FetchPage = async (after, _l, _s, since) => {
      calls.push({ after, since });
      return [];
    };
    const hook = renderHook(() => useReplay(fetchPage));
    act(() => hook.result.current.enter());
    await waitFor(() => expect(hook.result.current.loading).toBeNull());
    const view = render(<ScrubberBar replay={hook.result.current} colors={{ needs: "#f00", delivered: "#0f0" }} />);
    expect(screen.getByText("No events in the last 6 h. Choose a wider range.")).toBeTruthy();
    const group = screen.getByRole("group", { name: "Range" });
    expect(group.querySelectorAll("button")).toHaveLength(4);
    act(() => fireEvent.click(screen.getByRole("button", { name: "All" })));
    await waitFor(() => expect(calls.at(-1)).toEqual({ after: 0, since: undefined }));
    await waitFor(() => expect(hook.result.current.loading).toBeNull());
    view.rerender(<ScrubberBar replay={hook.result.current} colors={{ needs: "#f00", delivered: "#0f0" }} />);
    expect(screen.getByText("No stored events yet.")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Range" })).toBeTruthy();
  });
});
