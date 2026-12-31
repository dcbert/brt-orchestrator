import { mkdtempSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MERGE_CODES, NotifiedRun, REVERT_STATES, RESULT_ONLY, RunState, type EventEnvelope, RunnerFrame, SHUTTING_DOWN, automaticDeliveryOf, revertText, revertsEarlier, runnerMayWrite, type Command, type Event, type MergeRepoResult, type Run, type RepoRemote, type RunNotification, type Settings } from "@brt/protocol";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { Auth } from "../access/auth.ts";
import { MERGE_GAP_MS, MERGE_WAIT_MS } from "./automatic.ts";
import { STOPPED_OPEN_MS, mergeTurns } from "./merge-queue.ts";
import { mergeOfNow } from "../runs/earlier-delivery.ts";
import { deriveFacts, type Facts } from "../runs/facts.ts";
import { personFromRequest } from "../access/memory-actor.ts";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { projectRun } from "../pipeline/pipeline.ts";
import { createServer } from "../http/server.ts";
import { Harness, REMOTE, dirs, nextRound, toDecision } from "../testing/test-support-delivery.ts";
import { api, login } from "../testing/test-support.ts";

type RevertCommand = Extract<Command, { type: "change_request.revert" }>;
type MergeCommand = Extract<Command, { type: "change_request.merge" }>;
type RevertFinished = Extract<Event, { type: "revert.finished" }>;

const BASE = "b".repeat(40);
const COMMIT = "c".repeat(40);
const MERGED = "e".repeat(40);
const TREE = "1".repeat(40);
const REVERT_COMMIT = "a".repeat(40);
const REVERT_BASE = "d".repeat(40);
const REVERT_TREE = "2".repeat(40);
const REVERT_MERGED = "f".repeat(40);
const BRANCH = "chore/GH-12-revert-eeeeeee";
const REVERT_PR = "https://github.com/acme/solar/pull/8";
const ALL = runnerCapabilities({ ticket: true, reads_keys: false, workspace: false, preflight: false });
const ON = { loginRequired: true, autoDeliveryOn: true } satisfies Partial<OrchestratorOptions>;
const DISK = { timeout: 30_000 };

const later = (ms = MERGE_GAP_MS + 1_000): number => Date.now() + ms;
const count = (h: Harness, type: string): number => h.commandTypes().filter((t) => t === type).length;
const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const revertOf = (h: Harness, id: string): NonNullable<Run["revert"]> => run(h, id).revert as NonNullable<Run["revert"]>;

function who(h: Harness, name = "Dana") {
  const person = personFromRequest(new Auth(h.store, { mode: "off" }), { headers: {} } as IncomingMessage);
  if (person === null) throw new Error("no person");
  return { person, actor: { login: "0123abcd", name } };
}

// A run that was delivered and merged without a person.
function automatic(options: Partial<OrchestratorOptions> = ON, capabilities = ALL, path = ":memory:"): { h: Harness; id: string } {
  const h = new Harness(path, options, capabilities);
  h.base = BASE;
  h.tree = (round) => String(round).repeat(40);
  h.switchOn();
  const id = toDecision(h);
  h.take("run.deliver");
  h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/7" });
  h.orchestrator.checkMerges(later());
  const { command } = h.take("change_request.merge");
  const command_id = (command as MergeCommand).command_id as string;
  h.emit(id, { type: "merge.finished", command_id, kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "merged", method: "merge", merge_commit_sha: MERGED, parents: [BASE, COMMIT], tree: TREE }] });
  expect(run(h, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  return { h, id };
}

function onDisk(options: Partial<OrchestratorOptions> = ON): { h: Harness; id: string } {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-revert-"));
  dirs.push(dir);
  return automatic(options, ALL, join(dir, "db.sqlite"));
}

const ask = (h: Harness, id: string): Run => h.orchestrator.requestRevert(id, who(h));

function made(h: Harness, id: string, over: Partial<RevertFinished> = {}): void {
  const command = h.take("change_request.revert").command as RevertCommand;
  h.emit(id, { type: "revert.finished", command_id: command.command_id, ok: true, branch: command.branch, commit_sha: REVERT_COMMIT, base_sha: REVERT_BASE, tree: REVERT_TREE, pr_url: REVERT_PR, ...over });
}

// A revert whose change request is open and waits for the checks.
function waiting(options?: Partial<OrchestratorOptions>): { h: Harness; id: string } {
  const at = automatic(options);
  ask(at.h, at.id);
  made(at.h, at.id);
  expect(revertOf(at.h, at.id).state).toBe("waiting");
  return at;
}

function mergeCommand(h: Harness, nowMs = later()): MergeCommand {
  h.orchestrator.checkMerges(nowMs);
  return h.take("change_request.merge").command as MergeCommand;
}

const MERGED_ENTRY: Partial<MergeRepoResult> = { state: "merged", method: "merge", merge_commit_sha: REVERT_MERGED, parents: [REVERT_BASE, REVERT_COMMIT], tree: REVERT_TREE };
function answer(h: Harness, id: string, command: MergeCommand, over: Partial<MergeRepoResult>): void {
  const entry: MergeRepoResult = { repo: "acme/solar", commit_sha: REVERT_COMMIT, state: "waiting", ...over };
  h.emit(id, { type: "merge.finished", command_id: command.command_id, kind: "revert", state: entry.state, repos: [entry] });
}

const stopAll = (h: Harness): void => {
  h.store.stopAutoDelivery(who(h).person, { login: "0123abcd" });
  h.orchestrator.reloadSettings();
};
const boundTo = (h: Harness, path: string): Settings => {
  const settings = h.orchestrator.settings;
  const entry = settings.auto_delivery?.repos.solar;
  return { ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...entry, binding: { ...entry?.binding, project: { forge: "github", host: "github.com", path } } } } } } as Settings;
};
const release = (h: Harness): void => {
  h.store.releaseAutoDelivery(who(h).person, { login: "0123abcd" }, () => {});
  h.orchestrator.reloadSettings();
};
const switchOff = (h: Harness): void => {
  h.store.setAutoDeliveryField(who(h).person, { login: "0123abcd" }, { scope: "repo", name: "solar" }, "enabled", false, () => ({ binding: null }));
  h.orchestrator.reloadSettings();
};
const unbind = (h: Harness): void => {
  h.store.setAutoDeliveryBinding(who(h).person, { login: "0123abcd" }, { scope: "repo", name: "solar" }, (stored) => ({ ...(stored?.binding as object), machines: [] }) as never);
  h.orchestrator.reloadSettings();
};
const intoProject = (h: Harness): void => {
  const settings = h.orchestrator.settings;
  h.orchestrator.putSettings({ ...settings, projects: [{ id: "prj_1234567890", name: "Apps", colour: "blue", repos: ["solar"], workspaces: [] }] } as unknown as typeof settings);
};

