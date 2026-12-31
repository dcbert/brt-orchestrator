import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESULT_ONLY, evidenceWarnings, type Event, type Run, type ServerFrame, type SpoolState } from "@brt/protocol";
import type { OrchestratorOptions } from "./orchestrator.ts";
import { Harness, IMPL, dirs, fence, nextRound, toDecision, toEvaluate } from "../testing/test-support-delivery.ts";

const BASE = "b".repeat(40);
const COMMIT = "d".repeat(40);
const TREE = "1".repeat(40);
const PR = "https://github.com/acme/solar/pull/7";
const ON = { loginRequired: true, autoDeliveryOn: true, mergeGapMs: 0 } satisfies Partial<OrchestratorOptions>;
const CAPS = ["ticket", "merge", "change_request_check"];
const SAFE = [...CAPS, RESULT_ONLY];

const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const log = (message: string): Event => ({ type: "log", level: "info", message });
// What the server sent since the runner connected again.
const before = new WeakMap<Harness, number>();
const sent = (h: Harness): ServerFrame[] => h.sent.slice(before.get(h) ?? 0);
const types = (h: Harness): string[] => sent(h).flatMap((f) => (f.type === "command" ? [f.command.type] : []));
const acks = (h: Harness, id: string): number[] => sent(h).flatMap((f) => (f.type === "ack" && f.run_id === id ? [f.seq] : []));
const losses = (h: Harness, id: string) => h.store.eventsAfter(id, 0).flatMap(({ envelope: { origin, event } }) => (origin === "orchestrator" && event.type === "log" && event.lost !== undefined ? [event.lost] : []));
const lostDecision = (h: Harness, id: string) => h.orchestrator.evidence(id).delivery_decision?.checks.flatMap((c) => c.reasons.map((r) => r.kind)).includes("events_lost");

// The runner connects again and says what it can still send.
function reconnect(h: Harness, spools: SpoolState[] | undefined, capabilities = SAFE): void {
  h.spools = spools;
  before.set(h, h.sent.length);
  h.connect(capabilities);
}

function harness(capabilities = SAFE): Harness {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-lost-"));
  dirs.push(dir);
  const h = new Harness(join(dir, "db.sqlite"), ON, capabilities);
  h.base = BASE;
  h.tree = () => TREE;
  return h;
}

beforeEach(() => void (["warn", "error"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {})));
afterEach(() => void vi.restoreAllMocks());

