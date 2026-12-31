import { mkdtempSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BASE_MERGE_AT_WORK, SHUTTING_DOWN, type Command, type Event, type Project, type Run } from "@brt/protocol";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { Auth } from "../access/auth.ts";
import { MERGE_GAP_MS, MERGE_WAIT_MS } from "./automatic.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import { baseMergeStep } from "./base-merge.ts";
import { deriveFacts } from "../runs/facts.ts";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { FILES, PATCH, Harness, IMPL, dirs, fence, gate, gatesRound, toDecision, turn } from "../testing/test-support-delivery.ts";

// The base branch moves during an automatic delivery.

type MergeBase = Extract<Command, { type: "run.merge_base" }>;
type MergeCommand = Extract<Command, { type: "change_request.merge" }>;
type BaseMerged = Extract<Event, { type: "base.merged" }>;

const BASES = ["b", "7", "8", "9"].map((c) => c.repeat(40)) as [string, string, string, string];
const COMMITS = ["c", "d", "f"].map((c) => c.repeat(40)) as [string, string, string];
const treeOf = (round: number): string => String(round).repeat(40);
const PR = "https://github.com/acme/solar/pull/7";
const ON = { loginRequired: true, autoDeliveryOn: true } satisfies Partial<OrchestratorOptions>;
const CAPABLE = runnerCapabilities({ ticket: true, reads_keys: false, workspace: false, preflight: false });
const DISK = { timeout: 30_000 };
const DANA = { login: "0123abcd", name: "Dana" };

function harness(capabilities = CAPABLE, path = ":memory:", options: Partial<OrchestratorOptions> = ON): Harness {
  const h = new Harness(path, options, capabilities);
  h.base = BASES[0];
  h.tree = treeOf;
  return h;
}
function onDisk(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-base-merge-"));
  dirs.push(dir);
  return harness(CAPABLE, join(dir, "db.sqlite"));
}

const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const count = (h: Harness, type: string): number => h.commandTypes().filter((t) => t === type).length;
const acts = (h: Harness): number => count(h, "run.merge_base") + count(h, "run.deliver") + count(h, "change_request.merge");
const later = (ms = MERGE_GAP_MS + 1_000): number => Date.now() + ms;
const PERSON = (h: Harness): PersonActor => {
  const person = personFromRequest(new Auth(h.store, { mode: "off" }), { headers: {} } as IncomingMessage);
  if (person === null) throw new Error("no person");
  return person;
};

const deliveredWith = (h: Harness, id: string, commit: string): void => h.emit(id, { type: "delivery.finished", ok: true, branch: h.branch, commit_sha: commit, pr_url: PR });

function toMerging(h: Harness, switchOn = true): string {
  if (switchOn) h.switchOn();
  const id = toDecision(h);
  h.take("run.deliver");
  deliveredWith(h, id, COMMITS[0]);
  expect(run(h, id).state).toBe("merging");
  return id;
}
function mergeCommand(h: Harness): MergeCommand {
  h.orchestrator.checkMerges(later());
  return h.take("change_request.merge").command as MergeCommand;
}
function baseMoved(h: Harness, id: string, to: string | undefined, command = mergeCommand(h)): void {
  const target = command.repos[0] as MergeCommand["repos"][number];
  h.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ repo: target.repo, commit_sha: target.commit_sha, state: "refused", code: "base_moved", ...(to === undefined ? {} : { base_sha_now: to }) }] });
}
// The next merge command of one run; commands of other runs are taken too.
function mergeOf(h: Harness, id: string): MergeCommand {
  h.orchestrator.checkMerges(later());
  for (;;) {
    const command = h.take("change_request.merge").command as MergeCommand;
    if (command.run_id === id) return command;
  }
}
const takeBaseMerge = (h: Harness): MergeBase => h.take("run.merge_base").command as MergeBase;

function answered(h: Harness, id: string, command: MergeBase, over: Partial<BaseMerged> = {}): void {
  const { command_id, commit_sha, from_base_sha, base_sha } = command;
  h.emit(id, { type: "base.merged", command_id, ok: true, commit_sha, from_base_sha, base_sha, ...over });
}
const mergedAs = (commit: string, round: number): Partial<BaseMerged> => ({ merge_commit_sha: commit, tree: treeOf(round), base_commits: 3 });

