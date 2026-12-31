// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StoredEvent, type Run } from "@brt/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repoRoot } from "@brt/testkit/sources";
import { FeedProvider } from "../../feed/react.tsx";
import { createFeedStore } from "../../feed/store.ts";
import { fakeNetwork, machine, run, stored } from "../../testing/fixtures.ts";
import { RunView } from "./RunView.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// The stored events of a ticket run whose sessions are the recorded streams of the test kit.
const recorded = readFileSync(join(repoRoot, "packages/testkit/fixtures/ticket-run.events.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => StoredEvent.parse(JSON.parse(line)));

function show(over: Partial<Run>, events: StoredEvent[]) {
  const net = fakeNetwork();
  const store = createFeedStore({ url: "ws://x/api/feed", ...net });
  store.start();
  const socket = net.sockets[0];
  if (!socket) throw new Error("no socket");
  act(() => {
    socket.open();
    socket.receive({ type: "machine", machine: machine() });
    socket.receive({ type: "run", run: run(over) });
    socket.receive({ type: "ready" });
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FeedProvider store={store}>
        <RunView runId={over.id ?? "r1"} tab="stats" />
      </FeedProvider>
    </QueryClientProvider>,
  );
  act(() => {
    for (const e of events) socket.receive({ type: "event", event: e });
  });
}

const cells = (row: HTMLElement): string[] => within(row).getAllByRole("cell").map((c) => c.textContent ?? "");

describe("Stats view", () => {
  it("shows tokens, cost and time per stage and the tools with their call counts for a recorded ticket run", () => {
    show({ id: "r-recorded", kind: "ticket", state: "delivered", ticket: { number: 12 }, updated_at: "2026-12-14T09:03:00.000Z" }, recorded);
    expect(screen.getByRole("tab", { name: "Stats" }).getAttribute("aria-selected")).toBe("true");
    const rows = screen.getAllByTestId("stats-stage").map(cells);
    expect(rows.map((r) => r[0])).toEqual(["Prepare", "Prepare (base commit)", "Build", "Check, 2 rounds", "Build (fix)", "Review", "You"]);
    // Stage, time, turn time, turns, tokens, cost, cache hits, tool calls.
    expect(rows[2]).toEqual(["Build", "20s", "~$0.48", "14s", "1", "90.9k", "53%", "3"]);
    expect(rows[3]).toEqual(["Check, 2 rounds", "55s", "No session at this station"]);
    expect(rows[4]).toEqual(["Build (fix)", "4s", "<$0.01", "1s", "1", "20.9k", "99%", "0"]);
    expect(rows[5]).toEqual(["Review", "12s", "<$0.01", "8s", "1", "94.9k", "57%", "4"]);
    expect(rows[6]?.[1]).toBe("0ms so far");

    expect(screen.getAllByTestId("stats-tool").map(cells)).toEqual([
      ["Bash", "2", "1", "1"],
      ["Agent", "2", "0", "0"],
      ["Read", "2", "0", "0"],
      ["ToolSearch", "1", "0", "0"],
    ]);
    const total = screen.getByTestId("stats-total").textContent ?? "";
    expect(total).toContain("3 turns");
    expect(total).toContain("tokens for ~$0.50, an estimate and not a bill");
    expect(total).toContain("7 tool calls: 1 failed, 1 denied.");

    fireEvent.click(screen.getByRole("button", { name: "Show tokens by kind and tools per station" }));
    const implement = within(screen.getByTestId("stats-detail")).getAllByRole("row").map((r) => r.textContent ?? "").find((t) => t.startsWith("Build"));
    expect(implement).toContain("Bash");
  });

  it("counts the open stage of a run that waits for the human up to now", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T09:03:12.000Z"));
    show({ id: "r-recorded", kind: "ticket", state: "to_evaluate", ticket: { number: 12 } }, recorded);
    const evaluate = screen.getAllByTestId("stats-stage").map(cells).find((r) => r[0] === "You");
    expect(evaluate?.[1]).toBe("1m 00s so far");
  });

  it("marks the tokens of a cut turn as a lower bound, and reads a stored run without usage", () => {
    const stoppedRun = [
      stored(1, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "default" }),
      stored(2, { type: "tool.started", tool_use_id: "t1", name: "Read", input: {} }),
      stored(3, { type: "usage.updated", usage: { input_tokens: 1200, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.2, incomplete: true } }),
      stored(4, { type: "session.ended", outcome: "stopped" }),
    ];
    show({ state: "failed" }, stoppedRun);
    expect(cells(screen.getByTestId("stats-stage"))).toEqual(["Session", "not reported", "at least ~$0.20", "no turn ended", "0", "at least 1.2k", "0%", "1"]);
    expect(screen.getByTestId("stats-total").textContent).toContain("at least ~$0.20");
    cleanup();

    show({ id: "r2", state: "failed" }, [stored(1, { type: "message.user", text: "hi", source: "human" }, { run_id: "r2" })]);
    expect(screen.getByText("No numbers yet")).toBeTruthy();
    expect(screen.getByText(/No session has reported tokens, turns or tool calls in this run yet\./)).toBeTruthy();
  });
});
