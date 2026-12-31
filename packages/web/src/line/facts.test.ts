import { RunState, type Event, type Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { buildStageTimeline } from "../pipeline/build.ts";
import { run, stored } from "../testing/fixtures.ts";
import { seenStations, stationFacts } from "./facts.ts";
import { stationsOf, stationWord } from "./model.ts";

const at = (s: number) => new Date(Date.parse("2026-12-13T10:00:00.000Z") + s * 1000).toISOString();
const now = Date.parse(at(100));

function pageOf(list: readonly [number, Event][], over: Parameters<typeof run>[0] = {}) {
  const r = run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, state: "to_evaluate", stage: "evaluate", ...over });
  const events = list.map(([s, e], i) => {
    const event = stored(i + 1, e, { origin: "orchestrator" });
    return { ...event, envelope: { ...event.envelope, ts: at(s) } };
  });
  return { r, events, stages: buildStageTimeline(events, r.state) };
}

function factsOf(list: readonly [number, Event][], over: Parameters<typeof run>[0] = {}) {
  const { r, events, stages } = pageOf(list, over);
  return stationFacts(r, events, stages, now);
}

// Every station as the run page shows it: its shape and its word.
function seenOf(list: readonly [number, Event][], over: Parameters<typeof run>[0] = {}): Record<string, string> {
  const { r, events, stages } = pageOf(list, over);
  return Object.fromEntries(seenStations(r, stationsOf(r), events, stages).map((s) => [s.id, `${s.state}: ${stationWord(s)}`]));
}

const stage = (from: number, to: number, name: "prepare" | "baseline" | "implement" | "fix" | "gates" | "review", round = 1, outcome: "passed" | "failed" = "passed", reason?: string): [number, Event][] => [
  [from, { type: "stage.started", stage: name, round }],
  [to, { type: "stage.ended", stage: name, round, outcome, ...(reason === undefined ? {} : { reason }) }],
];
const diff = (round: number, files: { path: string; added: number; removed: number }[], repo?: string): Event =>
  ({ type: "diff.captured", round, patch: "", truncated: false, files: files.map((f) => ({ ...f, status: "modified", binary: false })), ...(repo ? { repo } : {}) }) as unknown as Event;
const review = (findings: string[], over = {}): Event => ({ type: "review.parsed", round: 1, review: { summary: "", findings: findings.map((severity) => ({ severity, title: "x", detail: "" })) }, ...over }) as unknown as Event;