function review(h: Harness, id: string, round: number, findings: unknown[] = []): void {
  h.take("session.start");
  const sid = `s-again${round}`;
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
  turn(h, id, sid, fence({ summary: "Looks right.", findings }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, sid);
}
// From an ok base.merged to the new decision.
function checks(h: Harness, id: string, base: string, round: number): void {
  h.base = base;
  gatesRound(h, id, 0);
  gatesRound(h, id, round);
  review(h, id, round);
}
// One whole base merge, up to `merging` with its new commit.
function throughBaseMerge(h: Harness, id: string, n: 1 | 2): void {
  baseMoved(h, id, BASES[n]);
  answered(h, id, takeBaseMerge(h), mergedAs(COMMITS[n], n + 1));
  checks(h, id, BASES[n], n + 1);
  h.take("run.deliver");
  deliveredWith(h, id, COMMITS[n]);
  expect(run(h, id).state).toBe("merging");
}
const decidedBy = (h: Harness, id: string) => h.decisions(id).map((d) => d.mode);
const failedCodes = (h: Harness, id: string) => h.decisions(id).at(-1)?.checks.flatMap((c) => c.reasons.map((r) => r.code));

describe("a base merge", () => {
  it("merges the new base into the run branch, checks everything again, decides again, delivers and merges", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    expect(run(h, id)).toMatchObject({ state: "running", base_merge: { count: 0, now: "merging" } });
    const command = takeBaseMerge(h);
    expect(command).toEqual({ type: "run.merge_base", run_id: id, command_id: `${id}:merge-base:1`, repo: "acme/solar", branch: "feature/GH-12", commit_sha: COMMITS[0], from_base_sha: BASES[0], base_sha: BASES[1] });
    answered(h, id, command, mergedAs(COMMITS[1], 2));
    expect(run(h, id)).toMatchObject({ state: "running", base_merge: { count: 1, now: "checking" } });

    h.base = BASES[1];
    expect(h.sent.findLast((f) => f.type === "command")).toMatchObject({ command_id: `${id}:gates:0:base:1`, command: { type: "gates.run", round: 0, base_merge: 1 } });
    gatesRound(h, id, 0);
    gatesRound(h, id, 2);
    const prompt = h.sent.findLast((f) => f.type === "command" && f.command.type === "session.start");
    expect(JSON.stringify(prompt)).toContain(BASES[1]);
    expect(JSON.stringify(prompt)).not.toContain(BASES[0]);
    review(h, id, 2);
    expect(decidedBy(h, id)).toEqual(["auto", "auto"]);
    expect(h.decisions(id)[1]).toMatchObject({ round: 2, tree: treeOf(2) });
    expect(h.decisions(id)[1]?.checks).toHaveLength(8);

    const deliver = h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>;
    expect(deliver.tree).toBe(treeOf(2));
    expect(deliver.pr_body).toContain("merged the new base into this branch 1 time and ran every check again. This merged nothing into the base branch");
    expect(deliver.pr_body).toContain(`| ${BASES[0]} | ${BASES[1]} | 3 | ${COMMITS[1]} | ran | round 2 passed | automatic |`);
    deliveredWith(h, id, COMMITS[1]);
    const merge = mergeCommand(h);
    expect(merge.repos).toMatchObject([{ commit_sha: COMMITS[1], base_sha: BASES[1] }]);
    h.emit(id, { type: "merge.finished", kind: "delivery", state: "merged", command_id: merge.command_id as string, repos: [{ repo: "acme/solar", commit_sha: COMMITS[1], state: "merged", method: "merge", merge_commit_sha: "e".repeat(40), parents: [BASES[1], COMMITS[1]], tree: treeOf(2) }] });
    expect(run(h, id)).toMatchObject({ state: "delivered", base_merge: { count: 1 } });
    expect(run(h, id).base_merge?.now).toBeUndefined();
    const reasons = h.events(id).flatMap((e) => (e.type === "run.state_changed" && e.state === "delivered" ? [e.reason] : []));
    expect(reasons[0]).toContain("merged the new base into the run branch 1 time and ran every check again");
    expect(h.orchestrator.evidence(id)).toMatchObject({
      base_sha: BASES[1],
      base_merges: [{ state: "merged", from_base_sha: BASES[0], base_sha: BASES[1], delivered_commit: COMMITS[0], commit: COMMITS[1], base_commits: 3, rounds: [{ round: 2, passed: true }], decision: "auto" }],
    });
  });

  it("the timer steps both the base merge of one run and the revert of another", () => {
    const h = harness();
    const id = toMerging(h);
    throughBaseMerge(h, id, 1);
    const merge = mergeCommand(h);
    h.emit(id, { type: "merge.finished", kind: "delivery", state: "merged", command_id: merge.command_id as string, repos: [{ repo: "acme/solar", commit_sha: COMMITS[1], state: "merged", method: "merge", merge_commit_sha: "e".repeat(40), parents: [BASES[1], COMMITS[1]], tree: treeOf(2) }] });
    h.base = BASES[0];
    const other = toMerging(h, false);
    baseMoved(h, other, BASES[1], mergeOf(h, other));
    takeBaseMerge(h);
    expect(run(h, other).base_merge?.now).toBe("merging");

    h.orchestrator.requestRevert(id, { person: PERSON(h), actor: DANA });
    const command = h.take("change_request.revert").command as Extract<Command, { type: "change_request.revert" }>;
    // The delivered commit is the one of the base merge.
    expect(command).toMatchObject({ merge_commit: "e".repeat(40), delivered_commit: COMMITS[1] });
    h.emit(id, { type: "revert.finished", command_id: command.command_id, ok: true, branch: command.branch, commit_sha: "a".repeat(40), base_sha: BASES[2], tree: treeOf(4), pr_url: "https://github.com/acme/solar/pull/8" });

    const revert = mergeOf(h, id);
    expect(revert).toMatchObject({ kind: "revert", repos: [{ commit_sha: "a".repeat(40), base_sha: BASES[2] }] });
    // The base of the revert moved: a person merges it, and no base merge starts.
    const before = count(h, "run.merge_base");
    h.emit(id, { type: "merge.finished", kind: "revert", state: "refused", command_id: revert.command_id as string, repos: [{ repo: "acme/solar", commit_sha: "a".repeat(40), state: "refused", code: "base_moved", base_sha_now: BASES[3] }] });
    h.orchestrator.checkMerges(later());
    expect(count(h, "run.merge_base")).toBe(before);
    expect(run(h, id)).toMatchObject({ state: "delivered", base_merge: { count: 1 }, revert: { state: "open", code: "base_moved", reason: "the base branch moved after the revert was made" } });

    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, other)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the runner did not say in 60 minutes") });
  });

  it("stops at the third moved base", () => {
    const h = harness();
    const id = toMerging(h);
    throughBaseMerge(h, id, 1);
    throughBaseMerge(h, id, 2);
    baseMoved(h, id, BASES[3]);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the base moved 3 times") });
    expect(count(h, "run.merge_base")).toBe(2);
  });

  it("counts a base that moved again during the step, and asks again with the commit of now", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    answered(h, id, takeBaseMerge(h), { ok: false, code: "base_moved", base_sha_now: BASES[2] });
    const second = takeBaseMerge(h);
    expect(second).toMatchObject({ command_id: `${id}:merge-base:2`, commit_sha: COMMITS[0], from_base_sha: BASES[0], base_sha: BASES[2] });
    answered(h, id, second, { ok: false, code: "base_moved", base_sha_now: BASES[3] });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the base moved 3 times") });
    expect(count(h, "run.merge_base")).toBe(2);
  });

  it("a conflict: a person decides, with the paths, and nothing is delivered or merged", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    answered(h, id, takeBaseMerge(h), { ok: false, code: "conflict", paths: ["src/cli.ts"], paths_left_out: 4 });
    const reason = run(h, id).attention_reason;
    expect(run(h, id).state).toBe("needs_attention");
    expect(reason).toContain("the base moved and merging it conflicts: a person decides");
    expect(reason).toContain('"src/cli.ts" and 4 more');
    expect(reason).toContain("BRT merged nothing");
    expect(h.orchestrator.evidence(id).base_merges).toMatchObject([{ state: "failed", code: "conflict", paths: ["src/cli.ts"], paths_left_out: 4 }]);
    expect(count(h, "run.deliver")).toBe(1);
  });

  it.each(["base_rewritten", "not_delivered", "nothing_left", "kit_file", "session_at_work", "run_untrusted", "message_refused", "stopped", "failed", "a_new_code"])("the refusal %s of the runner waits for a person", (code) => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    answered(h, id, takeBaseMerge(h), { ok: false, code });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("was not merged into the run branch") });
    expect(count(h, "gates.run")).toBe(2);
  });

  it("an older runner, or no commit of the base now: a person, as before", () => {
    for (const [capabilities, to] of [[["ticket", "merge", "change_request_check"], BASES[1]], [CAPABLE, undefined]] as const) {
      const h = harness([...capabilities]);
      const id = toMerging(h);
      baseMoved(h, id, to);
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the base moved") });
      expect(count(h, "run.merge_base")).toBe(0);
    }
  });

  it("waits for an offline machine and sends the command when it is back, but not longer than the merge may wait", DISK, () => {
    for (const back of [true, false]) {
      const h = onDisk();
      const id = refusedWhileOffline(h);
      h.orchestrator.checkMerges(later());
      expect(run(h, id).state).toBe("merging");
      if (back) h.connect(CAPABLE);
      else h.orchestrator.checkMerges(later(MERGE_WAIT_MS + 1_000));
      expect(run(h, id).state).toBe(back ? "running" : "needs_attention");
      expect(count(h, "run.merge_base")).toBe(back ? 1 : 0);
    }
  });

  it("a workspace run never gets one", () => {
    const h = harness();
    const id = toMerging(h);
    h.store.updateRun({ ...run(h, id), workspace: "work" });
    const facts = deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
    expect(baseMergeStep(run(h, id), facts, undefined, BASES[1])).toMatchObject({ kind: "leave" });
    h.orchestrator.checkMerges(later());
    expect(count(h, "run.merge_base")).toBe(0);
  });
});