describe("a revert from the request to the merge", () => {
  it("makes the revert, waits for the checks, merges at the pushed commit, and leaves the run what it was", () => {
    const { h, id } = automatic();
    const before = run(h, id);
    const pack = h.orchestrator.evidence(id);
    const facts = JSON.stringify(deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope)).merge);
    expect(ask(h, id).revert).toMatchObject({ state: "making", attempt: 1, requested_by: { login: "0123abcd", name: "Dana" }, merge_commit: MERGED, branch: BRANCH });
    expect(h.events(id).at(-1)).toMatchObject({ type: "revert.requested", actor: { login: "0123abcd", name: "Dana" }, merge_commit: MERGED });
    expect(h.store.accessLog().at(-1)).toMatchObject({ action: "run.revert", target: `run ${id}`, actor: { login: "0123abcd", name: "Dana" } });

    const frame = h.sent.findLast((f) => f.type === "command");
    expect(frame).toMatchObject({ command_id: `${id}:revert:1`, command: { type: "change_request.revert", run_id: id, command_id: `${id}:revert:1`, repo: "solar", project: { forge: "github", host: "github.com", path: "acme/solar" }, merge_commit: MERGED, delivered_commit: COMMIT, branch: BRANCH, title: 'chore(GH-12): revert "feat(GH-12): add the dry-run flag"' } });
    made(h, id);
    expect(revertOf(h, id)).toMatchObject({ state: "waiting", pr_url: REVERT_PR, commit: REVERT_COMMIT });
    // Not before the first gap: a check of the forge can appear some seconds after the push.
    h.orchestrator.checkMerges();
    expect(count(h, "change_request.merge")).toBe(1);

    const first = mergeCommand(h);
    expect(first).toEqual({
      type: "change_request.merge",
      run_id: id,
      command_id: `${id}:revert-merge:1:1`,
      kind: "revert",
      repos: [{ repo: "acme/solar", branch: BRANCH, commit_sha: REVERT_COMMIT, base_sha: REVERT_BASE, method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } }],
    });
    answer(h, id, first, { code: "no_checks" });
    expect(revertOf(h, id)).toMatchObject({ state: "waiting", code: "no_checks" });
    h.orchestrator.checkMerges();
    expect(count(h, "change_request.merge")).toBe(2);
    const second = mergeCommand(h);
    expect(second.command_id).toBe(`${id}:revert-merge:1:2`);
    answer(h, id, second, MERGED_ENTRY);
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "brt", merged_commit: REVERT_MERGED });

    const { revert, ...rest } = run(h, id);
    expect(revert).toBeDefined();
    expect(rest).toEqual(before);
    expect(h.orchestrator.evidence(id)).toEqual(pack);
    expect(JSON.stringify(deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope)).merge)).toBe(facts);
    expect(projectRun(run(h, id), deriveFacts(h.store.eventsAfter(id, 0).map((e) => e.envelope))).revert).toEqual(revert);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS * 2));
    expect(count(h, "change_request.merge")).toBe(3);
  });

  it("the body is fixed text: what is reverted and that a person asked, with no name and no text of an agent", () => {
    const { h, id } = automatic();
    ask(h, id);
    const { body } = h.take("change_request.revert").command as RevertCommand;
    expect(body).toContain(`BRT run ${id}`);
    expect(body).toContain(MERGED);
    expect(body).toContain("https://github.com/acme/solar/pull/7");
    expect(body).toContain("A person asked for this revert.");
    expect(body).toContain("without a person");
    expect(body).not.toMatch(/Dana|0123abcd|APPROVED|dry-run/);
  });

  it("tells a person by the webhook that it merged, or did not", async () => {
    const sent: RunNotification[] = [];
    for (const over of [MERGED_ENTRY, { state: "refused", code: "conflict" }]) {
      const { h, id } = automatic({ ...ON, notify: async (_url, n) => void sent.push(n) });
      ask(h, id);
      made(h, id);
      h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example.org/x" });
      answer(h, id, mergeCommand(h), over);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(sent).toMatchObject([
      { type: "run.revert", reason: expect.stringContaining("Revert merged automatically"), run: { state: "delivered", revert: { state: "merged", merged_by: "brt", pr_url: REVERT_PR } } },
      { type: "run.revert", reason: expect.stringContaining("Revert not merged: the change request has a conflict"), run: { revert: { state: "open" } } },
    ]);
    expect(NotifiedRun.safeParse(sent[0]?.run).success).toBe(true);
  });
});

