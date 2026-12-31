import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type Event, type Run, type RunState } from "@brt/protocol";
import { reduceRun, waitsSince, workTime, type RunInput } from "./run-state.ts";

const NOW = "2026-12-13T12:00:00.000Z";

const run = (state: RunState, over: Partial<Run> = {}): Run => ({
  id: "r1",
  kind: "prompt",
  repo: "solar",
  prompt: "hi",
  machine_id: "m1",
  session_id: null,
  state,
  labels: [],
  priority: 0,
  created_at: "2026-12-13T10:00:00.000Z",
  updated_at: "2026-12-13T10:00:00.000Z",
  ...over,
});

const event = (e: Event, origin: "runner" | "orchestrator" = "runner"): RunInput => ({
  kind: "event",
  envelope: {
    v: PROTOCOL_VERSION,
    origin,
    machine_id: "m1",
    run_id: "r1",
    session_id: "s1",
    agent_id: null,
    seq: 0,
    ts: NOW,
    event: e,
  },
});

const result = (command: "run.start" | "session.send" | "session.interrupt" | "run.stop", ok: boolean): RunInput =>
  ok ? { kind: "command_result", command, ok } : { kind: "command_result", command, ok, error: "boom" };

const usage = { input_tokens: 5, output_tokens: 7, cache_read_tokens: 0, cache_creation_tokens: 0 };
const started: Event = { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk" };
const turn = (outcome: "success" | "error" | "interrupted" | "max_turns" | "budget_exceeded"): Event => ({
  type: "turn.ended",
  outcome,
  usage,
});

describe("reduceRun", () => {
  it.each<[string, RunState, RunInput, RunState | null]>([
    ["run.start rejected", "queued", result("run.start", false), "failed"],
    ["run.start ok", "queued", result("run.start", true), "preparing"],
    ["run.start ok after the session started", "running", result("run.start", true), null],
    ["run.start rejected while preparing", "preparing", result("run.start", false), "failed"],
    ["session.started while preparing", "preparing", event(started), "running"],
    ["workspace.prepared", "preparing", event({ type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "abc", fetched: true }), null],
    ["stop in the queue", "queued", { kind: "stopped_in_queue" } as const, "discarded"],
    ["stop in the queue after it started", "running", { kind: "stopped_in_queue" } as const, null],
    ["run.start rejected after the session started", "running", result("run.start", false), null],
    ["session.started", "queued", event(started), "running"],
    ["turn success", "running", event(turn("success")), "to_evaluate"],
    ["turn interrupted", "running", event(turn("interrupted")), "to_evaluate"],
    ["turn error", "running", event(turn("error")), "needs_attention"],
    ["turn max_turns", "running", event(turn("max_turns")), "needs_attention"],
    ["turn budget_exceeded", "running", event(turn("budget_exceeded")), "needs_attention"],
    ["session.send ok", "to_evaluate", result("session.send", true), "running"],
    ["session.send failed", "to_evaluate", result("session.send", false), null],
    ["interrupt ok", "running", result("session.interrupt", true), null],
    ["run.stop ok", "running", result("run.stop", true), "discarded"],
    ["run.stop failed", "running", result("run.stop", false), null],
    ["session ended with error", "running", event({ type: "session.ended", outcome: "error" }), "failed"],
    ["session ended stopped", "running", event({ type: "session.ended", outcome: "stopped" }), "discarded"],
    ["session ended stopped while waiting", "to_evaluate", event({ type: "session.ended", outcome: "stopped", reason: "runner shut down" }), "discarded"],
    ["session ended stopped after a user stop", "discarded", event({ type: "session.ended", outcome: "stopped" }), null],
    ["session lost", "to_evaluate", { kind: "session_lost", reason: "gone" } as const, "failed"],
    ["session lost on a final run", "discarded", { kind: "session_lost", reason: "gone" } as const, null],
    ["state change sent by a runner", "running", event({ type: "run.state_changed", state: "delivered" }), null],
    ["orchestrator event", "queued", event(started, "orchestrator"), null],
    ["event on a discarded run", "discarded", event(started), null],
    ["event on a failed run", "failed", event(turn("success")), null],
  ])("%s", (_name, from, input, to) => {
    const { run: next, change } = reduceRun(run(from), input, NOW);
    expect(change?.state ?? null).toBe(to);
    expect(next.state).toBe(to ?? from);
  });

  it("gives a reason for failures", () => {
    expect(reduceRun(run("queued"), result("run.start", false), NOW).change).toEqual({ state: "failed", reason: "boom" });
    expect(reduceRun(run("running"), event(turn("error")), NOW).change?.reason).toBe("turn ended with outcome error");
  });

  it("gives the problem of the runner as the reason", () => {
    expect(reduceRun(run("running"), event({ ...turn("error"), problem: "no login" } as Event), NOW).change?.reason).toBe("no login");
  });

  it("says the limit of a prompt run that stops at it", () => {
    const limited = { ...run("running"), limits: { max_cost_usd: 0.3 } };
    expect(reduceRun(limited, event(turn("budget_exceeded")), NOW).change).toEqual({ state: "needs_attention", reason: "stopped at its cost limit of $0.30" });
    expect(reduceRun(run("running"), event(turn("budget_exceeded")), NOW).change?.reason).toBe("turn ended with outcome budget_exceeded");
  });

  it("takes the session id from session.started", () => {
    const { run: next } = reduceRun(run("queued"), event(started), NOW);
    expect(next).toMatchObject({ session_id: "s1", state: "running", updated_at: NOW });
  });

  it("takes usage from usage.updated only, never from the per-turn part of turn.ended", () => {
    const total = { ...usage, output_tokens: 9 };
    const updated = reduceRun(run("running"), event({ type: "usage.updated", usage: total }), NOW);
    expect(updated.run.usage).toEqual(total);
    expect(updated.change).toBeNull();
    expect(reduceRun(updated.run, event(turn("success")), NOW).run.usage).toEqual(total);
    expect(reduceRun(run("running"), event(turn("success")), NOW).run.usage).toBeUndefined();
    const cut = { ...total, input_tokens: 9, incomplete: true };
    expect(reduceRun(updated.run, event({ type: "usage.updated", usage: cut }), NOW).run.usage).toEqual(cut);
  });

  it("ends a prompt run that had answered when its session is lost, and fails every other run", () => {
    const lost = { kind: "session_lost", reason: "gone", answered: true } as const;
    expect(reduceRun(run("to_evaluate"), lost, NOW).change).toEqual({ state: "discarded", reason: "gone. The answer is still here" });
    expect(reduceRun(run("running"), lost, NOW).change?.state).toBe("failed");
    expect(reduceRun(run("to_evaluate", { kind: "ticket" }), lost, NOW).change?.state).toBe("failed");
  });

  it("marks the usage incomplete when the session of a prompt run is lost during a turn", () => {
    const lost = { kind: "session_lost", reason: "machine m1 no longer has this session" } as const;
    expect(reduceRun(run("running", { usage }), lost, NOW).run.usage).toEqual({ ...usage, incomplete: true });
    expect(reduceRun(run("running"), lost, NOW).run.usage).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, incomplete: true });
    expect(reduceRun(run("to_evaluate", { usage }), lost, NOW).run.usage).toEqual(usage);
  });

  it("counts the denied tool calls of a run", () => {
    const denied = event({ type: "policy.denied", tool_use_id: "t1", name: "Bash", reason: "no" });
    expect(run("running").denied_count).toBeUndefined();
    const once = reduceRun(run("running"), denied, NOW);
    expect(once.run.denied_count).toBe(1);
    expect(once.change).toBeNull();
    expect(reduceRun(once.run, denied, NOW).run.denied_count).toBe(2);
  });

  it("returns the same object when nothing changes", () => {
    const before = run("running");
    expect(reduceRun(before, event({ type: "log", level: "info", message: "x" }), NOW).run).toBe(before);
  });
});