describe("the answer to a base merge", () => {
  it("counts only once, only with the id of the command, and only for the target asked for", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    const command = takeBaseMerge(h);
    answered(h, id, { ...command, command_id: "other" }, mergedAs(COMMITS[1], 2));
    expect(run(h, id).base_merge).toEqual({ count: 0, now: "merging" });
    answered(h, id, { ...command, base_sha: BASES[2] }, mergedAs(COMMITS[1], 2));
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("another base merge") });
    answered(h, id, command, mergedAs(COMMITS[1], 2));
    expect(count(h, "gates.run")).toBe(2);
  });

  it("a second answer changes nothing", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    const command = takeBaseMerge(h);
    answered(h, id, command, mergedAs(COMMITS[1], 2));
    answered(h, id, command, mergedAs(COMMITS[2], 3));
    expect(h.orchestrator.evidence(id).base_merges).toMatchObject([{ commit: COMMITS[1] }]);
    checks(h, id, BASES[1], 2);
    expect(run(h, id).state).toBe("delivering");
  });

  it("without the new commit or its tree waits for a person", () => {
    for (const over of [{ tree: treeOf(2) }, { merge_commit_sha: COMMITS[1] }]) {
      const h = harness();
      const id = toMerging(h);
      baseMoved(h, id, BASES[1]);
      answered(h, id, takeBaseMerge(h), over);
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("did not report the commit") });
    }
  });

  it("a refused command waits for a person", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    h.result(h.take("run.merge_base", false), { error: "no workspace" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("no workspace") });
  });

  it("a late ok after a person's turn began leaves nothing of the old change to approve", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    const command = takeBaseMerge(h);
    stopAll(h);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(CAPABLE);
    expect(run(h, id).state).toBe("needs_attention");
    answered(h, id, command, mergedAs(COMMITS[1], 2));
    expect(run(h, id).state).toBe("needs_attention");
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) })).toThrow();
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: true, tree: treeOf(1) })).toThrow();
    const waiting = run(h, id);
    expect(waiting.attention_reason).toContain("is stopped: ");
    expect(waiting.attention_reason).toContain("The new base is merged into the run branch, in the run workspace only, and nothing was pushed. The merged change is not checked, so it cannot be approved. Request changes runs the gates and the review on it");
    expect(waiting.base_merge).toEqual({ count: 1, unchecked: true });
  });

  it("an ok answer after a stop starts nothing: the reason says where the new base is and what a person can do", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    const command = takeBaseMerge(h);
    stopAll(h);
    expect(run(h, id).state).toBe("running");
    const sent = h.commandTypes().length;
    answered(h, id, command, mergedAs(COMMITS[1], 2));
    expect(h.commandTypes()).toHaveLength(sent);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", base_merge: { count: 1, unchecked: true } });
    const reason = run(h, id).attention_reason as string;
    for (const words of ["merged the new base into the run branch, in the run workspace only", "Nothing was pushed", "BRT starts no check by itself: ", "Request changes runs the gates and the review on it"]) expect(reason).toContain(words);
    expect(reason.match(/Request changes/g)).toHaveLength(1);
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: true, tree: treeOf(1) })).toThrow(/new base was merged into the run branch.*Request changes runs the gates and the review on it/);
  });

  // The person sends the run on after a stop: the implement turn, then the gates.
  function sentOn(h: Harness, answerLate: boolean): string {
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    const command = takeBaseMerge(h);
    stopAll(h);
    if (answerLate) {
      h.orchestrator.runnerClosed(h.conn, "m1");
      h.orchestrator.checkMerges();
      expect(run(h, id).state).toBe("needs_attention");
      h.connect(CAPABLE);
    }
    answered(h, id, command, mergedAs(COMMITS[1], 2));
    h.base = BASES[1];
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "look again" });
    h.take("session.send");
    turn(h, id, IMPL, fence({ summary: "Changed.", open_decisions: [] }));
    return id;
  }
  const gatesAnswer = (h: Harness, id: string, round: number, over: Parameters<typeof gate>[1]): void => {
    expect(h.take("gates.run").command).toMatchObject({ round, ...(round === 0 ? { base_merge: 1 } : {}) });
    if (round > 0) h.emit(id, { type: "diff.captured", round, base_sha: h.base, files: h.files, patch: h.patch, truncated: false, tree: treeOf(round) });
    h.emit(id, gate(round, over));
    h.emit(id, { type: "gates.finished", round, configured: true });
  };

  it.each([[false], [true]])("a person who sends the run on gets the baseline on the new base first (answer after the person's turn began: %s)", (late) => {
    const h = harness();
    const id = sentOn(h, late);
    const failing = { status: "failed", exit_code: 1, output_tail: "FAILED tests/test_a.py::test_old" } as const;
    gatesAnswer(h, id, 0, failing);
    gatesAnswer(h, id, 2, failing);
    // The test fails on the base too, so no session is asked to repair it.
    expect(count(h, "session.send")).toBe(1);
    review(h, id, 2);
    expect(run(h, id)).toMatchObject({ state: "to_evaluate", base_merge: { count: 1 } });
    expect(run(h, id).base_merge?.unchecked).toBeUndefined();
    expect(h.orchestrator.evidence(id).base_merges).toMatchObject([{ state: "merged", baseline: "ran", sent_on: true, rounds: [{ round: 2, passed: true }], decision: "person" }]);
    expect(h.orchestrator.evidence(id)).toMatchObject({ base_sha: BASES[1], baseline: { round: 0 }, tree: treeOf(2) });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "once more" });
    turn(h, id, IMPL, "");
    expect(h.commandTypes().filter((type) => type === "gates.run")).toHaveLength(5);
    // New work: the decision of before is not about it.
    expect(h.orchestrator.evidence(id).base_merges?.[0]?.decision).toBeUndefined();
  });

  it("the new baseline of a person goes out again after a restart, with the same id", DISK, () => {
    const h = onDisk();
    const id = sentOn(h, false);
    const first = h.take("gates.run", false);
    h.restart();
    h.connect(CAPABLE);
    expect(h.take("gates.run")).toEqual(first);
    h.emit(id, gate(0));
    h.emit(id, { type: "gates.finished", round: 0, configured: true });
    expect(h.take("gates.run").command).toMatchObject({ round: 2 });
  });

  it("a baseline that cannot run after a person sent the run on waits for the person again", () => {
    const h = harness();
    const id = sentOn(h, false);
    gatesAnswer(h, id, 0, { status: "error", exit_code: null, error: "not run: no copy" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("could not run on the new base: not run: no copy") });
    expect(run(h, id).attention_reason?.match(/Request changes/g)).toHaveLength(1);
  });

  // The gate gave no list of tests, or a list that names no failing test.
  it.each([["no parser", {}], ["junit without a name", { failing_tests: [], tests_total: 3 }]])("a gate that could not run on the new base excuses no failure (%s)", (_name, list) => {
    const h = harness();
    const id = sentOn(h, false);
    gatesAnswer(h, id, 0, { status: "error", exit_code: null, error: "not run: no copy" });
    expect(run(h, id).attention_reason).toContain("A gate that gave no result on the new base then counts as failed when it fails");
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "go on" });
    const reviews = count(h, "session.start");
    for (let round = 2; run(h, id).state === "running"; round++) {
      h.take("session.send");
      turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the flag", open_decisions: [] }));
      gatesAnswer(h, id, round, { status: "failed", exit_code: 1, ...list });
      expect(h.orchestrator.evidence(id).latest).toMatchObject({ round, passed: false });
      expect(h.orchestrator.evidence(id).latest?.verdicts?.[0]).toMatchObject({ gate_id: "test", verdict: "failed" });
    }
    expect(run(h, id).attention_reason).toContain("There is nothing to compare with, because a gate could not run on the base commit: test");
    expect(count(h, "session.start")).toBe(reviews);
    const evidence = h.orchestrator.evidence(id);
    expect(evidence.base_merges).toMatchObject([{ baseline: "failed", sent_on: true, rounds: [{ passed: false }, { passed: false }, { passed: false }, { passed: false }] }]);
    const tree = evidence.tree as string;
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree })).toThrow(/override/);
    h.orchestrator.evaluate(id, { decision: "approve", override: true, tree });
    const body = (h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>).pr_body;
    expect(body).toContain("merged the new base into this branch 1 time. This merged nothing into the base branch. The table says which checks ran after it. A person sent the run on after it");
    expect(body).not.toContain("every check");
    expect(body).toContain("| could not run | round 2 failed, round 3 failed, round 4 failed, round 5 failed | none |");
  });

  it.each<[string, Partial<BaseMerged>, string]>([
    ["a conflict", { ok: false, code: "conflict", paths: ["src/cli.ts"] }, 'The runner answered since then: merging the new base into the run branch conflicts: a person decides. Files with a conflict: "src/cli.ts".'],
    ["an error", { ok: false, code: "failed", error: "disk full" }, "The runner answered since then: the new base was not merged into the run branch"],
    ["ok", mergedAs(COMMITS[1], 2), "The new base is merged into the run branch, in the run workspace only"],
  ])("a late answer takes the place of what was not known: %s", (_name, over, words) => {
    for (const refused of [false, true]) {
      const h = harness();
      const id = toMerging(h);
      baseMoved(h, id, BASES[1]);
      const command = takeBaseMerge(h);
      stopAll(h);
      h.orchestrator.runnerClosed(h.conn, "m1");
      h.orchestrator.checkMerges();
      h.connect(CAPABLE);
      let old = "The runner may have done it already";
      if (refused) {
        h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
        h.result(h.take("run.deliver", false), { error: BASE_MERGE_AT_WORK });
        old = "is being merged into the run branch; nothing else may use the clone now. Try again";
      }
      expect(run(h, id).attention_reason).toContain(old);
      expect(h.orchestrator.evidence(id).base_merges).toMatchObject([{ state: "merging", unanswered: true }]);
      answered(h, id, command, over);
      const reason = run(h, id).attention_reason;
      expect(reason).not.toContain(old);
      expect(reason).toContain(words);
      expect(reason?.includes("was merging the new base into the run branch at that moment")).toBe(refused);
      expect(h.orchestrator.evidence(id).base_merges?.[0]?.unanswered).toBeUndefined();
    }
  });

  it("a server clock that jumped back does not keep the run waiting", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    expect(h.orchestrator.evidence(id).base_merges?.[0]?.unanswered).toBeUndefined();
    h.orchestrator.checkMerges(Date.now() - MERGE_WAIT_MS + 60_000);
    expect(run(h, id).state).toBe("running");
    h.orchestrator.checkMerges(Date.now() - MERGE_WAIT_MS - 60_000);
    expect(run(h, id).state).toBe("needs_attention");
  });

  it("does not wait longer for the answer than a merge may wait", () => {
    for (const online of [true, false]) {
      const h = harness();
      const id = toMerging(h);
      baseMoved(h, id, BASES[1]);
      const command = takeBaseMerge(h);
      if (!online) h.orchestrator.runnerClosed(h.conn, "m1");
      h.orchestrator.checkMerges(later(MERGE_WAIT_MS - 60_000));
      expect(run(h, id).state).toBe("running");
      h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("did not say in 60 minutes") });
      expect(run(h, id).attention_reason?.includes("offline")).toBe(!online);
      if (!online) h.connect(CAPABLE);
      answered(h, id, command, mergedAs(COMMITS[1], 2));
      expect(run(h, id)).toMatchObject({ state: "needs_attention", base_merge: { unchecked: true } });
      expect(count(h, "gates.run")).toBe(2);
    }
  });

  it("a stop while the machine is offline is a person's turn at once, and while it is connected the answer comes first", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    const command = takeBaseMerge(h);
    stopAll(h);
    h.orchestrator.checkMerges();
    expect(run(h, id).state).toBe("running");
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.checkMerges();
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("The runner may have done it already") });
    // The runner did not do it: the change of before can still be approved.
    h.connect(CAPABLE);
    answered(h, id, command, { ok: false, code: "failed" });
    expect(run(h, id).attention_reason).not.toContain("Request changes");
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
  });

  it.each<[string, (h: Harness, frame: ReturnType<Harness["take"]>) => void]>([
    ["shuts down", (h, frame) => h.result(frame, { error: "shutting down", code: SHUTTING_DOWN })],
    ["loses the command", () => {}],
  ])("a runner that %s gets the same command after the reconnect, with the same id", (_name, act) => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    const first = h.take("run.merge_base", false);
    act(h, first);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.instance = "p2";
    h.connect(CAPABLE);
    const again = h.take("run.merge_base");
    expect(again).toEqual(first);
    expect(h.events(id).filter((e) => e.type === "base_merge.requested")).toHaveLength(1);
    answered(h, id, again.command as MergeBase, mergedAs(COMMITS[1], 2));
    expect(run(h, id).base_merge).toEqual({ count: 1, now: "checking" });
  });
});

