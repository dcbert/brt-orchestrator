import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedServerFrame, PROTOCOL_VERSION, REDACTED, StoredEvent, type Event, type EventEnvelope, type FeedActivity, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { FIXTURES, loadFixture } from "@brt/testkit";
import { activityTarget, cut } from "./activity.ts";
import { ACTIVITY_INTERVAL_MS, Orchestrator, type FeedClient, type RunnerConn } from "./orchestrator.ts";
import { Store } from "../store/store.ts";

type Hello = Extract<RunnerFrame, { type: "hello" }>;

class Feed implements FeedClient {
  readonly subscriptions = new Set<string>();
  frames: FeedServerFrame[] = [];
  send(frame: FeedServerFrame): void {
    expect(FeedServerFrame.safeParse(frame).success).toBe(true);
    this.frames.push(frame);
  }
  activity(): FeedActivity[] {
    return this.frames.filter((f): f is FeedActivity => f.type === "activity");
  }
}

// tool.started events of the recorded ticket run, in their order.
const recordedTools = (loadFixture(FIXTURES.ticketRun) as unknown[])
  .map((line) => StoredEvent.parse(line).envelope.event)
  .filter((e): e is Extract<Event, { type: "tool.started" }> => e.type === "tool.started");

describe("activity frames of the feed", () => {
  let store: Store;
  let orchestrator: Orchestrator;
  let conn: RunnerConn;
  let sent: ServerFrame[];
  let seq: number;

  const emit = (runId: string, event: Event, ts = new Date().toISOString()) => {
    const envelope: EventEnvelope = { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m1", run_id: runId, session_id: "s1", agent_id: null, seq: seq++, ts, event };
    orchestrator.runnerEvents(conn, "m1", [{ envelope }]);
  };

  const startRun = (): string => {
    const run = orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "x", labels: [], limits: {}, priority: 0 });
    const start = sent.find((f) => f.type === "command" && f.command.type === "run.start");
    if (start?.type !== "command") throw new Error("no run.start");
    orchestrator.runnerCommandResult({ type: "command.result", command_id: start.command_id, ok: true });
    emit(run.id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "default" });
    expect(store.getRun(run.id)?.state).toBe("running");
    return run.id;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    store = new Store(":memory:");
    orchestrator = new Orchestrator({ store, sharedToken: "t", lostRunGraceMs: 60_000 });
    sent = [];
    seq = 0;
    conn = { send: (frame) => (sent.push(frame), true), close: () => {} };
    const hello: Hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: ["solar"], capacity: 2, capabilities: ["ticket"] };
    expect(orchestrator.runnerHello(conn, hello, { kind: "shared" })).toBe(true);
  });

  afterEach(() => {
    orchestrator.close();
    store.close();
    vi.useRealTimers();
  });

  it("sends one frame to a client that did not subscribe to the run, and stores nothing", () => {
    const feed = new Feed();
    orchestrator.addFeed(feed);
    const runId = startRun();
    const before = store.eventsAfter(runId, 0).length;
    const read = recordedTools.find((t) => t.name === "Read");
    if (!read) throw new Error("the recorded run has no Read call");
    emit(runId, read);
    expect(feed.subscriptions.size).toBe(0);
    expect(feed.activity()).toHaveLength(1);
    expect(feed.activity()[0]).toMatchObject({ run_id: runId, tool: "Read", target: activityTarget("Read", read.input) });
    expect(feed.frames.filter((f) => f.type === "event")).toEqual([]);
    expect(store.eventsAfter(runId, 0).length).toBe(before + 1);
    expect(store.eventsAfter(runId, 0).map((e) => e.envelope.event.type)).not.toContain("activity");
  });

  it("sends at most two frames for 20 tool calls within 2 s, and the last one is the last tool", () => {
    const feed = new Feed();
    orchestrator.addFeed(feed);
    const runId = startRun();
    for (let i = 0; i < 20; i++) {
      const tool = recordedTools[i % recordedTools.length];
      if (!tool) throw new Error("no recorded tool");
      emit(runId, { ...tool, tool_use_id: `t${i}`, ...(i === 19 ? { name: "Edit", input: { file_path: "/w/src/last.ts" } } : {}) });
      vi.advanceTimersByTime(90);
    }
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    const frames = feed.activity();
    expect(frames.length).toBeLessThanOrEqual(2);
    expect(frames.at(-1)).toMatchObject({ tool: "Edit", target: "last.ts" });
  });

  it("gives a new feed client the known activities after the run frames, and forgets them when the run stops working", () => {
    const runId = startRun();
    emit(runId, { type: "tool.started", tool_use_id: "t1", name: "Grep", input: { pattern: "x" } });
    const late = new Feed();
    orchestrator.addFeed(late);
    const types = late.frames.map((f) => f.type);
    expect(types.indexOf("activity")).toBeGreaterThan(types.lastIndexOf("run"));
    expect(types.indexOf("activity")).toBeLessThan(types.indexOf("ready"));
    expect(late.activity()).toEqual([expect.objectContaining({ run_id: runId, tool: "Grep" })]);
    expect(late.activity()[0]).not.toHaveProperty("target");

    emit(runId, { type: "turn.ended", outcome: "success" });
    expect(store.getRun(runId)?.state).toBe("to_evaluate");
    const after = new Feed();
    orchestrator.addFeed(after);
    expect(after.activity()).toEqual([]);
  });

  it("dates a call by the server's clock, so a runner clock that is off does not change the age", () => {
    const feed = new Feed();
    orchestrator.addFeed(feed);
    const runId = startRun();
    const runnerClock = Date.now() - 5 * 60_000;
    orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date(runnerClock).toISOString(), active_runs: [runId] });
    emit(runId, { type: "tool.started", tool_use_id: "t1", name: "Grep", input: {} }, new Date(runnerClock).toISOString());
    expect(feed.activity()).toEqual([expect.objectContaining({ tool: "Grep", at: new Date(Date.now()).toISOString() })]);
    expect(feed.activity()[0]).not.toHaveProperty("late");
  });

  it("marks a backlog of the runner as late, with its own time, and never lets an older call replace a newer one", () => {
    const feed = new Feed();
    orchestrator.addFeed(feed);
    const runId = startRun();
    orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [runId] });
    const old = Date.now() - 3 * 60_000;
    emit(runId, { type: "tool.started", tool_use_id: "t1", name: "Read", input: { file_path: "/w/a.ts" } }, new Date(old).toISOString());
    expect(feed.activity()).toEqual([expect.objectContaining({ tool: "Read", late: true, at: new Date(old).toISOString() })]);
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    emit(runId, { type: "tool.started", tool_use_id: "t2", name: "Edit", input: { file_path: "/w/b.ts" } });
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    emit(runId, { type: "tool.started", tool_use_id: "t0", name: "Bash", input: {} }, new Date(old - 60_000).toISOString());
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    expect(feed.activity().map((f) => [f.tool, f.late === true])).toEqual([
      ["Read", true],
      ["Edit", false],
    ]);
  });

  it("names the end of the shown call, and an end that is not known when the turn ends first", () => {
    const feed = new Feed();
    orchestrator.addFeed(feed);
    const runId = startRun();
    emit(runId, { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "pytest" } });
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    emit(runId, { type: "tool.finished", tool_use_id: "other", is_error: false, output: "", truncated: false });
    expect(feed.activity()).toHaveLength(1);
    emit(runId, { type: "tool.finished", tool_use_id: "t1", is_error: false, output: "ok", truncated: false });
    expect(feed.activity().at(-1)).toMatchObject({ tool: "Bash", ended_at: new Date(Date.now()).toISOString() });
    expect(feed.activity().at(-1)).not.toHaveProperty("end_unknown");

    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    emit(runId, { type: "tool.started", tool_use_id: "t2", name: "Edit", input: { file_path: "/w/c.ts" } });
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    emit(runId, { type: "policy.denied", tool_use_id: "t2", name: "Edit", reason: "no" });
    expect(feed.activity().at(-1)).toMatchObject({ tool: "Edit", ended_at: expect.any(String) });

    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    emit(runId, { type: "tool.started", tool_use_id: "t3", name: "Read", input: { file_path: "/w/d.ts" } });
    vi.advanceTimersByTime(ACTIVITY_INTERVAL_MS);
    emit(runId, { type: "turn.ended", outcome: "success" });
    expect(feed.activity().at(-1)).toMatchObject({ tool: "Read", ended_at: expect.any(String), end_unknown: true });
  });

  it("names no target for a Bash call", () => {
    const feed = new Feed();
    orchestrator.addFeed(feed);
    const runId = startRun();
    emit(runId, { type: "tool.started", tool_use_id: "t1", name: "Bash", input: { command: "curl -H 'Authorization: secret' x", file_path: "/a/b.ts" } });
    expect(feed.activity()).toEqual([{ type: "activity", run_id: runId, at: expect.any(String), tool: "Bash" }]);
  });
});

