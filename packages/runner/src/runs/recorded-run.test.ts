import { describe, expect, it } from "vitest";
import { StoredEvent, runStats } from "@brt/protocol";
import { FIXTURES, loadFixture, splitTurns } from "@brt/testkit";
import { SessionMapper } from "../session/mapping.ts";

const stored = (loadFixture(FIXTURES.ticketRun) as unknown[]).map((line) => StoredEvent.parse(line));
const envelopes = stored.map((e) => e.envelope);

// The runner adds the stage to session.started and sends message.user itself; the rest comes from the mapping.
const sessionEvents = (sessionId: string) =>
  envelopes
    .filter((e) => e.session_id === sessionId && e.event.type !== "session.started" && e.event.type !== "message.user" && e.event.type !== "session.ended")
    .map((e) => ({ agent_id: e.agent_id, event: e.event }));

const mapped = (path: string) => {
  const mapper = new SessionMapper();
  const events = loadFixture(path).flatMap((message) => mapper.map(message));
  return { id: mapper.session_id ?? "", events: events.filter((e) => e.event.type !== "session.started") };
};

describe("the recorded ticket run", () => {
  it("holds the session events that the runner maps from the recorded streams", () => {
    const implement = mapped(FIXTURES.toolUse);
    const review = mapped(FIXTURES.subagentDenied);
    expect(sessionEvents(implement.id)).toEqual(implement.events);
    expect(sessionEvents(review.id)).toEqual(review.events);
    expect(splitTurns(loadFixture(FIXTURES.toolUse))).toHaveLength(2);
  });

  it("gives tokens, cost, time and tool calls per stage, with the fix round apart from implement", () => {
    const stats = runStats(envelopes);
    const byStage = Object.fromEntries(stats.stages.map((s) => [s.stage ?? "none", s]));
    expect(stats.stages.map((s) => [s.stage, s.rounds, s.wall_ms, s.turns, s.turn_ms])).toEqual([
      ["prepare", 1, 20_900, 0, 0],
      ["baseline", 1, 20_000, 0, 0],
      ["implement", 1, 20_000, 1, 14_433],
      ["gates", 2, 55_000, 0, 0],
      ["fix", 1, 4_000, 1, 1_752],
      ["review", 1, 12_000, 1, 8_725],
      ["evaluate", 1, 0, 0, 0],
    ]);
    expect(byStage.evaluate?.open).toBe(true);
    expect(byStage.implement?.usage).toMatchObject({ input_tokens: 10, output_tokens: 1192, cache_read_tokens: 47_725, cache_creation_tokens: 42_010 });
    expect(byStage.implement?.usage?.cost_usd_estimate).toBeCloseTo(0.4836, 4);
    expect(byStage.fix?.usage).toMatchObject({ input_tokens: 4, output_tokens: 104, cache_read_tokens: 20_678, cache_creation_tokens: 76 });
    expect(byStage.fix?.usage?.cost_usd_estimate).toBeCloseTo(0.0095, 4);
    expect(byStage.fix?.cache_hit_rate).toBeCloseTo(20_678 / (4 + 20_678 + 76), 6);
    expect(byStage.review?.usage?.cost_usd_estimate).toBeCloseTo(0.0076, 4);
    expect(byStage.gates?.usage).toBeUndefined();

    expect(byStage.implement?.tools).toEqual([
      { name: "Agent", calls: 1, errors: 0, denied: 0 },
      { name: "Bash", calls: 1, errors: 1, denied: 0 },
      { name: "ToolSearch", calls: 1, errors: 0, denied: 0 },
    ]);
    expect(byStage.review?.tools).toEqual([
      { name: "Read", calls: 2, errors: 0, denied: 0 },
      { name: "Bash", calls: 1, errors: 0, denied: 1 },
      { name: "Agent", calls: 1, errors: 0, denied: 0 },
    ]);
    expect(stats.tools).toEqual([
      { name: "Bash", calls: 2, errors: 1, denied: 1 },
      { name: "Agent", calls: 2, errors: 0, denied: 0 },
      { name: "Read", calls: 2, errors: 0, denied: 0 },
      { name: "ToolSearch", calls: 1, errors: 0, denied: 0 },
    ]);
    expect(stats).toMatchObject({ turns: 3, turn_ms: 14_433 + 1_752 + 8_725 });
    // The run total is the last running total of each session, as on the run record.
    expect(stats.usage?.cost_usd_estimate).toBeCloseTo(0.49316 + 0.00756, 4);
    expect(stats.usage?.input_tokens).toBe(14 + 12);
  });

  it("carries no text of the sessions", () => {
    const json = JSON.stringify(runStats(envelopes));
    for (const e of envelopes) {
      if (e.event.type === "message.assistant" || e.event.type === "message.user") expect(json).not.toContain(e.event.text.slice(0, 20));
      if (e.event.type === "tool.finished" && e.event.output.length > 8) expect(json).not.toContain(e.event.output.slice(0, 20));
    }
    expect(json).not.toContain("command");
  });
});