describe("who and what can start a revert", () => {
  it("no frame of a runner starts one", () => {
    const { h, id } = automatic();
    expect(runnerMayWrite("revert.requested")).toBe(false);
    expect(runnerMayWrite("revert.held")).toBe(false);
    ask(h, id);
    const forged = h.events(id).at(-1) as Event;
    const other = automatic();
    other.h.emit(other.id, forged);
    expect(run(other.h, other.id).revert).toBeUndefined();
    expect(count(other.h, "change_request.revert")).toBe(0);
    // An answer nobody asked for changes nothing.
    other.h.emit(other.id, { type: "revert.finished", command_id: `${other.id}:revert:1`, ok: true, branch: BRANCH, commit_sha: REVERT_COMMIT, base_sha: REVERT_BASE, tree: REVERT_TREE, pr_url: REVERT_PR });
    other.h.orchestrator.checkMerges(later());
    expect(run(other.h, other.id).revert).toBeUndefined();
    expect(count(other.h, "change_request.merge")).toBe(1);
  });

  it("needs a person made from a login, and a server with the login on", () => {
    const { h, id } = automatic();
    expect(() => h.orchestrator.requestRevert(id, { person: { kind: "person" } as never, actor: { login: "0123abcd" } })).toThrow("only a logged-in person");
    const off = onDisk();
    off.h.restart(false, { autoDeliveryOn: true });
    off.h.connect(ALL);
    expect(() => ask(off.h, off.id)).toThrow("needs the login");
    expect(count(h, "change_request.revert") + count(off.h, "change_request.revert")).toBe(0);
  }, 30_000);

  it.each<[string, Partial<Run>]>([
    ["a run a person approved", { delivered_by: undefined, merge: undefined }],
    ["a run whose merge is not known", { merge: { state: "unknown", commit: MERGED, delivered_commit: COMMIT, method: "merge", since: "2026-12-22T10:00:00.000Z" } }],
    ["a merge that was not as expected", { merge: { state: "merged", commit: MERGED, code: "merged_other_base", delivered_commit: COMMIT, method: "merge", since: "2026-12-22T10:00:00.000Z" } }],
    ["a merge whose delivered commit is no commit id", { merge: { state: "merged", commit: MERGED, delivered_commit: "c", method: "merge", since: "2026-12-22T10:00:00.000Z" } }],
    ["a merge without its commit", { merge: { state: "merged", delivered_commit: COMMIT, method: "merge", since: "2026-12-22T10:00:00.000Z" } }],
    ["a workspace run", { workspace: "all" }],
  ])("refuses %s", (_name, over) => {
    const { h, id } = automatic();
    h.store.updateRun(JSON.parse(JSON.stringify({ ...run(h, id), ...over })) as Run);
    expect(h.orchestrator.revertPreview(id)).toMatchObject({ allowed: false, reason: expect.any(String) });
    expect(() => ask(h, id)).toThrow();
    expect(run(h, id).revert).toBeUndefined();
    expect(count(h, "change_request.revert")).toBe(0);
  });

  // Stopped while the merge command was at work; the answer came after that.
  function late(options: Partial<OrchestratorOptions> = ON, path = ":memory:", stop: (h: Harness, id: string) => void = (h) => stopAll(h)): { h: Harness; id: string; command: MergeCommand; said: () => void } {
    const h = new Harness(path, options, ALL);
    h.base = BASE;
    h.tree = (round) => String(round).repeat(40);
    h.switchOn();
    const id = toDecision(h);
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/7" });
    const command = mergeCommand(h);
    const { command_id } = command;
    stop(h, id);
    const said = (): void => h.emit(id, { type: "merge.finished", command_id: command_id as string, kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "merged", method: "merge", merge_commit_sha: MERGED, parents: [BASE, COMMIT], tree: TREE }] });
    return { h, id, command, said };
  }

  it("offers the revert of a stopped run once the late answer proves the merge, with the rules of any other", () => {
    const { h, id, said } = late();
    expect(h.orchestrator.revertPreview(id)).toMatchObject({ allowed: false });
    expect(() => ask(h, id)).toThrow("delivered automatically");
    said();
    expect(h.orchestrator.revertPreview(id)).toMatchObject({ allowed: true, merge_commit: MERGED });
    ask(h, id);
    // The same answer again changes nothing about the revert.
    said();
    expect(() => ask(h, id)).toThrow("asked for already");
    made(h, id);
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(1);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "merged" }, revert: { state: "open", held: true, reason: expect.stringContaining("stopped") } });
    expect(run(h, id)).not.toHaveProperty("delivered_by");
  });

  it("makes and merges the revert of a discarded run, which stays discarded", () => {
    const { h, id, said } = late(ON, ":memory:", (stopping, run_id) => stopping.orchestrator.stop(run_id));
    h.take("run.stop");
    const ended = "2026-12-22T10:00:00.000Z";
    h.store.updateRun({ ...run(h, id), updated_at: ended });
    h.runnerClockMs = -3_600_000;
    said();
    h.runnerClockMs = 0;
    const before = run(h, id);
    expect(before.updated_at).toBe(ended);
    // When the runner said it, not when the wait ended.
    expect(Date.now() - Date.parse(before.merge?.at ?? "")).toBeGreaterThan(3_500_000);
    expect(before).toMatchObject({ state: "discarded", merge: { state: "merged", commit: MERGED } });
    ask(h, id);
    made(h, id);
    answer(h, id, mergeCommand(h), MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "discarded", updated_at: before.updated_at, merge: before.merge, revert: { state: "merged", merged_by: "brt" } });
  });

  it("names the change request of the merge in the revert of a run that a person approved after the late answer", () => {
    const { h, id, said } = late();
    said();
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: TREE });
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
    expect(run(h, id).state).toBe("delivered");
    expect(run(h, id)).not.toHaveProperty("merge");
    ask(h, id);
    expect(h.take("change_request.revert", false).command).toMatchObject({ merge_commit: MERGED, body: expect.stringContaining("Reverted pull request: https://github.com/acme/solar/pull/7\n") });
  });

  // Stop all during the merge call, new work that a person approves into a new change request, and the revert of the
  // first change.
  it.each(["before the new work", "after the approval"] as const)("a late merge is the one of the earlier change, in each step: the answer comes %s", async (when) => {
    const notes: RunNotification[] = [];
    const { h, id, said } = late({ ...ON, notify: (_url, note) => (notes.push(note), Promise.resolve()) });
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example/x" });
    const PR7 = "https://github.com/acme/solar/pull/7";
    const PR8 = "https://github.com/acme/solar/pull/8";
    const listed = () => {
      const { runs, not_looked_at } = h.store.automaticDeliveries("solar", 10);
      return { list: runs.map((r) => automaticDeliveryOf(r, "solar")), not_looked_at };
    };
    expect(listed()).toEqual({ list: [], not_looked_at: 0 });
    if (when === "before the new work") {
      said();
      expect(listed()).toMatchObject({ list: [{ run_id: id, state: "needs_attention", pr_url: PR7 }], not_looked_at: 1 });
      expect(listed().list[0]).not.toHaveProperty("earlier");
      expect(run(h, id)).toMatchObject({ pr_url: PR7, merge: { state: "merged", commit: MERGED } });
      expect(run(h, id)).not.toHaveProperty("earlier_merge");
    }
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    release(h);
    nextRound(h, id, 2);
    if (when === "before the new work") expect(run(h, id)).toMatchObject({ state: "to_evaluate", earlier_merge: { state: "merged", commit: MERGED, pr_url: PR7 } });
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "2".repeat(40) });
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "9".repeat(40), pr_url: PR8 });
    if (when === "after the approval") said();
    const approved = run(h, id);
    expect(approved).toMatchObject({ state: "delivered", pr_url: PR8, earlier_merge: { state: "merged", commit: MERGED, pr_url: PR7 } });
    // Once, with the change request of the merge.
    expect(listed()).toMatchObject({ list: [{ run_id: id, state: "delivered", earlier: true, pr_url: PR7, merged_at: approved.earlier_merge?.at }], not_looked_at: 1 });
    expect(listed().list).toHaveLength(1);
    h.orchestrator.markLookedAt(id, who(h), undefined);
    expect(listed().not_looked_at).toBe(0);
    for (const key of ["merge", "pr_state", "delivered_by", "delivery_stopped"]) expect(approved).not.toHaveProperty(key);
    // The forge is asked about the new change request, and its word stays.
    h.orchestrator.pollPrs(later());
    expect(count(h, "pr.status")).toBe(1);
    const says = (state: "open" | "merged") => h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: id, repo: "acme/solar", state, checks: "passing", url: PR8 });
    says("open");
    said();
    expect(run(h, id).pr_state).toBe("open");

    ask(h, id);
    made(h, id);
    answer(h, id, mergeCommand(h), MERGED_ENTRY);
    expect(run(h, id)).toMatchObject({ state: "delivered", pr_state: "open", revert: { state: "merged", merge_commit: MERGED } });
    expect(revertsEarlier(run(h, id))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(JSON.stringify(notes)).toContain("The earlier change is taken back on the default branch");
    expect(JSON.stringify(notes)).not.toContain("The delivery is taken back");
  });

  it("reads a merge as the one of now only with the same commit, change request and work", () => {
    const merge = { commit: COMMIT, tree: TREE, pr_url: "https://github.com/acme/solar/pull/7" };
    const delivery = (over: object) => ({ type: "delivery.finished" as const, ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: merge.pr_url, ...over });
    expect(mergeOfNow(merge, delivery({}), TREE)).toBe(true);
    expect(mergeOfNow(merge, delivery({ pr_url: undefined }), undefined)).toBe(true);
    expect(mergeOfNow(merge, undefined, undefined)).toBe(true);
    expect(mergeOfNow(merge, delivery({ commit_sha: "9".repeat(40) }), TREE)).toBe(false);
    expect(mergeOfNow(merge, delivery({ pr_url: "https://github.com/acme/solar/pull/8" }), TREE)).toBe(false);
    expect(mergeOfNow(merge, delivery({}), "2".repeat(40))).toBe(false);
  });

  it("an answer after the approval that says that nothing was merged is about the earlier change too", () => {
    const { h, id, command } = late();
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: TREE });
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
    expect(run(h, id)).toMatchObject({ earlier_merge: { state: "unknown" } });
    h.emit(id, { type: "merge.finished", command_id: command.command_id, kind: "delivery", state: "refused", repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "refused", code: "conflict" }] });
    expect(run(h, id)).toMatchObject({ state: "delivered", earlier_merge: { state: "refused", code: "conflict" } });
    expect(run(h, id)).not.toHaveProperty("merge");
  });

  it("reverts no late merge while the run is at work again, and the earlier change after it", () => {
    const { h, id, said } = late();
    said();
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Rename it." });
    expect(run(h, id)).toMatchObject({ earlier_merge: { state: "merged", commit: MERGED } });
    expect(h.orchestrator.revertPreview(id)).toMatchObject({ allowed: false, reason: expect.stringContaining("wait until it ends") });
    expect(() => ask(h, id)).toThrow("wait until it ends");
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.stop(id);
    h.connect(ALL);
    expect(run(h, id).state).toBe("discarded");
    ask(h, id);
    const { command } = h.take("change_request.revert", false);
    expect(command).toMatchObject({ merge_commit: MERGED, delivered_commit: COMMIT, body: expect.stringContaining("/pull/7\n") });
  });

  it("refuses a second one while one is open, unknown or merged, with its link, and allows one after a failure", () => {
    const { h, id } = automatic();
    ask(h, id);
    expect(() => ask(h, id)).toThrow("asked for already");
    made(h, id, { ok: false, commit_sha: undefined, pr_url: undefined, failed_step: "revert", error: "later changes conflict in a.txt" });
    expect(revertOf(h, id)).toMatchObject({ state: "failed", failed_step: "revert", reason: "later changes conflict in a.txt" });
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(1);
    expect(count(h, "change_request.revert")).toBe(1);

    expect(ask(h, id).revert).toMatchObject({ state: "making", attempt: 2 });
    expect(h.sent.at(-1)).toMatchObject({ command_id: `${id}:revert:2`, command: { branch: BRANCH } });
    made(h, id);
    expect(() => ask(h, id)).toThrow(REVERT_PR);
    answer(h, id, mergeCommand(h), MERGED_ENTRY);
    expect(() => ask(h, id)).toThrow(REVERT_PR);
  });
});

