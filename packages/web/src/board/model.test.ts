import { NO_PLAN_REASON } from "@brt/protocol";
import { stateLabel } from "../ui/shared/state.tsx";
import type { RunState } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { run } from "../testing/fixtures.ts";
import { costStopReason } from "../../../server/src/runs/facts.ts";
import { UNCAPTURED_NOTE as SERVER_UNCAPTURED_NOTE } from "../../../server/src/runs/evidence.ts";
import { needsYouParts, buildBoard, columnOf, countNeedsYou, needsYouWhy, PAGE_SIZE, reasonParts, runTitle, UNCAPTURED_NOTE, UNCAPTURED_SHORT, waitingMark, waitsSince, planAction } from "./model.ts";

const at = (minute: number) => `2026-12-13T10:${String(minute).padStart(2, "0")}:00.000Z`;
const ids = (list: { id: string }[]) => list.map((r) => r.id);

describe("board model", () => {
  it("orders working runs by their start, or by creation when they have none", () => {
    const board = buildBoard([
      run({ id: "late", state: "running", created_at: at(1), started_at: at(30) }),
      run({ id: "early", state: "running", created_at: at(20), started_at: at(10) }),
      run({ id: "old", state: "running", created_at: at(15) }),
    ]);
    expect(ids(board.columns.working.runs)).toEqual(["early", "old", "late"]);
  });

  it("puts every state in one column", () => {
    const expected: Record<RunState, string> = {
      queued: "queued",
      preparing: "working",
      running: "working",
      delivering: "working",
      merging: "working",
      needs_attention: "needs_you",
      needs_input: "needs_you",
      to_evaluate: "needs_you",
      delivered: "delivered",
      discarded: "ended",
      failed: "ended",
      ended: "ended",
    };
    for (const [state, column] of Object.entries(expected)) expect(columnOf(state as RunState)).toBe(column);
  });

  it("orders the queue by priority, then age, and numbers it before the filter", () => {
    const board = buildBoard(
      [
        run({ id: "old", state: "queued", machine_id: null, created_at: at(1) }),
        run({ id: "new-high", state: "queued", machine_id: null, created_at: at(5), priority: 3 }),
        run({ id: "mid", state: "queued", machine_id: null, created_at: at(2), repo: "other" }),
        run({ id: "low", state: "queued", machine_id: null, created_at: at(0), priority: -1 }),
      ],
      { repo: "solar" },
    );
    expect(ids(board.columns.queued.runs)).toEqual(["new-high", "old", "low"]);
    expect([...board.positions]).toEqual([
      ["new-high", 1],
      ["old", 2],
      ["mid", 3],
      ["low", 4],
    ]);
  });

  it("shows what needs the human first: attention, then input, then evaluation, the longest waiting first", () => {
    const board = buildBoard([
      run({ id: "eval-old", state: "to_evaluate", updated_at: at(1) }),
      run({ id: "eval-new", state: "to_evaluate", updated_at: at(9) }),
      run({ id: "attention", state: "needs_attention", updated_at: at(8) }),
      run({ id: "input", state: "needs_input", updated_at: at(2) }),
      run({ id: "busy", state: "running" }),
    ]);
    expect(ids(board.columns.needs_you.runs)).toEqual(["attention", "input", "eval-old", "eval-new"]);
    expect(ids(board.columns.working.runs)).toEqual(["busy"]);
  });

  it("orders waiting runs by waits_since, so a later updated_at of a run that still waits does not move it", () => {
    const board = buildBoard([
      run({ id: "eval-a", state: "to_evaluate", waits_since: at(1), updated_at: at(9) }),
      run({ id: "eval-b", state: "to_evaluate", waits_since: at(3), updated_at: at(4) }),
      run({ id: "eval-old", state: "to_evaluate", updated_at: at(2) }),
    ]);
    expect(ids(board.columns.needs_you.runs)).toEqual(["eval-a", "eval-old", "eval-b"]);
  });

  it("reads waits_since only while the state needs a person, else updated_at", () => {
    expect(waitsSince(run({ state: "needs_input", waits_since: at(1), updated_at: at(5) }))).toBe(at(1));
    expect(waitsSince(run({ state: "to_evaluate", updated_at: at(5) }))).toBe(at(5));
    for (const state of ["running", "delivered", "queued"] as const) expect(waitsSince(run({ state, waits_since: at(1), updated_at: at(5) }))).toBe(at(5));
  });

  it("shows the newest 30 delivered and ended runs and counts the rest", () => {
    const many = Array.from({ length: 75 }, (_, i) => run({ id: `d${i}`, state: i % 3 === 0 ? "failed" : "delivered", created_at: new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString() }));
    const board = buildBoard(many);
    expect(board.columns.delivered.total).toBe(50);
    expect(board.columns.delivered.runs).toHaveLength(PAGE_SIZE);
    expect(board.columns.delivered.runs[0]?.id).toBe("d74");
    expect(board.columns.ended.total).toBe(25);
    expect(board.columns.ended.runs).toHaveLength(25);
    expect(buildBoard(many, { shown: { delivered: 60 } }).columns.delivered.runs).toHaveLength(50);
  });

  it("puts a running terminal session in Working and an ended one in Ended, and names it by its first prompt or repo", () => {
    const board = buildBoard([
      run({ id: "term-live", kind: "terminal", prompt: undefined, state: "running" }),
      run({ id: "term-done", kind: "terminal", prompt: undefined, state: "ended" }),
    ]);
    expect(ids(board.columns.working.runs)).toEqual(["term-live"]);
    expect(ids(board.columns.ended.runs)).toEqual(["term-done"]);
    expect(runTitle(run({ kind: "terminal", prompt: undefined }))).toBe("Terminal session in solar");
    expect(runTitle(run({ kind: "terminal", prompt: "fix the flaky test\nplease" }))).toBe("fix the flaky test");
    expect(countNeedsYou([run({ kind: "terminal", state: "running" }), run({ kind: "terminal", state: "ended" })])).toBe(0);
  });

  it("names a ticket run by its issue number or by its ticket key", () => {
    expect(runTitle(run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a flag" }))).toBe("#12 Add a flag");
    expect(runTitle(run({ kind: "ticket", prompt: undefined, ticket: { key: "PROJ-123" } }))).toBe("PROJ-123");
  });

  it("filters by repo and machine", () => {
    const board = buildBoard([run({ id: "a", machine_id: "m1" }), run({ id: "b", machine_id: "m2" }), run({ id: "c", machine_id: "m1", repo: "x" })], { machine: "m1", repo: "solar" });
    expect(ids(board.columns.working.runs)).toEqual(["a"]);
  });

  it("names a run by its issue or the first line of its prompt, and counts what needs the human", () => {
    expect(runTitle(run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a flag" }))).toBe("#12 Add a flag");
    expect(runTitle(run())).toBe("list the test files");
    expect(countNeedsYou([run({ state: "to_evaluate" }), run({ state: "needs_attention" }), run({ state: "delivered" })])).toBe(2);
  });

  it("marks a waiting run open, and red only when its check did not pass", () => {
    expect(waitingMark(run({ state: "needs_attention" }))).toBe("todo");
    expect(waitingMark(run({ state: "to_evaluate", gates_passed: true }))).toBe("todo");
    expect(waitingMark(run({ state: "needs_attention", gates_passed: false }))).toBe("failed");
    expect(waitingMark(run({ state: "to_evaluate", gates_passed: false, nothing_to_change: true }))).toBe("todo");
  });

  it("says why a run needs a person, and keeps every note the server added to the reason", () => {
    // The real texts of the server: a test fails here when the server words them differently.
    const withNote = (cause: string) => [cause, SERVER_UNCAPTURED_NOTE].join(". ");
    expect(UNCAPTURED_NOTE).toBe(SERVER_UNCAPTURED_NOTE);
    expect(needsYouWhy(run({ state: "needs_input" }))).toEqual({ cause: "Plan to approve.", notes: [] });
    expect(needsYouWhy(run({ kind: "ticket", state: "to_evaluate", credential_found: true })).notes).toEqual(["A credential is in a changed line."]);
    const ticket = { kind: "ticket" as const, state: "needs_attention" as const };
    expect(needsYouWhy(run({ ...ticket, state: "to_evaluate", gates_passed: false }))).toEqual({ cause: "Ready for your evaluation.", notes: [] });
    expect(needsYouWhy(run({ state: "to_evaluate" }))).toEqual({ cause: "The answer is ready.", notes: [] });
    expect(needsYouWhy(run({ ...ticket, cost_limit_reached: true, attention_reason: withNote(costStopReason(5)) }))).toEqual({
      cause: "Stopped at its cost limit of $5.00.",
      notes: [UNCAPTURED_SHORT],
    });
    expect(needsYouWhy(run({ ...ticket, cost_limit_reached: true, attention_reason: costStopReason(2.5) }))).toEqual({ cause: "Stopped at its cost limit of $2.50.", notes: [] });
    const fetchError = "could not fetch origin/main of repo solar (git fetch: fatal: unable to access)";
    expect(needsYouWhy(run({ ...ticket, base_not_fetched: true, attention_reason: withNote(fetchError) }))).toEqual({
      cause: "The base branch could not be fetched.",
      notes: [UNCAPTURED_SHORT],
    });
    expect(needsYouWhy(run({ ...ticket, remote_branch_found: true, attention_reason: withNote("the branch feature/GH-12 exists on origin") }))).toEqual({
      cause: "The branch already exists on the remote.",
      notes: [UNCAPTURED_SHORT],
    });
    expect(needsYouWhy(run({ state: "needs_attention", attention_reason: withNote("the gates still fail after 3 fix rounds: tests") }))).toEqual({
      cause: "the gates still fail after 3 fix rounds: tests",
      notes: [UNCAPTURED_SHORT],
    });
    expect(needsYouWhy(run({ state: "needs_attention" }))).toEqual({ cause: "The run needs your attention.", notes: [] });
    // A delivering run carries the note alone.
    expect(reasonParts(SERVER_UNCAPTURED_NOTE)).toEqual({ cause: undefined, notes: [UNCAPTURED_SHORT] });
  });
});

describe("a run that waits although there is no plan to read", () => {
  const unreadable = run({ kind: "ticket", state: "needs_input", attention_reason: NO_PLAN_REASON });

  it("is not told to approve or to read a plan", () => {
    expect(needsYouWhy(unreadable).cause).toBe("No plan can be read.");
    expect(planAction(unreadable)).toBe("Decide how to go on");
    expect(stateLabel(unreadable)).toBe("No plan to read");
    expect(needsYouParts([unreadable]).map((g) => g.label)).toEqual(["Waiting at the plan"]);
  });
});