describe("the checks after a base merge", () => {
  const checking = (h: Harness, switchOn = true): string => {
    const id = toMerging(h, switchOn);
    baseMoved(h, id, BASES[1]);
    answered(h, id, takeBaseMerge(h), mergedAs(COMMITS[1], 2));
    h.base = BASES[1];
    return id;
  };
  const personTurn = (h: Harness, id: string, words: string): void => {
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining(words) });
    expect(run(h, id).attention_reason).toContain("in the run workspace only");
    expect(count(h, "run.deliver")).toBe(1);
  };
  const finished = (round: number): Event => ({ type: "gates.finished", round, configured: true });

  it("a gate that cannot run on the new base: a person", () => {
    const h = harness();
    const id = checking(h);
    h.take("gates.run");
    h.emit(id, { type: "gate.finished", gate_id: "test", round: 0, required: true, status: "error", exit_code: null, duration_ms: 0, output_tail: "", error: "not run: no copy" });
    h.emit(id, finished(0));
    personTurn(h, id, "the gates could not run on the new base: not run: no copy");
  });

  it("gates that fail on the merged change: a person, no session repairs it", () => {
    const h = harness();
    const id = checking(h);
    gatesRound(h, id, 0);
    h.take("gates.run");
    h.emit(id, { type: "diff.captured", round: 2, base_sha: h.base, files: h.files, patch: h.patch, truncated: false, tree: treeOf(2) });
    h.emit(id, { type: "gate.finished", gate_id: "test", round: 2, required: true, status: "failed", exit_code: 1, duration_ms: 5, output_tail: "" });
    h.emit(id, finished(2));
    personTurn(h, id, "the gates do not pass on the result: test");
    expect(count(h, "session.send")).toBe(0);
  });

  it.each<[string, (h: Harness) => void]>([
    ["another tree", (h) => (h.tree = () => treeOf(9))],
    ["the old base", (h) => (h.base = BASES[0])],
  ])("a captured change with %s: a person", (_name, act) => {
    const h = harness();
    const id = checking(h);
    gatesRound(h, id, 0);
    act(h);
    gatesRound(h, id, 2);
    personTurn(h, id, "is not the merged one");
  });

  it("blockers of the new review: a person, no session repairs them", () => {
    const h = harness();
    const id = checking(h);
    gatesRound(h, id, 0);
    gatesRound(h, id, 2);
    review(h, id, 2, [{ severity: "blocker", title: "Wrong", body: "b" }]);
    personTurn(h, id, "the new review found 1 blocker(s)");
    expect(count(h, "session.send")).toBe(0);
  });

  it.each(["live", "after a restart"])("a blocker of the new review still needs a confirmation after a person sent the run on (%s)", { timeout: 30_000 }, (how) => {
    const h = how === "live" ? harness() : onDisk();
    const maybeRestart = (): void => {
      if (how === "live") return;
      h.restart();
      h.connect(CAPABLE);
    };
    const id = checking(h);
    gatesRound(h, id, 0);
    gatesRound(h, id, 2);
    review(h, id, 2, [{ severity: "blocker", title: "Wrong", detail: "b" }]);
    personTurn(h, id, "the new review found 1 blocker(s)");
    expect(h.orchestrator.evidence(id).blockers_sent_to_fix).toBeUndefined();
    maybeRestart();
    h.orchestrator.sendMessage(id, "Go on.");
    h.take("session.send");
    turn(h, id, IMPL, fence({ summary: "Done.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    gatesRound(h, id, 3);
    review(h, id, 3);
    maybeRestart();
    expect(run(h, id).state).toBe("to_evaluate");
    expect(decidedBy(h, id).at(-1)).toBe("person");
    expect(h.orchestrator.evidence(id).blockers_sent_to_fix).toMatchObject([{ fix: 1, not_sent: true, to_person: true, blockers: [{ title: "Wrong" }], later_reviews: [{ blockers: 0 }] }]);
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(3) })).toThrow("a person sent the run on after review");
    // Only the delivery before the base merge; a restarted harness counts from 0.
    expect(count(h, "run.deliver")).toBe(how === "live" ? 1 : 0);
  });

  it("a file the delivered change did not touch: a person approves", () => {
    const h = harness();
    const id = checking(h);
    gatesRound(h, id, 0);
    h.files = [...FILES, { path: "src/other.ts", status: "modified", added: 1, removed: 0, binary: false }];
    gatesRound(h, id, 2);
    review(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(failedCodes(h, id)).toContain("merge_changed_files");
    expect(count(h, "run.deliver")).toBe(1);
  });

  it("the merge names only the commit of the base merge: another delivered commit stops it", () => {
    const h = harness();
    const id = checking(h);
    checks(h, id, BASES[1], 2);
    h.take("run.deliver");
    deliveredWith(h, id, COMMITS[2]);
    h.orchestrator.checkMerges(later());
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("not the commit of the base merge") });
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("knows both paths of a file that the delivered change renamed", () => {
    const renamed = [{ ...(FILES[0] as (typeof FILES)[number]), path: "src/new.ts", old_path: "src/old.ts", status: "renamed" as const }];
    const patch = "diff --git a/src/old.ts b/src/new.ts\nsimilarity index 50%\nrename from src/old.ts\nrename to src/new.ts\n" + PATCH.split("\n").slice(1).join("\n").replace("a/src/cli.ts", "a/src/old.ts").replace("b/src/cli.ts", "b/src/new.ts");
    const h = harness();
    Object.assign(h, { files: renamed, patch });
    const id = checking(h);
    checks(h, id, BASES[1], 2);
    expect(failedCodes(h, id)).toEqual([]);
    expect(run(h, id).state).toBe("delivering");
  });

  it("limits made wider after the first decision do not count, and stricter ones do", () => {
    const change = (h: Harness, over: object): void => {
      const settings = h.orchestrator.settings;
      h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...settings.auto_delivery?.repos.solar, ...over } } } } as typeof settings);
    };
    const wide = harness();
    wide.switchOn();
    change(wide, { max_changed_lines: 20, protected_paths: ["infra/**"] });
    const id = checking(wide, false);
    change(wide, { max_changed_lines: 400, protected_paths: [] });
    checks(wide, id, BASES[1], 2);
    expect(wide.decisions(id)[1]?.policy?.limits).toMatchObject([{ max_changed_lines: 20, protected_paths: ["infra/**"] }]);
    wide.take("run.deliver");
    deliveredWith(wide, id, COMMITS[1]);
    expect(mergeCommand(wide).repos[0]?.limits).toMatchObject({ max_changed_lines: 20, protected_paths: ["infra/**"] });

    const strict = harness();
    const other = checking(strict);
    change(strict, { max_changed_lines: 5 });
    checks(strict, other, BASES[1], 2);
    expect(run(strict, other).state).toBe("to_evaluate");
    expect(count(strict, "run.deliver")).toBe(1);
  });
});

function stopAll(h: Harness): void {
  h.store.stopAutoDelivery(PERSON(h), DANA);
  h.orchestrator.reloadSettings();
}

