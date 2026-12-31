import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AT_CAPACITY, DECISION_VERSION, EVENT_WRITERS, SHUTTING_DOWN, runnerMayWrite, type EventEnvelope, type FeedServerFrame, MERGE_CODES, holdsSlot, type Command, type Event, type MergeRepoResult, type Run, type RunNotification, automaticDeliveryOf } from "@brt/protocol";
import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage } from "node:http";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { Auth } from "../access/auth.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import { MERGE_GAP_MS, MERGE_WAIT_MS, automaticHold, earlierMerge, mergeStep, mergeTarget, type AutomaticInputs } from "./automatic.ts";
import { deriveFacts, type Facts, type MergeFacts } from "../runs/facts.ts";
import { Orchestrator, type OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { advancePipeline } from "../pipeline/pipeline.ts";
import { FILES, Harness, IMPL, PATCH, dirs, nextRound, fence, gatesRound, toDecision, toEvaluate, turn } from "../testing/test-support-delivery.ts";

type MergeCommand = Extract<Command, { type: "change_request.merge" }>;
type MergeFinished = Extract<Event, { type: "merge.finished" }>;

const BASE = "b".repeat(40);
const COMMIT = "c".repeat(40);
const MERGED = "e".repeat(40);
const treeOf = (round: number): string => String(round).repeat(40);
const NEW_BASE = "7".repeat(40);
const BASE_MERGE = ["ticket", "merge", "change_request_check", "base_merge"];
const PR = "https://github.com/acme/solar/pull/7";
const ON = { loginRequired: true, autoDeliveryOn: true } satisfies Partial<OrchestratorOptions>;

function harness(options: Partial<OrchestratorOptions> = ON, capabilities = ["ticket", "merge", "change_request_check"], path = ":memory:"): Harness {
  const h = new Harness(path, options, capabilities);
  h.base = BASE;
  h.tree = treeOf;
  return h;
}

function onDisk(options: Partial<OrchestratorOptions> = ON, capabilities = ["ticket", "merge", "change_request_check"]): Harness {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-automatic-"));
  dirs.push(dir);
  return harness(options, capabilities, join(dir, "db.sqlite"));
}

const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const count = (h: Harness, type: string): number => h.commandTypes().filter((t) => t === type).length;
const causes = (h: Harness, id: string) => h.events(id).flatMap((e) => (e.type === "run.state_changed" ? [[e.state, e.cause]] : []));
// A database on disk is slow on a busy machine.
const DISK = { timeout: 30_000 };
const later = (ms = MERGE_GAP_MS + 1_000): number => Date.now() + ms;

function delivered(h: Harness, id: string, over: Partial<Extract<Event, { type: "delivery.finished" }>> = {}): void {
  h.emit(id, { type: "delivery.finished", ok: true, branch: h.branch, commit_sha: COMMIT, pr_url: PR, ...over });
}

// A run whose automatic delivery opened its change request.
function toMerging(h: Harness): string {
  h.switchOn();
  const id = toDecision(h);
  h.take("run.deliver");
  delivered(h, id);
  expect(run(h, id).state).toBe("merging");
  return id;
}
// The one way to a second automatic delivery without a person: the base moved, and brt merged it into the branch.
function mergeThroughBaseMerge(h: Harness, id: string): void {
  const first = mergeCommand(h);
  const target = first.repos[0] as MergeCommand["repos"][number];
  h.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: first.command_id as string, repos: [{ repo: target.repo, commit_sha: target.commit_sha, state: "refused", code: "base_moved", base_sha_now: NEW_BASE }] });
  const { command_id, commit_sha, from_base_sha, base_sha } = h.take("run.merge_base").command as Extract<Command, { type: "run.merge_base" }>;
  h.emit(id, { type: "base.merged", command_id, ok: true, commit_sha, from_base_sha, base_sha, merge_commit_sha: COMMIT, tree: treeOf(2), base_commits: 1 });
  h.base = NEW_BASE;
  gatesRound(h, id, 0);
  gatesRound(h, id, 2);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-again");
  turn(h, id, "s-again", fence({ summary: "ok", findings: [] }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, "s-again");
  h.take("run.deliver");
  delivered(h, id);
}


function mergeCommand(h: Harness, nowMs = later()): MergeCommand {
  h.orchestrator.checkMerges(nowMs);
  return h.take("change_request.merge").command as MergeCommand;
}

const entryOf = (command: MergeCommand, over: Partial<MergeRepoResult> = {}): MergeRepoResult => ({ repo: command.repos[0]?.repo ?? "", commit_sha: COMMIT, state: "waiting", ...over });
const MERGED_ENTRY: Partial<MergeRepoResult> = { state: "merged", method: "merge", merge_commit_sha: MERGED, parents: [BASE, COMMIT], tree: treeOf(1) };

function answer(h: Harness, id: string, command: MergeCommand, over: Partial<MergeRepoResult>, whole: Partial<MergeFinished> = {}): void {
  const entry = entryOf(command, over);
  const event: MergeFinished = { type: "merge.finished", kind: "delivery", state: entry.state, repos: [entry], ...whole };
  if (command.command_id !== undefined && !("command_id" in whole)) event.command_id = command.command_id;
  h.emit(id, event);
}

const protect = (h: Harness): void => {
  const settings = h.orchestrator.settings;
  const entry = settings.auto_delivery?.repos.solar;
  if (entry === undefined) throw new Error("no entry");
  const claim = { machine_id: "m1", enrolled_at: entry.binding?.machines[0]?.enrolled_at ?? "", project: { forge: "github", host: "github.com", path: "acme/solar" }, state: "protected", branch: "main", required_checks: ["ci"], read_at: new Date().toISOString() };
  h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...entry, protection: [claim] } } } } as typeof settings);
};

const stopNow = (h: Harness): void => {
  const settings = h.orchestrator.settings;
  h.orchestrator.putSettings({ ...settings, auto_delivery: { repos: {}, workspaces: {}, ...settings.auto_delivery, stopped: { at: new Date().toISOString(), by: { login: "0123abcd", name: "Dana" } } } });
};

describe("an automatic delivery", () => {
  it("delivers the decided tree, merges the delivered commit and ends in delivered, with no evaluation and no wait for a person", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    expect(h.decisions(id)).toMatchObject([{ mode: "auto", shadow: false, round: 1, tree: treeOf(1) }]);
    expect(run(h, id)).toMatchObject({ state: "delivering", automatic_delivery: true });
    const deliver = h.take("run.deliver").command;
    expect(deliver).toMatchObject({ type: "run.deliver", tree: treeOf(1) });
    delivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "merging", pr_url: PR, merge: { state: "waiting", delivered_commit: COMMIT, method: "merge", no_independent_check: true } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(holdsSlot(run(h, id).state)).toBe(false);

    // Not before the first gap: a check of the forge can appear some seconds after the push.
    h.orchestrator.checkMerges();
    expect(count(h, "change_request.merge")).toBe(0);
    const command = mergeCommand(h);
    expect(command).toEqual({
      type: "change_request.merge",
      run_id: id,
      command_id: `${id}:merge:1:1`,
      kind: "delivery",
      repos: [{ repo: "acme/solar", branch: "feature/GH-12", commit_sha: COMMIT, base_sha: BASE, method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } }],
    });
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto", merge: { state: "merged", commit: MERGED, method: "merge", at: expect.any(String), no_independent_check: true } });
    const events = h.events(id);
    expect(run(h, id)).not.toHaveProperty("automatic_delivery");
    expect(events.some((e) => e.type === "evaluation.recorded")).toBe(false);
    expect(events.filter((e) => e.type === "stage.started" && e.stage === "deliver")).toEqual([{ type: "stage.started", stage: "deliver", automatic: true, title: "feat(GH-12): add the dry-run flag" }]);
    expect(causes(h, id).map(([state]) => state)).toEqual(["queued", "preparing", "running", "delivering", "merging", "delivered"]);
    // The request is stored before its command and never repeated.
    expect(events.filter((e) => e.type === "merge.requested")).toHaveLength(1);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS * 2));
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("the body says that no person approved before any agent text, with the checks and their values and no name of a person", () => {
    const h = harness();
    h.switchOn();
    toDecision(h);
    const { command } = h.take("run.deliver");
    const body = command.type === "run.deliver" ? command.pr_body : "";
    expect(body.indexOf("**No person approved this change.**")).toBeGreaterThan(0);
    expect(body.indexOf("**No person approved this change.**")).toBeLessThan(body.indexOf("text that the agents of the run wrote"));
    expect(body.indexOf("APPROVED, deliver automatically")).toBeGreaterThan(body.indexOf("text that the agents of the run wrote"));
    expect(body).toContain("No independent check");
    expect(body).toContain("| Size | 15 of at most 400 changed lines, 1 of at most 15 files |");
    expect(body).not.toMatch(/evaluated by a human|Dana|0123abcd/);
  });

  it("requires protection exactly when the stored claim is protected, and then gives no warning", () => {
    const h = harness();
    h.switchOn();
    protect(h);
    const id = toDecision(h);
    expect(h.decisions(id)[0]).toMatchObject({ mode: "auto", forge_protection: "protected" });
    const { command } = h.take("run.deliver");
    expect(command.type === "run.deliver" && command.pr_body).not.toContain("No independent check");
    delivered(h, id);
    const merge = mergeCommand(h);
    expect(merge.repos[0]?.require_protection).toBe(true);
    expect(run(h, id).merge).not.toHaveProperty("no_independent_check");
    // The runner cannot read the rules any more: the warning is back, for good.
    answer(h, id, merge, { state: "waiting", code: "checks_pending", rules_unreadable: true });
    expect(run(h, id).merge).toMatchObject({ state: "waiting", no_independent_check: true });
  });

  it("asks again every minute while the forge's checks run, and gives up after an hour", () => {
    const h = harness();
    const id = toMerging(h);
    const first = mergeCommand(h);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
    expect(count(h, "change_request.merge")).toBe(1);
    answer(h, id, first, { state: "waiting", code: "checks_pending" });
    expect(run(h, id)).toMatchObject({ state: "merging", merge: { state: "waiting", code: "checks_pending" } });
    h.orchestrator.checkMerges();
    expect(count(h, "change_request.merge")).toBe(1);
    const second = mergeCommand(h);
    expect(second.command_id).toBe(`${id}:merge:1:2`);
    answer(h, id, second, { state: "waiting", code: "checks_pending" });
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "stopped" } });
    expect(run(h, id).attention_reason).toContain("the forge's checks did not finish in 60 minutes");
    expect(causes(h, id).at(-1)).toEqual(["needs_attention", "merge_refused"]);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS * 2));
    expect(count(h, "change_request.merge")).toBe(2);
  });

  it.each([
    ["checks_failed", /was not merged in 60 minutes: a check of the forge on the delivered commit did not pass/],
    ["no_checks", /was not merged in 60 minutes \(last answer: /],
  ])("gives up after an hour with the last answer %s, and does not say that the checks did not finish", (code, words) => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { state: "waiting", code });
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id).attention_reason).toMatch(words);
    expect(run(h, id).attention_reason).not.toContain("did not finish");
  });

  it("gives up after an hour with the machine offline, and says that a command without its answer may have merged", () => {
    const h = harness();
    const id = toMerging(h);
    mergeCommand(h);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS / 2));
    expect(run(h, id).state).toBe("merging");
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    expect(run(h, id).attention_reason).toMatch(/offline.*may be merged/);
    expect(causes(h, id).at(-1)).toEqual(["needs_attention", "merge_unconfirmed"]);
  });

  const REFUSALS = Object.keys(MERGE_CODES).filter((code) => !["merge_unconfirmed", "merged_other_base", "merged_unverified"].includes(code));
  it.each(REFUSALS)("the refusal %s waits for a person, with its words and the open change request, and no second command", (code) => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { state: "refused", code });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", pr_url: PR, merge: { state: "refused", code } });
    expect(run(h, id).attention_reason).toContain(code === "base_moved" ? "the base moved" : (MERGE_CODES[code] as string));
    expect(run(h, id).attention_reason).toContain(PR);
    expect(causes(h, id).at(-1)).toEqual(["needs_attention", "merge_refused"]);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it.each<[string, Partial<MergeRepoResult>, RegExp]>([
    ["the runner says another base", { ...MERGED_ENTRY, code: "merged_other_base" }, /not the delivered change on the base/],
    ["the parents are not the base of the run", { ...MERGED_ENTRY, parents: ["f".repeat(40), COMMIT] }, /not the delivered change on the base/],
    ["the tree is not the decided one", { ...MERGED_ENTRY, tree: "f".repeat(40) }, /not the delivered change on the base/],
    ["the merge commit could not be read", { state: "merged", method: "merge" }, /could not read the merge commit/],
  ])("merged, but %s: a person looks, and the reason says that it is merged", (_name, over, words) => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), over);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "merged" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(run(h, id).attention_reason).toMatch(/^the change is merged automatically, and not as expected/);
    expect(run(h, id).attention_reason).toMatch(words);
    expect(run(h, id).attention_reason).toContain("It is not known whether it is on the default branch");
  });

  it.each<[string, Partial<MergeRepoResult>]>([["with its code", { code: "merged_other_base" }], ["without a code", {}]])("merged into another branch, %s: the reason names it, and a later end of the run too", (_name, over) => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { ...MERGED_ENTRY, other_base: "next", ...over });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "merged", code: "merged_other_base", other_base: "next" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(run(h, id).attention_reason).toBe(`the change is merged automatically into the branch "next", not the base branch that the run started from. BRT cannot take this merge back: look at that branch and the pull request ${PR} on the forge`);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.stop(id);
    expect(h.events(id).findLast((e) => e.type === "run.state_changed")).toMatchObject({ state: "discarded", reason: expect.stringContaining('is merged into the branch "next", not the base branch that the run started from') });
  });

  it("merged by a person into another branch: the run keeps the name of the branch", () => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { state: "refused", code: "not_open", change_request: "merged", head_sha_now: COMMIT, other_base: "next" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "refused", merged_by: "forge", other_base: "next" } });
  });

  it.each<[string, Partial<MergeRepoResult>, Partial<MergeFinished>]>([
    ["the state unknown", { state: "unknown", code: "merge_unconfirmed" }, {}],
    ["a state word the server does not know", { state: "merged_ok" as MergeRepoResult["state"] }, {}],
    ["two states that disagree", { ...MERGED_ENTRY }, { state: "waiting" }],
    ["another commit", { ...MERGED_ENTRY, commit_sha: "d".repeat(40) }, {}],
    ["another project", { ...MERGED_ENTRY, repo: "acme/other" }, {}],
    ["another kind", { ...MERGED_ENTRY }, { kind: "revert" }],
  ])("%s: never delivered, and nothing says that it was not merged", (_name, over, whole) => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), over, whole);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(run(h, id).attention_reason).toMatch(/not known whether the change is merged/);
    expect(causes(h, id).at(-1)).toEqual(["needs_attention", "merge_unconfirmed"]);
  });

  it("counts merge.finished only as the answer to the command the server sent", () => {
    const h = harness();
    const id = toMerging(h);
    const forged = { type: "change_request.merge", run_id: id, command_id: `${id}:merge:1:1`, kind: "delivery", repos: [{ repo: "acme/solar" }] } as unknown as MergeCommand;
    answer(h, id, forged, MERGED_ENTRY);
    expect(run(h, id).state).toBe("merging");
    const command = mergeCommand(h);
    answer(h, id, { ...command, command_id: "other" }, MERGED_ENTRY);
    const without = { ...command };
    delete without.command_id;
    answer(h, id, without, MERGED_ENTRY);
    expect(run(h, id).state).toBe("merging");
    // Another delivery claimed now does not change the commit the server asked to merge.
    delivered(h, id, { commit_sha: "d".repeat(40) });
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", merge: { delivered_commit: COMMIT } });
  });

  it("a runner cannot write a decision or a merge request, and its merge.finished outside merging changes nothing", () => {
    const h = harness({ loginRequired: true });
    h.switchOn();
    const id = toEvaluate(h);
    const [decision] = h.decisions(id);
    h.emit(id, { ...(decision as Event), shadow: false } as Event);
    h.emit(id, { type: "merge.requested", command_id: "x", kind: "delivery", attempt: 1, repos: [{ repo: "acme/solar", branch: "feature/GH-12", commit_sha: COMMIT, base_sha: BASE, method: "merge", require_protection: false, limits: { max_changed_lines: 1, max_files: 1, protected_paths: [] } }] });
    h.emit(id, { type: "stage.started", stage: "deliver", automatic: true });
    h.emit(id, { type: "merge.finished", command_id: "x", kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "merged", ...MERGED_ENTRY }] });
    expect(h.decisions(id)).toHaveLength(1);
    expect(h.events(id).some((e) => e.type === "merge.requested")).toBe(false);
    expect(run(h, id)).toMatchObject({ state: "to_evaluate" });
    expect(run(h, id)).not.toHaveProperty("merge");
    expect(run(h, id)).not.toHaveProperty("delivered_by");
  });
});