describe("a gap in the event numbers of a run", { timeout: 30_000 }, () => {
  const IDLE = [{ session_id: IMPL, working: false }];

  it("is only late while the runner still has the events: nothing is recorded, and each one is taken when it comes", () => {
    const h = harness();
    const id = toEvaluate(h);
    const first = h.store.contiguousRunnerSeq(id) + 1;
    const late = [log("a"), log("b"), log("c"), log("d")].map((event) => h.envelope(id, event));
    reconnect(h, [{ run_id: id, first_seq: first, sessions: IDLE }]);
    for (const at of [3, 1]) h.deliver(late[at] as (typeof late)[number]);
    expect(acks(h, id)).toEqual([first - 1, first - 1]);
    // The connection drops in the middle of the replay, and the runner has had no new ack.
    reconnect(h, [{ run_id: id, first_seq: first, sessions: IDLE }]);
    h.deliver(late[2] as (typeof late)[number]);
    expect(losses(h, id)).toEqual([]);
    h.deliver(late[0] as (typeof late)[number]);
    expect(acks(h, id)).toEqual([first - 1, first + 3]);
    expect(losses(h, id)).toEqual([]);
    expect(h.events(id).flatMap((e) => (e.type === "log" ? [e.message] : [])).slice(-4)).toEqual(["d", "b", "c", "a"]);
  });

  it("is lost below the first number that the runner has: said once, and the later events are acknowledged", () => {
    const h = harness();
    const id = toEvaluate(h);
    const first = h.store.contiguousRunnerSeq(id) + 1;
    const next = h.skip(id, 17);
    // A server of before stored a later event over the gap.
    const over = h.envelope(id, log("over the gap"));
    h.deliver(over);
    expect(acks(h, id).at(-1)).toBe(first - 1);

    reconnect(h, [{ run_id: id, first_seq: next, sessions: IDLE }]);
    expect(losses(h, id)).toEqual([{ count: 17, first_seq: first, last_seq: next - 1 }]);
    h.deliver(over);
    h.emit(id, log("after"));
    expect(acks(h, id)).toEqual([next, next + 1]);
    expect(run(h, id).state).toBe("to_evaluate");

    h.restart();
    before.delete(h);
    reconnect(h, [{ run_id: id, first_seq: next + 2 }]);
    expect(losses(h, id)).toHaveLength(1);
    expect(h.orchestrator.evidence(id).lost_events).toBe(17);
    expect(evidenceWarnings(h.orchestrator.evidence(id), run(h, id))).toContainEqual({ kind: "events_lost", tone: "attention", count: 17 });
  });

  it("counts only the numbers that are not here, and not those that the server had refused", () => {
    const h = harness();
    const id = toEvaluate(h);
    const first = h.store.contiguousRunnerSeq(id) + 1;
    h.skip(id, 1);
    h.emit(id, log("here"));
    h.emit(id, { type: "stage.started", stage: "deliver" });
    const next = h.skip(id, 2);
    reconnect(h, [{ run_id: id, first_seq: next, sessions: IDLE }]);
    expect(losses(h, id)).toEqual([{ count: 3, first_seq: first, last_seq: next - 1 }]);
  });

  it("is none when the missing number is one that the server refused", () => {
    const h = harness();
    const id = toEvaluate(h);
    h.emit(id, { type: "stage.started", stage: "deliver" });
    h.emit(id, log("after"));
    reconnect(h, [{ run_id: id, first_seq: h.store.contiguousRunnerSeq(id) + 1, sessions: IDLE }]);
    h.restart();
    reconnect(h, [{ run_id: id, first_seq: h.skip(id, 0), sessions: IDLE }]);
    expect(losses(h, id)).toEqual([]);
    expect(h.store.missesRunnerSeqs(id, h.skip(id, 0) - 1)).toBe(false);
    expect(h.store.missesRunnerSeqs(id, h.skip(id, 0))).toBe(true);
  });

  it("stays open with an older runner, which does not say what it has", () => {
    const h = harness();
    const id = toEvaluate(h);
    const last = h.store.contiguousRunnerSeq(id);
    h.skip(id, 3);
    reconnect(h, undefined);
    h.emit(id, log("later"));
    expect(acks(h, id)).toEqual([last]);
    expect(losses(h, id)).toEqual([]);
  });

  it("is not touched for the run of another machine or an unknown run, and a runner cannot write a loss itself", () => {
    const h = harness();
    const id = toEvaluate(h);
    h.orchestrator.enrolMachine({ id: "m2", labels: [] });
    h.store.updateRun({ ...run(h, id), machine_id: "m2" });
    reconnect(h, [{ run_id: id, first_seq: 500 }, { run_id: "nobody", first_seq: 4 }]);
    expect(losses(h, id)).toEqual([]);
    h.store.updateRun({ ...run(h, id), machine_id: "m1" });
    reconnect(h, [{ run_id: id, first_seq: 0 }]);
    h.emit(id, { type: "log", level: "warn", message: "x", lost: { count: 5, first_seq: 0, last_seq: 4, sessions: [{ session_id: IMPL, ended: true }] } });
    expect(h.orchestrator.evidence(id)).not.toHaveProperty("lost_events");
  });
});

