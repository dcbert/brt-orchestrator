import { EventEnvelope, PROTOCOL_VERSION, type Event, type Machine, type Run, type Stage, type StoredEvent } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { buildFleetState, FINAL_WINDOW_MS, isFinal, isWorking, replayFleet, stageStatuses, type FleetCluster, type FleetState, type StageStatus } from "./model.ts";
import { coreShape } from "./style.ts";

// A recorded-like history: ticket run A on m1 fails its first gate round, is fixed and waits for evaluation;
// ticket run B on m2 needs attention after a failed implement turn; prompt run P on m1 ends its turn.
const T0 = Date.parse("2026-12-13T10:00:00Z");
let cursor = 0;
const seqs = new Map<string, number>();
const history: StoredEvent[] = [];
function ev(run: string, machine: string | null, sec: number, event: Event, origin: "runner" | "orchestrator" = "orchestrator", agent: string | null = null) {
  const key = `${run}/${origin}`;
  const seq = seqs.get(key) ?? 0;
  seqs.set(key, seq + 1);
  history.push({
    cursor: ++cursor,
    envelope: { v: PROTOCOL_VERSION, origin, machine_id: machine, run_id: run, session_id: origin === "runner" ? `s-${run}` : null, agent_id: agent, seq, ts: new Date(T0 + sec * 1000).toISOString(), event },
  });
  return cursor;
}
const state = (s: Run["state"]): Event => ({ type: "run.state_changed", state: s });
const start = (stage: Stage, round?: number): Event => ({ type: "stage.started", stage, ...(round !== undefined ? { round } : {}) });
const end = (stage: Stage, outcome: "passed" | "failed" | "skipped", round?: number): Event => ({ type: "stage.ended", stage, outcome, ...(round !== undefined ? { round } : {}) });
const verdict = (round: number, passed: boolean): Event => ({ type: "gates.verdict", round, passed, verdicts: [{ gate_id: "unit", required: true, verdict: passed ? "passed" : "failed", new_failures: [], fixed: [] }] });

ev("A", null, 0, state("queued"));
ev("B", null, 1, state("queued"));
ev("P", null, 2, state("queued"));
ev("A", "m1", 3, state("preparing"));
ev("A", "m1", 3, start("prepare"));
ev("A", "m1", 4, { type: "ticket.fetched", repo: "o/r", number: 12, title: "show the stage list", body: "", labels: [], ticket_key: "GH" }, "runner");
ev("B", "m2", 5, state("preparing"));
ev("B", "m2", 5, start("prepare"));
ev("A", "m1", 10, end("prepare", "passed"));
ev("A", "m1", 10, start("baseline", 0));
ev("A", "m1", 11, { type: "gate.started", gate_id: "unit", round: 0 }, "runner");
const cBaseline = ev("A", "m1", 20, end("baseline", "passed", 0));
ev("A", "m1", 20, start("implement"));
ev("A", "m1", 20, state("running"));
ev("P", "m1", 21, state("preparing"));
ev("P", "m1", 22, { type: "message.user", text: "Count the test files\nand more", source: "human" });
ev("P", "m1", 22, state("running"));
ev("A", "m1", 25, { type: "agent.started", agent_type: "Explore", parent_agent_id: null }, "runner", "ag1");
ev("A", "m1", 26, { type: "tool.started", tool_use_id: "t1", name: "Read", input: {} }, "runner", "ag1");
const cAgent = ev("A", "m1", 27, { type: "usage.updated", usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.12 } }, "runner");
ev("B", "m2", 28, end("prepare", "passed"));
ev("B", "m2", 28, start("implement"));
ev("B", "m2", 28, state("running"));
ev("A", "m1", 30, { type: "agent.ended", outcome: "completed" }, "runner", "ag1");
ev("A", "m1", 40, end("implement", "passed"));
ev("A", "m1", 40, start("gates", 1));
const cGates1 = ev("A", "m1", 41, { type: "gate.started", gate_id: "unit", round: 1 }, "runner");
ev("A", "m1", 50, verdict(1, false));
const cFailed = ev("A", "m1", 50, end("gates", "failed", 1));
ev("A", "m1", 50, start("fix", 1));
ev("B", "m2", 55, end("implement", "failed"));
const cAttention = ev("B", "m2", 55, { type: "run.state_changed", state: "needs_attention", reason: "turn ended with outcome error" });
ev("A", "m1", 60, end("fix", "passed", 1));
ev("A", "m1", 60, start("gates", 2));
ev("A", "m1", 70, verdict(2, true));
ev("A", "m1", 70, end("gates", "passed", 2));
ev("A", "m1", 70, start("review"));
ev("P", "m1", 75, state("to_evaluate"));
ev("A", "m1", 80, end("review", "passed"));
ev("A", "m1", 80, start("evaluate"));
const cEnd = ev("A", "m1", 80, state("to_evaluate"));