describe("activityTarget", () => {
  it("keeps a clean file name of at most 80 characters from a long path with control characters", () => {
    const path = `/w/${"d/".repeat(100)}\u001b[31m\u202Eevil\u0007${"n".repeat(400)}.ts`;
    expect(path.length).toBeGreaterThan(500);
    const target = activityTarget("Edit", { file_path: path });
    expect(target).toBeDefined();
    expect(target?.length).toBeLessThanOrEqual(80);
    expect(target).toMatch(/^\[31meviln+$/u);
  });

  it("removes zero-width characters and line separators, and redacts a token in a file name", () => {
    expect(activityTarget("Write", { file_path: "/w/a\u200bb\u200c\u200d\u2060\ufeffc\u2028\u2029.ts" })).toBe("abc.ts");
    const token = `ghp_${"A".repeat(36)}`;
    const target = activityTarget("Write", { file_path: `/w/${token}.txt` });
    expect(target).not.toContain(token);
    expect(target).toBe(`${REDACTED}.txt`);
  });

  it("reads the notebook path of NotebookEdit and nothing of other tools", () => {
    expect(activityTarget("NotebookEdit", { notebook_path: "/w/a.ipynb" })).toBe("a.ipynb");
    expect(activityTarget("WebFetch", { url: "https://x/secret?token=1", file_path: "/a.ts" })).toBeUndefined();
    expect(activityTarget("Agent", { prompt: "do it" })).toBeUndefined();
    expect(activityTarget("Read", { file_path: 42 })).toBeUndefined();
  });

  it("never splits a surrogate pair", () => {
    expect(cut("ab😀", 3)).toBe("ab");
    expect(cut("ab😀", 4)).toBe("ab😀");
  });
});