describe("a run of which events are lost", { timeout: 30_000 }, () => {
  const lose = (h: Harness, id: string, capabilities = SAFE, sessions?: SpoolState["sessions"]): void =>
    reconnect(h, [{ run_id: id, first_seq: h.skip(id, 4), ...(sessions === undefined ? {} : { sessions }) }], capabilities);

  it.each([false, true])("after request changes a person approves, and only lost events add their own reason: events lost %s", (lost) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "commit_msg", error: "no" });
    expect(run(h, id).state).toBe("needs_attention");
    if (lost) lose(h, id, SAFE, [{ session_id: IMPL, working: false }]);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    nextRound(h, id, 2);
    expect(h.decisions(id).map((d) => d.mode)).toEqual(["auto", "person"]);
    expect(lostDecision(h, id)).toBe(lost);
  });

  it.each([
    ["a runner that can answer with its result only", SAFE, true],
    ["another runner", CAPS, false],
  ] as const)("an automatic delivery that was sent before, with %s: no new delivery", (_name, capabilities, asked) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    const first = h.take("run.deliver").command;
    expect(first).not.toHaveProperty("result_only");
    h.instance = "p2";
    lose(h, id, [...capabilities]);
    if (asked) {
      expect(h.take("run.deliver").command).toEqual({ ...first, result_only: true, pr_body: expect.any(String) });
      h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: PR, command_id: `${id}:deliver:1` });
      h.orchestrator.checkMerges(Date.now() + 120_000);
    }
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the server lost events of the run") });
    expect(types(h).filter((type) => type === "change_request.merge" || (!asked && type === "run.deliver"))).toEqual([]);
  });

  it.each([[SAFE, true], [CAPS, false]] as const)("a merge that was sent before is only asked for its result (%j)", (capabilities, asked) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: PR });
    h.orchestrator.checkMerges(Date.now() + 120_000);
    expect(h.take("change_request.merge").command).not.toHaveProperty("result_only");
    h.instance = "p2";
    lose(h, id, [...capabilities]);
    if (asked) {
      expect(h.take("change_request.merge").command).toMatchObject({ command_id: `${id}:merge:1:1`, result_only: true });
      expect(run(h, id).state).toBe("merging");
    } else {
      expect(types(h)).not.toContain("change_request.merge");
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the server lost events of the run") });
    }
  });

  it("an approval of a person holds: its delivery is sent again as it was", () => {
    const h = harness();
    const id = toEvaluate(h);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: TREE });
    const first = h.take("run.deliver").command;
    h.instance = "p2";
    lose(h, id);
    expect(h.take("run.deliver").command).toMatchObject({ tree: TREE, pr_title: (first as { pr_title: string }).pr_title });
    expect(sent(h).flatMap((f) => (f.type === "command" && f.command.type === "run.deliver" ? [Object.keys(f.command)] : [])).flat()).not.toContain("result_only");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: PR });
    expect(run(h, id).state).toBe("delivered");
  });

  const working = (h: Harness): string => {
    const id = toEvaluate(h);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    const first = h.take("session.send");
    expect(first.command).toMatchObject({ session_id: IMPL });
    h.emit(id, { type: "message.user", text: "Rename it.", source: "orchestrator" }, IMPL);
    return id;
  };

  it("a session that the runner has no more is closed, and one request for changes starts a new one", () => {
    const h = harness();
    const id = toEvaluate(h);
    lose(h, id);
    expect(losses(h, id)).toMatchObject([{ sessions: expect.arrayContaining([{ session_id: IMPL, ended: true }]) }]);
    expect(run(h, id).state).toBe("to_evaluate");
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    expect(types(h)).not.toContain("session.send");
    expect(h.take("session.start").command).toMatchObject({ stage: "implement" });
    expect(run(h, id).state).toBe("running");
  });

  it("a turn whose end is lost does not keep the run at work for ever", () => {
    for (const sessions of [undefined, [{ session_id: IMPL, working: false }]]) {
      const h = harness();
      const id = working(h);
      lose(h, id, SAFE, sessions);
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the server lost the end of the turn of the implement session") });
      h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Again." });
      expect(h.take(sessions === undefined ? "session.start" : "session.send").command).toMatchObject({ run_id: id });
      expect(run(h, id).state).toBe("running");
    }
  });

  it("a turn that is still open, or whose end is on its way, goes on", () => {
    const h = harness();
    const id = working(h);
    lose(h, id, SAFE, [{ session_id: IMPL, working: true }]);
    expect(losses(h, id)).toEqual([expect.not.objectContaining({ sessions: expect.anything() })]);
    expect(run(h, id).state).toBe("running");
    h.emit(id, { type: "message.assistant", text: fence({ summary: "Renamed.", commit_subject: "rename it", open_decisions: [] }) }, IMPL);
    h.emit(id, { type: "turn.ended", outcome: "success" }, IMPL);
    expect(h.take("gates.run").command).toMatchObject({ round: 2 });
  });
});
