import type { IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStats, PROTOCOL_VERSION, type Event, type MemoryLogPage, type MemoryMarks, type MemoryNode, type MemoryNodeAnswer, type MemoryScope, type Run, type Settings } from "@brt/protocol";
import { Auth } from "../access/auth.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import { MemoryUse, weekStart } from "./memory-stats.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, login } from "../testing/test-support.ts";

const UI_TOKEN = "ui-token-for-memory-stats-tests";
const RUNNER_TOKEN = "runner-token-for-memory-stats-tests";
const SECRET = "word-of-the-note";
const id = (n: number): string => `mem_${String(n).padStart(20, "0")}`;
const none = { runs: 0, hit: 0, total: 0 };
const alpha: MemoryScope = { repo: "alpha" };

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const clock = (iso: string): void => void vi.setSystemTime(new Date(iso));

const person = (): PersonActor => {
  const actor = personFromRequest(new Auth(new Store(":memory:"), { mode: "off" }), { headers: {} } as IncomingMessage);
  if (actor === null) throw new Error("no actor");
  return actor;
};

// A store with a switch and runs written at chosen times, as the orchestrator writes them.
function world(store = new Store(":memory:")) {
  const actor = person();
  const memory: NonNullable<Settings["memory"]> = { repos: {}, workspaces: {} };
  const use = new MemoryUse(store, () => ({ repo_limits: {}, templates: [], memory }));
  let n = 0;
  const event = (runId: string, body: Event, origin: "orchestrator" | "runner" = "orchestrator") =>
    store.appendEvent({ v: PROTOCOL_VERSION, origin, machine_id: null, run_id: runId, session_id: null, agent_id: null, seq: store.nextSeq(runId, origin), ts: new Date().toISOString(), event: body });
  return {
    store,
    actor,
    use,
    event,
    turn: (at: string, on: boolean, scope = alpha) => {
      clock(at);
      if (scope.repo !== undefined) memory.repos[scope.repo] = { enabled: on };
      else memory.workspaces[scope.workspace] = { enabled: on };
      store.logMemorySwitch(actor, scope, on);
    },
    setWithoutLine: (enabled: boolean) => void (memory.repos.alpha = { enabled }),
    note: (nodeId: string, over: Partial<MemoryNode> = {}, way?: "remember") => {
      const now = new Date().toISOString();
      const node: MemoryNode = { id: nodeId, repo: "alpha", kind: "note", status: "active", title: SECRET, body: SECRET, anchors: [], source: {}, text_origin: "person", level: 0, created_at: now, updated_at: now, ...over };
      if (node.workspace !== undefined) delete node.repo;
      store.insertMemoryNode(actor, node, 100, way);
    },
    run: (at: string, over: Partial<Run> = {}): string => {
      clock(at);
      const runId = `run-${++n}`;
      store.insertRun({ id: runId, kind: "ticket", repo: "alpha", machine_id: null, session_id: null, state: "delivered", labels: [], priority: 0, created_at: at, updated_at: at, ...over } as Run);
      event(runId, { type: "stage.started", stage: "implement" });
      return runId;
    },
    serve: (runId: string, ids: string[], scope = alpha, round?: number) => {
      event(runId, { type: "memory.served", stage: round === undefined ? "implement" : "review", via: "prompt", node_ids: ids, chars: 100, ...(round !== undefined ? { round } : {}) });
      for (const nodeId of ids) store.logMemoryServed(scope, nodeId, runId, round === undefined ? "implement" : "review", round);
    },
  };
}