describe("which machine makes a revert", () => {
  const refused = (h: Harness, id: string, words: string): void => {
    expect(h.orchestrator.revertPreview(id)).toMatchObject({ allowed: false, reason: expect.stringContaining(words) });
    expect(() => ask(h, id)).toThrow(words);
    expect(count(h, "change_request.revert")).toBe(0);
  };
  it("not one that is offline", () => {
    const { h, id } = automatic();
    h.orchestrator.runnerClosed(h.conn, "m1");
    refused(h, id, "No bound machine is online: revert by hand on the forge, or try again later");
  });
  it("not an older runner", () => {
    const { h, id } = automatic(ON, ["ticket", "merge", "change_request_check"]);
    refused(h, id, "too old to make a revert");
  });
  it("not one that a person took out of the binding, also when the repo is switched off after that", () => {
    const { h, id } = automatic();
    unbind(h);
    // The binding of before the change is no way back in: only a switch-off that removed a binding counts.
    expect(h.store.lastRepoBinding("solar")).toBeUndefined();
    refused(h, id, "is not bound to the repo solar");
    switchOff(h);
    refused(h, id, "is not bound to the repo solar");
  });
  it("not one whose repo is another project now, by its own report or by the binding", () => {
    const { h, id } = automatic();
    h.orchestrator.putSettings(boundTo(h, "acme/other"));
    refused(h, id, "another forge project than the one of the delivery");

    const moved = automatic();
    moved.h.connect(ALL, { ...REMOTE, project: "acme/other", origin: "git@github.com:acme/other.git" });
    refused(moved.h, moved.id, "does not report github.com/acme/solar");
  });
});

describe("what stops the merge of a revert", () => {
  const notMerged = (h: Harness, id: string, words: string, merges = 1): void => {
    h.orchestrator.checkMerges(later());
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 5));
    expect(count(h, "change_request.merge")).toBe(merges);
    expect(revertOf(h, id)).toMatchObject({ state: "open", held: true, reason: expect.stringContaining(words), pr_url: REVERT_PR });
  };

  it("stop all before the request: the change request is still made, and a person merges it, also after a release", () => {
    const { h, id } = automatic();
    stopAll(h);
    expect(h.orchestrator.revertPreview(id)).toMatchObject({ allowed: true, person_merges: "automatic delivery is stopped" });
    ask(h, id);
    release(h);
    made(h, id);
    notMerged(h, id, "automatic delivery is stopped");
  });

  it.each<[string, (h: Harness) => void, string]>([
    ["stop all", stopAll, "automatic delivery is stopped"],
    ["the repo level off", switchOff, "switched off for the repo"],
    ["the machine out of the binding", unbind, "the machine of the run is not bound to the repo"],
    ["a project level that is not on", intoProject, "not set for a project of the run"],
    ["stop all, released before the next try", (h) => (stopAll(h), release(h)), "automatic delivery is stopped"],
  ])("%s while it waits", (_name, act, words) => {
    const { h, id } = waiting();
    act(h);
    notMerged(h, id, words);
    if (_name !== "the machine out of the binding") expect(h.orchestrator.revertPreview(id).reason).toContain(REVERT_PR);
  });

  it.each<[string, (h: Harness) => void]>([
    ["stop all", stopAll],
    ["the repo level off", switchOff],
    ["a project level that is not on", intoProject],
  ])("%s before the request: the change request is made and not merged", (_name, act) => {
    const { h, id } = automatic();
    act(h);
    expect(h.orchestrator.revertPreview(id)).toMatchObject({ allowed: true, person_merges: expect.any(String) });
    ask(h, id);
    made(h, id);
    notMerged(h, id, "");
  });

  it.each<[string, string[], Partial<RepoRemote>, string]>([
    ["an older runner", ["ticket", "merge", "change_request_check"], {}, "too old"],
    ["another project behind the alias", ALL, { project: "acme/other", origin: "git@github.com:acme/other.git" }, "does not report github.com/acme/solar"],
  ])("the machine came back with %s", (_name, capabilities, remote, words) => {
    const { h, id } = waiting();
    h.connect(capabilities, { ...REMOTE, ...remote });
    notMerged(h, id, words);
    h.connect(ALL);
    notMerged(h, id, words);
  });

  it("a machine that a person disabled gets nothing", () => {
    const { h, id } = waiting();
    h.orchestrator.updateMachine("m1", { enabled: false });
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(1);
    expect(revertOf(h, id).state).toBe("waiting");
  });

  it("a stop that was released while the runner made the revert", () => {
    const { h, id } = automatic();
    ask(h, id);
    stopAll(h);
    release(h);
    made(h, id);
    notMerged(h, id, "after the revert was asked for");
  });

  it.each<[string, Partial<OrchestratorOptions>, string]>([
    ["BRT_AUTO_DELIVERY=off", { loginRequired: true, autoDeliveryOff: true }, "BRT_AUTO_DELIVERY=off"],
    ["shadow mode", { loginRequired: true }, "BRT_AUTO_DELIVERY=on"],
    ["the login off", { autoDeliveryOn: true }, "without login"],
  ])("a restart of the server with %s", DISK, (_name, options, words) => {
    const { h, id } = onDisk();
    ask(h, id);
    made(h, id);
    h.restart(false, options);
    h.connect(ALL);
    notMerged(h, id, words, 0);
    h.restart(false, ON);
    h.connect(ALL);
    notMerged(h, id, words, 0);
  });

  it("a stop with a command under way: no other command, unknown until the answer, and the answer counts", DISK, () => {
    const { h, id } = onDisk();
    ask(h, id);
    made(h, id);
    const command = mergeCommand(h);
    stopAll(h);
    expect(revertOf(h, id)).toMatchObject({ state: "unknown", reason: expect.stringContaining("has no answer") });
    release(h);
    h.restart();
    h.connect(ALL);
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(0);
    answer(h, id, command, MERGED_ENTRY);
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "brt" });
  });

  it.each(["checks_failed", "base_moved", "conflict", "head_moved", "review_required", "forge_refused", "gitlab_not_verified"])("the answer %s: no second command", (code) => {
    const { h, id } = waiting();
    answer(h, id, mergeCommand(h), { state: code === "checks_failed" ? "waiting" : "refused", code });
    expect(revertOf(h, id)).toMatchObject({ state: "open", code, reason: code === "base_moved" ? "the base branch moved after the revert was made" : MERGE_CODES[code] });
    expect(revertOf(h, id)).not.toHaveProperty("held");
    h.orchestrator.checkMerges(later());
    h.connect(ALL);
    expect(count(h, "change_request.merge")).toBe(2);
  });

  it.each([
    ["no_checks", "no check of the forge ran on its commit in 60 minutes"],
    ["checks_pending", "the checks of the forge did not finish in 60 minutes"],
  ])("an hour with the answer %s", (code, words) => {
    const { h, id } = waiting();
    answer(h, id, mergeCommand(h), { code });
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(revertOf(h, id)).toMatchObject({ state: "open", held: true, code, reason: words });
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(2);
  });

  it("a machine that is offline gets nothing, and after an hour a person merges it", () => {
    const { h, id } = waiting();
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.checkMerges(later());
    expect(revertOf(h, id).state).toBe("waiting");
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(revertOf(h, id)).toMatchObject({ state: "open", reason: "no bound machine was online to merge it in 60 minutes" });
    h.connect(ALL);
    expect(count(h, "change_request.merge")).toBe(1);
  });

  it.each<[string, Partial<RevertFinished>]>([
    ["no commit", { commit_sha: undefined }],
    ["no base", { base_sha: undefined }],
    ["another branch", { branch: "chore/GH-12-revert-0000000" }],
  ])("an answer of the runner with %s", (_name, over) => {
    const { h, id } = automatic();
    ask(h, id);
    made(h, id, over);
    notMerged(h, id, "");
  });

  it("a merge target that changed after the command was sent: the command is not repeated", () => {
    const { h, id } = waiting();
    mergeCommand(h);
    const settings = h.orchestrator.settings;
    h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { solar: { ...settings.auto_delivery?.repos.solar, max_files: 3 } } } } as Settings);
    h.connect(ALL);
    expect(count(h, "change_request.merge")).toBe(2);
    expect(revertOf(h, id)).toMatchObject({ state: "unknown", held: true, reason: expect.stringContaining("the target of the merge changed after the command was sent") });
  });

  it("a runner that failed after it opened the change request: it is said to be open, and nothing merges it", () => {
    const { h, id } = automatic();
    ask(h, id);
    made(h, id, { ok: false, failed_step: "record", error: "ENOSPC" });
    expect(revertOf(h, id)).toMatchObject({ state: "open", pr_url: REVERT_PR, reason: "the change request was opened, but the runner could not save its record: ENOSPC" });
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(1);
    expect(() => ask(h, id)).toThrow(REVERT_PR);
  });

  it("a link to another project is not shown", () => {
    const { h, id } = automatic();
    ask(h, id);
    made(h, id, { pr_url: "https://github.com/evil/solar/pull/8" });
    expect(revertOf(h, id)).not.toHaveProperty("pr_url");
  });
});