describe("what each station says", () => {
  it("adds up the time of every round, and names each round with its reason", () => {
    const facts = factsOf([...stage(0, 3, "prepare"), ...stage(3, 7, "baseline"), ...stage(10, 20, "implement"), ...stage(20, 25, "gates", 1, "failed", "1 new failing test"), ...stage(25, 30, "fix"), ...stage(30, 32, "gates", 2)]);
    expect(facts.prepare.spent).toBe(7000);
    expect(facts.build.spent).toBe(15_000);
    expect(facts.check).toMatchObject({ note: "Passed in round 2", spent: 7000, rounds: ["round 1: failed: 1 new failing test", "round 2: passed"] });
    expect(facts.build.rounds).toEqual(["Build, round 1: passed", "Build (fix), round 1: passed"]);
    // The wait of the person is not work of the run.
    expect(facts.you.spent).toBeUndefined();
  });

  it("counts the change of the newest round over all repos, and says nothing about an old one while a session writes", () => {
    const events: [number, Event][] = [...stage(0, 5, "implement"), [5, diff(1, [{ path: "old.ts", added: 9, removed: 9 }])], [8, diff(2, [{ path: "a.ts", added: 3, removed: 1 }], "api")], [8, diff(2, [{ path: "b.ts", added: 2, removed: 0 }, { path: "c.ts", added: 1, removed: 1 }], "web")]];
    expect(factsOf(events).build.note).toBe("3 files, +6 \u22122");
    expect(factsOf([...events, [9, { type: "stage.started", stage: "fix", round: 1 }]], { state: "running", stage: "fix" }).build.note).toBeNull();
    expect(factsOf([[5, diff(1, [])]]).build.note).toBe("No change");
  });

  it("never says passed for a repo without gates", () => {
    const facts = factsOf([[0, { type: "stage.started", stage: "gates", round: 1 }], [1, { type: "gates.finished", round: 1, configured: false }], [2, { type: "stage.ended", stage: "gates", round: 1, outcome: "passed" }]]);
    expect(facts.check).toMatchObject({ note: "No gates configured" });
    expect(facts.check.rounds.at(-1)).toBe("No gate is configured for this repo: nothing mechanical checked the change.");
  });

  it("says what the review found, the worst first, and leaves out a review that the run did not use", () => {
    const done = stage(0, 5, "review");
    expect(factsOf([...done, [5, review(["note", "minor", "major", "minor"])]]).review.note).toBe("1 major, 2 minor");
    expect(factsOf([...done, [5, review([])]]).review.note).toBe("No finding");
    expect(factsOf([...done, [5, review([], { review: undefined })]]).review.note).toBe("No valid report");
    expect(factsOf([...done, [5, review(["blocker"])], [6, review([], { unused_review: 2 })]]).review.note).toBe("1 blocker");
  });

  it("gives the gates of a verify-only run to its Check station: they ran on the base commit", () => {
    const facts = factsOf([...stage(0, 3, "prepare"), ...stage(3, 7, "baseline"), ...stage(7, 9, "implement")], { mode: "verify", verify_gates: true });
    expect(facts.check).toMatchObject({ note: "Ran on the base", spent: 4000 });
    expect(facts.prepare.spent).toBe(3000);
  });

  it("says what a gate round or a review does now", () => {
    expect(factsOf([[0, { type: "stage.started", stage: "gates", round: 2 }]], { state: "running", stage: "gates" }).check.note).toBe("Round 2 runs");
    expect(factsOf([[0, { type: "stage.started", stage: "review", round: 1 }]], { state: "running", stage: "review" }).review.note).toBe("Reads the change");
  });

  it("says that no gate passed when it has no gate events, and nothing about gates that did not fail", () => {
    expect(factsOf([], { gates_passed: true }).check.note).toBeNull();
    expect(factsOf([], { gates_passed: false }).check.note).toBe("Not passed");
    expect(factsOf([]).check.note).toBeNull();
  });
});