// The runner's answer is stored, and the server ends before it acts on it. The machine is offline afterwards.
function refusedWhileOffline(h: Harness, switchOn = true): string {
  const id = toMerging(h, switchOn);
  const command = mergeCommand(h);
  const last = h.store.eventsAfter(id, 0).filter((e) => e.envelope.origin === "runner").at(-1)?.envelope;
  if (last === undefined) throw new Error("no runner event");
  const lost = h.envelope(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ repo: "acme/solar", commit_sha: COMMITS[0], state: "refused", code: "base_moved", base_sha_now: BASES[1] }] });
  h.store.appendEvent(lost);
  h.restart();
  return id;
}

// A runner that does all its work well: it answers every command the server sends, in order.
class Play {
  next: number;
  reviews = 0;
  readonly h: Harness;
  readonly id: string;
  constructor(h: Harness, id: string) {
    this.h = h;
    this.id = id;
    this.next = h.sent.length;
  }
  // Stops before the first command that `at` names; true when it came.
  until(at?: (command: Command) => boolean): boolean {
    const { h, id } = this;
    for (; this.next < h.sent.length; this.next++) {
      const frame = h.sent[this.next];
      if (frame?.type !== "command") continue;
      const { command } = frame;
      if (at?.(command) === true) return true;
      h.result(frame);
      if (command.type === "run.merge_base") answered(h, id, command, mergedAs(COMMITS[1], 2));
      else if (command.type === "gates.run") this.gates(command.round);
      else if (command.type === "session.start") {
        const sid = `s-play${++this.reviews}`;
        h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
        turn(h, id, sid, fence({ summary: "Looks right.", findings: [] }));
      } else if (command.type === "session.end") h.emit(id, { type: "session.ended", outcome: "closed" }, command.session_id);
      else if (command.type === "run.deliver") deliveredWith(h, id, COMMITS[1]);
    }
    return false;
  }
  gates(round: number): void {
    const { h, id } = this;
    if (round > 0) h.emit(id, { type: "diff.captured", round, base_sha: BASES[1], files: h.files, patch: h.patch, truncated: false, tree: treeOf(round) });
    h.emit(id, { type: "gate.finished", gate_id: "test", round, required: true, status: "passed", exit_code: 0, duration_ms: 5, output_tail: "" });
    h.emit(id, { type: "gates.finished", round, configured: true, gates_hash: "c".repeat(64), sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true, gate_net: "proxy", gate_cache: "overlay" });
  }
}

// Every state between "the base moved" and the next merge command.
const PLACES: [string, ((command: Command) => boolean) | null][] = [
  ["the refusal waits for the machine", null],
  ["the base merge is asked for", (c) => c.type === "run.merge_base"],
  ["the new baseline runs", (c) => c.type === "gates.run" && c.round === 0],
  ["the gates run on the merged change", (c) => c.type === "gates.run" && c.round > 0],
  ["the new review works", (c) => c.type === "session.start"],
  ["the merge commit is delivered", (c) => c.type === "run.deliver"],
  ["the next merge is due", () => false],
];
const switchTo = (h: Harness, value: boolean): void => {
  // As it was: also while the machine is offline, when a person could not bind it again.
  const binding = h.orchestrator.settings.auto_delivery?.repos.solar?.binding ?? null;
  h.store.setAutoDeliveryField(PERSON(h), DANA, { scope: "repo", name: "solar" }, "enabled", value, () => ({ binding }) as never);
  h.orchestrator.reloadSettings();
};
const machine = (h: Harness, bound: boolean): void => {
  h.store.setAutoDeliveryBinding(PERSON(h), DANA, { scope: "repo", name: "solar" }, (stored) => {
    if (stored?.binding == null) throw new Error("not bound");
    return { ...stored.binding, machines: bound ? [{ id: "m1", enrolled_at: h.store.getMachine("m1")?.created_at ?? "" }] : [] } as typeof stored.binding;
  });
  h.orchestrator.reloadSettings();
};
const release = (h: Harness): void => {
  h.store.releaseAutoDelivery(PERSON(h), DANA, () => undefined);
  h.orchestrator.reloadSettings();
};
const STOPS: [string, (h: Harness, id: string) => void][] = [
  ["Stop all", (h) => stopAll(h)],
  ["Stop all, then start again", (h) => (stopAll(h), release(h))],
  ["the repo switched off", (h) => switchTo(h, false)],
  ["the repo switched off, then on", (h) => (switchTo(h, false), switchTo(h, true))],
  ["the machine removed", (h) => machine(h, false)],
  ["the machine removed, then added", (h) => (machine(h, false), machine(h, true))],
  ["a server start with off, then with on", (h) => (h.restart(false, { loginRequired: true, autoDeliveryOff: true }), h.restart(false, ON))],
  ["a person's Stop", (h, id) => h.orchestrator.stop(id)],
];

const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "teal", repos: ["solar"], workspaces: [] };
const gamma: Project = { id: "gamma-a1b2", name: "Gamma", colour: "rose", repos: ["solar"], workspaces: [] };
const setProjects = (h: Harness, projects: Project[]): void => void h.orchestrator.putSettings({ ...h.orchestrator.settings, projects });
const switchProject = (h: Harness, project: Project, on: boolean): void => {
  h.store.setAutoDeliveryField(PERSON(h), DANA, { scope: "project", name: project.id }, "enabled", on, () => ({ binding: on ? { repos: project.repos, workspaces: project.workspaces } : null }));
  h.orchestrator.reloadSettings();
};
// In two projects, so the run stores none and every project of its repo counts.
const inTwo = (h: Harness): void => {
  h.switchOn();
  setProjects(h, [alpha, beta]);
  switchProject(h, alpha, true);
  switchProject(h, beta, true);
};
const PROJECT_STOPS: [string, (h: Harness) => void][] = [
  ["the project switched off", (h) => switchProject(h, alpha, false)],
  ["the project switched off, then on", (h) => (switchProject(h, alpha, false), switchProject(h, alpha, true))],
  ["the repo in one more project that is on too", (h) => (setProjects(h, [alpha, beta, gamma]), switchProject(h, gamma, true))],
];