describe("the checks before each step", () => {
  const change = (h: Harness, over: object): void => {
    const settings = h.orchestrator.settings;
    const entry = settings.auto_delivery?.repos.solar;
    h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...entry, ...over } } } } as typeof settings);
  };

  it.each<[string, (h: Harness) => void, string]>([
    ["the stop switch", stopNow, "automatic delivery is stopped"],
    ["the repo switched off", (h) => change(h, { enabled: false }), "switched off for the repo"],
    ["the binding removed", (h) => change(h, { binding: undefined }), "not bound"],
    ["bound to another project", (h) => change(h, { binding: { project: { forge: "github", host: "github.com", path: "acme/other" }, machines: [] } }), "not bound"],
    ["the method changed to rebase", (h) => change(h, { merge_method: "rebase" }), "rebase"],
  ])("during merging, %s ends the wait at once and sends nothing more", (_name, act, words) => {
    const h = harness();
    const id = toMerging(h);
    act(h);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "stopped" } });
    expect(run(h, id).attention_reason).toContain(words);
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("the stop while a merge command has no answer says that the change may be merged, and its late answer says that it is, without moving the run", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    stopNow(h);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    expect(run(h, id).attention_reason).toContain("may be merged");
    const sent = h.commandTypes().length;
    const states = h.events(id).filter((e) => e.type === "run.state_changed").length;
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "merged", commit: expect.any(String), at: expect.any(String) } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(run(h, id).attention_reason).toMatch(/may be merged.*The runner answered later: BRT merged /);
    expect(h.commandTypes().length).toBe(sent);
    expect(h.events(id).filter((e) => e.type === "run.state_changed").length).toBe(states);
    // The first answer counts.
    answer(h, id, command, { state: "refused", code: "conflict" });
    expect(run(h, id)).toMatchObject({ merge: { state: "merged" } });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    h.take("run.deliver");
    delivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "delivered", merge: { state: "merged" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
  });

  it.each<[string, Partial<MergeRepoResult>, string, RegExp]>([
    ["a refusal", { state: "refused", code: "conflict" }, "refused", /answered later: not merged automatically/],
    ["a wait for the checks", { state: "waiting", code: "checks_pending" }, "stopped", /answered later: BRT did not merge/],
    ["no clear answer", { state: "unknown", code: "merge_unconfirmed" }, "unknown", /answered later: it is not known whether/],
    ["a merge on another base", { ...MERGED_ENTRY, code: "merged_other_base" }, "merged", /answered later: .*not as expected/],
  ])("a late answer says what became of the merge: %s", (_name, entry, state, words) => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    stopNow(h);
    answer(h, id, command, entry);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state } });
    expect(run(h, id).attention_reason).toMatch(words);
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(1);
  });

  const switchedOff = (h: Harness): void => {
    h.store.setAutoDeliveryField(h.person(), { login: "0123abcd" }, { scope: "repo", name: "solar" }, "enabled", false, () => ({ binding: null }));
    h.orchestrator.reloadSettings();
  };
  const STOPS: [string, (h: Harness, id: string) => void][] = [
    ["Stop all", (h) => stopNow(h)],
    ["the repo off", switchedOff],
    ["the time limit", (h) => h.orchestrator.checkMerges(later(MERGE_WAIT_MS * 2))],
    ["a person's Stop", (h, id) => h.orchestrator.stop(id)],
    ["a person's Stop while the machine is away", (h, id) => (h.orchestrator.runnerClosed(h.conn, "m1"), h.orchestrator.stop(id))],
  ];
  it.each(STOPS.flatMap(([stop, act]) => (["nothing", "the server", "the runner"] as const).map((again) => ({ stop, act, again }))))("a late answer after $stop, with a restart of $again", DISK, ({ act, again }) => {
    const h = onDisk();
    const id = toMerging(h);
    const command = mergeCommand(h);
    act(h, id);
    if (again === "the server") h.restart();
    if (again !== "nothing") {
      if (again === "the runner") h.instance = "p2";
      h.connect(["ticket", "merge", "change_request_check"]);
    }
    const { state } = run(h, id);
    expect(["needs_attention", "discarded"]).toContain(state);
    const merges = count(h, "change_request.merge");
    for (let twice = 0; twice < 2; twice++) {
      answer(h, id, command, MERGED_ENTRY);
      expect(run(h, id)).toMatchObject({ state, merge: { state: "merged", commit: MERGED } });
      expect(run(h, id)).not.toHaveProperty("delivered_by");
    }
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
    expect(count(h, "change_request.merge")).toBe(merges);
    h.restart();
    expect(run(h, id)).toMatchObject({ state, merge: { state: "merged", commit: MERGED } });
  });

  it("the late answer to an older command says nothing", () => {
    const h = harness();
    const id = toMerging(h);
    const older = mergeCommand(h);
    answer(h, id, older, { state: "waiting", code: "checks_pending" });
    h.orchestrator.checkMerges(later(2 * MERGE_GAP_MS + 2_000));
    h.take("change_request.merge");
    stopNow(h);
    answer(h, id, older, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
  });

  it("a runner that comes back without the capability merge gets no command", () => {
    const h = harness();
    const id = toMerging(h);
    h.connect(["ticket"]);
    expect(run(h, id).state).toBe("needs_attention");
    expect(run(h, id).attention_reason).toContain("cannot merge");
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("an older runner at the decision: the run waits for a person and nothing is delivered", () => {
    const h = harness(ON, ["ticket"]);
    h.switchOn();
    const id = toEvaluate(h);
    expect(h.decisions(id)).toMatchObject([{ mode: "person", shadow: false }]);
    expect(count(h, "run.deliver")).toBe(0);
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "run.deliver")).toBe(0);
  });

  it.each<[string, Partial<OrchestratorOptions>]>([
    ["shadow (the default)", { loginRequired: true }],
    ["off, whatever else is set", { loginRequired: true, autoDeliveryOn: true, autoDeliveryOff: true }],
    ["no login", { autoDeliveryOn: true }],
  ])("with %s nothing is delivered", (_name, options) => {
    const h = harness(options);
    h.switchOn();
    const id = toEvaluate(h);
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "run.deliver") + count(h, "change_request.merge")).toBe(0);
  });

  it("a run decided in shadow mode does not start by itself when the server later runs with on", DISK, () => {
    const h = onDisk({ loginRequired: true });
    h.switchOn();
    const id = toEvaluate(h);
    h.restart(false, ON);
    h.connect(["ticket", "merge", "change_request_check"]);
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "run.deliver")).toBe(0);
  });

  it.each<[string, Partial<Extract<Event, { type: "delivery.finished" }>>]>([
    ["no commit", { commit_sha: undefined }],
    ["a commit that is no object id", { commit_sha: "abc" }],
    ["another branch", { branch: "main" }],
  ])("a delivery with %s is never merged", (_name, over) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    delivered(h, id, over);
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("needs_attention");
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("a failed delivery waits for a person", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    delivered(h, id, { ok: false, failed_step: "push", error: "denied" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: "delivery failed at the step push: denied" });
  });
});