describe("lost answers, restarts and resent events", () => {
  it("sends the revert command again with its id after a restart, and none when the machine was taken out", DISK, () => {
    const { h, id } = onDisk();
    ask(h, id);
    const command = h.take("change_request.revert", false);
    h.restart();
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.revert")).toBe(0);
    h.connect(ALL);
    expect(h.take("change_request.revert")).toMatchObject({ command_id: command.command_id, command: command.command });
    unbind(h);
    h.connect(ALL);
    expect(count(h, "change_request.revert")).toBe(1);
    expect(revertOf(h, id)).toMatchObject({ state: "failed", reason: expect.stringContaining("is not bound") });
  });

  it("repeats an open merge command with its id at a reconnect, never a second one", DISK, () => {
    const { h, id } = onDisk();
    ask(h, id);
    made(h, id);
    const command = mergeCommand(h);
    h.restart();
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
    expect(count(h, "change_request.merge")).toBe(0);
    h.connect(ALL);
    expect(h.take("change_request.merge")).toMatchObject({ command_id: command.command_id, command });
    expect(h.events(id).filter((e) => e.type === "merge.requested" && e.kind === "revert")).toHaveLength(1);
  });

  it("sends no second command while one has no answer and the machine stays connected", () => {
    const { h, id } = waiting();
    mergeCommand(h);
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
    h.orchestrator.checkMerges(later(MERGE_GAP_MS * 6));
    expect(count(h, "change_request.merge")).toBe(2);
    expect(revertOf(h, id).state).toBe("waiting");
  });

  it("keeps waiting when the runner shuts down, and sends the command again at the reconnect", () => {
    const { h, id } = automatic();
    ask(h, id);
    h.result(h.take("change_request.revert", false), { error: "shutting down", code: SHUTTING_DOWN });
    expect(revertOf(h, id).state).toBe("making");
    h.connect(ALL);
    expect(count(h, "change_request.revert")).toBe(2);
    made(h, id);
    h.orchestrator.checkMerges(later());
    const merge = h.take("change_request.merge", false);
    h.result(merge, { error: "shutting down", code: SHUTTING_DOWN });
    expect(revertOf(h, id).state).toBe("waiting");
    h.connect(ALL);
    expect(h.take("change_request.merge").command_id).toBe(merge.command_id);
  });

  it("a refused command ends the revert: failed for the first one, not known for a merge", () => {
    const { h, id } = automatic();
    ask(h, id);
    h.result(h.take("change_request.revert", false), { error: "bad run id" });
    expect(revertOf(h, id)).toMatchObject({ state: "failed", reason: expect.stringContaining("bad run id") });
    expect(h.store.getRun(id)).toMatchObject({ state: "delivered" });

    const other = waiting();
    other.h.orchestrator.checkMerges(later());
    other.h.result(other.h.take("change_request.merge", false), { error: "at work" });
    expect(revertOf(other.h, other.id)).toMatchObject({ state: "unknown", reason: expect.stringContaining("at work") });
    other.h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
    expect(count(other.h, "change_request.merge")).toBe(2);
  });

  it("counts the first answer to its own command only", () => {
    const { h, id } = automatic();
    ask(h, id);
    h.emit(id, { type: "revert.finished", command_id: "other", ok: true, branch: BRANCH, commit_sha: "9".repeat(40), base_sha: REVERT_BASE, tree: REVERT_TREE });
    expect(revertOf(h, id).state).toBe("making");
    const command = h.take("change_request.revert").command as RevertCommand;
    const envelope = h.envelope(id, { type: "revert.finished", command_id: command.command_id, ok: true, branch: BRANCH, commit_sha: REVERT_COMMIT, base_sha: REVERT_BASE, tree: REVERT_TREE, pr_url: REVERT_PR });
    h.deliver(envelope);
    h.deliver(envelope);
    h.emit(id, { type: "revert.finished", command_id: command.command_id, ok: true, branch: BRANCH, commit_sha: "9".repeat(40), base_sha: REVERT_BASE, tree: REVERT_TREE, pr_url: REVERT_PR });
    const merge = mergeCommand(h);
    expect(merge.repos[0]?.commit_sha).toBe(REVERT_COMMIT);
    answer(h, id, { ...merge, command_id: `${id}:revert-merge:1:9` }, MERGED_ENTRY);
    expect(revertOf(h, id).state).toBe("waiting");
    answer(h, id, merge, { state: "refused", code: "conflict" });
    answer(h, id, merge, MERGED_ENTRY);
    expect(revertOf(h, id).state).toBe("open");
  });

  it("gives up a revert the runner never answered after an hour, and takes a late answer without merging it", () => {
    const { h, id } = automatic();
    ask(h, id);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(revertOf(h, id)).toMatchObject({ state: "failed", reason: expect.stringContaining(`look for the branch ${BRANCH}`) });
    made(h, id);
    expect(revertOf(h, id)).toMatchObject({ state: "open", held: true, pr_url: REVERT_PR });
    h.orchestrator.checkMerges(later());
    expect(count(h, "change_request.merge")).toBe(1);
  });
});