describe("nothing goes on by itself after a stop", () => {
  const reach = (h: Harness, at: (typeof PLACES)[number][1], switchOn = true): { id: string; play: Play } => {
    if (at === null) {
      const id = refusedWhileOffline(h, switchOn);
      return { id, play: new Play(h, id) };
    }
    const id = toMerging(h, switchOn);
    const command = mergeCommand(h);
    const play = new Play(h, id);
    baseMoved(h, id, BASES[1], command);
    play.until(at);
    return { id, play };
  };

  it.each(PLACES.flatMap(([place, at]) => PROJECT_STOPS.map(([stop, act]) => ({ place, at, stop, act }))))("$place, $stop", DISK, ({ at, act }) => {
    const h = onDisk();
    inTwo(h);
    const { id, play } = reach(h, at, false);
    const sent = acts(h);
    act(h);
    if (at === null) h.connect(CAPABLE);
    play.until();
    h.orchestrator.checkMerges(later());
    play.until();
    expect(acts(h)).toBe(sent);
    expect(["needs_attention", "to_evaluate"]).toContain(run(h, id).state);
  });

  it("with the project switched on all the time the run goes on", () => {
    const h = harness();
    inTwo(h);
    const { id, play } = reach(h, () => false, false);
    play.until();
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("merging");
    expect(count(h, "change_request.merge")).toBe(2);
  });

  it.each(PLACES)("without a stop, the run goes on from: %s", DISK, (_place, at) => {
    const h = onDisk();
    const { id, play } = reach(h, at);
    h.restart();
    play.next = 0;
    h.connect(CAPABLE);
    play.until();
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("merging");
    expect(count(h, "change_request.merge")).toBe(1);
  });

  const cases = PLACES.flatMap(([place, at]) => STOPS.flatMap(([stop, act]) => (["the same server", "a restarted server"] as const).map((server) => ({ place, at, stop, act, server }))));
  // A person's Stop is refused while a delivery is at work on a connected machine; automatic.test.ts covers it.
  it.each(cases.filter((c) => !(c.stop === "a person's Stop" && c.place === "the merge commit is delivered")))("$place, $stop, $server", DISK, ({ at, act, stop, server }) => {
    const h = onDisk();
    const { id, play } = reach(h, at);
    const before = h.sent;
    const sent = acts(h);
    const stopped = stop === "a person's Stop";
    act(h, id);
    if (server === "a restarted server") h.restart();
    const fresh = h.sent !== before;
    if (fresh) {
      play.next = 0;
      h.connect(CAPABLE);
    }
    // The runner had the command before the stop, so its answer still comes.
    play.until();
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.instance = "p2";
    h.connect(CAPABLE);
    play.until();
    h.orchestrator.checkMerges(later());
    play.until();
    expect(acts(h)).toBe(fresh ? 0 : sent);
    expect(["needs_attention", "to_evaluate", "discarded"]).toContain(run(h, id).state);
    // An ok answer to the base merge after the stop starts no gate and no session.
    if (at === PLACES[1]?.[1] && !fresh) {
      expect(h.commandTypes().slice(-1)).toEqual([stopped ? "run.stop" : "run.merge_base"]);
      expect(run(h, id).base_merge).toMatchObject({ count: 1, unchecked: true });
    }
  });

  const HOW = ["while the machine is connected", "while the machine is offline", "then a restarted server"] as const;
  const late = [...STOPS.map(([stop, act]) => ({ stop, act, project: false })), ...PROJECT_STOPS.map(([stop, act]) => ({ stop, act, project: true }))];
  it.each(late.flatMap((row) => HOW.map((how) => ({ ...row, how }))))("an ok answer after the stop starts no gate and no session: $stop, $how", DISK, ({ stop, act, how, project }) => {
    const h = onDisk();
    if (project) inTwo(h);
    const id = toMerging(h, !project);
    baseMoved(h, id, BASES[1]);
    const command = takeBaseMerge(h);
    if (how === "while the machine is offline") h.orchestrator.runnerClosed(h.conn, "m1");
    act(h, id);
    if (how === "then a restarted server") h.restart();
    if (how !== "while the machine is connected") {
      h.orchestrator.checkMerges();
      expect(["needs_attention", "discarded"]).toContain(run(h, id).state);
      h.connect(CAPABLE);
    } else if (stop.includes("server start")) h.connect(CAPABLE);
    const gates = count(h, "gates.run");
    const sessions = count(h, "session.start");
    answered(h, id, command, mergedAs(COMMITS[1], 2));
    h.orchestrator.checkMerges(later());
    expect(count(h, "gates.run")).toBe(gates);
    expect(count(h, "session.start")).toBe(sessions);
    expect(["needs_attention", "discarded"]).toContain(run(h, id).state);
    if (run(h, id).state === "discarded") return;
    expect(run(h, id).attention_reason).toContain("Request changes runs the gates and the review on it");
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: true, tree: treeOf(1) })).toThrow(/Request changes/);
  });

  it("a base that moved again after a stop gets no second base merge", () => {
    for (const [, act] of STOPS.filter(([name]) => !name.includes("server start"))) {
      const h = harness();
      const id = toMerging(h);
      baseMoved(h, id, BASES[1]);
      const command = takeBaseMerge(h);
      act(h, id);
      answered(h, id, command, { ok: false, code: "base_moved", base_sha_now: BASES[2] });
      expect(run(h, id).state).toBe("needs_attention");
      expect(count(h, "run.merge_base")).toBe(1);
    }
  });

  it("a merge method that changed after the first decision: a person approves", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    answered(h, id, takeBaseMerge(h), mergedAs(COMMITS[1], 2));
    const settings = h.orchestrator.settings;
    h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...settings.auto_delivery?.repos.solar, merge_method: "squash" } } } } as typeof settings);
    checks(h, id, BASES[1], 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(failedCodes(h, id)).toContain("method_changed");
  });

  it("a person who works on the run ends the base merge: later work is judged as any other", () => {
    const h = harness();
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    answered(h, id, takeBaseMerge(h), { ok: false, code: "conflict", paths: ["a"] });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "solve it" });
    turn(h, id, IMPL, "");
    expect(run(h, id).base_merge).toEqual({ count: 0 });
  });
});

describe("a person merges the change request after a base merge", () => {
  it.each([[COMMITS[1], "delivered"], [COMMITS[0], "needs_attention"]] as const)("the delivered commit is the commit of the base merge: merged at %s is %s", (head_sha_now, state) => {
    const h = harness();
    const id = toMerging(h);
    throughBaseMerge(h, id, 1);
    const command = mergeCommand(h);
    const { repo } = command.repos[0] as MergeCommand["repos"][number];
    h.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ repo, commit_sha: COMMITS[1], state: "refused", code: "not_open", change_request: "merged", head_sha_now }] });
    expect(run(h, id)).toMatchObject({ state, pr_state: "merged", merge: { merged_by: "forge", delivered_commit: COMMITS[1] } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    if (state === "needs_attention") expect(run(h, id).attention_reason).toContain(`at the commit ${COMMITS[0]}, not at the delivered commit ${COMMITS[1]}`);
  });
});

type Deliver = Extract<Command, { type: "run.deliver" }>;
type Finished = Extract<Event, { type: "delivery.finished" }>;
const PR8 = "https://github.com/acme/solar/pull/8";

