import type { Event, GateVerdict } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { stored } from "../testing/fixtures.ts";
import { buildTranscript } from "./build.ts";
import { chaptersOf } from "./chapters.ts";

const fence = "```";
const report = { summary: "Adds the export.", open_decisions: [], follow_ups: [] };
const run = (...events: Event[]) => buildTranscript(events.map((e, i) => stored(i + 1, e)));
const said = (text: string): Event => ({ type: "message.assistant", text });
const parsed = (over: object = {}): Event => ({ type: "report.parsed", report: { ...report, ...over } }) as unknown as Event;
const row = (gate_id: string, verdict: GateVerdict["verdict"]): GateVerdict => ({ gate_id, required: true, verdict, new_failures: [], fixed: [] });
const verdict = (round: number, passed: boolean): Event => ({ type: "gates.verdict", round, passed, verdicts: [row("unit", passed ? "passed" : "failed")] });
const start = (stage: string, round?: number) => ({ type: "stage.started", stage, ...(round === undefined ? {} : { round }) }) as Event;
const end = (stage: string, outcome: string, round?: number, reason?: string) => ({ type: "stage.ended", stage, outcome, ...(round === undefined ? {} : { round }), ...(reason === undefined ? {} : { reason }) }) as Event;

const LOOP = [
  { type: "run.state_changed", state: "queued" } as Event,
  start("prepare"), end("prepare", "passed"),
  start("implement", 1), said("I read the code."), end("implement", "passed", 1),
  start("gates", 1), verdict(1, false), end("gates", "failed", 1),
  start("fix", 1), end("fix", "passed", 1),
  start("gates", 2), verdict(2, true), end("gates", "passed", 2),
];

describe("the chapters of a transcript", () => {
  it("say how much a check checked", () => {
    const gate = (tests_passed?: number) => ({ type: "gate.finished", gate_id: "e2e", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 1, output_tail: "", tests_total: 10, ...(tests_passed === undefined ? {} : { tests_passed }) }) as Event;
    const check = (passed: boolean, verdicts: GateVerdict[], ...gates: Event[]) => {
      const [chapter] = chaptersOf(run(start("gates", 1), ...gates, { type: "gates.verdict", round: 1, passed, verdicts }, end("gates", passed ? "passed" : "failed", 1)));
      return [chapter?.result, chapter?.mark];
    };
    expect(check(true, [row("unit", "passed"), row("e2e", "passed")], gate(0))).toEqual(["Passed in part", "past"]);
    expect(check(true, [row("e2e", "passed")], gate())).toEqual(["Did not fail", "past"]);
    expect(check(true, [row("unit", "baseline_broken")])).toEqual(["Not checked", "none"]);
    expect(check(false, [row("unit", "passed"), row("brt:diff-size", "failed")])).toEqual(["Over the size limit", "none"]);
  });

  it("are the stations in their order, with their round and their result", () => {
    const chapters = chaptersOf(run(...LOOP));
    expect(chapters.map((c) => [c.stage, c.round, c.result, c.mark])).toEqual([
      ["prepare", undefined, "Done", "past"],
      ["implement", 1, "Done", "past"],
      ["gates", 1, "Failed", "back"],
      ["fix", 1, "Done", "past"],
      ["gates", 2, "Passed", "past"],
    ]);
    expect(chapters[0]?.items[0]?.kind).toBe("state");
  });

  it("hold every item once, but the end that the head already says", () => {
    const items = run(...LOOP);
    const kept = chaptersOf(items).flatMap((c) => [...(c.start ? [c.start] : []), ...c.items]);
    const missing = items.filter((i) => !kept.includes(i));
    expect(missing.every((i) => i.kind === "stage" && i.outcome === "passed")).toBe(true);
    expect(new Set(kept).size).toBe(kept.length);
  });

  it("give the answers of a person between two stations a chapter of their own", () => {
    const events = [...LOOP, { type: "run.state_changed", state: "needs_attention", reason: "stopped" } as Event];
    const open = chaptersOf(run(...events), true);
    expect(open.at(-1)).toMatchObject({ stage: "person", result: "Waits for you", mark: "need" });
    const answered = chaptersOf(run(...events, { type: "evaluation.recorded", decision: "request_changes", override: false, text: "Use the webhook." } as unknown as Event, start("implement", 2)), true);
    expect(answered.at(-2)).toMatchObject({ stage: "person", result: "Changes asked for", mark: "back" });
    expect(answered.at(-1)).toMatchObject({ stage: "implement", round: 2, result: "Now", mark: "works" });
  });

  it("are one for a run without stations", () => {
    expect(chaptersOf(run(said("a"), said("b")))).toHaveLength(1);
    expect(chaptersOf([])).toEqual([]);
  });

  it("keep the reason of a station that failed", () => {
    const [build] = chaptersOf(run(start("implement", 1), end("implement", "failed", 1, "the session ended")));
    expect(build).toMatchObject({ result: "Failed", mark: "failed" });
    expect(build?.items).toMatchObject([{ kind: "stage", reason: "the session ended" }]);
  });
});

describe("the JSON of a report", () => {
  const raw = JSON.stringify(report);
  it("is taken out of the message, and kept at the report", () => {
    const items = run(said(`I added it.\n\n${fence}json\n${raw}\n${fence}`), { type: "turn.ended", outcome: "success" } as Event, parsed());
    expect(items).toMatchObject([{ kind: "assistant", text: "I added it." }, { kind: "turn" }, { kind: "report", raw }]);
  });

  it("leaves no empty message", () => {
    expect(run(said(`${fence}json\n${raw}\n${fence}`), parsed()).map((i) => i.kind)).toEqual(["report"]);
  });

  it.each([
    ["the runner read another summary", said(`x\n${fence}json\n${raw}\n${fence}`), parsed({ summary: "Another." })],
    ["it is not the end of the message", said(`x\n${fence}json\n${raw}\n${fence}\nand more`), parsed()],
    ["it is not JSON", said(`x\n${fence}json\n{summary\n${fence}`), parsed()],
    ["the report was not valid", said(`x\n${fence}json\n${raw}\n${fence}`), { type: "report.parsed", problem: "no summary" } as unknown as Event],
  ])("stays in the message when %s", (_, message, event) => {
    const [first, last] = run(message, event);
    expect(first).toMatchObject({ kind: "assistant", text: (message as { text: string }).text });
    expect(last).not.toHaveProperty("raw");
  });
});