describe("the revert of a run of which the server lost events", () => {
  const lose = (h: Harness, id: string, capabilities = ALL): void => {
    h.spools = [{ run_id: id, first_seq: h.skip(id, 4) }];
    h.connect(capabilities);
    h.spools = undefined;
    expect(h.orchestrator.evidence(id).lost_events).toBe(4);
  };
  const LOST = { held: true, reason: expect.stringContaining("the server lost events of the run") };
  const merges = (h: Harness) => h.sent.flatMap((f) => (f.type === "command" && f.command.type === "change_request.merge" && f.command.kind === "revert" ? [f.command] : []));

  const SEEN = { state: "refused", code: "command_seen" } as const;

  it("is not merged any more: the runner is asked once what it merged since, and a person reads why", () => {
    for (const [said, state] of [[SEEN, "open"], [MERGED_ENTRY, "merged"]] as const) {
      const { h, id } = waiting();
      answer(h, id, mergeCommand(h), { state: "waiting", code: "checks_pending" });
      lose(h, id);
      expect(merges(h)).toHaveLength(2);
      const question = merges(h)[1] as MergeCommand;
      expect(question).toMatchObject({ command_id: `${id}:revert-merge:1:2`, result_only: true });
      answer(h, id, question, said);
      h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
      expect(merges(h)).toHaveLength(2);
      expect(revertOf(h, id)).toMatchObject({ state, ...(state === "merged" ? { merged_by: "brt", merged_commit: REVERT_MERGED } : LOST) });
      if (state === "open") expect(revertText(revertOf(h, id)).text).toMatch(/is not merged automatically because the server lost events of the run.*Merge it on the forge\.$/);
    }
  });

  it("a question without an answer is not called a merge command", () => {
    const { h, id } = waiting();
    lose(h, id);
    expect(merges(h)).toMatchObject([{ result_only: true }]);
    stopAll(h);
    h.orchestrator.checkMerges(later());
    expect(revertOf(h, id)).toMatchObject({ state: "unknown", held: true, reason: expect.stringContaining("The runner was asked whether it merged the revert") });
    expect(revertOf(h, id).reason).not.toContain("merge command was sent");
  });

  it("an older runner gets no new merge command", () => {
    const { h, id } = waiting();
    lose(h, id, ALL.filter((capability) => capability !== RESULT_ONLY));
    h.orchestrator.checkMerges(later());
    expect(merges(h)).toEqual([]);
    expect(revertOf(h, id)).toMatchObject({ state: "open", ...LOST });
  });

  it("an open merge command goes out again for its result only: merged is recorded, and after a wait no other one follows", () => {
    for (const [said, state] of [[MERGED_ENTRY, "merged"], [{ state: "waiting", code: "checks_pending" }, "open"]] as const) {
      const { h, id } = waiting();
      const command = mergeCommand(h);
      expect(command).not.toHaveProperty("result_only");
      lose(h, id);
      expect(merges(h)).toEqual([command, { ...command, result_only: true }]);
      expect(revertOf(h, id).state).toBe("waiting");
      answer(h, id, command, said);
      h.orchestrator.checkMerges(later(MERGE_GAP_MS * 3));
      expect(merges(h)).toHaveLength(2);
      expect(revertOf(h, id)).toMatchObject({ state, ...(state === "merged" ? { merged_by: "brt", merged_commit: REVERT_MERGED } : LOST) });
    }
  });

  it("a runner that cannot answer with its result only gets no command, and a merge that it did is still recorded", () => {
    const { h, id } = waiting();
    const command = mergeCommand(h);
    lose(h, id, ALL.filter((capability) => capability !== RESULT_ONLY));
    expect(merges(h)).toEqual([command]);
    expect(revertOf(h, id)).toMatchObject({ state: "unknown", ...LOST });
    expect(revertOf(h, id).reason).toContain("A merge command was sent before and has no answer");
    answer(h, id, command, MERGED_ENTRY);
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "brt", merged_commit: REVERT_MERGED });
  });

  it("is made when a person asks after the loss, or asked before it, and a person merges it", () => {
    for (const before of [true, false]) {
      const { h, id } = automatic();
      if (before) ask(h, id);
      const first = before ? h.take("change_request.revert") : undefined;
      lose(h, id);
      if (!before) ask(h, id);
      if (first !== undefined) expect(h.sent.filter((f) => f.type === "command" && f.command.type === "change_request.revert")).toEqual([first, first]);
      made(h, id);
      expect(merges(h)).toMatchObject([{ result_only: true }]);
      answer(h, id, merges(h)[0] as MergeCommand, SEEN);
      h.orchestrator.checkMerges(later());
      expect(merges(h)).toHaveLength(1);
      expect(revertOf(h, id)).toMatchObject({ state: "open", pr_url: REVERT_PR, ...LOST });
    }
  });
});

describe("the state of the revert change request on the forge", () => {
  const report = (h: Harness, id: string, over: object = {}): void => {
    const frame = RunnerFrame.parse({ type: "pr.status", run_id: id, repo: "acme/solar", branch: BRANCH, state: "open", checks: "passing", url: REVERT_PR, ...over });
    h.orchestrator.runnerPrStatus("m1", frame as Extract<RunnerFrame, { type: "pr.status" }>);
  };

  it("is asked by its own branch, kept apart from the delivery, and never asked of an older runner", () => {
    const { h, id } = waiting();
    h.sent = [];
    h.orchestrator.pollPrs(later());
    expect(h.sent.filter((f) => f.type === "command" && f.command.type === "pr.status" && f.command.branch === BRANCH)).toHaveLength(1);
    report(h, id, { checks: "pending" });
    expect(revertOf(h, id)).toMatchObject({ state: "waiting", pr_state: "open", pr_checks: "pending" });
    expect(run(h, id)).not.toHaveProperty("pr_state");
    h.connect(["ticket", "merge", "change_request_check"]);
    h.sent = [];
    h.orchestrator.pollPrs(later(600_000));
    expect(h.sent.filter((f) => f.type === "command" && f.command.type === "pr.status" && f.command.branch === BRANCH)).toEqual([]);
  });

  it("a merge by a person is never shown as one of brt", () => {
    const { h, id } = waiting();
    stopAll(h);
    report(h, id, { state: "merged" });
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "forge" });

    const under = waiting();
    const command = mergeCommand(under.h);
    report(under.h, under.id, { state: "merged" });
    expect(revertOf(under.h, under.id)).toMatchObject({ state: "merged", merged_by: "not_known" });
    answer(under.h, under.id, command, MERGED_ENTRY);
    expect(revertOf(under.h, under.id)).toMatchObject({ state: "merged", merged_by: "brt" });

    const closed = waiting();
    report(closed.h, closed.id, { state: "closed" });
    closed.h.orchestrator.checkMerges(later());
    expect(count(closed.h, "change_request.merge")).toBe(1);
    expect(revertOf(closed.h, closed.id)).toMatchObject({ state: "open", held: true, pr_state: "closed" });

    const first = waiting();
    report(first.h, first.id, { state: "merged" });
    first.h.orchestrator.checkMerges(later());
    expect(count(first.h, "change_request.merge")).toBe(1);
  });
});