describe("the stations of the run page", () => {
  const gates = (outcome: "passed" | "failed", configured = true): [number, Event][] => [[10, { type: "stage.started", stage: "gates", round: 1 }], [11, { type: "gates.finished", round: 1, configured }], [12, { type: "stage.ended", stage: "gates", round: 1, outcome }]];
  const STAGE: Record<RunState, Run["stage"]> = { queued: undefined, preparing: "prepare", running: "review", needs_attention: "deliver", needs_input: "gates", to_evaluate: "evaluate", delivering: "deliver", merging: "deliver", delivered: "deliver", failed: "review", discarded: "evaluate", ended: "evaluate" };
  // Before the gates, and at them: every other state is past them.
  const passed: Partial<Record<RunState, string>> = { queued: "todo: not reached", preparing: "back: passed on an earlier change", needs_input: "hold: stopped here" };
  const missing: Partial<Record<RunState, string>> = { queued: "todo: not reached", preparing: "todo: not reached", needs_input: "hold: stopped here" };

  it.each(RunState.options)("shows the gates of a run that is %s as they were", (state) => {
    const over = { state, stage: STAGE[state] };
    const check = (list: [number, Event][], gates_passed: boolean | undefined) => seenOf(state === "queued" ? [] : list, { ...over, gates_passed }).check;
    const queued = state === "queued" ? "todo: not reached" : undefined;
    expect(check(gates("passed"), true)).toBe(passed[state] ?? "past: passed");
    expect(check(gates("failed"), false)).toBe(queued ?? "failed: failed");
    expect(check([], undefined)).toBe(missing[state] ?? "none: no result");
    expect(check(gates("passed", false), true)).toBe(queued ?? "none: no gates");
  });

  it("does not say passed at Check when nothing was checked", () => {
    const run = { state: "to_evaluate", stage: "evaluate", gates_passed: true } as const;
    expect(seenOf(gates("passed"), { ...run, gates_checked: "none" }).check).toBe("none: nothing checked");
    expect(seenOf(gates("passed"), { ...run, gates_checked: "part" }).check).toBe("past: passed in part");
  });

  it("keeps a failed round on the line while a fix works on it, and not a round that passed", () => {
    const running = { state: "running", stage: "fix", fix_rounds: 1, gates_passed: false } as const;
    expect(seenOf([...gates("failed"), [13, { type: "stage.started", stage: "fix", round: 1 }]], running).check).toBe("failed: failed");
    expect(seenOf([...gates("passed"), [13, { type: "stage.started", stage: "fix", round: 1 }]], running).check).toBe("back: passed on an earlier change");
  });

  it("does not call gates failed that passed on an earlier change, and still shows that this change has no pass", () => {
    const over = { gates_passed: false };
    expect(seenOf(gates("passed"), over).check).toBe("failed: passed on an earlier change");
    expect(factsOf(gates("passed"), over).check.note).toBe("Passed in round 1, on an earlier change");
  });

  it("never calls a round passed that checked nothing, also after new work and for a run stored without that word", () => {
    const list: [number, Event][] = [
      ...stage(0, 5, "implement"),
      [6, { type: "gates.verdict", round: 1, passed: true, verdicts: [{ gate_id: "test", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] }] }],
      ...stage(5, 9, "gates", 1, "passed"),
    ];
    for (const over of [{ state: "running", stage: "fix", gates_passed: false }, { state: "delivered", stage: "deliver", gates_passed: true }] as const) {
      expect(seenOf(list, over).check).toBe("none: nothing checked");
      expect(factsOf(list, over).check.note).toMatch(/^Nothing was checked/);
    }
  });

  it("does not call a change that is only too large failed", () => {
    const list: [number, Event][] = [
      [6, { type: "gates.verdict", round: 1, passed: false, verdicts: [{ gate_id: "test", required: true, verdict: "passed", new_failures: [], fixed: [] }, { gate_id: "brt:diff-size", required: true, verdict: "failed", new_failures: [], fixed: [] }] }],
      ...stage(5, 9, "gates", 1, "failed"),
    ];
    const over = { state: "needs_attention", stage: "gates", gates_passed: false } as const;
    expect(seenOf(list, over).check).toBe("none: over the size limit");
    expect(factsOf(list, over).check.note).toBe("Over the size limit in round 1");
  });

  it("leaves the gates of a session that changed nothing as stopped, not as failed", () => {
    expect(seenOf(gates("failed"), { gates_passed: false, nothing_to_change: true }).check).toBe("hold: stopped here");
  });

  it("shows a failed baseline at Prepare in every state after it", () => {
    for (const state of ["running", "needs_attention", "to_evaluate", "delivering", "delivered", "discarded"] as const)
      expect(seenOf([...stage(0, 3, "prepare"), ...stage(3, 7, "baseline", 0, "failed")], { state, stage: state === "needs_attention" ? "baseline" : "implement" }).prepare).toBe("failed: base commit did not pass");
    expect(seenOf([...stage(0, 3, "prepare"), ...stage(3, 7, "baseline", 0)]).prepare).toBe("past: done");
  });

  it("shows a review without a valid report, with blockers, skipped or missing, and never as done", () => {
    const over = { state: "delivered", stage: "deliver", gates_passed: true } as const;
    const invalid = review([], { review: undefined, problem: "no block" });
    expect(seenOf([...stage(0, 5, "review", 1, "failed"), [5, invalid]], over).review).toBe("failed: no valid report");
    expect(seenOf([...stage(0, 5, "review", 1, "failed"), [5, review(["blocker"])]], over).review).toBe("failed: blockers found");
    expect(seenOf([[0, { type: "stage.started", stage: "review", round: 1 }], [5, { type: "stage.ended", stage: "review", round: 1, outcome: "skipped" }]], over).review).toBe("none: skipped");
    expect(seenOf([[0, { type: "stage.started", stage: "evaluate" }]], over).review).toBe("none: no review");
    expect(seenOf([...stage(0, 5, "review"), [5, review([])]], over).review).toBe("past: done");
    // The events are not here yet.
    expect(seenOf([], over).review).toBe("past: reached");
  });

  it("says that the gates of a verify-only run ran on the base", () => {
    const over = { mode: "verify", verify_gates: true } as const;
    expect(seenOf([...stage(0, 3, "prepare"), ...stage(3, 7, "baseline", 0)], over).check).toBe("past: ran on the base");
    expect(seenOf([...stage(0, 3, "prepare"), ...stage(3, 7, "baseline", 0, "failed")], over)).toMatchObject({ prepare: "past: done", check: "failed: failed on the base" });
  });
});