describe("the numbers of a repo", () => {
  it("are empty when memory was never on, also with runs", () => {
    const w = world();
    w.run("2026-12-01T10:00:00.000Z");
    expect(w.use.stats(alpha)).toEqual({ enabled: false, at: "2026-12-01T10:00:00.000Z", switches: [] });
  });

  it("splits finished runs at the first switch on and counts fix rounds, requests for changes and blockers", () => {
    const w = world();
    const blocker = { severity: "blocker" as const, title: "b", detail: "" };
    const a = w.run("2026-12-01T10:00:00.000Z");
    w.event(a, { type: "stage.ended", stage: "implement", outcome: "passed" });
    w.event(a, { type: "gates.verdict", round: 1, passed: false, verdicts: [] });
    w.event(a, { type: "stage.ended", stage: "gates", outcome: "failed" });
    w.event(a, { type: "stage.started", stage: "fix", round: 1 });
    w.event(a, { type: "stage.ended", stage: "fix", outcome: "passed" });
    w.event(a, { type: "stage.started", stage: "review" });
    w.event(a, { type: "review.parsed", review: { summary: "", findings: [] }, blockers: [blocker, blocker] });
    w.event(a, { type: "stage.ended", stage: "review", outcome: "failed" });
    // After a review: answers its blockers, so it is no fix round.
    w.event(a, { type: "stage.started", stage: "fix", round: 1 });
    w.event(a, { type: "review.parsed", review: { summary: "", findings: [] }, blockers: [] });
    w.event(a, { type: "evaluation.recorded", decision: "request_changes", text: "again", override: false });
    w.event(a, { type: "evaluation.recorded", decision: "approve", override: false });
    // Stopped before any gate, review or decision: a finished run without data, never a run with zero.
    const b = w.run("2026-12-02T10:00:00.000Z", { state: "failed" });
    // A review that could not be read says nothing about blockers.
    w.event(b, { type: "review.parsed", blockers: [], problem: "no block" });
    w.turn("2026-12-03T00:00:00.000Z", true);
    const c = w.run("2026-12-03T10:00:00.000Z", { state: "discarded" });
    w.event(c, { type: "gates.verdict", round: 1, passed: true, verdicts: [] });
    w.event(c, { type: "evaluation.recorded", decision: "discard", override: false });
    w.run("2026-12-04T10:00:00.000Z", { state: "running" });
    w.run("2026-12-04T11:00:00.000Z", { mode: "verify" } as Partial<Run>);
    w.run("2026-12-04T11:00:00.000Z", { repo: "beta" });
    w.run("2026-12-04T11:00:00.000Z", { kind: "prompt" });
    const stats = w.use.stats(alpha);
    expect(MemoryStats.parse(stats)).toEqual(stats);
    expect(stats.numbers?.comparison).toEqual({
      switched_on_at: "2026-12-03T00:00:00.000Z",
      before: {
        runs: 2, delivered: 1, discarded: 0, failed: 1, open: 0, got_notes: 0, first_at: "2026-12-01T10:00:00.000Z", last_at: "2026-12-02T10:00:00.000Z",
        fix_rounds: { runs: 1, hit: 1, total: 1 }, request_changes: { runs: 1, hit: 1, total: 1 }, review_blockers: { runs: 1, hit: 1, total: 2 },
      },
      on: {
        runs: 1, delivered: 0, discarded: 1, failed: 0, open: 1, got_notes: 0, first_at: "2026-12-03T10:00:00.000Z", last_at: "2026-12-03T10:00:00.000Z",
        fix_rounds: { runs: 1, hit: 0, total: 0 }, request_changes: { runs: 1, hit: 0, total: 0 }, review_blockers: none,
      },
      changed_during: 0,
      notes_while_off: 0,
    });
    expect(stats.numbers?.with_memory).toEqual({ runs: 2, got_notes: 0 });
  });

  it("keeps the first switch as the split when memory goes off and on again, and leaves out runs the switch changed under", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.run("2026-12-01T10:00:00.000Z");
    const during = w.run("2026-12-01T23:00:00.000Z");
    w.turn("2026-12-02T00:00:00.000Z", false);
    clock("2026-12-02T01:00:00.000Z");
    w.event(during, { type: "stage.started", stage: "review" });
    // The switch changes after the last prompt: the run did all its work with one setting.
    const after = w.run("2026-12-02T10:00:00.000Z");
    w.turn("2026-12-03T00:00:00.000Z", true);
    clock("2026-12-03T01:00:00.000Z");
    w.event(after, { type: "evaluation.recorded", decision: "approve", override: false });
    w.run("2026-12-03T10:00:00.000Z");
    const { switches, numbers } = w.use.stats(alpha);
    expect(switches.map((s) => s.on)).toEqual([true, false, true]);
    expect(numbers?.comparison).toMatchObject({ switched_on_at: "2026-12-01T00:00:00.000Z", before: { runs: 0, fix_rounds: none }, on: { runs: 2 }, off_again: { runs: 1 }, changed_during: 1 });
    expect(numbers?.comparison?.before.first_at).toBeUndefined();
  });

  it("gives no before and after when the log does not say when memory was switched on", () => {
    const w = world();
    w.setWithoutLine(true);
    clock("2026-12-01T00:00:00.000Z");
    expect(w.use.stats(alpha)).toEqual({ enabled: true, at: "2026-12-01T00:00:00.000Z", switches: [] });
    w.note(id(1));
    w.serve(w.run("2026-12-01T10:00:00.000Z"), [id(1)]);
    const { numbers } = w.use.stats(alpha);
    expect(numbers?.comparison).toBeUndefined();
    expect(numbers?.with_memory).toBeUndefined();
    expect(numbers?.served.runs).toBe(1);
  });

  it("counts what was recorded, served, named and marked, with every week from the first line and no word of a note", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.note(id(1), { kind: "constraint" });
    w.note(id(2), { kind: "rejection" }, "remember");
    w.note(id(3));
    const a = w.run("2026-12-02T10:00:00.000Z");
    w.serve(a, [id(1), id(2)]);
    w.event(a, { type: "report.parsed", report: { summary: `Chose against ${id(1)} and ${id(9)}, ${SECRET}`, commit_subject: "x", open_decisions: [] } });
    w.serve(a, [id(1)], alpha, 1);
    const b = w.run("2026-12-15T10:00:00.000Z", { state: "running" });
    w.serve(b, [id(2)]);
    w.run("2026-12-16T10:00:00.000Z");
    const other = w.run("2026-12-16T11:00:00.000Z", { workspace: "ws", workspace_repos: ["alpha"] });
    w.serve(other, [id(1)]);
    w.store.logMemoryRepeat(w.actor, alpha, id(1), b, 7);
    w.store.logMemoryMark(w.actor, alpha, id(1), a, "useful");
    w.store.logMemoryMark(w.actor, alpha, id(2), a, "useful");
    w.store.logMemoryMark(w.actor, alpha, id(2), a, "wrong");
    w.store.logMemoryMark(w.actor, alpha, id(2), b, "useful");
    w.store.logMemoryMark(w.actor, alpha, id(2), b, null);
    w.store.deleteMemoryNode(w.actor, alpha, id(2));
    const stats = w.use.stats(alpha);
    expect(stats.numbers).toMatchObject({
      since: "2026-12-01T00:00:00.000Z",
      recorded: { nodes: 3, by_kind: { constraint: 1, rejection: 1, note: 1 }, by_way: { remember: 1, by_hand: 2, unknown: 0 }, repeats: 1, active: 2, retired: 0, deleted: 1 },
      served: { runs: 2, prompts: 3, chars: 300, nodes: 2, other_runs: 1 },
      with_memory: { runs: 3, got_notes: 2 },
      named: { runs: 1, nodes: 1 },
      marks: { shown: 3, useful: 1, wrong: 1 },
    });
    const zero = { repeats: 0, marked_useful: 0, marked_wrong: 0 };
    expect(stats.numbers?.weeks).toEqual([
      { start: "2026-11-30T00:00:00.000Z", runs: 1, runs_with_notes: 1, recorded: 3, ...zero },
      { start: "2026-12-07T00:00:00.000Z", runs: 0, runs_with_notes: 0, recorded: 0, ...zero },
      { start: "2026-12-14T00:00:00.000Z", runs: 2, runs_with_notes: 1, recorded: 0, repeats: 1, marked_useful: 1, marked_wrong: 1 },
    ]);
    expect(JSON.stringify(stats)).not.toContain(SECRET);
    // The workspace has the run, and its own switch.
    expect(w.use.stats({ workspace: "ws" }).numbers).toBeUndefined();
    w.turn("2026-12-17T00:00:00.000Z", true, { workspace: "ws" });
    expect(w.use.stats({ workspace: "ws" }).numbers?.comparison).toMatchObject({ before: { runs: 0 }, notes_while_off: 1 });
  });

  it("reads a finished run again when it works again, and gives at most 12 weeks", async () => {
    const w = world();
    w.turn("2026-08-03T00:00:00.000Z", true);
    const a = w.run("2026-08-04T10:00:00.000Z");
    expect(w.use.stats(alpha).numbers?.comparison?.on.request_changes).toEqual(none);
    clock("2026-12-21T10:00:00.000Z");
    w.event(a, { type: "evaluation.recorded", decision: "request_changes", override: false });
    const run = w.store.getRun(a) as Run;
    w.store.updateRun({ ...run, updated_at: new Date().toISOString() });
    const stats = await w.use.statsInParts(alpha);
    expect(stats.numbers?.comparison?.on.request_changes).toEqual({ runs: 1, hit: 1, total: 1 });
    expect(stats.numbers?.weeks).toHaveLength(12);
    expect(stats.numbers?.weeks.at(-1)?.start).toBe("2026-12-21T00:00:00.000Z");
  });

  it("counts a run by the switch at its start for “got notes”, also when the switch changed later", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.note(id(1));
    const runs = [1, 2, 3].map((h) => w.run(`2026-12-01T0${h}:00:00.000Z`));
    for (const run of runs) w.serve(run, [id(1)]);
    w.turn("2026-12-01T05:00:00.000Z", false);
    const off = w.run("2026-12-01T05:00:20.000Z");
    w.turn("2026-12-01T05:01:00.000Z", true);
    clock("2026-12-01T06:00:00.000Z");
    for (const run of [...runs, off]) w.event(run, { type: "stage.started", stage: "review" });
    w.serve(off, [id(1)], alpha, 1);
    const { numbers } = w.use.stats(alpha);
    expect(numbers?.with_memory).toEqual({ runs: 3, got_notes: 3 });
    expect(numbers?.served.runs).toBe(4);
    expect(numbers?.comparison).toMatchObject({ on: { runs: 0 }, changed_during: 4 });
  });

  it("counts the notes and marks of a workspace run for the workspace only, also when they are notes of its repo", () => {
    const w = world();
    const ws: MemoryScope = { workspace: "ws" };
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.turn("2026-12-01T00:00:00.000Z", true, ws);
    w.note(id(1));
    w.note(id(2));
    const own = w.run("2026-12-02T10:00:00.000Z");
    w.serve(own, [id(1)]);
    const run = w.run("2026-12-02T11:00:00.000Z", { workspace: "ws", workspace_repos: ["alpha"] });
    w.serve(run, [id(1), id(2)]);
    w.store.logMemoryMark(w.actor, alpha, id(1), own, "useful");
    w.store.logMemoryMark(w.actor, alpha, id(1), run, "wrong");
    expect(w.use.stats(ws).numbers).toMatchObject({ served: { runs: 1, nodes: 2, other_runs: 0 }, marks: { shown: 2, useful: 0, wrong: 1 }, weeks: [{ marked_useful: 0, marked_wrong: 1 }] });
    expect(w.use.stats(alpha).numbers).toMatchObject({ served: { runs: 1, nodes: 1, other_runs: 1 }, marks: { shown: 1, useful: 1, wrong: 0 }, weeks: [{ marked_useful: 1, marked_wrong: 0 }] });
  });

  it.each([
    ["both notes", [1, 2], { shown: 1, useful: 1, wrong: 0 }],
    ["only the note from before", [1], { shown: 1, useful: 0, wrong: 0 }],
  ])("counts no mark on a note a workspace run got before the first line of the workspace: %s marked", (_, marked, marks) => {
    const w = world();
    const ws: MemoryScope = { workspace: "ws" };
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.note(id(1));
    w.note(id(2));
    const run = w.run("2026-12-01T10:00:00.000Z", { workspace: "ws", workspace_repos: ["alpha"] });
    w.serve(run, [id(1)]);
    w.turn("2026-12-01T11:00:00.000Z", true, ws);
    clock("2026-12-01T12:00:00.000Z");
    w.serve(run, [id(2)], alpha, 1);
    for (const n of marked) w.store.logMemoryMark(w.actor, alpha, id(n), run, "useful");
    const { numbers } = w.use.stats(ws);
    expect(numbers?.marks).toEqual(marks);
    expect(numbers?.weeks.map((week) => week.marked_useful)).toEqual([marks.useful]);
  });

  it("leaves a run that got notes of a repo while the workspace was off out of Before and Off again, and counts it", () => {
    const w = world();
    const ws: MemoryScope = { workspace: "ws" };
    const over = { workspace: "ws", workspace_repos: ["alpha"] };
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.note(id(1));
    w.serve(w.run("2026-12-01T10:00:00.000Z", over), [id(1)]);
    w.run("2026-12-01T11:00:00.000Z", over);
    w.turn("2026-12-02T00:00:00.000Z", true, ws);
    w.serve(w.run("2026-12-02T10:00:00.000Z", over), [id(1)]);
    w.run("2026-12-02T11:00:00.000Z", over);
    w.turn("2026-12-03T00:00:00.000Z", false, ws);
    w.serve(w.run("2026-12-03T10:00:00.000Z", over), [id(1)]);
    const { numbers } = w.use.stats(ws);
    expect(numbers?.comparison).toMatchObject({ before: { runs: 1, got_notes: 0 }, on: { runs: 2, got_notes: 1 }, off_again: { runs: 0 }, changed_during: 0, notes_while_off: 2 });
    // The notes from before the workspace had a log line are not in the numbers that count from it.
    expect(numbers?.served.runs).toBe(2);
  });

  it("counts in the first week only the runs from the first line on", () => {
    const w = world();
    w.run("2026-12-01T10:00:00.000Z");
    w.turn("2026-12-02T00:00:00.000Z", true);
    w.run("2026-12-02T10:00:00.000Z");
    const { numbers } = w.use.stats(alpha);
    expect(numbers?.weeks.map((week) => week.runs)).toEqual([1]);
    expect(numbers?.comparison?.before.runs).toBe(1);
  });

  it("takes the first implement stage as the start of a run", () => {
    const w = world();
    const run = w.run("2026-12-01T10:00:00.000Z");
    w.turn("2026-12-02T00:00:00.000Z", true);
    clock("2026-12-03T00:00:00.000Z");
    w.event(run, { type: "stage.started", stage: "implement" });
    expect(w.use.stats(alpha).numbers?.comparison).toMatchObject({ on: { runs: 0 }, changed_during: 1 });
  });

  it.each([
    ["the last line and the switch disagree", [true, false, true], false],
    ["the first line is off", [false, true], true],
    ["two lines in a row say on", [true, true], true],
    ["two lines in a row say off", [true, false, false, true], true],
  ])("gives no before and after when %s", (_, lines, enabled) => {
    const w = world();
    lines.forEach((on, i) => w.turn(`2026-12-0${i + 1}T00:00:00.000Z`, on));
    w.setWithoutLine(enabled);
    const { numbers } = w.use.stats(alpha);
    expect(numbers).toBeDefined();
    expect(numbers?.comparison).toBeUndefined();
    expect(numbers?.with_memory).toBeUndefined();
  });

  it("leaves out runs that never started to implement", () => {
    const w = world();
    w.store.insertRun({ id: "idle", kind: "ticket", repo: "alpha", machine_id: null, session_id: null, state: "failed", labels: [], priority: 0, created_at: "2026-12-01T10:00:00.000Z", updated_at: "2026-12-01T10:00:00.000Z" } as unknown as Run);
    clock("2026-12-01T10:00:00.000Z");
    w.event("idle", { type: "stage.started", stage: "review" });
    w.turn("2026-12-02T00:00:00.000Z", true);
    w.run("2026-12-02T10:00:00.000Z");
    const { numbers } = w.use.stats(alpha);
    expect(numbers?.comparison).toMatchObject({ before: { runs: 0 }, on: { runs: 1 } });
    expect(numbers?.with_memory?.runs).toBe(1);
  });

  it("takes only approve, request changes and discard as a decision on the work", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    for (const decision of ["use_local_copy", "use_remote_branch", "use_other_branch"] as const) w.event(w.run("2026-12-01T10:00:00.000Z"), { type: "evaluation.recorded", decision, override: false });
    expect(w.use.stats(alpha).numbers?.comparison?.on).toMatchObject({ runs: 3, request_changes: none });
  });

  it("reads an open run again on every count", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.note(id(1));
    const run = w.run("2026-12-01T10:00:00.000Z", { state: "running" });
    expect(w.use.stats(alpha).numbers?.served.runs).toBe(0);
    w.serve(run, [id(1)]);
    expect(w.use.stats(alpha).numbers?.served.runs).toBe(1);
  });

  it("counts retired notes apart from active ones", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.note(id(1));
    w.note(id(2), { status: "retired" });
    w.note(id(3), { status: "retired" });
    expect(w.use.stats(alpha).numbers?.recorded).toMatchObject({ nodes: 3, active: 1, retired: 2, deleted: 0 });
  });

  it("counts a run that got a note from a memory query as a run with notes, but not as a prompt", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    w.note(id(1));
    const asked = w.run("2026-12-01T10:00:00.000Z");
    w.event(asked, { type: "memory.served", stage: "implement", via: "tool", node_ids: [id(1)], chars: 70, query: "x" });
    const nothing = w.run("2026-12-01T11:00:00.000Z");
    w.event(nothing, { type: "memory.served", stage: "implement", via: "tool", node_ids: [], chars: 0, query: "x" });
    const { numbers } = w.use.stats(alpha);
    expect(numbers?.served).toMatchObject({ runs: 1, prompts: 0, chars: 0, nodes: 1 });
    expect(numbers?.with_memory).toEqual({ runs: 2, got_notes: 1 });
  });

  it("reads only the events of the orchestrator", () => {
    const w = world();
    w.turn("2026-12-01T00:00:00.000Z", true);
    const run = w.run("2026-12-01T10:00:00.000Z");
    w.event(run, { type: "evaluation.recorded", decision: "request_changes", override: false }, "runner");
    w.event(run, { type: "memory.served", stage: "implement", via: "prompt", node_ids: [id(1)], chars: 100 }, "runner");
    const { numbers } = w.use.stats(alpha);
    expect(numbers?.served.runs).toBe(0);
    expect(numbers?.comparison?.on.request_changes).toEqual(none);
  });

  it("starts a week on Monday 00:00 UTC", () => {
    for (const at of ["2026-12-21T00:00:00.000Z", "2026-12-27T23:59:59.999Z"]) expect(new Date(weekStart(Date.parse(at))).toISOString()).toBe("2026-12-21T00:00:00.000Z");
    expect(new Date(weekStart(Date.parse("2026-12-20T23:59:59.999Z"))).toISOString()).toBe("2026-12-14T00:00:00.000Z");
  });
});

