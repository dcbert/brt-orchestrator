import { describe, expect, it } from "vitest";
import type { Event, EventEnvelope } from "../wire/events.ts";
import { RunStats, runStats } from "./stats.ts";

// The orchestrator writes the stage and state events; the runner the rest.
const at = (second: number, event: Event, session: string | null = null): Pick<EventEnvelope, "origin" | "session_id" | "ts" | "event"> => ({
  origin: event.type.startsWith("stage.") || event.type === "run.state_changed" ? "orchestrator" : "runner",
  session_id: session,
  ts: new Date(Date.UTC(2026, 11, 14, 9, 0, second)).toISOString(),
  event,
});
const usage = (input: number, output: number, cost?: number, incomplete?: true) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  ...(cost === undefined ? {} : { cost_usd_estimate: cost }),
  ...(incomplete === undefined ? {} : { incomplete }),
});

describe("runStats", () => {
  it("puts the work of a prompt run under no stage, with turn time and no wall time", () => {
    const stats = runStats([
      at(0, { type: "session.started", model: "m", cwd: "/w", permission_mode: "default" }, "s1"),
      at(1, { type: "tool.started", tool_use_id: "t1", name: "Read", input: {} }, "s1"),
      at(2, { type: "tool.finished", tool_use_id: "t1", is_error: true, output: "", truncated: false }, "s1"),
      at(3, { type: "usage.updated", usage: usage(100, 10, 0.1) }, "s1"),
      at(3, { type: "turn.ended", outcome: "success", duration_ms: 3000 }, "s1"),
    ]);
    expect(RunStats.parse(stats)).toEqual(stats);
    expect(stats.stages).toEqual([
      { stage: null, rounds: 0, turns: 1, turn_ms: 3000, tools: [{ name: "Read", calls: 1, errors: 1, denied: 0 }], usage: usage(100, 10, 0.1), cache_hit_rate: 0 },
    ]);
  });

  it("reads a stored run without usage, turns or tools", () => {
    const stats = runStats([at(0, { type: "stage.started", stage: "prepare" }), at(5, { type: "stage.ended", stage: "prepare", outcome: "failed" })]);
    expect(stats).toEqual({ stages: [{ stage: "prepare", rounds: 1, wall_ms: 5000, turns: 0, turn_ms: 0, tools: [] }], turns: 0, turn_ms: 0, tools: [] });
    expect(runStats([])).toEqual({ stages: [], turns: 0, turn_ms: 0, tools: [] });
  });

  it("counts an open stage up to now when it is given", () => {
    const events = [at(0, { type: "stage.started", stage: "evaluate" }), at(4, { type: "run.state_changed", state: "to_evaluate" })];
    expect(runStats(events).stages[0]).toMatchObject({ stage: "evaluate", wall_ms: 4000, open: true });
    expect(runStats(events, Date.parse(events[0]?.ts ?? "") + 60_000).stages[0]).toMatchObject({ wall_ms: 60_000, open: true });
  });

  it("keeps the cut turn of a stopped run in the stage of its session, marked incomplete", () => {
    const stats = runStats([
      at(0, { type: "stage.started", stage: "implement", round: 1 }),
      at(1, { type: "session.started", model: "m", cwd: "/w", permission_mode: "default", stage: "implement" }, "s1"),
      at(2, { type: "usage.updated", usage: usage(100, 10, 1) }, "s1"),
      at(3, { type: "turn.ended", outcome: "success", duration_ms: 1000 }, "s1"),
      at(3, { type: "stage.ended", stage: "implement", round: 1, outcome: "passed" }),
      at(4, { type: "stage.started", stage: "fix", round: 1 }),
      at(9, { type: "usage.updated", usage: usage(150, 20, 1.5) }, "s1"),
      // The run is stopped: the orchestrator ends the stage before the runner's last total arrives.
      at(10, { type: "stage.ended", stage: "fix", round: 1, outcome: "failed", reason: "stopped" }),
      at(11, { type: "usage.updated", usage: usage(180, 22, 1.5, true) }, "s1"),
      at(11, { type: "session.ended", outcome: "stopped" }, "s1"),
    ]);
    const fix = stats.stages.find((s) => s.stage === "fix");
    expect(fix).toMatchObject({ wall_ms: 6000, usage: { input_tokens: 80, output_tokens: 12, cost_usd_estimate: 0.5, incomplete: true } });
    expect(stats.stages.find((s) => s.stage === "implement")?.usage).toEqual(usage(100, 10, 1));
    expect(stats.usage).toEqual(usage(180, 22, 1.5, true));
  });

  it("keeps the work of the implement session out of the gates and the review that run meanwhile", () => {
    const stats = runStats([
      at(0, { type: "stage.started", stage: "implement", round: 1 }),
      at(1, { type: "session.started", model: "m", cwd: "/w", permission_mode: "default", stage: "implement" }, "impl"),
      at(2, { type: "usage.updated", usage: usage(100, 10, 1) }, "impl"),
      at(3, { type: "stage.ended", stage: "implement", round: 1, outcome: "passed" }),
      at(3, { type: "stage.started", stage: "fix", round: 1 }),
      at(4, { type: "usage.updated", usage: usage(110, 11, 1.1) }, "impl"),
      at(5, { type: "stage.ended", stage: "fix", round: 1, outcome: "passed" }),
      at(5, { type: "stage.started", stage: "gates", round: 2 }),
      // A person sends a message while the gates run.
      at(6, { type: "tool.started", tool_use_id: "b1", name: "Bash", input: {} }, "impl"),
      at(7, { type: "usage.updated", usage: usage(130, 15, 1.3) }, "impl"),
      at(7, { type: "turn.ended", outcome: "success", duration_ms: 900 }, "impl"),
      at(8, { type: "stage.ended", stage: "gates", round: 2, outcome: "skipped" }),
      at(8, { type: "stage.started", stage: "review", round: 1 }),
      at(9, { type: "session.started", model: "m", cwd: "/w", permission_mode: "default", stage: "review", read_only: true }, "rev"),
      at(10, { type: "tool.started", tool_use_id: "r1", name: "Read", input: {} }, "rev"),
      at(10, { type: "tool.started", tool_use_id: "b2", name: "Edit", input: {} }, "impl"),
      at(11, { type: "usage.updated", usage: usage(50, 5, 0.5) }, "rev"),
    ]);
    const by = new Map(stats.stages.map((s) => [s.stage, s]));
    expect(by.get("gates")).toMatchObject({ turns: 0, tools: [] });
    expect(by.get("gates")?.usage).toBeUndefined();
    expect(by.get("fix")).toMatchObject({ turns: 1, turn_ms: 900, usage: { input_tokens: 30, output_tokens: 5 } });
    expect(by.get("fix")?.usage?.cost_usd_estimate).toBeCloseTo(0.3, 9);
    expect(by.get("fix")?.tools.map((t) => t.name)).toEqual(["Bash", "Edit"]);
    expect(by.get("review")).toMatchObject({ usage: usage(50, 5, 0.5), tools: [{ name: "Read", calls: 1, errors: 0, denied: 0 }] });
  });

  it("ends an open stage of a final run at the last orchestrator event, not at a runner clock", () => {
    const stats = runStats([
      at(0, { type: "stage.started", stage: "evaluate" }),
      at(10, { type: "run.state_changed", state: "discarded" }),
      at(50, { type: "log", level: "warn", message: "a runner clock ahead" }),
    ]);
    expect(stats.stages[0]).toMatchObject({ stage: "evaluate", wall_ms: 10_000, open: true });
  });

  it("gives a denial without a known call to the tool it names", () => {
    const stats = runStats([
      at(0, { type: "session.started", model: "m", cwd: "/w", permission_mode: "default", stage: "review", read_only: true }, "s2"),
      at(1, { type: "policy.denied", name: "WebFetch", reason: "no web" }, "s2"),
    ]);
    expect(stats.stages).toEqual([{ stage: "review", rounds: 0, turns: 0, turn_ms: 0, tools: [{ name: "WebFetch", calls: 0, errors: 0, denied: 1 }] }]);
  });
});