describe("restarts and people", () => {
  it("a restart during the delivery sends the same command, and none when the server now runs in shadow mode", DISK, () => {
    for (const options of [ON, { loginRequired: true }]) {
      const h = onDisk();
      h.switchOn();
      const id = toDecision(h);
      const first = h.take("run.deliver", false);
      h.restart(false, options);
      h.connect(["ticket", "merge", "change_request_check"]);
      expect(h.decisions(id)).toHaveLength(1);
      if ("autoDeliveryOn" in options) expect(h.take("run.deliver")).toMatchObject({ command_id: first.command_id, command: first.command });
      else {
        expect(count(h, "run.deliver")).toBe(0);
        expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("may already be pushed") });
      }
    }
  });

  it("a restart during merging repeats the open command with its id, decides nothing twice, and counts the answer", DISK, () => {
    const h = onDisk();
    const id = toMerging(h);
    const command = mergeCommand(h);
    h.restart();
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
    h.connect(["ticket", "merge", "change_request_check"]);
    const again = h.take("change_request.merge");
    expect(again).toMatchObject({ command_id: command.command_id, command });
    expect(h.events(id).filter((e) => e.type === "merge.requested")).toHaveLength(1);
    expect(h.decisions(id)).toHaveLength(1);
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });

  it("a refused merge command hands the run to a person", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.checkMerges(later());
    const frame = h.take("change_request.merge", false);
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: false, error: "no workspace of this run" });
    expect(run(h, id).state).toBe("needs_attention");
    expect(run(h, id).attention_reason).toContain("no workspace of this run");
  });

  it("a person approves after a refusal: a normal approval, delivered, and not automatic", () => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { state: "refused", code: "checks_failed" });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    expect(run(h, id).state).toBe("delivering");
    expect(run(h, id)).not.toHaveProperty("automatic_delivery");
    const { command } = h.take("run.deliver");
    expect(command.type === "run.deliver" && command.pr_body).toContain("evaluated by a human");
    delivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "delivered", merge: { state: "refused" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("a run whose base was merged delivers a later round with new command ids", () => {
    const h = onDisk(ON, BASE_MERGE);
    const id = toMerging(h);
    mergeThroughBaseMerge(h, id);
    const command = mergeCommand(h);
    expect(command.command_id).toBe(`${id}:merge:2:1`);
    answer(h, id, command, { ...MERGED_ENTRY, parents: [NEW_BASE, COMMIT], tree: treeOf(2) });
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });

  it("the runner has seen a later merge command: a person decides, and new work waits for the person too", () => {
    const h = onDisk();
    const id = toMerging(h);
    mergeCommand(h);
    h.emit(id, { type: "merge.finished", command_id: `${id}:merge:1:1`, kind: "delivery", state: "refused", last_attempt: 3, repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "refused", code: "command_seen", error: "seen" }] });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "refused", code: "command_seen" } });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
    nextRound(h, id, 2);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("a stop with the machine offline says that the change may be merged; online too, and the run leaves merging at once", () => {
    const offline = harness();
    const id = toMerging(offline);
    mergeCommand(offline);
    offline.orchestrator.runnerClosed(offline.conn, "m1");
    offline.orchestrator.stop(id);
    expect(run(offline, id)).toMatchObject({ state: "discarded", merge: { state: "unknown" } });
    expect(offline.events(id).findLast((e) => e.type === "run.state_changed")).toMatchObject({ reason: expect.stringContaining("may be merged") });

    const h = harness();
    const second = toMerging(h);
    const command = mergeCommand(h);
    h.orchestrator.stop(second);
    expect(run(h, second)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    answer(h, second, command, MERGED_ENTRY);
    h.take("run.stop");
    expect(run(h, second)).toMatchObject({ state: "discarded", merge: { state: "merged" } });
    expect(h.events(second).findLast((e) => e.type === "run.state_changed")).toMatchObject({ reason: expect.stringMatching(/ is merged/) });
  });

  it("a machine that lost the run never makes the server say that nothing was merged", () => {
    const h = harness({ ...ON, lostRunGraceMs: -1 });
    const id = toMerging(h);
    mergeCommand(h);
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    expect(run(h, id)).toMatchObject({ state: "failed", merge: { state: "unknown" } });
    expect(h.events(id).findLast((e) => e.type === "run.state_changed")).toMatchObject({ reason: expect.stringContaining("may be merged") });
  });

  const keyed = (...more: string[]): Harness => {
    const h = harness(ON, ["ticket", "ticket_key", "merge", "change_request_check", "ticket_comment", ...more]);
    h.keyed = true;
    return h;
  };

  it("the ticket comment says how the change was merged, and never that nothing was when it may be", () => {
    const auto = keyed("ticket_comment_merge");
    const id = toMerging(auto);
    answer(auto, id, mergeCommand(auto), MERGED_ENTRY);
    expect(auto.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: id, merge: "auto" });

    for (const [entry, merge] of [[{ state: "unknown" }, "unknown"], [{ state: "refused", code: "conflict" }, "none"]] as const) {
      const h = keyed("ticket_comment_merge");
      const other = toMerging(h);
      answer(h, other, mergeCommand(h), entry);
      h.orchestrator.evaluate(other, { decision: "approve", override: false, tree: treeOf(1) });
      h.take("run.deliver");
      delivered(h, other);
      expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: other, merge });
    }
  });

  it.each<[string, Partial<MergeRepoResult>, "merged" | "unknown"]>([
    ["merged on another base", { ...MERGED_ENTRY, code: "merged_other_base" }, "merged"],
    ["not known", { state: "unknown", code: "merge_unconfirmed" }, "unknown"],
  ])("new work after a merge that is %s keeps that history on the run, in the reasons and in the ticket comment", (_name, entry, state) => {
    const h = keyed("ticket_comment_merge");
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), entry);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
    expect(run(h, id)).not.toHaveProperty("merge");
    expect(run(h, id).earlier_merge).toMatchObject({ state, delivered_commit: COMMIT, no_independent_check: true });
    stopNow(h);
    nextRound(h, id, 2, undefined, "to_evaluate");
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(2) });
    h.take("run.deliver");
    delivered(h, id, { commit_sha: "d".repeat(40) });
    expect(run(h, id)).toMatchObject({ state: "delivered", earlier_merge: { state } });
    expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: id, merge: "unknown" });
  });

  it("a merge command the runner did not finish may have merged, whatever error it gives", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.checkMerges(later());
    const { command_id } = h.take("change_request.merge", false);
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id, ok: false, error: "the runner is shutting down" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    expect(run(h, id).attention_reason).toMatch(/did not finish the merge command.*may be merged/);
  });

  it("an older runner, which would write that nothing was merged, gets no comment command", () => {
    const h = keyed();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), MERGED_ENTRY);
    expect(count(h, "ticket.comment")).toBe(0);
    expect(h.orchestrator.evidence(id).ticket_comment).toMatchObject({ ok: false, error: expect.stringContaining("upgrade the runner") });
  });

  it("a comment refused by the shutdown is not called unwritten: an earlier send may have written it", () => {
    const h = keyed("ticket_comment_merge");
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), MERGED_ENTRY);
    h.take("ticket.comment");
    h.connect(["ticket", "ticket_key", "merge", "change_request_check", "ticket_comment", "ticket_comment_merge"]);
    h.result(h.take("ticket.comment", false), { error: "the runner is shutting down", code: SHUTTING_DOWN });
    expect(h.events(id).at(-1)).toMatchObject({ type: "log", message: expect.stringContaining("an earlier send may have written it") });
    h.connect(["ticket", "ticket_key", "merge", "change_request_check", "ticket_comment", "ticket_comment_merge"]);
    expect(count(h, "ticket.comment")).toBe(3);
  });

  it("tells the webhook that no person approved, with the warning, and why a merge was refused", async () => {
    const notes: RunNotification[] = [];
    const h = harness({ ...ON, notify: (_url, note) => (notes.push(note), Promise.resolve()) });
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example/x" });
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), MERGED_ENTRY);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ run: { state: "delivered", delivered_by: "auto", no_independent_check: true }, reason: expect.stringMatching(/No person approved it\. No independent check/) });

    const refused = toMerging(h);
    answer(h, refused, mergeCommand(h), { state: "refused", code: "checks_failed" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(notes[1]).toMatchObject({ run: { state: "needs_attention", no_independent_check: true }, reason: expect.stringContaining("did not pass") });
    expect(notes[1]?.run).not.toHaveProperty("delivered_by");
  });
});

describe("a repo the runner cannot merge", () => {
  it("the method rebase: a person approves", () => {
    const h = harness();
    h.switchOn();
    const settings = h.orchestrator.settings;
    const entry = settings.auto_delivery?.repos.solar;
    h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...entry, merge_method: "rebase" } } } } as typeof settings);
    const id = toEvaluate(h);
    expect(h.decisions(id)[0]?.checks.find((c) => c.id === "runner")).toMatchObject({ ok: false, reasons: [{ code: "method_rebase" }] });
    expect(count(h, "run.deliver")).toBe(0);
  });
});

describe("a person's Stop", () => {
  const stopEvents = (h: Harness, id: string): number => h.events(id).filter((e) => e.type === "run.stop_requested").length;

  it("in merging, a stop the runner never answers is never followed by a merge command", () => {
    const h = harness({ ...ON, commandTimeoutMs: 1 });
    const id = toMerging(h);
    h.orchestrator.stop(id);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "stopped" } });
    expect(run(h, id).attention_reason).toContain("a person stopped the run");
    // The stop is stored before run.stop is sent.
    expect(stopEvents(h, id)).toBe(1);
    expect(h.commandTypes().at(-1)).toBe("run.stop");
    return new Promise<void>((resolve) => setTimeout(resolve, 20)).then(() => {
      h.orchestrator.checkMerges(later());
      expect(count(h, "change_request.merge")).toBe(0);
    });
  });

  it("a stop before a server restart is not forgotten: no merge command goes out after the reconnect", DISK, () => {
    const h = onDisk();
    const id = toMerging(h);
    h.orchestrator.stop(id);
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
    expect(run(h, id).state).toBe("discarded");
  });

  it("a stop during the review starts no delivery when the review then ends without blockers", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    delivered(h, id, { ok: false, failed_step: "push", error: "denied" });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
    nextRound(h, id, 2, () => h.orchestrator.stop(id));
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person", checks: expect.arrayContaining([expect.objectContaining({ id: "run", ok: false, reasons: expect.arrayContaining([{ code: "stopped_by_person" }]) })]) });
    expect(count(h, "run.deliver")).toBe(1);
  });

  it("a stop during the first work counts for the rest of the run, also for a later gate round", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.stop(id);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
    nextRound(h, id, 2);
    expect(count(h, "run.deliver")).toBe(1);
  });

  it("during delivering, a stop is refused with the way to prevent the merge; with the machine offline it ends the run", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    expect(() => h.orchestrator.stop(id)).toThrow(/Stop it when it waits for the merge, or stop all automatic deliveries now/);
    expect(stopEvents(h, id)).toBe(0);
    // Stop all, as the refusal says: the delivery ends, and nothing is merged.
    stopNow(h);
    delivered(h, id);
    h.orchestrator.checkMerges(later());
    expect(run(h, id).state).toBe("needs_attention");
    expect(count(h, "change_request.merge")).toBe(0);

    const offline = harness();
    offline.switchOn();
    const other = toDecision(offline);
    offline.orchestrator.runnerClosed(offline.conn, "m1");
    offline.orchestrator.stop(other);
    expect(run(offline, other).state).toBe("discarded");
    offline.connect(["ticket", "merge", "change_request_check"]);
    delivered(offline, other);
    offline.orchestrator.checkMerges(later());
    expect(count(offline, "change_request.merge")).toBe(0);
  });
});

describe("the guards one by one", () => {
  const factsOf = (h: Harness, id: string): Facts => deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
  const inputsOf = (h: Harness): AutomaticInputs => ({
    policy: {
      settings: h.orchestrator.settings.auto_delivery,
      login_required: true,
      place: { machine: { id: "m1", enrolled_at: h.store.getMachine("m1")?.created_at ?? "", own_token: true }, projects: [{ repo: "solar", project: { forge: "github", host: "github.com", path: "acme/solar" } }] },
      projects: [],
    },
    runner: { online: true, can_merge: true },
    acting: true,
    settings_line: h.store.lastAutoDeliveryOff({ repo: "solar", machine_id: "m1" }),
  });
  const change = (h: Harness, over: object): void => {
    const settings = h.orchestrator.settings;
    h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...settings.auto_delivery?.repos.solar, ...over } } } } as typeof settings);
  };

  it.each<[string, (run: Run, facts: Facts) => void, string | null]>([
    ["nothing changed", () => undefined, null],
    ["the gates verdict is stale", (_run, facts) => void (facts.verdict_stale = true), "the change is no longer the one the gates passed on"],
    ["a decision about another tree", (_run, facts) => void (facts.decision = { ...facts.decision, tree: treeOf(9) } as Facts["decision"]), "the decision is not about the current change"],
    ["a decision about another round", (_run, facts) => void (facts.decision = { ...facts.decision, round: 9 } as Facts["decision"]), "the decision is not about the current change"],
    ["a decision of other rules", (_run, facts) => void (facts.decision = { ...facts.decision, version: DECISION_VERSION - 1 } as Facts["decision"]), "the decision was taken by another version of the server"],
    ["a decision in shadow mode", (_run, facts) => void (facts.decision = { ...facts.decision, shadow: true } as Facts["decision"]), "the run has no decision with the result automatic"],
    ["a workspace run", (r) => void (r.workspace = "work"), "the decision is not about the current change"],
  ])("automaticHold: %s", (_name, act, words) => {
    const h = harness();
    const id = toMerging(h);
    const [now, facts] = [structuredClone(run(h, id)), factsOf(h, id)];
    act(now, facts);
    expect(automaticHold(now, facts, inputsOf(h))).toBe(words);
  });

  it("a person who acts while the change waits for its merge ends the wait", () => {
    const h = harness();
    const id = toMerging(h);
    h.emit(id, { type: "message.user", text: "wait", source: "human" }, IMPL);
    h.orchestrator.checkMerges(later());
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("a person acted on the run") });
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("the base commit of the run must be the one of the captured change", () => {
    const h = harness();
    const id = toMerging(h);
    const facts = factsOf(h, id);
    expect(mergeTarget(run(h, id), facts, inputsOf(h))).toHaveProperty("target");
    facts.capture = { ...facts.capture, base_sha: "d".repeat(40) } as Facts["capture"];
    expect(mergeTarget(run(h, id), facts, inputsOf(h))).toEqual({ problem: "the base commit of the change is not the base commit of the run" });
  });

  it("a target that changed after the command was sent ends the wait, and the command is not sent again", () => {
    const h = harness();
    const id = toMerging(h);
    mergeCommand(h);
    const facts = factsOf(h, id);
    const clock = { now_ms: later(), gap_ms: MERGE_GAP_MS };
    expect(mergeStep(run(h, id), facts, inputsOf(h), clock, true)).toMatchObject({ kind: "send", repeated: true });
    if (facts.delivery) facts.delivery = { ...facts.delivery, commit_sha: "d".repeat(40) };
    expect(mergeStep(run(h, id), facts, inputsOf(h), clock, true)).toMatchObject({ kind: "leave", change: { cause: "merge_unconfirmed", reason: expect.stringContaining("its target changed") } });
  });

  it("only the first answer to a command counts", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    answer(h, id, command, { state: "waiting", code: "checks_pending" });
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "merging", merge: { state: "waiting" } });
  });

  // The stored run just after its decision, before the server acted on it.
  const decided = (h: Harness): { run: Run; facts: Facts } => {
    h.switchOn();
    const id = toDecision(h);
    const events = h.store.eventsAfter(id, 0).map((e) => e.envelope);
    const facts = deriveFacts(events.slice(0, events.findIndex((e) => e.event.type === "delivery.decided") + 1));
    return { run: { ...run(h, id), state: "running" }, facts };
  };

  it("the checks are made again right before the first deliver command", () => {
    const h = harness();
    const { run: now, facts } = decided(h);
    expect(advancePipeline(now, facts, { delivery: () => inputsOf(h) }).commands.map((c) => c.command.type)).toEqual(["run.deliver"]);
    stopNow(h);
    const step = advancePipeline(now, facts, { delivery: () => inputsOf(h) });
    expect(step.commands).toEqual([]);
    expect(step.change).toEqual({ state: "to_evaluate", reason: "not delivered automatically: automatic delivery is stopped" });
  });

  it("a decision recorded in shadow mode only makes the run wait for a person", () => {
    const h = harness();
    const { run: now, facts } = decided(h);
    facts.decision = { ...facts.decision, shadow: true } as Facts["decision"];
    const step = advancePipeline(now, facts, { delivery: () => inputsOf(h) });
    expect(step.commands).toEqual([]);
    expect(step.change).toEqual({ state: "to_evaluate" });
  });

  it.each<[string, object, string]>([
    ["fewer lines", { max_changed_lines: 29 }, "more lines than the limit"],
    ["fewer files", { max_files: 1 }, "more files than the limit"],
    ["a path protected now", { protected_paths: ["src/**"] }, "protected now"],
    ["another merge method", { merge_method: "squash" }, "merge method of the repo changed"],
  ])("a setting tightened or changed after the decision (%s) stops the merge", (_name, over, words) => {
    const h = harness();
    h.files = [...FILES, { ...FILES[0], path: "src/two.ts" } as (typeof FILES)[number]];
    h.patch = `${PATCH}\n${PATCH.replaceAll("src/cli.ts", "src/two.ts")}`;
    const id = toMerging(h);
    change(h, over);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining(words) });
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("the merge command carries the stricter of the decided limits and the limits of now", () => {
    const h = harness();
    toMerging(h);
    change(h, { max_changed_lines: 5000, max_files: 3, protected_paths: ["db/**"] });
    expect(mergeCommand(h).repos[0]?.limits).toEqual({ max_changed_lines: 400, max_files: 3, protected_paths: ["db/**"] });
  });

  it("an answer stored just before a restart counts before the time limit and before a stop", DISK, () => {
    const h = onDisk();
    const id = toMerging(h);
    const command = mergeCommand(h);
    const entry = entryOf(command, MERGED_ENTRY);
    const last = h.store.eventsAfter(id, 0).filter((e) => e.envelope.origin === "runner").at(-1)?.envelope;
    if (last === undefined) throw new Error("no runner event");
    h.store.appendEvent({ ...last, seq: last.seq + 1, ts: new Date().toISOString(), event: { type: "merge.finished", command_id: command.command_id as string, kind: "delivery", state: "merged", repos: [entry] } });
    h.restart();
    stopNow(h);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });
});