describe("terminal runs", () => {
  const terminal = (state: RunState): Run => run(state, { kind: "terminal", id: "term-s1", session_id: "s1" });

  it("stay running on turn end and end with the session", () => {
    expect(reduceRun(terminal("running"), event(turn("success")), NOW).change).toBeNull();
    expect(reduceRun(terminal("running"), event(turn("error")), NOW).change).toBeNull();
    expect(reduceRun(terminal("running"), event({ type: "session.ended", outcome: "error", reason: "boom" }), NOW).change).toEqual({
      state: "ended",
      reason: "boom",
    });
    expect(reduceRun(terminal("running"), event({ type: "session.ended", outcome: "closed" }), NOW).run.state).toBe("ended");
  });

  it("end when the server stops watching, and stay ended", () => {
    expect(reduceRun(terminal("running"), { kind: "abandoned", reason: "gone" }, NOW).change).toEqual({ state: "ended", reason: "gone" });
    expect(reduceRun(terminal("ended"), { kind: "abandoned", reason: "gone" }, NOW).change).toBeNull();
    expect(reduceRun(terminal("ended"), event(started), NOW).change).toBeNull();
  });
});

describe("waitsSince", () => {
  const T1 = "2026-12-13T11:00:00.000Z";
  const T2 = "2026-12-13T11:30:00.000Z";

  it("sets the stored event time when the run enters a waiting state, and renews it between two waiting states", () => {
    expect(waitsSince(run("running"), run("to_evaluate"), T1).waits_since).toBe(T1);
    expect(waitsSince(run("to_evaluate", { waits_since: T1 }), run("needs_attention", { waits_since: T1 }), T2).waits_since).toBe(T2);
  });

  it("removes it when the run leaves the waiting states", () => {
    for (const state of ["running", "discarded", "delivering"] as const) {
      expect(waitsSince(run("to_evaluate", { waits_since: T1 }), run(state, { waits_since: T1 }), T2)).not.toHaveProperty("waits_since");
    }
  });

  it("without a stored event: keeps a valid value when the state did not change, and sets none for a new waiting state", () => {
    const waiting = run("to_evaluate", { waits_since: T1 });
    expect(waitsSince(waiting, waiting, null).waits_since).toBe(T1);
    expect(waitsSince(waiting, run("needs_attention", { waits_since: T1 }), null)).not.toHaveProperty("waits_since");
    expect(waitsSince(run("running"), run("needs_input"), null)).not.toHaveProperty("waits_since");
  });
});