describe("the routes", () => {
  const servers: RunningServer[] = [];
  beforeEach(() => void vi.useRealTimers());
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
  });

  async function start() {
    const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN });
    servers.push(server);
    const cookie = await login(server.url, UI_TOKEN);
    const memory = (enabled: boolean) => api(server.url, "PUT", "/api/settings", { repo_limits: {}, templates: [], memory: { repos: { alpha: { enabled } }, workspaces: {} } }, cookie);
    expect((await memory(true)).status).toBe(200);
    const created = await api<MemoryNodeAnswer>(server.url, "POST", "/api/memory/nodes", { ...alpha, kind: "note", title: SECRET, body: SECRET }, cookie);
    const w = world(server.orchestrator.store);
    vi.useFakeTimers({ toFake: ["Date"] });
    const runId = w.run(new Date().toISOString());
    vi.useRealTimers();
    const nodeId = created.body.node.id;
    w.serve(runId, [nodeId]);
    const marks = (method: string, body?: unknown) => api<MemoryMarks & { error?: string }>(server.url, method, `/api/runs/${runId}/memory-marks`, body, cookie);
    const stats = () => api<MemoryStats>(server.url, "GET", "/api/memory/stats?repo=alpha", undefined, cookie);
    return { server, cookie, memory, runId, nodeId, marks, stats };
  }

  it("answer counts only, need the login, one scope and GET", async () => {
    const ctx = await start();
    const { status, body } = await ctx.stats();
    expect(status).toBe(200);
    expect(body.numbers).toMatchObject({ recorded: { nodes: 1, by_way: { by_hand: 1 } }, served: { runs: 1 }, with_memory: { runs: 1, got_notes: 1 } });
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect((await fetch(`${ctx.server.url}/api/memory/stats?repo=alpha`)).status).toBe(401);
    expect((await api(ctx.server.url, "GET", "/api/memory/stats", undefined, ctx.cookie)).status).toBe(400);
    expect((await api(ctx.server.url, "POST", "/api/memory/stats?repo=alpha", {}, ctx.cookie)).status).toBe(405);
  });

  it("keep one log line per change of a mark, and a mark can be taken away", async () => {
    const ctx = await start();
    const lines = async () => (await api<MemoryLogPage>(ctx.server.url, "GET", "/api/memory/log?repo=alpha&served=hide", undefined, ctx.cookie)).body.entries.filter((e) => e.action.startsWith("mark")).map((e) => [e.action, e.actor, e.detail]);
    expect((await ctx.marks("GET")).body).toEqual({ marks: {} });
    expect((await ctx.marks("POST", { node_id: ctx.nodeId, mark: "useful" })).body).toEqual({ marks: { [ctx.nodeId]: "useful" } });
    expect((await ctx.marks("POST", { node_id: ctx.nodeId, mark: "useful" })).status).toBe(200);
    expect(await lines()).toEqual([["marked_useful", "person", { run_id: ctx.runId }]]);
    expect((await ctx.stats()).body.numbers?.marks).toEqual({ shown: 1, useful: 1, wrong: 0 });
    expect((await ctx.marks("POST", { node_id: ctx.nodeId, mark: null })).body).toEqual({ marks: {} });
    expect((await lines()).map((l) => l[0])).toEqual(["mark_removed", "marked_useful"]);
    expect((await ctx.stats()).body.numbers?.marks).toEqual({ shown: 1, useful: 0, wrong: 0 });
  });

  it("refuse a mark of a token, for a note the run did not get, with memory off, and for a deleted note", async () => {
    const ctx = await start();
    const mark = { node_id: ctx.nodeId, mark: "wrong" };
    const token = await fetch(`${ctx.server.url}/api/runs/${ctx.runId}/memory-marks`, { method: "POST", headers: { cookie: ctx.cookie, authorization: `Bearer ${RUNNER_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(mark) });
    expect(token.status).toBe(401);
    expect((await ctx.marks("POST", { ...mark, node_id: id(7) })).status).toBe(404);
    expect((await ctx.marks("POST", { ...mark, mark: "great" })).status).toBe(400);
    expect((await api(ctx.server.url, "GET", "/api/runs/nope/memory-marks", undefined, ctx.cookie)).status).toBe(404);
    await ctx.memory(false);
    expect((await ctx.marks("POST", mark)).status).toBe(409);
    await ctx.memory(true);
    expect((await api(ctx.server.url, "DELETE", `/api/memory/nodes/${ctx.nodeId}?repo=alpha`, undefined, ctx.cookie)).status).toBe(204);
    expect((await ctx.marks("POST", mark)).body.error).toBe(`no memory node ${ctx.nodeId} in repo alpha`);
    expect(JSON.stringify((await ctx.stats()).body)).not.toContain(SECRET);
  });
});