const PERSON = (h: Harness): PersonActor => {
  const person = personFromRequest(new Auth(h.store, { mode: "off" }), { headers: {} } as IncomingMessage);
  if (person === null) throw new Error("no person");
  return person;
};
const DANA = { login: "0123abcd", name: "Dana" };

describe("the mark of a person on an automatic delivery", () => {
  const who = (h: Harness) => ({ person: PERSON(h), actor: DANA });

  it("is there after a merge on another base, also when a person approved after it: nobody approved that merge", () => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { ...MERGED_ENTRY, code: "merged_other_base" });
    expect(run(h, id).state).toBe("needs_attention");
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    delivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "delivered", merge: { state: "merged", code: "merged_other_base" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(h.store.automaticDeliveries("solar", 10)).toMatchObject({ runs: [{ id }], not_looked_at: 1 });
    expect(automaticDeliveryOf(run(h, id), "solar")).toMatchObject({ state: "delivered", on_default: "unknown" });
    h.orchestrator.markLookedAt(id, who(h), undefined);
    expect(h.store.automaticDeliveries("solar", 10)).toMatchObject({ runs: [{ id }], not_looked_at: 0 });
  });

  it("is refused while nobody knows whether brt merged it, and after a merge that brt did not make", () => {
    for (const over of [{ state: "unknown", code: "merge_unconfirmed" }, { state: "refused", code: "conflict" }, { state: "refused", code: "not_open", change_request: "merged" }] as const) {
      const h = harness();
      const id = toMerging(h);
      answer(h, id, mergeCommand(h), over);
      expect(run(h, id).merge?.state).not.toBe("merged");
      expect(h.store.automaticDeliveries("solar", 10)).toEqual({ runs: [], not_looked_at: 0 });
      expect(() => h.orchestrator.markLookedAt(id, who(h), undefined)).toThrow(expect.objectContaining({ status: 409 }));
    }
  });
});

describe("a stop or a switch-off after the decision", () => {
  const stopAll = (h: Harness): void => {
    h.store.stopAutoDelivery(PERSON(h), DANA);
    h.orchestrator.reloadSettings();
  };
  const startAgain = (h: Harness): void => {
    h.store.releaseAutoDelivery(PERSON(h), DANA, () => undefined);
    h.orchestrator.reloadSettings();
  };
  const switchOff = (h: Harness): void => {
    h.store.setAutoDeliveryField(PERSON(h), DANA, { scope: "repo", name: "solar" }, "enabled", false, () => ({ binding: null }));
    h.orchestrator.reloadSettings();
  };
  const bindMachine = (h: Harness, id: string, bound: boolean, enrolled = h.store.getMachine(id)?.created_at ?? new Date(0).toISOString()): void => {
    h.store.setAutoDeliveryBinding(PERSON(h), DANA, { scope: "repo", name: "solar" }, (stored) => {
      const binding = stored?.binding;
      if (binding == null) throw new Error("not bound");
      const others = binding.machines.filter((m) => m.id !== id);
      return { ...binding, machines: bound ? [...others, { id, enrolled_at: enrolled }] : others } as typeof binding;
    });
    h.orchestrator.reloadSettings();
  };

  it.each<[string, (h: Harness) => void]>([
    ["Stop all, then start again", (h) => (stopAll(h), startAgain(h))],
    ["the repo switched off, then on", (h) => (switchOff(h), h.switchOn())],
    ["the machine removed, then added", (h) => (bindMachine(h, "m1", false), bindMachine(h, "m1", true))],
    // Another machine with the same id, then the first one again: the binding of now is the binding of the decision.
    ["the machine bound as enrolled at another time, then as before", (h) => (bindMachine(h, "m1", true, new Date(0).toISOString()), bindMachine(h, "m1", true))],
  ])("while delivering, %s: the change request opens and a person approves the merge", (_name, act) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    act(h);
    expect(run(h, id).state).toBe("delivering");
    delivered(h, id);
    h.orchestrator.checkMerges(later());
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("after the decision") });
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("a stop taken back before the decision, and another repo switched off after it, change nothing", () => {
    const h = harness();
    h.switchOn();
    stopAll(h);
    startAgain(h);
    const id = toDecision(h);
    h.take("run.deliver");
    h.store.setAutoDeliveryField(PERSON(h), DANA, { scope: "repo", name: "other" }, "enabled", true, () => undefined);
    h.store.setAutoDeliveryField(PERSON(h), DANA, { scope: "repo", name: "other" }, "enabled", false, () => undefined);
    h.orchestrator.reloadSettings();
    delivered(h, id);
    mergeCommand(h);
    expect(run(h, id).state).toBe("merging");
  });

  it("another machine added and removed after the decision changes nothing", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    bindMachine(h, "m2", true);
    bindMachine(h, "m2", false);
    delivered(h, id);
    mergeCommand(h);
    expect(run(h, id).state).toBe("merging");
  });

  it.each<["delivering" | "merging"]>([["delivering"], ["merging"]])("a server start with off, then with on, while a run is in %s and its machine is offline: a person approves", DISK, (state) => {
    const h = onDisk();
    h.switchOn();
    const id = toDecision(h);
    if (state === "merging") delivered(h, id);
    expect(run(h, id).state).toBe(state);
    h.restart(false, { loginRequired: true, autoDeliveryOff: true });
    expect(h.store.settingsLog({ scope: "stop", limit: 5 })).toMatchObject([{ actor: { login: "orchestrator" }, field: "stopped", new_value: true, reason: expect.stringContaining("BRT_AUTO_DELIVERY=off") }]);
    h.restart(false, ON);
    h.connect(["ticket", "merge", "change_request_check"]);
    h.orchestrator.checkMerges(later());
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("after the decision") });
    expect(count(h, "run.deliver") + count(h, "change_request.merge")).toBe(0);

    // The start with off left no stop behind: a new decision acts.
    const next = toDecision(h);
    expect(run(h, next).state).toBe("delivering");
  });

  it("a decision stored without the place in the settings log does not act", () => {
    const h = harness();
    const id = toMerging(h);
    expect(h.decisions(id)[0]).toMatchObject({ settings_line: 0 });
    const facts = deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
    delete (facts.decision as { settings_line?: number }).settings_line;
    const inputs: AutomaticInputs = {
      policy: { settings: h.orchestrator.settings.auto_delivery, login_required: true, place: { machine: { id: "m1", enrolled_at: h.store.getMachine("m1")?.created_at ?? "", own_token: true }, projects: [{ repo: "solar", project: { forge: "github", host: "github.com", path: "acme/solar" } }] }, projects: [] },
      runner: { online: true, can_merge: true },
      acting: true,
      settings_line: 0,
    };
    expect(automaticHold(run(h, id), facts, inputs)).toContain("after the decision");
  });
});

describe("a runner that shuts down during a merge", () => {
  it("keeps the run in merging, and the same command after the reconnect can still merge", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.checkMerges(later());
    const refused = h.take("change_request.merge", false);
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id: refused.command_id, ok: false, error: "the runner is shutting down", code: SHUTTING_DOWN });
    expect(run(h, id).state).toBe("merging");
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(["ticket", "merge", "change_request_check"]);
    const again = h.take("change_request.merge");
    expect(again.command_id).toBe(refused.command_id);
    answer(h, id, again.command as MergeCommand, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });

  it("a shutdown answer for an older merge command does not hold the run on that command", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.checkMerges(later());
    const old = h.take("change_request.merge", false);
    answer(h, id, old.command as MergeCommand, {});
    const command = mergeCommand(h, later(120_000));
    expect(command.command_id).not.toBe(old.command_id);
    h.result(old, { error: "the runner is shutting down", code: SHUTTING_DOWN });
    expect(h.events(id).filter((e) => e.type === "log" && e.message.includes("sent again when the machine reconnects"))).toEqual([]);
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });

  it("counts the real answer when the command was taken, came again and was then refused by the shutdown", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    h.connect(["ticket", "merge", "change_request_check"]);
    const again = h.take("change_request.merge", false);
    expect(again.command_id).toBe(command.command_id);
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id: again.command_id, ok: false, error: "the runner is shutting down", code: SHUTTING_DOWN });
    expect(run(h, id).state).toBe("merging");
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });
});

// A run whose implement session works.
function working(h: Harness): string {
  const id = toDecision(h);
  h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
  h.take("session.send");
  return id;
}