const S: Record<StageStatus, string> = { pending: ".", current: "*", passed: "+", failed: "x", skipped: "-" };
const strip = (c: FleetCluster | undefined) => c?.stages?.map((s) => S[s]).join("") ?? null;
const run = (s: FleetState, id: string) => s.clusters.find((c) => c.runId === id);

describe("replayFleet", () => {
  it("counts a run that waits for its automatic merge as at work, and one that waits for a person not", () => {
    expect((["running", "merging", "to_evaluate", "delivered"] as const).map(isWorking)).toEqual([true, true, false, false]);
  });

  it("is built from protocol-valid events", () => {
    for (const e of history) expect(() => EventEnvelope.parse(e.envelope)).not.toThrow();
  });

  it("shows queued runs in the queue before any machine took them", () => {
    const s = replayFleet(history, { cursor: 3 });
    expect(s.queue).toEqual(["A", "B", "P"]);
    expect(s.platforms).toEqual([]);
    expect(s.clusters.every((c) => c.queueIndex !== null)).toBe(true);
  });

  it("follows the stages of a ticket run", () => {
    const at = (c: number) => strip(run(replayFleet(history, { cursor: c }), "A"));
    expect(at(cBaseline)).toBe("+*......");
    expect(at(cGates1)).toBe("+++*....");
    expect(at(cFailed)).toBe("+++x....");
    expect(at(cFailed + 1)).toBe("+++x*...");
    expect(at(cEnd)).toBe("++++++*.");
  });

  it("draws the gate arch from the round at work and the last verdict", () => {
    const arch = (c: number) => run(replayFleet(history, { cursor: c }), "A")?.arch;
    expect(arch(cBaseline)).toBe("none");
    expect(arch(cGates1)).toBe("running");
    expect(arch(cFailed)).toBe("failed");
    expect(arch(cEnd)).toBe("passed");
  });

  it("marks the runs that need the human and the kind of need", () => {
    const s = replayFleet(history, { cursor: cEnd });
    expect(run(s, "A")?.needsHuman).toBe("evaluate");
    expect(run(s, "B")?.needsHuman).toBe("attention");
    expect(run(s, "B")?.reason).toBe("turn ended with outcome error");
    // No baseline event in this history: a stage before the current one counts as passed.
    expect(strip(run(s, "B"))).toBe("++x.....");
    expect(run(s, "P")?.needsHuman).toBe("evaluate");
    expect(run(s, "P")?.stages).toBeNull();
    expect(s.summary).toMatchObject({ needs: 3, working: 0, queued: 0, machinesOnline: null });
    expect(replayFleet(history, { cursor: cAttention - 1 }).summary.needs).toBe(0);
  });

  it("puts runs on the machine of their events and counts the runs at work", () => {
    const s = replayFleet(history, { cursor: cAgent });
    expect(s.platforms.map((p) => [p.id, p.slotsUsed, p.slotLimit, p.online])).toEqual([
      ["m1", 2, null, null],
      ["m2", 1, null, null],
    ]);
    expect(run(s, "A")?.machineId).toBe("m1");
    expect(run(s, "A")?.title).toBe("#12 show the stage list");
    expect(run(s, "P")?.title).toBe("Count the test files");
    expect(run(s, "A")?.agents).toBe(1);
    expect(run(s, "A")?.costUsd).toBe(0.12);
    expect(run(s, "A")?.activity).toBeGreaterThan(0);
  });

  it("can stop at a time instead of a cursor", () => {
    const byTime = replayFleet(history, { time: T0 + 50_000 });
    const byCursor = replayFleet(history, { cursor: cFailed + 1 });
    expect(byTime.clusters).toEqual(byCursor.clusters);
  });
});