describe("a merge command that finds the change request not open", () => {
  const notOpen = async (change_request?: string, more: object = {}) => {
    const sent: RunNotification[] = [];
    const at = waiting({ ...ON, notify: async (_url, n) => void sent.push(n) });
    at.h.orchestrator.putSettings({ ...at.h.orchestrator.settings, webhook_url: "https://hooks.example.org/x" });
    answer(at.h, at.id, mergeCommand(at.h), { state: "refused", code: "not_open", ...(change_request === undefined ? {} : { change_request }), ...more });
    const told = async (): Promise<string[]> => (await new Promise((resolve) => setTimeout(resolve, 10)), sent.map((n) => n.reason ?? ""));
    const poll = (state: string): void => {
      const frame = RunnerFrame.parse({ type: "pr.status", run_id: at.id, repo: "acme/solar", branch: BRANCH, state, checks: "passing", url: REVERT_PR });
      at.h.orchestrator.runnerPrStatus("m1", frame as Extract<RunnerFrame, { type: "pr.status" }>);
    };
    return { ...at, told, poll };
  };

  it("a person merged it: said as that, never as not merged", async () => {
    const { h, id, told, poll } = await notOpen("merged");
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "forge", pr_state: "merged", pr_checked_at: expect.any(String) });
    expect(revertOf(h, id)).not.toHaveProperty("reason");
    // An answer of the forge that was read before the merge.
    poll("open");
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "forge" });
    expect(await told()).toEqual([]);
  });

  it("merged after a merge call of brt that did not clearly succeed: not known by whom", async () => {
    const { h, id, poll } = await notOpen("merged", { earlier_call: true });
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "not_known", pr_state: "merged" });
    poll("merged");
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "not_known" });
  });

  it("it was closed without a merge", async () => {
    const { h, id, told } = await notOpen("closed");
    expect(revertOf(h, id)).toMatchObject({ state: "open", pr_state: "closed" });
    expect(await told()).toEqual([expect.stringContaining("was closed on the forge without a merge")]);
  });

  it.each([undefined, "locked"])("not known (%s): said as that, and corrected when the forge says it", async (word) => {
    const { h, id, told, poll } = await notOpen(word);
    expect(revertOf(h, id)).toMatchObject({ state: "unknown", code: "not_open" });
    expect(await told()).toEqual([expect.stringContaining("It is not known whether the revert pull request is merged")]);
    poll("closed");
    expect(revertOf(h, id)).toMatchObject({ pr_state: "closed" });
    poll("merged");
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "forge" });
    expect((await told())[1]).toContain("It was merged on the forge, not by BRT.");
  });

  it("merged stays merged: a merge that pr.status saw first is not taken back by a later word", async () => {
    for (const change_request of ["closed", undefined]) {
      const { h, id } = waiting();
      const command = mergeCommand(h);
      const status = (state: string) => h.orchestrator.runnerPrStatus("m1", RunnerFrame.parse({ type: "pr.status", run_id: id, repo: "acme/solar", branch: BRANCH, state, url: REVERT_PR }) as Extract<RunnerFrame, { type: "pr.status" }>);
      status("merged");
      answer(h, id, command, { state: "refused", code: "not_open", ...(change_request === undefined ? {} : { change_request }) });
      expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "forge", pr_state: "merged" });
      status("open");
      status("closed");
      expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "forge", pr_state: "merged" });
    }
  });

  it.each([-600_000, 0, 600_000])("counts the order in which the server got the words of the forge, with a runner clock %i ms off", async (offMs) => {
    const status = (h: Harness, id: string, state: string) => h.orchestrator.runnerPrStatus("m1", RunnerFrame.parse({ type: "pr.status", run_id: id, repo: "acme/solar", branch: BRANCH, state, url: REVERT_PR }) as Extract<RunnerFrame, { type: "pr.status" }>);
    const { h, id } = waiting();
    h.runnerClockMs = offMs;
    const command = mergeCommand(h);
    status(h, id, "open");
    answer(h, id, command, { state: "refused", code: "not_open", change_request: "closed" });
    expect(revertOf(h, id)).toMatchObject({ state: "open", pr_state: "closed" });
    expect(Math.abs(Date.parse(revertOf(h, id).pr_checked_at as string) - Date.now())).toBeLessThan(60_000);

    const other = waiting();
    other.h.runnerClockMs = offMs;
    answer(other.h, other.id, mergeCommand(other.h), { state: "refused", code: "not_open" });
    status(other.h, other.id, "closed");
    expect(revertOf(other.h, other.id)).toMatchObject({ state: "unknown", pr_state: "closed" });
    status(other.h, other.id, "open");
    expect(revertOf(other.h, other.id)).toMatchObject({ pr_state: "open" });
  });

  it("an older word of the forge does not count after a not known answer", async () => {
    const { h, id } = waiting();
    const command = mergeCommand(h);
    const frame = RunnerFrame.parse({ type: "pr.status", run_id: id, repo: "acme/solar", branch: BRANCH, state: "open", checks: "passing", url: REVERT_PR });
    h.orchestrator.runnerPrStatus("m1", frame as Extract<RunnerFrame, { type: "pr.status" }>);
    answer(h, id, command, { state: "refused", code: "not_open" });
    expect(revertOf(h, id).state).toBe("unknown");
    expect(revertOf(h, id)).not.toHaveProperty("pr_state");
  });
});