describe("a second automatic delivery goes to the change request of the first one", () => {
  const OLD = CAPABLE.filter((word) => word !== "change_request_check");
  const stopWith = (h: Harness, id: string, stopped: NonNullable<Finished["stopped"]>): void =>
    h.emit(id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", commit_sha: COMMITS[1], failed_step: "push", error: "x", stopped });
  // Up to the second run.deliver.
  const toSecond = (h: Harness, capabilities = CAPABLE): { id: string; command: Deliver } => {
    const id = toMerging(h);
    baseMoved(h, id, BASES[1]);
    answered(h, id, takeBaseMerge(h), mergedAs(COMMITS[1], 2));
    if (capabilities !== CAPABLE) h.connect(capabilities);
    checks(h, id, BASES[1], 2);
    return { id, command: h.take("run.deliver").command as Deliver };
  };
  const reasonOf = (h: Harness, id: string) => h.events(id).flatMap((e) => (e.type === "run.state_changed" ? [e.reason] : [])).at(-1);
  const evaluate = (h: Harness, id: string, decision: "approve" | "request_changes") =>
    h.orchestrator.evaluate(id, decision === "approve" ? { decision, override: false, tree: treeOf(2) } : { decision, override: false, text: "again" });

  it("the command names it, also when it is sent again, and the first one names none", () => {
    const h = harness();
    const { command, id } = toSecond(h);
    const [first] = h.sent.flatMap((f) => (f.type === "command" && f.command.type === "run.deliver" ? [f.command] : []));
    expect(first).not.toHaveProperty("earlier");
    expect(command.earlier).toEqual({ pr_url: PR, commit_sha: COMMITS[0] });
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.instance = "p2";
    h.connect(CAPABLE);
    expect(h.take("run.deliver").command).toEqual(command);
    deliveredWith(h, id, COMMITS[1]);
    expect(run(h, id).state).toBe("merging");
  });

  it("a runner that cannot check it gets no delivery, no base merge, and no command again", () => {
    const old = harness(OLD);
    old.switchOn();
    const first = toDecision(old);
    expect(run(old, first).state).toBe("to_evaluate");
    expect(count(old, "run.deliver")).toBe(0);
    expect(old.events(first).find((e) => e.type === "delivery.decided")).toMatchObject({ mode: "person", checks: expect.arrayContaining([{ id: "runner", ok: false, reasons: [{ code: "runner_cannot_check" }] }]) });

    const later = harness();
    const id = toMerging(later);
    const open = mergeCommand(later);
    later.connect(OLD);
    baseMoved(later, id, BASES[1], open);
    expect(count(later, "run.merge_base")).toBe(0);
    expect(run(later, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the runner of the machine is too old to check whether the change request is still open") });

    const h = harness();
    const second = toSecond(h);
    const sent = count(h, "run.deliver");
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.instance = "p2";
    h.connect(OLD);
    expect(count(h, "run.deliver")).toBe(sent);
    expect(run(h, second.id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the automatic delivery is stopped: the runner of the machine is too old") });
  });

  it("without a known link of the first one, no base merge starts", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMITS[0] });
    baseMoved(h, id, BASES[1]);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the pull request of the earlier delivery is not known") });
    expect(count(h, "run.merge_base")).toBe(0);
  });

  it.each([["another one", PR8], ["none", undefined]])("a runner that delivered to %s: no merge command follows", (_name, url) => {
    const h = harness();
    const { id } = toSecond(h);
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMITS[1], ...(url === undefined ? {} : { pr_url: url }) });
    const sent = count(h, "change_request.merge");
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(sent);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining(`and not to the pull request of the earlier delivery, ${PR}. BRT merges neither`) });
  });

  it("the same change request on a page that writes the link in another case is the same one", () => {
    const h = harness();
    const { id } = toSecond(h);
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMITS[1], pr_url: "https://github.com/Acme/Solar/pull/7" });
    expect(run(h, id).state).toBe("merging");
  });

  it.each([
    ["merged at another commit", { code: "not_open", change_request: "merged", head_sha_now: COMMITS[2] }, `merged at the commit ${COMMITS[2]}, not at the delivered commit ${COMMITS[0]}. It was merged on the forge, not by BRT`, "forge"],
    ["merged into another branch", { code: "not_open", change_request: "merged", head_sha_now: COMMITS[0], other_base: "release" }, 'into the branch "release"', "forge"],
    ["merged, and no commit named", { code: "not_open", change_request: "merged" }, "It is not known whether BRT or a person merged it", "not_known"],
    ["a word it does not know", { code: "not_open", change_request: "locked" }, "the change request is not open", undefined],
  ] as const)("%s: a person", (_name, stopped, words, merged_by) => {
    const h = harness();
    const { id } = toSecond(h);
    stopWith(h, id, stopped);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining(words), base_merge: { count: 1 }, delivery_stopped: { commit: COMMITS[0] } });
    expect(run(h, id).attention_reason).toContain("BRT stopped: it did not push the commit with the new base");
    expect(run(h, id).merge?.merged_by).toBe(merged_by);
    expect(run(h, id).delivery_stopped).not.toHaveProperty("merged");
  });

  it("merged, and brt or a person may have done it: delivered, and the ticket hears that nobody knows", () => {
    const h = harness([...CAPABLE, "ticket_key", "ticket_comment", "ticket_comment_merge"]);
    h.keyed = true;
    const { id } = toSecond(h);
    stopWith(h, id, { code: "not_open", change_request: "merged", head_sha_now: COMMITS[0], earlier_call: true });
    expect(run(h, id)).toMatchObject({ state: "delivered", merge: { merged_by: "not_known", delivered_commit: COMMITS[0] } });
    expect(reasonOf(h, id)).toContain(`It is not known whether BRT or a person merged it. The merged commit is ${COMMITS[0]}, delivered before the base moved, not the commit with the new base.`);
    expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: id, merge: "unknown" });
  });

  it("a stopped delivery reads the same after a restart, and its merge counts once", () => {
    const h = onDisk();
    const { id } = toSecond(h);
    stopWith(h, id, { code: "not_open", change_request: "closed" });
    const before = run(h, id);
    expect(before).toMatchObject({ pr_state: "closed", merge: { state: "refused", code: "not_open", delivered_commit: COMMITS[0] } });
    expect(before).not.toHaveProperty("earlier_merge");
    h.restart();
    h.connect(CAPABLE);
    expect(run(h, id)).toEqual({ ...before, updated_at: run(h, id).updated_at });
  });

  it("a first delivery that was stopped: a person, and no later delivery is automatic", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    expect(h.take("run.deliver").command).toMatchObject({ automatic: true });
    stopWith(h, id, { code: "not_open", change_request: "closed" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: "not delivered automatically: BRT had begun a delivery before, and then x. BRT opened no other pull request and merged nothing. Look at the pull requests of the run branch" });
    expect(run(h, id)).not.toHaveProperty("delivery_stopped");
    evaluate(h, id, "request_changes");
    h.take("session.send");
    turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    gatesRound(h, id, 2);
    review(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "run.deliver")).toBe(1);
  });

  it("a person who approves after a closed one: the command names no earlier one, and a new one is delivered", () => {
    const h = harness();
    const { id } = toSecond(h);
    stopWith(h, id, { code: "not_open", change_request: "closed" });
    evaluate(h, id, "approve");
    expect(h.take("run.deliver").command).not.toHaveProperty("earlier");
    // An answer of the runner that belongs to no question of the server.
    stopWith(h, id, { code: "not_open", change_request: "merged", head_sha_now: COMMITS[0] });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: "delivery failed at the step push: x" });
    evaluate(h, id, "approve");
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMITS[1], pr_url: PR8 });
    expect(run(h, id)).toMatchObject({ state: "delivered", pr_url: PR8, base_merge: { count: 1 } });
    expect(run(h, id)).not.toHaveProperty("delivery_stopped");
    expect(run(h, id)).not.toHaveProperty("pr_state");
  });

  const ACTS: [string, NonNullable<Finished["stopped"]>, string | undefined][] = [
    ["closed", { code: "not_open", change_request: "closed" }, "was closed"],
    ["merged elsewhere", { code: "not_open", change_request: "merged", head_sha_now: COMMITS[2] }, "was merged"],
    ["not open, and no word", { code: "not_open" }, "was not open any more"],
    ["a draft", { code: "draft", change_request: "open" }, "was set back to draft"],
    ["on another base", { code: "base_branch_differs", change_request: "open" }, "got another base branch"],
    ["set to merge by itself", { code: "auto_merge_on", change_request: "open" }, "was set to merge by itself"],
    ["at another commit", { code: "head_moved", change_request: "open" }, "got a commit that BRT did not make"],
    ["without its branch", { code: "branch_deleted", change_request: "open" }, "lost its branch"],
    ["not readable, which is nobody's act", { code: "unreadable" }, undefined],
  ];
  describe.each(["the second delivery", "the merge step", "the base merge"])("found by %s", (where) => {
    it.each(ACTS)("%s: whether the new work of a person can be delivered automatically", (_name, stopped, words) => {
      const h = harness();
      let id: string;
      let round = 2;
      if (where === "the second delivery") {
        ({ id } = toSecond(h));
        stopWith(h, id, stopped);
        round = 3;
      } else {
        id = toMerging(h);
        const command = mergeCommand(h);
        const target = command.repos[0] as MergeCommand["repos"][number];
        if (where === "the merge step") h.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ repo: target.repo, commit_sha: target.commit_sha, state: "refused", ...stopped }] });
        else {
          baseMoved(h, id, BASES[1], command);
          answered(h, id, takeBaseMerge(h), { ok: false, code: "not_open", stopped });
        }
      }
      expect(run(h, id).state).toBe("needs_attention");
      const sent = count(h, "run.deliver");
      evaluate(h, id, "request_changes");
      h.take("session.send");
      turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
      gatesRound(h, id, round);
      review(h, id, round);
      expect(count(h, "run.deliver")).toBe(sent);
      expect(run(h, id).state).toBe("to_evaluate");
      // Nobody acted on the forge: only the request of the person holds it.
      if (words === undefined) {
        expect(h.decisions(id).at(-1)?.checks.flatMap((c) => c.reasons.map((r) => r.code))).toEqual(["person_stepped_in"]);
        return;
      }
      expect(reasonOf(h, id)).toBe(`not delivered automatically: a change request of the run branch ${words} on the forge, so a person decides about every later delivery of this run`);
    });
  });

  const reworked = (h: Harness, id: string, round: number): void => {
    evaluate(h, id, "request_changes");
    h.take("session.send");
    turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    gatesRound(h, id, round);
    review(h, id, round);
  };

  it("stopped with a code of a newer runner: a person decides about the new work too", () => {
    const h = harness();
    const { id } = toSecond(h);
    stopWith(h, id, { code: "new_code" });
    const sent = count(h, "run.deliver");
    reworked(h, id, 3);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "run.deliver")).toBe(sent);
    expect(reasonOf(h, id)).toContain("a change request of the run branch was changed on the forge");
  });

  it.each(["closed", "merged"] as const)("an approval of new work names the one that is %s, so that the runner opens another one; without new work it ends the run", (change_request) => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    const target = command.repos[0] as MergeCommand["repos"][number];
    h.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ repo: target.repo, commit_sha: target.commit_sha, state: "refused", code: "not_open", change_request, head_sha_now: COMMITS[2] }] });
    if (change_request === "merged") {
      reworked(h, id, 2);
      evaluate(h, id, "approve");
      expect(h.take("run.deliver").command).toMatchObject({ closed_url: PR });
      return;
    }
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    expect(h.take("run.deliver").command).not.toHaveProperty("closed_url");
  });

  // Random orders of what a person does on the forge, the runner, the server and time. The played runner looks at the
  // change request as the real one does; the person-on-forge tests of the runner join the two.
  it("in any order, nothing is pushed or merged after a person closed or merged it", { timeout: 60_000 }, () => {
    const ends = new Set<string>();
    let raised = 0;
    let losses = 0;
    let late = 0;
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed * 2_654_435_761;
      const next = (n: number): number => {
        state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e37_79b9) >>> 0;
        return (state >>> 8) % n;
      };
      const h = harness();
      h.limits = { max_cost_usd: 10 };
      const id = toMerging(h);
      let base = 0;
      let head: string = COMMITS[0];
      let forge: "open" | "closed" | "merged" = "open";
      let last: string | undefined;
      let clock = 0;
      let at = h.sent.length;
      let reviews = 0;
      let pushesAfter = 0;
      const steps: string[] = [];
      const known = new Set<string>();
      let made = 0;
      let told = false;
      // The result of a delivery that the server does not hear of (yet), and whether it stopped to wait for it.
      let held: (() => void) | undefined;
      let lost = false;
      const worked = (sid: string): void => {
        if (next(3) === 0) {
          h.emit(id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: (run(h, id).limits?.max_cost_usd ?? 0) + 1 } }, sid);
          return h.emit(id, { type: "turn.ended", outcome: "interrupted" }, sid);
        }
        last = (0xabc000 + ++made).toString(16).padStart(40, "e");
        turn(h, id, sid, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
      };
      const waits = (): boolean => ["needs_attention", "to_evaluate"].includes(run(h, id).state);
      const notOpen = (): NonNullable<Finished["stopped"]> => ({ code: "not_open", change_request: forge, ...(forge === "merged" ? { head_sha_now: head } : {}) });
      const answerNext = (): void => {
        for (; at < h.sent.length; at++) {
          const frame = h.sent[at];
          if (frame?.type !== "command") continue;
          const { command } = frame;
          at += 1;
          h.result(frame);
          // As the runner: a command sent again is not carried out again.
          if (known.has(frame.command_id)) return;
          known.add(frame.command_id);
          if (command.type === "change_request.merge") {
            const target = command.repos[0] as MergeCommand["repos"][number];
            const entry = { repo: target.repo, commit_sha: target.commit_sha };
            if (forge !== "open") {
              told = true;
              h.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ ...entry, state: "refused", ...notOpen() }] });
            } else if (BASES.indexOf(target.base_sha) < base) baseMoved(h, id, BASES[base], command);
            else h.emit(id, { type: "merge.finished", kind: "delivery", state: "waiting", command_id: command.command_id as string, repos: [{ ...entry, state: "waiting", code: "checks_pending" }] });
          } else if (command.type === "run.merge_base") {
            if (forge !== "open") {
              told = true;
              answered(h, id, command, { ok: false, code: "not_open", stopped: notOpen() });
            } else {
              h.base = command.base_sha;
              last = COMMITS[BASES.indexOf(command.base_sha)];
              answered(h, id, command, mergedAs(last as string, h.commandTypes().filter((t) => t === "run.merge_base").length + 1));
            }
          } else if (command.type === "gates.run") {
            const { round } = command;
            if (round > 0) h.emit(id, { type: "diff.captured", round, base_sha: h.base, files: h.files, patch: h.patch, truncated: false, tree: treeOf(round) });
            h.emit(id, gate(round));
            h.emit(id, { type: "gates.finished", round, configured: true, gates_hash: "c".repeat(64), sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true, gate_net: "proxy", gate_cache: "overlay" });
          } else if (command.type === "session.send") worked(command.session_id);
          else if (command.type === "session.start") {
            const sid = `s-any${++reviews}`;
            if (command.stage === "implement") {
              h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, sid);
              return worked(sid);
            }
            h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
            turn(h, id, sid, fence({ summary: "Looks right.", findings: [] }));
          } else if (command.type === "session.end") h.emit(id, { type: "session.ended", outcome: "closed" }, command.session_id);
          else if (command.type === "run.deliver") {
            expect(command.earlier, `seed ${seed}: ${steps.join(", ")}`).toEqual({ pr_url: PR, commit_sha: head });
            const { command_id } = frame;
            const stopped = forge === "open" ? undefined : notOpen();
            if (stopped === undefined) head = last as string;
            const commit_sha = head;
            const say = (): void => {
              if (stopped !== undefined) told = true;
              h.emit(id, { type: "delivery.finished", branch: "feature/GH-12", command_id, ...(stopped === undefined ? { ok: true, commit_sha, pr_url: PR } : { ok: false, failed_step: "push", error: "not open", stopped }) });
            };
            if (next(4) > 0) held = say;
            else say();
          }
          return;
        }
      };
      const actions: Record<string, () => void> = {
        runner: answerNext,
        runner_again: answerNext,
        time: () => h.orchestrator.checkMerges(later((clock += MERGE_GAP_MS + 1_000))),
        base_moves: () => void (base = Math.min(base + 1, 2)),
        reconnect: () => {
          h.orchestrator.runnerClosed(h.conn, "m1");
          h.connect(CAPABLE);
        },
        server_stops_to_wait: () => {
          if (held === undefined || run(h, id).state !== "delivering") return;
          h.store.stopAutoDelivery(h.person(), { login: "0123abcd", name: "Dana" });
          h.orchestrator.reloadSettings();
          actions.reconnect?.();
          h.store.releaseAutoDelivery(h.person(), { login: "0123abcd", name: "Dana" }, () => undefined);
          h.orchestrator.reloadSettings();
          lost = true;
          losses += 1;
        },
        result_never_comes: () => void (lost && next(2) === 0 && (held = undefined)),
        result_comes: () => {
          if (held === undefined) return;
          held();
          if (lost) late += 1;
          held = undefined;
          lost = false;
        },
        person_closes: () => void (forge = forge === "open" && next(3) === 0 ? "closed" : forge),
        person_merges: () => void (forge = forge === "open" && next(3) === 0 ? "merged" : forge),
        person_writes: () => void (waits() && run(h, id).cost_limit_reached !== true && h.orchestrator.sendMessage(id, "Why did you stop?")),
        person_requests: () => void (waits() && run(h, id).cost_limit_reached !== true && evaluate(h, id, "request_changes")),
        person_raises: () => {
          if (!waits() || run(h, id).cost_limit_reached !== true) return;
          h.orchestrator.updateCostLimit(id, (run(h, id).usage?.cost_usd_estimate ?? 0) + 10);
          raised += 1;
        },
      };
      const names = Object.keys(actions);
      for (let i = 0; i < 80; i++) {
        const name = held !== undefined && !lost && next(2) === 0 ? "server_stops_to_wait" : (names[next(names.length)] as string);
        const was = forge;
        const headWas = head;
        const merges = count(h, "change_request.merge");
        const delivers = count(h, "run.deliver");
        const knew = told;
        const unknown = lost;
        steps.push(name);
        actions[name]?.();
        if (was !== "open" && head !== headWas) pushesAfter += 1;
        const now = run(h, id);
        const where = `seed ${seed}: ${steps.join(", ")}`;
        expect(pushesAfter, where).toBe(0);
        // No approval ever comes here.
        if (knew) expect([count(h, "change_request.merge"), count(h, "run.deliver")], where).toEqual([merges, delivers]);
        if (unknown && lost) expect(count(h, "run.deliver"), where).toBe(delivers);
        expect(now, where).not.toHaveProperty("delivered_by");
        if (now.state === "delivered") expect(forge, where).toBe("merged");
        if (now.state === "delivered" || now.state === "needs_attention") {
          expect(count(h, "change_request.merge"), where).toBe(merges);
          if (forge !== "open" && now.pr_state !== undefined) expect(now.pr_state, where).toBe(forge);
        }
        ends.add(`${now.state} ${now.pr_state ?? ""} ${now.delivery_stopped === undefined ? "" : "not delivered"}`.trim());
      }
    }
    expect([...ends]).toEqual(expect.arrayContaining(["needs_attention closed", "needs_attention closed not delivered", "delivered merged", "delivered merged not delivered", "to_evaluate"]));
    expect(raised).toBeGreaterThan(10);
    expect(late).toBeGreaterThan(10);
    expect(losses - late).toBeGreaterThan(5);
  });
});