const iso = (ms: number) => new Date(ms).toISOString();
const NOW = T0 + 3_600_000;
function liveRun(id: string, patch: Partial<Run>): Run {
  return {
    id,
    kind: "ticket",
    repo: "r",
    machine_id: null,
    session_id: null,
    state: "queued",
    labels: [],
    priority: 0,
    created_at: iso(T0),
    updated_at: iso(T0),
    ...patch,
  };
}
function machine(id: string, patch: Partial<Machine> = {}): Machine {
  return {
    id,
    hostname: `host-${id}`,
    labels: [],
    repos: ["r"],
    capacity: 4,
    online: true,
    enabled: true,
    draining: false,
    last_seen: iso(NOW),
    runner_version: "1",
    capabilities: ["ticket"],
    active_runs: [],
    ...patch,
  };
}

describe("buildFleetState", () => {
  const machines = [machine("m2", { draining: true, slot_limit: 2 }), machine("m1"), machine("m3", { online: false, enabled: false })];
  const runs = [
    liveRun("q-old", { created_at: iso(T0 + 1000) }),
    liveRun("q-high", { created_at: iso(T0 + 5000), priority: 5 }),
    liveRun("q-new", { created_at: iso(T0 + 9000) }),
    liveRun("w", { machine_id: "m1", state: "running", stage: "gates", fix_rounds: 1, gates_passed: false, ticket: { number: 7 }, ticket_title: "fix it" }),
    liveRun("e", { machine_id: "m2", state: "to_evaluate", stage: "evaluate", gates_passed: true }),
    liveRun("n", { machine_id: "m2", state: "needs_attention", stage: "review", attention_reason: "the reviewer found 1 blocker(s)" }),
    liveRun("d-recent", { machine_id: "m1", state: "delivered", stage: "deliver", updated_at: iso(NOW - 60_000), pr_state: "open" }),
    liveRun("d-old", { machine_id: "m1", state: "delivered", updated_at: iso(NOW - FINAL_WINDOW_MS - 1) }),
    liveRun("p", { kind: "prompt", prompt: "List the env vars", machine_id: "m1", state: "running" }),
  ];
  const s = buildFleetState(machines, runs, {}, NOW);

  it("orders the queue by priority, then age", () => {
    expect(s.queue).toEqual(["q-high", "q-old", "q-new"]);
    expect(run(s, "q-old")?.queueIndex).toBe(1);
  });

  it("describes each machine with its slots against the effective limit", () => {
    expect(s.platforms.map((p) => [p.name, p.slotsUsed, p.slotLimit, p.online, p.enabled, p.draining])).toEqual([
      ["host-m1", 2, 4, true, true, false],
      ["host-m2", 0, 2, true, true, true],
      ["host-m3", 0, 4, false, false, false],
    ]);
    expect(s.summary).toEqual({ machines: 3, machinesOnline: 2, working: 2, terminals: 0, needs: 2, queued: 3 });
    const watched = buildFleetState(machines, [...runs, liveRun("t", { kind: "terminal", machine_id: "m1", state: "running" })], {}, NOW);
    expect(watched.summary).toMatchObject({ working: 2, terminals: 1 });
  });

  it("derives stages and the arch from the run record when no events are loaded", () => {
    expect(strip(run(s, "w"))).toBe("+++*....");
    expect(run(s, "w")?.arch).toBe("running");
    expect(run(s, "w")?.title).toBe("#7 fix it");
    expect(run(s, "w")?.activity).toBeNull();
    expect(strip(run(s, "e"))).toBe("++++-+*.");
    expect(run(s, "e")?.arch).toBe("passed");
    expect(strip(run(s, "n"))).toBe("++++-x..");
    expect(run(s, "n")?.reason).toBe("the reviewer found 1 blocker(s)");
    expect(run(s, "p")?.stages).toBeNull();
    expect(run(s, "p")?.title).toBe("List the env vars");
  });

  it("times a waiting run from waits_since and ignores a stale waits_since on a run that does not wait", () => {
    const state = buildFleetState(
      [machine("m1")],
      [
        liveRun("late", { machine_id: "m1", state: "to_evaluate", waits_since: iso(NOW - 50_000), updated_at: iso(NOW - 1000) }),
        liveRun("early", { machine_id: "m1", state: "needs_attention", waits_since: iso(NOW - 90_000), updated_at: iso(NOW - 500) }),
        liveRun("old", { machine_id: "m1", state: "to_evaluate", updated_at: iso(NOW - 70_000) }),
        liveRun("busy", { machine_id: "m1", state: "running", waits_since: iso(NOW - 99_000), updated_at: iso(NOW - 2000) }),
      ],
      {},
      NOW,
    );
    const waiting = state.clusters.filter((c) => c.needsHuman !== null).sort((a, b) => a.changedAt - b.changedAt).map((c) => c.runId);
    expect(waiting).toEqual(["early", "old", "late"]);
    expect(run(state, "busy")?.changedAt).toBe(NOW - 2000);
  });

  it("takes delivered runs off the platforms and keeps the recent ones at the exit", () => {
    expect(run(s, "d-recent")).toBeUndefined();
    expect(run(s, "d-old")).toBeUndefined();
    expect(s.exit.runs.map((r) => r.runId)).toEqual(["d-recent"]);
  });

  it("refines a run with its events: stage results, activity and subagents", () => {
    const events = history.filter((e) => e.envelope.run_id === "A" && e.cursor <= cFailed + 1);
    const a = liveRun("A", { machine_id: "m1", state: "running", stage: "fix", fix_rounds: 1, gates_passed: false });
    const withEvents = buildFleetState([machine("m1")], [a], { A: events }, T0 + 60_000);
    expect(strip(run(withEvents, "A"))).toBe("+++x*...");
    expect(run(withEvents, "A")?.arch).toBe("failed");
    expect(run(withEvents, "A")?.activity).toBeGreaterThan(0);
  });
});