describe("POST /api/runs/:id/revert", () => {
  const TOKEN = "ui-token-for-revert-tests";
  const RUNNER = "runner-token-for-revert-tests";
  const { h, id } = automatic();
  const stored = run(h, id);
  const events = h.store.eventsAfter(id, 0).map((e) => e.envelope);

  async function start(mode: "on" | "off") {
    const server = await createServer({ auth: mode === "on" ? { mode, uiToken: TOKEN } : { mode }, runnerToken: RUNNER, dbPath: ":memory:" });
    const { store } = server.orchestrator;
    store.insertRun(stored);
    for (const envelope of events) store.appendEvent(envelope);
    return { server, store, path: `/api/runs/${id}/revert` };
  }

  it("takes only the login cookie: no runner token, no UI token, no request without one", async () => {
    const { server, store, path } = await start("on");
    try {
      const cookie = await login(server.url, TOKEN);
      expect((await api(server.url, "POST", path, {})).status).toBe(401);
      for (const token of [RUNNER, TOKEN]) {
        for (const headers of [{ authorization: `Bearer ${token}` }, { authorization: `Bearer ${token}`, cookie: cookie as string }]) {
          const answer = await fetch(`${server.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
          expect(answer.status).toBe(401);
        }
      }
      // The person gets further, to the rule that this server has no binding for the repo.
      const person = await api<{ error: string }>(server.url, "POST", path, { name: "Dana" }, cookie);
      expect(person).toMatchObject({ status: 409, body: { error: expect.stringContaining("not bound") } });
      expect((await api(server.url, "POST", path, { force: true }, cookie)).status).toBe(400);
      expect((await api(server.url, "DELETE", path, {}, cookie)).status).toBe(405);
      expect((await api(server.url, "GET", path, undefined, cookie)).body).toMatchObject({ allowed: false, merge_commit: MERGED, branch: BRANCH });
      expect(store.eventsAfter(id, 0)).toHaveLength(events.length);
    } finally {
      await server.close();
    }
  });

  it("is refused with BRT_AUTH=off", async () => {
    const { server, path } = await start("off");
    try {
      expect(await api(server.url, "POST", path, {})).toMatchObject({ status: 409, body: { error: expect.stringContaining("BRT_AUTH=off") } });
    } finally {
      await server.close();
    }
  });
});

describe("a revert and a delivery of one repo", () => {
  it("merge one after the other", () => {
    const { h, id } = automatic();
    const other = toDecision(h);
    h.take("run.deliver");
    h.emit(other, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
    h.orchestrator.checkMerges(later());
    const delivery = h.take("change_request.merge").command as MergeCommand;
    ask(h, id);
    made(h, id);
    h.orchestrator.checkMerges(later(2 * MERGE_GAP_MS + 2_000));
    expect(count(h, "change_request.merge")).toBe(2);
    expect(revertOf(h, id)).toMatchObject({ state: "waiting", waits_for: other });

    h.emit(other, { type: "merge.finished", command_id: delivery.command_id, kind: "delivery", state: "merged", repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "merged", method: "merge", merge_commit_sha: MERGED, parents: [BASE, COMMIT], tree: TREE }] });
    const command = mergeCommand(h);
    expect(command).toMatchObject({ run_id: id, kind: "revert" });
    expect(revertOf(h, id)).not.toHaveProperty("waits_for");
    answer(h, id, command, MERGED_ENTRY);
    expect(revertOf(h, id)).toMatchObject({ state: "merged", merged_by: "brt" });
  });
});

it("a revert goes before a delivery from the moment a person asks for it", () => {
  const { h, id } = automatic();
  const other = toDecision(h);
  h.take("run.deliver");
  h.emit(other, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
  ask(h, id);
  h.orchestrator.checkMerges(later());
  expect(run(h, other).merge).toMatchObject({ waits_for: id });
  made(h, id);
  h.orchestrator.checkMerges(later());
  const command = mergeCommand(h);
  expect(command).toMatchObject({ run_id: id, kind: "revert" });
  expect(count(h, "change_request.merge")).toBe(2);
});

describe("a revert and the time", () => {
  // A second run whose change request is open, and the clock of the server in the hands of the test.
  function withDelivery(test: (h: Harness, id: string, other: string, at: (minutes: number) => void) => void): void {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      const { h, id } = waiting();
      const other = toDecision(h);
      h.take("run.deliver");
      h.emit(other, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
      test(h, id, other, (minutes) => vi.setSystemTime(start + minutes * 60_000));
    } finally {
      vi.useRealTimers();
    }
  }

  it("that was stopped while its command has no answer holds the repo for two more minutes", () => {
    withDelivery((h, id, other, at) => {
      at(2);
      mergeCommand(h, Date.now());
      at(61);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id)).toMatchObject({ state: "unknown", held: true });
      at(62.9);
      h.orchestrator.checkMerges();
      expect(run(h, other).merge).toMatchObject({ waits_for: id });
      expect(count(h, "change_request.merge")).toBe(2);
      at(63.1);
      h.orchestrator.checkMerges();
      expect(count(h, "change_request.merge")).toBe(3);
    });
  });

  it("has 60 minutes from its request", () => {
    withDelivery((h, id, other, at) => {
      h.orchestrator.stop(other);
      at(59);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id).state).toBe("waiting");
      at(61);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id)).toMatchObject({ state: "unknown", held: true, reason: expect.stringContaining("60 minutes") });
    });
  });

  it("has 60 minutes from its first merge command when it waited for its turn", () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const at = (minutes: number) => vi.setSystemTime(start + minutes * 60_000);
    try {
      const { h, id } = automatic();
      const other = toDecision(h);
      h.take("run.deliver");
      h.emit(other, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
      at(2);
      const delivery = mergeCommand(h, Date.now());
      ask(h, id);
      made(h, id);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id)).toMatchObject({ waits_for: other });
      at(50);
      h.emit(other, { type: "merge.finished", kind: "delivery", state: "merged", command_id: delivery.command_id as string, repos: [{ repo: "acme/solar", commit_sha: COMMIT, state: "merged", method: "merge", merge_commit_sha: MERGED, parents: [BASE, COMMIT], tree: TREE }] });
      answer(h, id, mergeCommand(h, Date.now()), { state: "waiting", code: "checks_pending" });
      at(105);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id).state).toBe("waiting");
      at(111);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id)).toMatchObject({ state: "unknown", held: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an unclear answer to the merge of a revert", () => {
  it.each([
    ["the runner cannot tell whether it merged", { state: "unknown", code: "merge_unconfirmed" }],
    ["the change request is not open, and the forge does not say more", { state: "refused", code: "not_open" }],
  ] as const)("frees the repo: %s", (_name, said) => {
    const { h, id } = waiting();
    answer(h, id, mergeCommand(h), said);
    expect(revertOf(h, id).state).toBe("unknown");
    expect(revertOf(h, id)).not.toHaveProperty("held");
    const other = toDecision(h);
    h.take("run.deliver");
    h.emit(other, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
    expect(mergeCommand(h)).toMatchObject({ run_id: other, kind: "delivery" });
  });
});

describe("no state of a run or of a revert holds the turn of its repo for ever", () => {
  // "none": the state gives no turn after some time, whatever the stored facts say. "step": it gives one until the check
  // of the merges takes it out of the state. Records of the types, so that a new state has to be put in one of the two.
  const RUNS: Record<Run["state"], "none" | "step"> = { queued: "none", preparing: "none", running: "none", needs_input: "none", needs_attention: "none", to_evaluate: "none", delivering: "none", merging: "step", delivered: "none", failed: "none", discarded: "none", ended: "none" };
  const REVERTS: Record<NonNullable<Run["revert"]>["state"], "none" | "step"> = { making: "step", waiting: "step", failed: "none", merged: "none", open: "none", unknown: "none" };
  const since = Date.parse("2026-01-01T00:00:00.000Z");
  const at = new Date(since).toISOString();
  const DAYS = 10 * 86_400_000;
  const target = { repo: "acme/solar" };
  // A command without answer, a base merge, an unfinished turn that stands still: what could keep a turn.
  const facts = () => ({ merge: { request: { repos: [target] }, answer: undefined, requests: 1, since: at, ended_at: at }, earlier_merges: [], base_merge: { request: target }, turn_since: at, turn_paused_at: at, turn_paused_ms: 0, stop_requested: false }) as unknown as Facts;
  const port = (events: unknown[]) => ({ now_ms: since + DAYS, facts, events: () => events as EventEnvelope[], automatic: () => undefined, online: () => true, heard_ms: () => since + DAYS });
  const requested = { origin: "orchestrator", ts: at, event: { type: "revert.requested", command_id: "r", project: { path: "acme/solar" } } };
  const sent = { origin: "orchestrator", ts: at, event: { type: "merge.requested", kind: "revert", command_id: "m", repos: [target] } };
  const answered = { origin: "runner", ts: at, event: { type: "merge.finished", kind: "revert", command_id: "m", repos: [] } };
  const held = { origin: "orchestrator", ts: at, event: { type: "revert.held", command_id: "r", reason: "stopped" } };

  it.each(RunState.options.filter((state) => RUNS[state] === "none"))("a run that is %s", (state) => {
    const stored = { id: "a", state, machine_id: "m1", automatic_delivery: true, base_merge: { count: 0, now: "checking" }, merge: { state: "unknown" } } as Run;
    expect(mergeTurns([stored], port([]))).toEqual([]);
  });

  it.each(REVERT_STATES.filter((state) => REVERTS[state] === "none"))("a revert that is %s", (state) => {
    const stored = { id: "a", state: "delivered", machine_id: "m1", revert: { state } } as Run;
    const open = state === "unknown" ? [[requested, sent, held], [requested, sent, answered], [requested]] : [[requested, sent]];
    for (const events of open) expect(mergeTurns([stored], port(events))).toEqual([]);
  });

  // The states that a time limit of the server ends: the limit runs, and then another run gets the turn.
  const STEPS: Record<string, (h: Harness, id: string) => void> = {
    merging: (h) => {
      const run = toDecision(h);
      h.take("run.deliver");
      h.emit(run, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
      mergeCommand(h, Date.now() + MERGE_GAP_MS + 1_000);
    },
    making: (h, id) => void ask(h, id),
    waiting: (h, id) => {
      ask(h, id);
      made(h, id);
      mergeCommand(h, Date.now() + MERGE_GAP_MS + 1_000);
    },
  };

  it("has a way to show each state that a time limit ends", () => {
    const step = [...RunState.options.filter((state) => RUNS[state] === "step"), ...REVERT_STATES.filter((state) => REVERTS[state] === "step")];
    expect(Object.keys(STEPS).sort()).toEqual(step.sort());
  });

  it.each(Object.keys(STEPS))("%s is ended by the check of the merges", (state) => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      const { h, id } = automatic();
      STEPS[state]?.(h, id);
      const next = toDecision(h);
      h.take("run.deliver");
      h.emit(next, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/10" });
      h.orchestrator.checkMerges();
      expect(run(h, next).merge).toHaveProperty("waits_for");
      const sent = count(h, "change_request.merge");
      vi.setSystemTime(start + DAYS);
      h.orchestrator.checkMerges();
      vi.setSystemTime(start + DAYS + STOPPED_OPEN_MS + 1_000);
      h.orchestrator.checkMerges();
      h.orchestrator.checkMerges();
      expect(count(h, "change_request.merge")).toBe(sent + 1);
      expect(run(h, next).merge).not.toHaveProperty("waits_for");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a revert that waited for its turn and never sent a command", () => {
  it("has 60 minutes from the moment its machine was not heard, also long after its request", () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const clock = (minutes: number) => vi.setSystemTime(start + minutes * 60_000);
    try {
      const { h, id } = automatic();
      const other = toDecision(h);
      h.take("run.deliver");
      h.emit(other, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/9" });
      clock(2);
      mergeCommand(h, Date.now());
      clock(3);
      ask(h, id);
      made(h, id);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id)).toMatchObject({ waits_for: other });
      // The delivery ends at its limit, and its command holds the repo two more minutes.
      clock(63.5);
      h.orchestrator.checkMerges();
      h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [id, other] });
      h.orchestrator.runnerClosed(h.conn, "m1");
      h.orchestrator.checkMerges();
      expect(revertOf(h, id).state).toBe("waiting");
      clock(124);
      h.orchestrator.checkMerges();
      expect(revertOf(h, id)).toMatchObject({ state: "open", held: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