describe("workTime", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 13, 11, minute)).toISOString();
  const minutes = (n: number) => n * 60_000;

  it("counts the stretches in which the run works, and leaves out the wait for a person and for a merge", () => {
    const steps = [["preparing", 0], ["running", 2], ["to_evaluate", 10], ["running", 40], ["needs_input", 45], ["delivering", 60], ["merging", 61], ["delivered", 90]] as const;
    let now = run("queued");
    const seen: (number | undefined)[] = [];
    for (const [state, minute] of steps) {
      now = workTime(now, { ...now, state, started_at: at(0) }, at(minute));
      seen.push(now.worked_ms);
    }
    expect(seen).toEqual([0, 2, 10, 10, 15, 15, 16, 16].map(minutes));
    expect(now).not.toHaveProperty("works_since");
  });

  it("holds the start of the present stretch only while the run works", () => {
    const working = workTime(run("queued"), run("running", { started_at: at(0) }), at(0));
    expect(working).toMatchObject({ worked_ms: 0, works_since: at(0) });
    expect(workTime(working, working, null)).toBe(working);
    expect(workTime(working, { ...working, state: "to_evaluate" }, at(3))).not.toHaveProperty("works_since");
  });

  it("does not count a start that an older server left on a run that no longer works", () => {
    const left = run("to_evaluate", { started_at: at(0), worked_ms: minutes(2), works_since: at(1) });
    expect(workTime(left, { ...left, state: "running" }, at(50))).toMatchObject({ worked_ms: minutes(2), works_since: at(50) });
  });

  it("does not count for a run that started before, or once an event was not stored", () => {
    expect(workTime(run("running", { started_at: at(0) }), run("to_evaluate", { started_at: at(0) }), at(5))).not.toHaveProperty("worked_ms");
    const working = run("running", { started_at: at(0), worked_ms: 5, works_since: at(0) });
    const lost = workTime(working, { ...working, state: "to_evaluate" }, null);
    expect(lost).not.toHaveProperty("worked_ms");
    expect(lost).not.toHaveProperty("works_since");
    expect(workTime(lost, { ...lost, state: "running" }, at(9))).not.toHaveProperty("worked_ms");
  });
});