it("does not call new work delivered when a person merged the earlier change request", () => {
  const h = harness();
  h.limits = { max_cost_usd: 5 };
  const id = toMerging(h);
  baseMoved(h, id, BASES[1]);
  answered(h, id, takeBaseMerge(h), mergedAs(COMMITS[1], 2));
  h.base = BASES[1];
  gatesRound(h, id, 0);
  gatesRound(h, id, 2);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-costly");
  h.emit(id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 6 } }, "s-costly");
  h.emit(id, { type: "turn.ended", outcome: "interrupted" }, "s-costly");
  h.emit(id, { type: "session.ended", outcome: "closed" }, "s-costly");
  h.orchestrator.updateCostLimit(id, 50);
  h.emit(id, { type: "session.ended", outcome: "closed" }, IMPL);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, "s-raised");
  turn(h, id, "s-raised", fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
  gatesRound(h, id, 3);
  review(h, id, 3);
  expect(run(h, id).state).toBe("delivering");
  expect(decidedBy(h, id).at(-1)).toBe("auto");
  expect(h.take("run.deliver").command).toMatchObject({ earlier: { pr_url: PR, commit_sha: COMMITS[0] } });
  h.emit(id, { type: "delivery.finished", ok: false, branch: h.branch, commit_sha: COMMITS[2], failed_step: "push", error: "not open", stopped: { code: "not_open", change_request: "merged", head_sha_now: COMMITS[0] } });
  expect(run(h, id).state).toBe("needs_attention");
  expect(run(h, id).attention_reason).toContain("The new work is not delivered");
});