describe("a stop whose answer is lost", () => {
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it.each<[string, (h: Harness) => string]>([
    ["a normal run", working],
    ["a run that waits for its automatic merge", toMerging],
  ])("%s is discarded when the machine comes back after the command timeout", async (_name, start) => {
    const h = harness({ ...ON, commandTimeoutMs: 5 });
    const id = start(h);
    h.orchestrator.stop(id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    await wait(30);
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("discarded");
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it.each<[string, (h: Harness) => string]>([
    ["a normal run", working],
    ["a run that waits for its automatic merge", toMerging],
  ])("%s is discarded when the server restarted before the answer", DISK, (_name, start) => {
    const h = onDisk();
    const id = start(h);
    h.orchestrator.stop(id);
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("discarded");
    expect(h.commandTypes()).toEqual([]);
  });

  it("a prompt run is discarded too when the machine comes back after the command timeout", async () => {
    const h = harness({ ...ON, commandTimeoutMs: 5 });
    const prompt = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "look", labels: [], limits: {}, priority: 0 });
    h.take("run.start");
    h.orchestrator.stop(prompt.id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    await wait(30);
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, prompt.id).state).toBe("discarded");
  });

  it("a run that a person continued after the stop is not stopped again by it", DISK, () => {
    const h = onDisk();
    const id = toMerging(h);
    h.orchestrator.stop(id);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Go on." });
    // The first stop still has no answer: neither a reconnect nor a restart acts on it.
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("running");
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("running");
  });

  it("a run that a person approved after the stop is delivered, not discarded, at the reconnect", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.stop(id);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("delivering");
    delivered(h, id);
    expect(run(h, id).state).toBe("delivered");
  });

  const ENDED: Event = { type: "session.ended", outcome: "error", reason: "the process ended" };

  it("a refused stop and an ended session leave the run to a person, whichever comes first", () => {
    for (const first of ["the end", "the refusal"]) {
      const h = harness();
      const id = working(h);
      h.orchestrator.stop(id);
      const stop = h.take("run.stop", false);
      if (first === "the end") h.emit(id, ENDED, IMPL);
      expect(run(h, id).state).toBe("running");
      h.result(stop, { error: "busy" });
      if (first === "the refusal") h.emit(id, ENDED, IMPL);
      expect(run(h, id), first).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the process ended") });
      expect(count(h, "run.deliver")).toBe(0);
    }
  });

  it("a refused stop of a run whose session works changes nothing", () => {
    const h = harness();
    const id = working(h);
    h.orchestrator.stop(id);
    h.result(h.take("run.stop", false), { error: "busy" });
    expect(run(h, id).state).toBe("running");
  });

  it("a stop without an answer in time: an ended session leaves the run to a person, and the late ok still ends the run", async () => {
    const h = harness({ ...ON, commandTimeoutMs: 5 });
    for (const ends of [true, false]) {
      const id = working(h);
      h.orchestrator.stop(id);
      const stop = h.take("run.stop", false);
      if (ends) h.emit(id, ENDED, IMPL);
      await wait(30);
      expect(run(h, id).state).toBe(ends ? "needs_attention" : "running");
      h.result(stop);
      expect(run(h, id).state).toBe("discarded");
    }
  });

  it("a refusal after the time limit leaves the run as it is", async () => {
    const h = harness({ ...ON, commandTimeoutMs: 5 });
    const id = working(h);
    h.orchestrator.stop(id);
    const stop = h.take("run.stop", false);
    await wait(30);
    h.result(stop, { error: "busy" });
    h.result(stop);
    expect(run(h, id).state).toBe("running");
  });

  it("a refused stop leaves no automatic delivery to the rest of the run", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    delivered(h, id, { ok: false, failed_step: "push", error: "denied" });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
    nextRound(h, id, 2, () => {
      h.orchestrator.stop(id);
      h.result(h.take("run.stop", false), { error: "busy" });
    });
    expect(count(h, "run.deliver")).toBe(1);
  });

  const promptRun = (h: Harness): string => {
    const { id } = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "look", labels: [], limits: {}, priority: 0 });
    h.take("run.start");
    h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk" }, "s-prompt");
    return id;
  };
  const said = (text: string): Event => ({ type: "message.user", text, source: "human" });

  it("a prompt run keeps its stop over a server restart, also when a message sent before it is reported after it", DISK, () => {
    const h = onDisk();
    const id = promptRun(h);
    h.emit(id, said("look"), "s-prompt");
    h.orchestrator.sendMessage(id, "and the tests");
    h.orchestrator.stop(id);
    h.emit(id, said("and the tests"), "s-prompt");
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("discarded");
  });

  it.each(["no answer", "a refusal"])("a prompt run that a person sent on after a stop with %s goes on, although the runner never reported the message", DISK, (answered) => {
    const h = onDisk();
    const id = promptRun(h);
    h.orchestrator.stop(id);
    const stop = h.take("run.stop", false);
    if (answered === "a refusal") h.result(stop, { error: "busy" });
    h.orchestrator.sendMessage(id, "go on");
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("running");
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("running");
    // A new stop counts again.
    h.orchestrator.stop(id);
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("discarded");
  });

  it("a message that takes a stop back is not sent when that cannot be committed", () => {
    const h = harness();
    const id = promptRun(h);
    h.orchestrator.stop(id);
    const transaction = h.store.transaction.bind(h.store);
    h.store.transaction = <T>(fn: () => T): T =>
      transaction((): T => {
        fn();
        throw databaseError();
      });
    expect(() => h.orchestrator.sendMessage(id, "go on")).toThrow("disk full");
    h.store.transaction = transaction;
    expect(count(h, "session.send")).toBe(0);
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("discarded");
  });

  it("a stop that a message took back stays so when the server ends before the message is sent", () => {
    const h = harness();
    const id = promptRun(h);
    h.orchestrator.stop(id);
    let stored: boolean | undefined;
    const send = h.conn.send.bind(h.conn);
    h.conn.send = (frame) => {
      stored = !h.store.stopRequested(id);
      return send(frame);
    };
    h.orchestrator.sendMessage(id, "go on");
    expect(stored).toBe(true);
  });

  it("a message that could not be sent does not take the stop of a prompt run back", () => {
    const h = harness();
    const id = promptRun(h);
    h.orchestrator.stop(id);
    h.conn.send = () => false;
    expect(() => h.orchestrator.sendMessage(id, "go on")).toThrow("offline");
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("discarded");
  });

  it("the review session and the implement session both end while a stop waits: the refusal leaves the run to a person", () => {
    for (const order of [[IMPL, "s-rev2"], ["s-rev2", IMPL]]) {
      const h = harness();
      h.switchOn();
      const id = toDecision(h);
      h.take("run.deliver");
      delivered(h, id, { ok: false, failed_step: "push", error: "denied" });
      h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
      try {
        nextRound(h, id, 2, () => {
          h.orchestrator.stop(id);
          const stop = h.take("run.stop", false);
          for (const sid of order) h.emit(id, ENDED, sid);
          h.result(stop, { error: "busy" });
          throw new Error("enough");
        });
      } catch (error) {
        expect(error).toMatchObject({ message: "enough" });
      }
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the review session ended") });
    }
  });

  it("a session end that is stored without its step leaves the run to a person at the reconnect", () => {
    const h = harness();
    const id = working(h);
    // As a server that stopped between the two.
    h.store.appendEvent(h.envelope(id, ENDED, IMPL));
    h.orchestrator.close();
    h.orchestrator = new Orchestrator({ store: h.store, lostRunGraceMs: 60_000, ...ON });
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the implement session ended with an error") });
  });

  it("a turn that is stored as done moves the run on at the reconnect, although its session ended after it", () => {
    const h = harness();
    const id = working(h);
    h.emit(id, { type: "message.user", text: "p", source: "orchestrator" }, IMPL);
    h.store.appendEvent(h.envelope(id, { type: "turn.ended", outcome: "success" }, IMPL));
    h.store.appendEvent(h.envelope(id, ENDED, IMPL));
    h.orchestrator.close();
    h.orchestrator = new Orchestrator({ store: h.store, lostRunGraceMs: 60_000, ...ON });
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id)).toMatchObject({ state: "running", stage: "gates" });
  });

  it("a message of a person ends the stored stop of a ticket run", DISK, () => {
    const h = onDisk();
    const id = toMerging(h);
    h.orchestrator.stop(id);
    h.orchestrator.sendMessage(id, "Rename the flag.");
    expect(run(h, id).state).toBe("running");
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("running");
  });

  it("a stop that cannot be sent discards the run at once", () => {
    const h = harness();
    const id = working(h);
    h.conn.send = () => false;
    h.orchestrator.stop(id);
    expect(run(h, id).state).toBe("discarded");
  });

  it("a stop whose stored merge answer ends the run sends nothing to the runner", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    // The answer is stored and its step is not.
    const { restore } = failing(h, "updateRun", new TypeError("a bug"));
    answer(h, id, command, MERGED_ENTRY);
    restore();
    expect(run(h, id).state).toBe("merging");
    h.orchestrator.stop(id);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
    expect(count(h, "run.stop")).toBe(0);
  });

  it("a stopped run that the runner had no slot for does not go back to the queue", () => {
    const h = harness();
    const id = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 }).id;
    const start = h.take("run.start", false);
    h.orchestrator.stop(id);
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id: start.command_id, ok: false, error: "no free slot", code: AT_CAPACITY });
    expect(run(h, id).state).toBe("discarded");
  });

  it("an offline stop counts a stored merge answer first", DISK, () => {
    const h = onDisk();
    const id = toMerging(h);
    storeAnswer(h, id, mergeCommand(h));
    h.restart();
    h.orchestrator.stop(id);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });
});

// As a server that stopped between the store of the answer and the step it causes.
function storeAnswer(h: Harness, id: string, command: MergeCommand): void {
  const last = h.store.eventsAfter(id, 0).filter((e) => e.envelope.origin === "runner").at(-1)?.envelope;
  if (last === undefined) throw new Error("no runner event");
  h.store.appendEvent({ ...last, seq: last.seq + 1, ts: new Date().toISOString(), event: { type: "merge.finished", command_id: command.command_id as string, kind: "delivery", state: "merged", repos: [entryOf(command, MERGED_ENTRY)] } });
}