describe("stageStatuses", () => {
  it("skips the fix stage of a run that needed no fix", () => {
    expect(stageStatuses("review", "running", null, 0).map((s) => S[s]).join("")).toBe("++++-*..");
  });
});

describe("terminal sessions", () => {
  const term = (id: string, state: Run["state"], patch: Partial<Run> = {}) => liveRun(id, { kind: "terminal", machine_id: "m1", state, updated_at: iso(NOW - 60_000), ...patch });

  it("shows a running and an ended session on their machine with no slot, stage ring or gate arch", () => {
    const s = buildFleetState([machine("m1", { active_runs: ["term-a"] })], [term("term-a", "running"), term("term-b", "ended")], {}, NOW);
    expect(s.platforms[0]?.slotsUsed).toBe(0);
    for (const id of ["term-a", "term-b"]) {
      const c = run(s, id);
      expect(c?.kind).toBe("terminal");
      expect(c?.stages).toBeNull();
      expect(c?.arch).toBe("none");
      expect(c?.needsHuman).toBeNull();
      expect(c?.queueIndex).toBeNull();
      expect(coreShape(c as FleetCluster)).toBe("prism");
    }
    expect(run(s, "term-a")?.title).toBe("terminal session in r");
  });

  it("treats an ended session like the other final states and drops it after a while", () => {
    expect(isFinal("ended")).toBe(true);
    const s = buildFleetState([machine("m1")], [term("term-old", "ended", { updated_at: iso(NOW - FINAL_WINDOW_MS - 1) })], {}, NOW);
    expect(run(s, "term-old")).toBeUndefined();
  });

  it("knows a terminal run in a replay by its id and counts no slot for it", () => {
    const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
    const env = (seq: number, event: Event): StoredEvent => ({
      cursor: 1000 + seq,
      envelope: { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m9", run_id: "term-s1", session_id: "s1", agent_id: null, seq, ts: at(seq), event },
    });
    const s = replayFleet([env(0, { type: "session.started", model: "m", cwd: "/home/a/r", permission_mode: "default" }), env(1, { type: "message.user", text: "look at the logs", source: "human" })], { cursor: 2000 });
    expect(run(s, "term-s1")?.kind).toBe("terminal");
    expect(run(s, "term-s1")?.title).toBe("look at the logs");
    expect(s.platforms.find((p) => p.id === "m9")?.slotsUsed).toBe(0);
    expect(s.platforms.find((p) => p.id === "m9")?.sandbox).toBeNull();
  });

  it("takes the kind of a run from run_kind of its events, and the id prefix only when it is absent", () => {
    const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
    const env = (runId: string, seq: number, over: Record<string, unknown>): StoredEvent => ({
      cursor: 1000 + seq,
      envelope: { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m9", run_id: runId, session_id: "s1", agent_id: null, seq, ts: at(seq), event: { type: "log", level: "info", message: "x" }, ...over },
    });
    const s = replayFleet([env("watched", 0, { run_kind: "terminal" }), env("term-old", 1, {}), env("term-prompt", 2, { run_kind: "prompt" }), env("plain", 3, {})], { cursor: 2000 });
    expect(run(s, "watched")?.kind).toBe("terminal");
    expect(run(s, "term-old")?.kind).toBe("terminal");
    expect(run(s, "term-prompt")?.kind).toBe("prompt");
    expect(run(s, "plain")?.kind).toBe("prompt");
  });

  it("shows the folder of a terminal run from the run record, else from session.started in a replay", () => {
    const live = buildFleetState([machine("m1")], [term("term-a", "running", { cwd: "/home/dev/solar" }), term("term-b", "running")], {}, NOW);
    expect(run(live, "term-a")?.folder).toBe("/home/dev/solar");
    expect(run(live, "term-b")?.folder).toBeNull();
    const env = (event: Event): StoredEvent => ({
      cursor: 1,
      envelope: { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m9", run_id: "term-s1", session_id: "s1", agent_id: null, seq: 0, ts: new Date(T0).toISOString(), event },
    });
    const replay = replayFleet([env({ type: "session.started", model: "m", cwd: "/home/a/r", permission_mode: "default" })], { cursor: 2000 });
    expect(run(replay, "term-s1")?.folder).toBe("/home/a/r");
  });

  it("carries the sandbox report of each machine, \"none\" when the runner sent nothing", () => {
    const s = buildFleetState([machine("m1", { sandbox: { gates: true, sessions: false, dedicated_user: true } }), machine("m2")], [], {}, NOW);
    expect(s.platforms.map((p) => p.sandbox)).toEqual([{ gates: true, sessions: false, dedicated_user: true }, "none"]);
  });
});

describe("a run that ended while it waited", () => {
  it("keeps its place next to the machine in a replay", () => {
    const at = (state: Run["state"], n: number): StoredEvent => ({
      cursor: n,
      envelope: { v: PROTOCOL_VERSION, origin: "orchestrator", machine_id: "m1", run_id: "w", session_id: null, agent_id: null, seq: n, ts: iso(T0 + n * 1000), event: { type: "run.state_changed", state } },
    });
    const place = (...states: Run["state"][]) => replayFleet(states.map((s, i) => at(s, i + 1)), { cursor: 99 }).clusters[0]?.position;
    expect(place("running", "to_evaluate", "discarded")).toEqual(place("running", "to_evaluate"));
    expect(place("running", "discarded")).toEqual(place("running"));
    expect(place("running", "to_evaluate", "running", "discarded")).toEqual(place("running"));
  });
});