const databaseError = (): Error => Object.assign(new Error("disk full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });

// The store throws at this call until restore().
function failing(h: Harness, method: "appendEvent" | "updateRun", error: Error = databaseError()): { restore: () => void } {
  const real = h.store[method];
  h.store[method] = () => {
    throw error;
  };
  return { restore: () => void Object.assign(h.store, { [method]: real }) };
}

describe("one step is stored whole", () => {
  // The database as an older server left it: the last change of the state is not stored, neither its event nor the run.
  const loseState = (h: Harness, id: string, state: Run["state"]): void => {
    const last = h.store.eventsAfter(id, 0).findLast((e) => e.envelope.event.type === "run.state_changed");
    const before = run(h, id);
    const db = new DatabaseSync(join(dirs.at(-1) as string, "db.sqlite"));
    db.prepare("DELETE FROM events WHERE cursor = ?").run(last?.cursor ?? -1);
    db.close();
    h.store.updateRun({ ...before, state });
  };

  it("an automatic delivery that began without its state is checked again, and goes on only when it may", DISK, () => {
    for (const hold of [false, true]) {
      const h = onDisk();
      h.switchOn();
      const id = toDecision(h);
      loseState(h, id, "running");
      if (hold) h.store.stopAutoDelivery(PERSON(h), DANA);
      h.restart();
      h.connect(["ticket", "merge", "change_request_check"]);
      expect(run(h, id).state).toBe(hold ? "needs_attention" : "delivering");
      expect(count(h, "run.deliver")).toBe(hold ? 0 : 1);
    }
  });

  it("a delivery that ended without its state moves on at the reconnect", DISK, () => {
    const h = onDisk();
    const id = toMerging(h);
    loseState(h, id, "delivering");
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id)).toMatchObject({ state: "merging", merge: { delivered_commit: COMMIT } });

    const failed = onDisk();
    failed.switchOn();
    const other = toDecision(failed);
    delivered(failed, other, { ok: false, failed_step: "push", error: "denied" });
    loseState(failed, other, "delivering");
    failed.restart();
    failed.connect(["ticket", "merge", "change_request_check"]);
    expect(run(failed, other)).toMatchObject({ state: "needs_attention", attention_reason: "delivery failed at the step push: denied" });
  });

  it("a delivery a person approved, and that lost its state, moves on too", DISK, () => {
    const h = onDisk({ loginRequired: true });
    const id = toEvaluate(h);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    loseState(h, id, "to_evaluate");
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).state).toBe("delivering");
    delivered(h, id);
    expect(run(h, id).state).toBe("delivered");
  });

  it("an error in the middle stores nothing, sends nothing, and the next step works", () => {
    const h = harness();
    h.switchOn();
    const id = toEvaluateByHand(h);
    const frames: FeedServerFrame[] = [];
    const feed = { send: (frame: FeedServerFrame) => void frames.push(frame), subscriptions: new Set([id]) };
    h.orchestrator.addFeed(feed);
    const before = { run: run(h, id), events: h.events(id).length, sent: h.sent.length, frames: frames.length };
    const update = h.store.updateRun.bind(h.store);
    h.store.updateRun = () => {
      throw new Error("disk full");
    };
    const approve = () => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    expect(approve).toThrow("disk full");
    expect({ run: run(h, id), events: h.events(id).length, sent: h.sent.length, frames: frames.length }).toEqual(before);
    h.store.updateRun = update;
    approve();
    expect(run(h, id).state).toBe("delivering");
    expect(h.sent.slice(before.sent).flatMap((f) => (f.type === "command" ? [f.command.type] : []))).toEqual(["run.deliver"]);
    // The second delivery of the run: the failed step left nothing in memory either.
    expect(h.take("run.deliver").command_id).toMatch(/:2$/);
  });

  it.each<[string, (h: Harness) => { restore: () => void }]>([
    ["the event itself", (h) => failing(h, "appendEvent")],
    ["its step", (h) => failing(h, "updateRun")],
  ])("a failed write of %s of delivery.finished is not acked, and the resend runs the step once", (_name, fail) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    const event = h.envelope(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: PR });
    const before = { events: h.events(id).length, sent: h.sent.length };
    const { restore } = fail(h);
    expect(() => h.deliver(event)).toThrow("disk full");
    restore();
    expect({ events: h.events(id).length, sent: h.sent.length }).toEqual(before);
    expect(run(h, id).state).toBe("delivering");
    h.deliver(event);
    h.deliver(event);
    expect(run(h, id).state).toBe("merging");
    expect(h.events(id).filter((e) => e.type === "delivery.finished")).toHaveLength(1);
    expect(h.events(id).filter((e) => e.type === "run.state_changed" && e.state === "merging")).toHaveLength(1);
    mergeCommand(h);
    expect(count(h, "change_request.merge")).toBe(1);
  });

  const constraint = (): Error => Object.assign(new Error("a constraint failed"), { code: "ERR_SQLITE_ERROR", errcode: 19 });
  const FINISHED: Event = { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: PR };
  const failsAt = (h: Harness, broken: (next: Run) => boolean, error: () => Error): void => {
    const update = h.store.updateRun.bind(h.store);
    h.store.updateRun = (next) => {
      if (broken(next)) throw error();
      update(next);
    };
  };

  it.each<[string, () => Error]>([
    ["a bug", () => new TypeError("a bug")],
    ["a constraint of the database", constraint],
  ])("a step that fails each time with %s stores its event and leaves the run to a person, without an error for the machine", (_name, error) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    failsAt(h, (next) => next.state === "merging", error);
    h.deliver(h.envelope(id, FINISHED));
    expect(h.events(id).filter((e) => e.type === "delivery.finished")).toHaveLength(1);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining(`the server could not go on with this run: ${error().message}`) });
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("a step that fails once with an error that is not from the database is tried again at once", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    let calls = 0;
    failsAt(h, () => calls++ === 0, () => new TypeError("a bug"));
    h.deliver(h.envelope(id, FINISHED));
    expect(run(h, id).state).toBe("merging");
  });

  // The store never takes an event of the runner.
  const dropsRunnerEvents = (h: Harness, error: () => Error = constraint): { restore: () => void } => {
    const append = h.store.appendEvent.bind(h.store);
    h.store.appendEvent = (envelope) => {
      if (envelope.origin === "runner") throw error();
      return append(envelope);
    };
    return { restore: () => void (h.store.appendEvent = append) };
  };

  it("an event that can never be stored is dropped and acked, and its run is left to a person", () => {
    const h = harness();
    const id = working(h);
    dropsRunnerEvents(h);
    const event = h.envelope(id, { type: "turn.ended", outcome: "success" }, IMPL);
    h.deliver(event);
    expect(h.sent.at(-1)).toEqual({ type: "ack", run_id: id, seq: event.seq });
    expect(h.store.hasRejectedSeq(id, event.seq)).toBe(true);
    const words = `runner event seq ${event.seq} (turn.ended) could not be stored and was dropped: a constraint failed`;
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: words });
    expect(h.events(id).at(-1)).toMatchObject({ type: "log", level: "error", message: words });
  });

  // The store never takes this one event.
  const dropsOne = (h: Harness, envelope: EventEnvelope): void => {
    const append = h.store.appendEvent.bind(h.store);
    h.store.appendEvent = (next) => {
      if (next.origin === "runner" && next.seq === envelope.seq) throw constraint();
      return append(next);
    };
    h.deliver(envelope);
  };

  const line = (h: Harness, id: string, text = "I read the file."): EventEnvelope => h.envelope(id, { type: "message.assistant", text }, IMPL);
  const REPORT = '```json\n{"summary":"s","commit_subject":"add it","open_decisions":["a"]}\n```';

  it.each<[string, (h: Harness) => string, Run["state"]]>([
    ["running", working, "running"],
    ["delivering", (h) => {
      h.switchOn();
      const id = toDecision(h);
      h.take("run.deliver");
      return id;
    }, "delivering"],
    ["merging", toMerging, "merging"],
  ])("a dropped chat line in %s is logged and the run goes on", (_name, start, state) => {
    const h = harness();
    const id = start(h);
    const event = line(h, id);
    dropsOne(h, event);
    expect(h.store.hasRejectedSeq(id, event.seq)).toBe(true);
    expect(h.sent.at(-1)).toEqual({ type: "ack", run_id: id, seq: event.seq });
    expect(run(h, id).state).toBe(state);
    expect(h.events(id).at(-1)).toMatchObject({ type: "log", level: "error", message: expect.stringContaining("(message.assistant) could not be stored and was dropped") });
  });

  it("a merged answer counts after a chat line was dropped while the merge command was out", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    dropsOne(h, line(h, id));
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  });

  const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };
  const SHOWN: Event[] = [
    { type: "log", level: "info", message: "m" },
    { type: "tool.started", tool_use_id: "t1", name: "Bash", input: {} },
    { type: "tool.finished", tool_use_id: "t1", is_error: false, output: "", truncated: false },
    { type: "agent.started", agent_type: "Explore", parent_agent_id: null },
    { type: "agent.ended", outcome: "completed" },
    { type: "gate.started", gate_id: "test", round: 1 },
    { type: "message.assistant", text: "I read the file." },
  ];
  const IMPORTANT: Event[] = [
    { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk" },
    { type: "session.ended", outcome: "error" },
    { type: "turn.ended", outcome: "success" },
    { type: "message.user", text: "go on", source: "orchestrator" },
    { type: "message.assistant", text: REPORT },
    { type: "usage.updated", usage },
    { type: "policy.denied", name: "Bash", reason: "r" },
    { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "origin/main", base_sha: BASE, fetched: true },
    { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" },
    { type: "setup.finished", cmd: "true", ok: true, exit_code: 0, duration_ms: 1, output_tail: "" },
    { type: "branch.pushed", command_id: "r1:push:1", ok: true, repos: [] },
    { type: "gate.finished", gate_id: "test", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 1, output_tail: "" },
    { type: "gates.finished", round: 1, configured: true },
    { type: "diff.captured", round: 1, base_sha: BASE, files: [], patch: "", truncated: false },
    FINISHED,
    { type: "ticket.commented", ok: true, tracker: "github", ticket: "GH-12", pr_urls: [] },
    { type: "merge.finished", kind: "delivery", state: "waiting", repos: [{ repo: "solar", commit_sha: COMMIT, state: "waiting" }] },
    { type: "base.merged", command_id: "c1", ok: false, commit_sha: COMMIT, from_base_sha: BASE, base_sha: MERGED },
    { type: "revert.finished", command_id: "c1", ok: false, branch: "chore/GH-12-revert-0000000" },
  ];

  it("lists every type a runner may write as only shown or as important", () => {
    const listed = new Set([...SHOWN, ...IMPORTANT].map((event) => event.type));
    expect([...listed].sort()).toEqual(Object.keys(EVENT_WRITERS).filter(runnerMayWrite).sort());
  });

  it.each(SHOWN.map((event) => [event.type, event] as const))("a dropped %s leaves the run at work", (_type, event) => {
    const h = harness();
    const id = working(h);
    dropsOne(h, h.envelope(id, event, IMPL));
    expect(run(h, id).state).toBe("running");
  });

  it.each(IMPORTANT.map((event) => [event.type, event] as const))("a dropped %s leaves the run to a person", (_type, event) => {
    const h = harness();
    const id = working(h);
    dropsOne(h, h.envelope(id, event, IMPL));
    expect(run(h, id).state).toBe("needs_attention");
  });

  it("a chat line dropped after a stored report leaves the run to a person, and one of a subagent does not", () => {
    const h = harness();
    const id = working(h);
    dropsOne(h, { ...line(h, id, REPORT), agent_id: "a1" });
    expect(run(h, id).state).toBe("running");
    h.emit(id, { type: "message.assistant", text: REPORT }, IMPL);
    dropsOne(h, line(h, id, "One more thing."));
    expect(run(h, id).state).toBe("needs_attention");
  });

  it("a dropped delivery.finished leaves the run to a person, who reads what may be on the forge", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    dropsRunnerEvents(h);
    h.deliver(h.envelope(id, FINISHED));
    expect(run(h, id)).toMatchObject({
      state: "needs_attention",
      attention_reason: expect.stringMatching(/\(delivery\.finished\) could not be stored .*\. The branch may already be pushed and a pull request may be open$/),
    });
  });

  it("a dropped merge.finished leaves the run to a person, who reads that the change may be merged", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    dropsRunnerEvents(h);
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({
      state: "needs_attention",
      merge: { state: "unknown" },
      attention_reason: expect.stringMatching(new RegExp(`\\(merge\\.finished\\) could not be stored .*; the pull request ${PR} may be merged: check it on the forge$`)),
    });
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("a stored merge whose step fails each time is named to the person", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    failsAt(h, (next) => next.state === "delivered", () => new TypeError("a bug"));
    answer(h, id, command, MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "merged" }, attention_reason: `the server could not go on with this run: a bug; the pull request ${PR} is merged` });
  });

  it("a lock before the dropped event is acked loses nothing: the resend leaves the run to a person", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    dropsRunnerEvents(h);
    const { restore } = failing(h, "updateRun");
    const event = h.envelope(id, FINISHED);
    expect(() => h.deliver(event)).toThrow("disk full");
    restore();
    expect(h.store.hasRejectedSeq(id, event.seq)).toBe(false);
    h.deliver(event);
    expect(run(h, id).state).toBe("needs_attention");
    expect(h.store.hasRejectedSeq(id, event.seq)).toBe(true);
  });

  it.each([5, 6, 7, 10, 13, 14, 15])("the error %i of SQLite can pass: the event is sent again and not dropped", (code) => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    const { restore } = dropsRunnerEvents(h, () => Object.assign(new Error("no write"), { code: "ERR_SQLITE_ERROR", errcode: code | (1 << 8) }));
    const event = h.envelope(id, FINISHED);
    expect(() => h.deliver(event)).toThrow("no write");
    restore();
    h.deliver(event);
    expect(run(h, id).state).toBe("merging");
  });

  it.each<[string, (id: string) => (next: Run) => boolean, Run["state"]]>([
    ["leaves the run to a person", (id) => (next) => next.id === id && next.state === "merging", "needs_attention"],
    ["only logs when that cannot be stored either", (id) => (next) => next.id === id, "delivering"],
  ])("a step that fails at each reconnect %s, and the other runs of the machine go on", (_name, broken, state) => {
    const h = harness();
    h.switchOn();
    const other = toDecision(h);
    h.take("run.deliver");
    const id = toDecision(h);
    h.take("run.deliver");
    h.store.appendEvent(h.envelope(id, FINISHED));
    h.orchestrator.close();
    h.orchestrator = new Orchestrator({ store: h.store, lostRunGraceMs: 60_000, ...ON });
    failsAt(h, broken(id), () => new TypeError("a bug"));
    for (const instance of ["p2", "p3"]) {
      const before = count(h, "run.deliver");
      h.instance = instance;
      h.connect(["ticket", "merge", "change_request_check"]);
      expect(run(h, id).state).toBe(state);
      expect(h.sent.slice(-5).filter((f) => f.type === "command" && f.command.run_id === other && f.command.type === "run.deliver").length).toBeGreaterThan(0);
      expect(count(h, "run.deliver")).toBe(before + 1);
    }
    if (state === "needs_attention") expect(run(h, id).attention_reason).toContain("a bug");
  });

  it("a prompt run whose step fails each time waits for a person too", () => {
    const h = harness();
    const { id } = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "look", labels: [], limits: {}, priority: 0 });
    h.take("run.start");
    failsAt(h, (next) => next.state === "running", () => new TypeError("a bug"));
    h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk" }, "s-prompt");
    expect(run(h, id).state).toBe("needs_attention");
    expect(h.events(id).at(-1)).toMatchObject({ type: "run.state_changed", reason: expect.stringContaining("a bug") });
  });

  it("an answer whose step fails each time leaves the run to a person and does not come again", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    const deliver = h.take("run.deliver", false);
    let calls = 0;
    failsAt(h, () => calls++ === 0, () => new TypeError("a bug"));
    h.result(deliver, { error: "no workspace of this run" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("a bug") });
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(count(h, "run.deliver")).toBe(1);
  });

  it("a run whose loss cannot be stored does not keep its machine from its heartbeats", () => {
    const h = harness({ ...ON, lostRunGraceMs: -1 });
    const id = working(h);
    const other = working(h);
    failsAt(h, (next) => next.id === other && next.state === "failed", () => new TypeError("a bug"));
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    expect([run(h, id).state, run(h, other).state]).toEqual(["failed", "needs_attention"]);
  });

  it("a run that cannot be placed waits for a person, and the hello of the machine still works", () => {
    const h = harness();
    h.orchestrator.runnerClosed(h.conn, "m1");
    const bad = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 }).id;
    const good = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 13, labels: [], limits: {}, priority: 0 }).id;
    failsAt(h, (next) => next.id === bad && next.machine_id !== null, () => new TypeError("a bug"));
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, bad).state).toBe("needs_attention");
    expect(run(h, good).machine_id).toBe("m1");
  });

  // The store throws for this event of the orchestrator, each time.
  const refusesEvent = (h: Harness, match: (runId: string, event: Event) => boolean): void => {
    const append = h.store.appendEvent.bind(h.store);
    h.store.appendEvent = (envelope) => {
      if (match(envelope.run_id, envelope.event)) throw new TypeError("a bug");
      return append(envelope);
    };
  };

  const create = (h: Harness, ticket_number: number): string => h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number, labels: [], limits: {}, priority: 0 }).id;

  it("a run whose placement cannot be stored is not started, and the machine takes the next run", () => {
    const h = harness();
    let refused = false;
    refusesEvent(h, (_id, event) => event.type === "stage.started" && !refused && (refused = true));
    const bad = create(h, 12);
    expect(run(h, bad).state).toBe("needs_attention");
    expect(count(h, "run.start")).toBe(0);
    expect(run(h, create(h, 13)).machine_id).toBe("m1");
    expect(count(h, "run.start")).toBe(1);
  });

  it.each(["appendEvent", "updateRun"] as const)("a lock at the placement of a new run (%s) does not fail the create call, and the next heartbeat starts the run", (method) => {
    const h = harness();
    const write = h.store[method].bind(h.store) as (value: unknown) => unknown;
    const isPlacement = (value: unknown): boolean =>
      method === "updateRun" ? (value as Run).machine_id !== null : (value as { event: Event }).event.type === "stage.started";
    (h.store as unknown as Record<string, unknown>)[method] = (value: unknown) => {
      if (isPlacement(value)) throw databaseError();
      return write(value);
    };
    const id = create(h, 12);
    expect(run(h, id)).toMatchObject({ state: "queued", machine_id: null });
    expect(h.events(id).map((e) => e.type)).toEqual(["run.state_changed"]);
    expect(count(h, "run.start")).toBe(0);
    (h.store as unknown as Record<string, unknown>)[method] = write;
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [] });
    expect(run(h, id)).toMatchObject({ machine_id: "m1", stage: "prepare" });
    expect(count(h, "run.start")).toBe(1);
  });

  it("a run whose run.start could not go out is placed again with its stage begun once", () => {
    const h = harness();
    h.conn.send = () => false;
    const id = create(h, 12);
    expect(run(h, id)).toMatchObject({ state: "queued", machine_id: null });
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id)).toMatchObject({ machine_id: "m1", stage: "prepare" });
    expect(count(h, "run.start")).toBe(1);
    expect(h.events(id).filter((e) => e.type === "stage.started")).toHaveLength(1);
  });

  it("a merge check that fails each time leaves its run to a person, and the next run still merges", () => {
    const h = harness();
    const ids = [toMerging(h), toMerging(h)];
    refusesEvent(h, (id, event) => id === ids[0] && event.type === "merge.requested");
    h.orchestrator.checkMerges(later());
    h.orchestrator.checkMerges(later());
    expect(ids.map((id) => run(h, id).state)).toEqual(["needs_attention", "merging"]);
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it("a browser that cannot be told of a stored step does not fail the step", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.addFeed({
      send: (frame) => {
        if (frame.type === "event") throw new TypeError("a bug");
      },
      subscriptions: new Set([id]),
    });
    h.orchestrator.stop(id);
    expect(run(h, id).state).toBe("needs_attention");
    expect(count(h, "run.stop")).toBe(1);
  });

  it("the merge check stops at the first lock error, and goes on with the next run after another one", () => {
    for (const [errcode, tried] of [[5, 1], [13, 2]] as const) {
      const h = harness();
      toMerging(h);
      toMerging(h);
      const transaction = h.store.transaction.bind(h.store);
      let calls = 0;
      h.store.transaction = () => {
        calls += 1;
        throw Object.assign(new Error("no write"), { code: "ERR_SQLITE_ERROR", errcode });
      };
      h.orchestrator.checkMerges(later());
      expect(calls).toBe(tried);
      h.store.transaction = transaction;
      h.orchestrator.checkMerges(later());
      // Both runs are of one forge project: one command, and the other run waits for its turn.
      expect(count(h, "change_request.merge")).toBe(1);
    }
  });

  it("a failed write for the answer of a command keeps the command open, so the reconnect sends it again", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    const deliver = h.take("run.deliver", false);
    const { restore } = failing(h, "updateRun");
    expect(() => h.result(deliver, { error: "no workspace of this run" })).toThrow("disk full");
    restore();
    expect(run(h, id).state).toBe("delivering");
    h.connect(["ticket", "merge", "change_request_check"]);
    const again = h.take("run.deliver", false);
    expect(again.command_id).toBe(deliver.command_id);
    h.result(again, { error: "no workspace of this run" });
    expect(run(h, id).state).toBe("needs_attention");
  });

  it("one run whose step fails does not keep Stop all from the other runs", () => {
    const h = harness();
    const first = toMerging(h);
    const second = toMerging(h);
    const update = h.store.updateRun.bind(h.store);
    const broken = run(h, first).id;
    h.store.updateRun = (next) => {
      if (next.id === broken) throw databaseError();
      update(next);
    };
    expect(() => stopNow(h)).not.toThrow();
    expect(run(h, second).state).toBe("needs_attention");
    h.store.updateRun = update;
    h.orchestrator.checkMerges(later());
    expect(run(h, first).state).toBe("needs_attention");
    expect(count(h, "change_request.merge")).toBe(0);
  });

  it("a write waits for a lock that another program holds for a moment", DISK, async () => {
    const h = onDisk();
    const id = toMerging(h);
    const path = join(dirs.at(-1) as string, "db.sqlite");
    const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(path)}); db.exec("BEGIN IMMEDIATE"); console.log("locked"); setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);`], { stdio: ["ignore", "pipe", "ignore"] });
    const ended = new Promise((resolve) => holder.once("exit", resolve));
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    h.store.stopAutoDelivery(PERSON(h), DANA);
    h.orchestrator.reloadSettings();
    expect(run(h, id).state).toBe("needs_attention");
    await ended;
  });

  it("a runner and a browser hear of a step only after it is committed", () => {
    const h = harness();
    let open = false;
    const during: string[] = [];
    const transaction = h.store.transaction.bind(h.store);
    h.store.transaction = <T>(fn: () => T): T => {
      open = true;
      try {
        return transaction(fn);
      } finally {
        open = false;
      }
    };
    const push = h.sent.push.bind(h.sent);
    h.sent.push = (...frames) => (open && during.push("runner"), push(...frames));
    const seen: string[] = [];
    const subscriptions = { has: () => true } as unknown as Set<string>;
    h.orchestrator.addFeed({ send: (frame) => void (seen.push(frame.type), open && during.push(frame.type)), subscriptions });
    toMerging(h);
    expect(seen).toContain("event");
    expect(during).toEqual([]);
  });
});

function toEvaluateByHand(h: Harness): string {
  const id = toDecision(h);
  h.take("run.deliver");
  delivered(h, id, { ok: false, failed_step: "push", error: "denied" });
  return id;
}

describe("the rest of the guards", () => {
  const change = (h: Harness, over: object): void => {
    const settings = h.orchestrator.settings;
    h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...settings.auto_delivery?.repos.solar, ...over } } } } as typeof settings);
  };
  const factsOf = (h: Harness, id: string): Facts => deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope));
  const inputsOf = (h: Harness): AutomaticInputs => ({
    policy: {
      settings: h.orchestrator.settings.auto_delivery,
      login_required: true,
      place: { machine: { id: "m1", enrolled_at: h.store.getMachine("m1")?.created_at ?? "", own_token: true }, projects: [{ repo: "solar", project: { forge: "github", host: "github.com", path: "acme/solar" } }] },
      projects: [],
    },
    runner: { online: true, can_merge: true },
    acting: true,
    settings_line: 0,
  });

  it.each<[string, (facts: Facts) => void]>([
    ["real_gates", (facts) => void ((facts.rounds.get(0) as { results: unknown[] }).results = [])],
    ["no_open_warnings", (facts) => void facts.denials.push({ name: "Bash", reason: "not allowed" })],
  ])("the check %s is made again", (check, act) => {
    const h = harness();
    const id = toMerging(h);
    const facts = factsOf(h, id);
    act(facts);
    expect(automaticHold(run(h, id), facts, inputsOf(h))).toContain(`the check ${check} does not pass any more`);
  });

  it("a result after the end of the run is a late one, also when the deliver stage is still open", () => {
    const h = harness();
    const id = toMerging(h);
    const events = h.store.eventsAfter(id, 0).map((e) => e.envelope);
    const at = events.findIndex((e) => e.event.type === "delivery.finished");
    const [before, result] = [events.slice(0, at), events[at] as EventEnvelope];
    expect(deriveFacts([...before, result]).attempt?.late_at).toBeUndefined();
    const ended: EventEnvelope = { ...(before.at(-1) as EventEnvelope), origin: "orchestrator", event: { type: "run.state_changed", state: "failed" } };
    expect(deriveFacts([...before, ended, result]).attempt).toMatchObject({ late_at: result.ts, result: { ok: true } });
  });

  it("does not go on when the result of an earlier delivery is not known", () => {
    const h = harness();
    const id = toMerging(h);
    const facts = factsOf(h, id);
    expect(automaticHold(run(h, id), facts, inputsOf(h))).toBeNull();
    facts.result_missing = true;
    expect(automaticHold(run(h, id), facts, inputsOf(h))).toContain("the result of an earlier delivery of this run is not known");
  });

  it("a protected path of the decision stays in the merge command after a person removed it", () => {
    const h = harness();
    h.switchOn();
    change(h, { protected_paths: ["db/**"] });
    const id = toDecision(h);
    h.take("run.deliver");
    delivered(h, id);
    change(h, { protected_paths: ["infra/**"] });
    expect(mergeCommand(h).repos[0]?.limits.protected_paths).toEqual(["db/**", "infra/**"]);
  });

  it("a decision with a missing limit gives no merge command", () => {
    const h = harness();
    const id = toMerging(h);
    const facts = factsOf(h, id);
    delete (facts.decision?.policy?.limits[0] as { max_files?: number }).max_files;
    expect(mergeTarget(run(h, id), facts, inputsOf(h))).toEqual({ problem: expect.stringContaining("no valid merge command") });
  });

  it("more protected paths than a merge command can carry give a person the reason", () => {
    const h = harness();
    h.switchOn();
    const paths = (name: string): string[] => Array.from({ length: 50 }, (_, i) => `${name}${i}/**`);
    change(h, { protected_paths: paths("old") });
    const id = toDecision(h);
    h.take("run.deliver");
    delivered(h, id);
    change(h, { protected_paths: paths("new") });
    h.orchestrator.checkMerges(later());
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("together are more than 50") });
    expect(count(h, "change_request.merge")).toBe(0);
  });

  const again = (h: Harness, id: string): void => void h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });

  it.each<[string, Partial<MergeRepoResult>, string]>([
    ["merged", { ...MERGED_ENTRY, code: "merged_other_base" }, "an earlier change of this run is merged: check the default branch"],
    ["merged into another branch", { ...MERGED_ENTRY, code: "merged_other_base", other_base: "next" }, 'an earlier change of this run is merged into the branch "next", not the base branch that the run started from'],
    ["unknown", { state: "unknown", code: "merge_unconfirmed" }, "an earlier change of this run may be merged: check it on the forge"],
  ])("a run that ends after an earlier merge that is %s says so", (_name, entry, words) => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), entry);
    again(h, id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.stop(id);
    expect(h.events(id).findLast((e) => e.type === "run.state_changed")).toMatchObject({ state: "discarded", reason: expect.stringContaining(words) });
  });

  it("an earlier merge command without its answer reads as unknown", () => {
    const h = harness();
    const id = toMerging(h);
    mergeCommand(h);
    stopNow(h);
    again(h, id);
    expect(run(h, id).earlier_merge).toMatchObject({ state: "unknown" });
  });

  it("keeps every earlier merge, and shows the one that says most", () => {
    const h = onDisk(ON, BASE_MERGE);
    const id = toMerging(h);
    mergeThroughBaseMerge(h, id);
    answer(h, id, mergeCommand(h), { state: "unknown", code: "merge_unconfirmed" });
    again(h, id);
    expect(run(h, id).earlier_merge).toMatchObject({ state: "unknown" });
    const facts = factsOf(h, id);
    expect(facts.earlier_merges).toHaveLength(2);
    // Every pair, in both orders: merged, unknown, refused, stopped.
    const [refused, unknown] = facts.earlier_merges as [MergeFacts, MergeFacts];
    const merged: MergeFacts = { ...unknown, answer: { ...unknown.answer, state: "merged", repos: [entryOf({ repos: unknown.request?.repos } as MergeCommand, MERGED_ENTRY)] } as MergeFacts["answer"] };
    const stopped: MergeFacts = { ...refused, request: undefined, answer: undefined };
    const ranked: [string, MergeFacts][] = [["merged", merged], ["unknown", unknown], ["refused", refused], ["stopped", stopped]];
    ranked.forEach(([state, first], i) => {
      for (const [, second] of ranked.slice(i + 1)) {
        for (const pair of [[first, second], [second, first]]) expect(earlierMerge(run(h, id), { ...facts, earlier_merges: pair })?.state).toBe(state);
      }
    });
  });

  it("an interrupt is refused while the run is delivered and while it waits for its merge", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    expect(() => h.orchestrator.interrupt(id)).toThrow("run is delivering; no session works that could be interrupted");
    h.take("run.deliver");
    delivered(h, id);
    expect(() => h.orchestrator.interrupt(id)).toThrow("run is merging; no session works that could be interrupted");
    expect(count(h, "session.interrupt")).toBe(0);
  });

  it("an older runner gets no comment command after a refused merge, and the reason does not claim a merge", () => {
    const h = harness(ON, ["ticket", "ticket_key", "merge", "change_request_check", "ticket_comment"]);
    h.keyed = true;
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { state: "refused", code: "conflict" });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    h.take("run.deliver");
    delivered(h, id);
    expect(count(h, "ticket.comment")).toBe(0);
    const error = h.orchestrator.evidence(id).ticket_comment?.error ?? "";
    expect(error).toContain("a run with an automatic merge step; upgrade the runner");
    expect(error).not.toContain("merged");
  });
});

describe("only the runner restarts", () => {
  it("a delivery the old process had taken is sent again to the new process, and not after a reconnect of the same one", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    const sent = h.take("run.deliver");
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(count(h, "run.deliver")).toBe(1);
    h.instance = "p2";
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(h.take("run.deliver").command_id).toBe(sent.command_id);
    delivered(h, id);
    expect(run(h, id).state).toBe("merging");
  });

  it("an automatic delivery that was stopped meanwhile is not sent to the new process", () => {
    const h = harness();
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    h.orchestrator.runnerClosed(h.conn, "m1");
    stopNow(h);
    h.instance = "p2";
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(count(h, "run.deliver")).toBe(1);
    expect(run(h, id).state).toBe("needs_attention");
  });

  it("a merge the old process had taken is repeated with the same id, never as a second merge", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    h.instance = "p2";
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(h.take("change_request.merge").command).toMatchObject({ command_id: command.command_id });
    expect(h.events(id).filter((e) => e.type === "merge.requested")).toHaveLength(1);
  });
});

describe("a person merges or closes the change request while the server waits to merge it", () => {
  const OTHER = "d".repeat(40);
  const notOpen = (over: Partial<MergeRepoResult> = {}): Partial<MergeRepoResult> => ({ state: "refused", code: "not_open", ...over });
  const BY_PERSON = notOpen({ change_request: "merged", head_sha_now: COMMIT });
  const KEYED = runnerCapabilities({ ticket: true, reads_keys: true, workspace: false, preflight: false });
  const REASON = `the pull request ${PR} is merged at the delivered commit. It was merged on the forge, not by BRT.`;
  const NOT_KNOWN = `the pull request ${PR} is merged at the delivered commit. It is not known whether BRT or a person merged it.`;
  const reasonOf = (h: Harness, id: string) => h.events(id).flatMap((e) => (e.type === "run.state_changed" ? [e.reason] : [])).at(-1);
  const says = (h: Harness, id: string, state: "open" | "merged" | "closed") => h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: id, repo: "acme/solar", state, checks: "passing", url: PR });

  async function told(entry: Partial<MergeRepoResult>, restart: boolean): Promise<{ h: Harness; id: string; notes: RunNotification[] }> {
    const notes: RunNotification[] = [];
    const h = onDisk({ ...ON, notify: (_url, note) => (notes.push(note), Promise.resolve()) });
    h.connect(KEYED);
    h.keyed = true;
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example/x" });
    const id = toMerging(h);
    const command = mergeCommand(h);
    if (restart) {
      h.restart();
      h.connect(KEYED);
      expect(h.take("change_request.merge").command).toEqual(command);
    }
    answer(h, id, command, entry);
    await new Promise((resolve) => setImmediate(resolve));
    if (restart) {
      h.restart();
      h.connect(KEYED);
    }
    return { h, id, notes };
  }
  const never = (h: Harness, id: string): void => {
    const sent = count(h, "change_request.merge");
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    h.connect(KEYED);
    expect(count(h, "change_request.merge")).toBe(sent);
    expect(run(h, id)).not.toHaveProperty("delivered_by");
  };

  describe.each([false, true])("over a restart: %s", (restart) => {
    it.each([
      ["a person", BY_PERSON, REASON, "forge", "none"],
      ["nobody knows who", { ...BY_PERSON, earlier_call: true as const }, NOT_KNOWN, "not_known", "unknown"],
    ])("merged at the delivered commit by %s: delivered, never automatically, and nobody is asked", DISK, async (_name, entry, reason, merged_by, merge) => {
      const { h, id, notes } = await told(entry, restart);
      expect(run(h, id)).toMatchObject({ state: "delivered", pr_state: "merged", merge: { state: "refused", code: "not_open", merged_by, delivered_commit: COMMIT } });
      expect(run(h, id).merge).not.toHaveProperty("no_independent_check");
      expect(run(h, id)).not.toHaveProperty("attention_reason");
      expect(reasonOf(h, id)).toBe(reason);
      expect(causes(h, id).map(([state]) => state)).not.toContain("needs_attention");
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ run: { state: "delivered" }, reason });
      expect(notes[0]?.run).not.toHaveProperty("delivered_by");
      expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: id, merge, ...(merged_by === "forge" ? { merged_by } : {}) });
      expect(h.orchestrator.evidence(id)).not.toHaveProperty("delivered_by");
      expect(() => h.orchestrator.requestRevert(id, { person: PERSON(h), actor: DANA })).toThrow(/delivered automatically/);
      never(h, id);
    });

    it.each<[string, Partial<MergeRepoResult>, string, string, string]>([
      ["at another commit", { ...BY_PERSON, head_sha_now: OTHER }, `the pull request ${PR} is merged at the commit ${OTHER}, not at the delivered commit ${COMMIT}. It was merged on the forge, not by BRT. Check what is on the default branch`, "merge_unconfirmed", "forge"],
      ["into another base", { ...BY_PERSON, other_base: "release" }, `the pull request ${PR} is merged at the delivered commit ${COMMIT}, into the branch "release", not into the base branch of the run. It was merged on the forge, not by BRT. Check what is on the default branch`, "merge_unconfirmed", "forge"],
      ["into another base, perhaps by BRT", { ...BY_PERSON, other_base: "release", earlier_call: true }, `the pull request ${PR} is merged at the delivered commit ${COMMIT}, into the branch "release", not into the base branch of the run. It is not known whether BRT or a person merged it. Check what is on the default branch`, "merge_unconfirmed", "not_known"],
      ["at a commit the runner does not name", notOpen({ change_request: "merged" }), `the pull request ${PR} is merged. The runner did not say at which commit, so it is not known whether that is the delivered change. It is not known whether BRT or a person merged it. Check what is on the default branch`, "merge_unconfirmed", "not_known"],
    ])("merged %s: a person looks at it", DISK, async (_name, entry, reason, cause, merged_by) => {
      const { h, id, notes } = await told(entry, restart);
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: reason, pr_state: "merged", merge: { merged_by } });
      expect(causes(h, id).at(-1)).toEqual(["needs_attention", cause]);
      expect(notes.map((note) => note.reason)).toEqual([reason]);
      never(h, id);
      h.orchestrator.pollPrs(later());
      expect(count(h, "pr.status")).toBe(0);
      const read = "2026-01-01T00:00:00.000Z";
      h.store.updateRun({ ...run(h, id), pr_checked_at: read });
      h.orchestrator.evaluate(id, { decision: "discard", override: false });
      h.take("run.stop");
      expect(run(h, id)).toMatchObject({ state: "discarded", pr_state: "merged", pr_checked_at: read });
      expect(reasonOf(h, id)).toContain(`the pull request ${PR} is merged`);
    });

    it("closed without a merge: a person, with exactly that", DISK, async () => {
      const { h, id, notes } = await told(notOpen({ change_request: "closed" }), restart);
      const reason = `not merged automatically: the pull request ${PR} was closed on the forge without a merge`;
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: reason, pr_state: "closed" });
      expect(run(h, id).merge).not.toHaveProperty("merged_by");
      expect(causes(h, id).at(-1)).toEqual(["needs_attention", "merge_refused"]);
      expect(notes.map((note) => note.reason)).toEqual([reason]);
      never(h, id);
    });

    it.each([
      ["merged", "is merged on the forge. It is not known at which commit, and not whether BRT or a person merged it. Check what is on the default branch"],
      ["closed", "was closed on the forge without a merge"],
    ] as const)("not known, and later the forge says %s: the reason is corrected", DISK, async (state, words) => {
      const { h, id } = await told(notOpen(), restart);
      const first = `not merged automatically: the change request is not open. Look at the pull request ${PR}`;
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: first });
      expect(run(h, id)).not.toHaveProperty("pr_state");
      h.orchestrator.pollPrs(later());
      expect(h.take("pr.status").command).toEqual({ type: "pr.status", run_id: id, repo: "acme/solar", branch: h.branch });
      says(h, id, state);
      const reason = `${first}. Read later: the pull request ${PR} ${words}`;
      expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: reason, pr_state: state });
      expect(run(h, id).merge?.merged_by).toBe(state === "merged" ? "not_known" : undefined);
      if (restart) h.restart();
      h.connect(KEYED);
      expect(run(h, id).attention_reason).toBe(reason);
      never(h, id);
      h.orchestrator.pollPrs(later(24 * 60 * 60_000));
      expect(count(h, "pr.status")).toBe(restart ? 0 : 1);
    });
  });

  it("a state word the server does not know counts as not known", () => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), notOpen({ change_request: "locked", head_sha_now: COMMIT }));
    expect(run(h, id).attention_reason).toContain("the change request is not open. Look at");
    expect(run(h, id)).not.toHaveProperty("pr_state");
  });

  it("asks the forge about no other waiting run, and takes no answer for one", () => {
    const h = harness();
    const id = toMerging(h);
    h.orchestrator.pollPrs(later());
    says(h, id, "merged");
    answer(h, id, mergeCommand(h), { state: "refused", code: "conflict" });
    h.orchestrator.pollPrs(later());
    says(h, id, "merged");
    expect(count(h, "pr.status")).toBe(0);
    expect(run(h, id)).not.toHaveProperty("pr_state");
  });

  it("new work and a new approval end what the forge said of the old delivery", () => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), { ...BY_PERSON, head_sha_now: OTHER });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
    expect(run(h, id)).not.toHaveProperty("pr_state");
    expect(run(h, id)).not.toHaveProperty("pr_checked_at");

    const other = toMerging(h);
    answer(h, other, mergeCommand(h), { ...BY_PERSON, head_sha_now: OTHER });
    h.orchestrator.evaluate(other, { decision: "approve", override: false, tree: treeOf(1) });
    h.take("run.deliver");
    delivered(h, other, { pr_url: "https://github.com/acme/solar/pull/8" });
    expect(run(h, other).state).toBe("delivered");
    expect(run(h, other)).not.toHaveProperty("pr_state");
    // That merge step was about another change request.
    expect(run(h, other)).not.toHaveProperty("merge");
    expect(run(h, other)).toMatchObject({ earlier_merge: { state: "refused", pr_url: PR } });
    h.orchestrator.pollPrs(later());
    says(h, other, "open");
    expect(run(h, other).pr_state).toBe("open");
  });

  it("a person who approves a merge that nobody can name does not make brt say that it merged nothing", () => {
    const h = harness(ON, KEYED);
    h.keyed = true;
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), notOpen({ change_request: "merged" }));
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    h.take("run.deliver");
    delivered(h, id);
    expect(run(h, id)).toMatchObject({ state: "delivered", merge: { state: "refused", merged_by: "not_known" } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
    expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: id, merge: "unknown" });
  });

  it("a merge that nobody can name stays known as such after a person delivered a new change request", () => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), notOpen({ change_request: "merged" }));
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    h.take("run.deliver");
    delivered(h, id, { pr_url: "https://github.com/acme/solar/pull/8" });
    expect(run(h, id)).toMatchObject({ state: "delivered", earlier_merge: { state: "unknown", merged_by: "not_known", pr_url: PR } });
    h.orchestrator.pollPrs(later());
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: id, repo: "acme/solar", state: "open", checks: "passing", url: "https://github.com/acme/solar/pull/8" });
    expect(run(h, id)).toMatchObject({ pr_state: "open", earlier_merge: { state: "unknown" } });
    expect(run(h, id)).not.toHaveProperty("merge");
  });

  it.each(["merged", "closed"] as const)("not known, %s by a later read, and then approved: the comment still says what is known", (state) => {
    const h = harness(ON, KEYED);
    h.keyed = true;
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), notOpen());
    h.orchestrator.pollPrs(later());
    says(h, id, state);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    h.take("run.deliver");
    delivered(h, id);
    expect(run(h, id).state).toBe("delivered");
    expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: id, merge: state === "merged" ? "unknown" : "none" });
  });

  it("merged by a later read, and then approved with a new change request: the earlier change may be merged", () => {
    const h = harness();
    const id = toMerging(h);
    answer(h, id, mergeCommand(h), notOpen());
    h.orchestrator.pollPrs(later());
    says(h, id, "merged");
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
    h.take("run.deliver");
    const PR8 = "https://github.com/acme/solar/pull/8";
    delivered(h, id, { pr_url: PR8 });
    h.orchestrator.pollPrs(later(2 * 60 * 60_000));
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: id, repo: "acme/solar", state: "open", checks: "passing", url: PR8 });
    expect(run(h, id)).toMatchObject({ state: "delivered", pr_state: "open", earlier_merge: { state: "unknown", pr_url: PR } });
  });

  it("the days for asking about a delivery start at the delivery, not when the run waited for a person", () => {
    const day = 24 * 60 * 60_000;
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      const h = harness();
      const id = toMerging(h);
      answer(h, id, mergeCommand(h), notOpen());
      h.orchestrator.pollPrs(later());
      expect(count(h, "pr.status")).toBe(1);
      vi.setSystemTime(start + 10 * day);
      h.connect(["ticket", "merge", "change_request_check"]);
      h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: treeOf(1) });
      h.take("run.deliver");
      delivered(h, id);
      expect(run(h, id).state).toBe("delivered");
      const asked = count(h, "pr.status");
      h.orchestrator.pollPrs(start + 20 * day);
      expect(count(h, "pr.status")).toBe(asked + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a stop before the answer of the forge keeps the run with a person", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    stopNow(h);
    h.orchestrator.checkMerges();
    answer(h, id, command, BY_PERSON);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "refused", code: "not_open", merged_by: "forge" } });
  });

  // Random orders of what the forge, the runner, the server and people do. A small seeded generator keeps a failure
  // reproducible.
  it("a late answer that a person closed the change request leaves the next delivery to a person", () => {
    const h = harness();
    const id = toMerging(h);
    const command = mergeCommand(h);
    stopNow(h);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename the flag." });
    answer(h, id, command, notOpen({ change_request: "closed" }));
    expect(run(h, id)).toMatchObject({ state: "running", earlier_merge: { state: "refused", code: "not_open" } });
    h.orchestrator.putSettings({ ...h.orchestrator.settings, auto_delivery: { ...h.orchestrator.settings.auto_delivery, stopped: undefined } } as never);
    nextRound(h, id, 2, undefined, "to_evaluate");
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person" });
  });

  it("in any order, no merge command follows a stop, a person's merge or a close, and brt never claims that merge", { timeout: 60_000 }, () => {
    const ends = new Set<string>();
    let late = 0;
    for (let seed = 1; seed <= 60; seed++) {
      let state = seed * 2_654_435_761;
      const next = (n: number): number => {
        state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e37_79b9) >>> 0;
        return (state >>> 8) % n;
      };
      const h = harness();
      const id = toMerging(h);
      const steps: string[] = [];
      let clock = 0;
      let open: MergeCommand | undefined;
      let forge: "open" | "merged" | "closed" = "open";
      let ended = false;
      let atEnd = 0;
      let online = true;
      const sentNow = (): MergeCommand[] => h.sent.flatMap((f) => (f.type === "command" && f.command.type === "change_request.merge" ? [f.command] : []));
      const actions: Record<string, () => void> = {
        time: () => h.orchestrator.checkMerges(later((clock += MERGE_GAP_MS + 1_000))),
        answer: () => {
          if (open === undefined || !online) return;
          answer(h, id, open, forge === "open" ? { state: "waiting", code: "checks_pending" } : notOpen({ change_request: forge, ...(forge === "merged" ? { head_sha_now: COMMIT } : {}) }));
          open = undefined;
          if (forge !== "open") ended = true;
        },
        // Only a stopped run hears late that brt merged.
        brt_merged: () => {
          if (open === undefined || !online || forge !== "open" || run(h, id).state === "merging") return;
          answer(h, id, open, MERGED_ENTRY);
          open = undefined;
          forge = "merged";
          late += 1;
          expect(run(h, id).merge).toMatchObject({ state: "merged" });
        },
        person_merges: () => void (forge = forge === "open" ? "merged" : forge),
        person_closes: () => void (forge = forge === "open" ? "closed" : forge),
        reconnect: () => {
          h.connect(["ticket", "merge", "change_request_check"]);
          online = true;
        },
        offline: () => {
          h.orchestrator.runnerClosed(h.conn, "m1");
          online = false;
        },
        poll: () => {
          h.orchestrator.pollPrs(later(clock));
          if (online) says(h, id, forge);
        },
        stop_all: () => {
          stopNow(h);
          ended = true;
        },
        person_stops: () => {
          if (run(h, id).state !== "merging") return;
          h.orchestrator.stop(id);
          ended = true;
        },
      };
      const names = Object.keys(actions);
      for (let i = 0; i < 14; i++) {
        // The stops come seldom, so that most walks reach the forge.
        const name = names[next(next(4) === 0 ? names.length : names.length - 2)] as string;
        const before = sentNow().length;
        const was = ended;
        steps.push(name);
        actions[name]?.();
        const all = sentNow();
        if (was) expect(all.length, `seed ${seed}: ${steps.join(", ")}`).toBe(atEnd);
        else if (all.length > before) open = all.at(-1);
        atEnd = all.length;
        const now = run(h, id);
        expect(now, `seed ${seed}: ${steps.join(", ")}`).not.toHaveProperty("delivered_by");
        if (now.state === "delivered") expect(forge, `seed ${seed}: ${steps.join(", ")}`).toBe("merged");
        ends.add(`${now.state} ${now.merge?.merged_by ?? now.pr_state ?? ""}`);
      }
    }
    expect(late).toBeGreaterThan(0);
    expect([...ends]).toEqual(expect.arrayContaining(["merging ", "delivered forge", "needs_attention closed", "needs_attention "]));
  });
});
