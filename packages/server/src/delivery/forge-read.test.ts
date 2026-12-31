import { describe, expect, it } from "vitest";
import type { MergeRepoResult, Run } from "@brt/protocol";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { forgeRead } from "../runs/forge-read.ts";
import { crOf, shop, wsAnswer, wsMergeCommand, wsMerging } from "../testing/test-support-workspace.ts";
import { Harness, toDecision } from "../testing/test-support-delivery.ts";
import { MERGE_GAP_MS, MERGE_WAIT_MS } from "./automatic.ts";
import type { MergeCommand } from "../testing/test-support-workspace.ts";

const AT = "2026-12-28T10:00:00.000Z";
const RED = { total: 3, passed: 2, pending: 0, failed: 1 };
const GREEN = { total: 3, passed: 3, pending: 0, failed: 0 };
const COMMIT = "c".repeat(40);

const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const later = (ms = MERGE_GAP_MS + 1_000): number => Date.now() + ms;

function merging(): { h: Harness; id: string } {
  const h = new Harness(":memory:", { loginRequired: true, autoDeliveryOn: true }, runnerCapabilities({ ticket: true, reads_keys: false, workspace: false, preflight: false }));
  h.base = "b".repeat(40);
  h.tree = (round) => String(round).repeat(40);
  h.switchOn();
  const id = toDecision(h);
  h.take("run.deliver");
  h.emit(id, { type: "delivery.finished", ok: true, branch: h.branch, commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/7" });
  expect(run(h, id).state).toBe("merging");
  return { h, id };
}

function command(h: Harness): MergeCommand {
  h.orchestrator.checkMerges(later());
  return h.take("change_request.merge").command as MergeCommand;
}

function answer(h: Harness, id: string, sent: MergeCommand, over: Partial<MergeRepoResult>): void {
  const target = sent.repos[0] as MergeCommand["repos"][number];
  const entry: MergeRepoResult = { repo: target.repo, commit_sha: target.commit_sha, state: "waiting", ...over };
  h.emit(id, { type: "merge.finished", command_id: sent.command_id as string, kind: "delivery", state: entry.state, repos: [entry] });
}

const RED_WAIT = { code: "checks_failed", checks: RED } as const;
const asked = (h: Harness): number => h.commandTypes().filter((type) => type === "pr.status").length;

describe("what a waiting run shows of its pull request", () => {
  it("has the red check of the merge step while it waits and after it stopped, with no extra question to the forge", () => {
    const { h, id } = merging();
    expect(run(h, id).merge?.forge_read).toBeUndefined();
    answer(h, id, command(h), RED_WAIT);
    expect(run(h, id)).toMatchObject({ state: "merging", merge: { state: "waiting", code: "checks_failed", forge_read: { state: "open", checks: "failing" } } });
    // The fields that the poll fills, and that other rules read, stay empty.
    expect(run(h, id).pr_state).toBeUndefined();
    h.orchestrator.pollPrs(later());
    expect(asked(h)).toBe(0);

    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "stopped", forge_read: { state: "open", checks: "failing" } } });
  });

  it("takes an answer that comes after the run left merging, and does not move the run", () => {
    const { h, id } = merging();
    const sent = command(h);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    const stopped = run(h, id);
    expect(stopped.state).toBe("needs_attention");
    expect(stopped.merge?.forge_read).toBeUndefined();

    answer(h, id, sent, RED_WAIT);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { forge_read: { checks: "failing" } } });
    // Only the first answer to a command counts.
    answer(h, id, sent, { code: "checks_pending", checks: GREEN });
    expect(run(h, id).merge?.forge_read?.checks).toBe("failing");
    h.orchestrator.checkMerges(later(2 * MERGE_WAIT_MS));
    expect(run(h, id).state).toBe("needs_attention");
  });

  it("keeps the last read when a later answer could not read the forge", () => {
    const { h, id } = merging();
    answer(h, id, command(h), RED_WAIT);
    const before = run(h, id).merge?.forge_read;
    answer(h, id, command(h), { state: "refused", code: "unreadable" });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { forge_read: before } });
  });

  it("says nothing of the checks of a stop that came before they were read", () => {
    const { h, id } = merging();
    answer(h, id, command(h), RED_WAIT);
    answer(h, id, command(h), { state: "refused", code: "conflict" });
    expect(run(h, id).merge?.forge_read).toMatchObject({ state: "open" });
    expect(run(h, id).merge?.forge_read?.checks).toBeUndefined();
  });

  it("drops the earlier read when it is not known whether the change is merged", () => {
    const { h, id } = merging();
    answer(h, id, command(h), RED_WAIT);
    answer(h, id, command(h), { state: "unknown", code: "merge_unconfirmed", checks: GREEN });
    expect(run(h, id).state).toBe("needs_attention");
    expect(run(h, id).merge?.forge_read).toBeUndefined();
  });

  it.each([
    ["ahead", 600_000],
    ["behind", -600_000],
    ["years ahead", 100_000_000_000],
  ])("dates the read by the server's clock when the runner's is %s", (_name, skew) => {
    const h = shop();
    const id = wsMerging(h);
    const before = new Date().toISOString();
    const sent = wsMergeCommand(h);
    h.runnerClockMs = skew;
    wsAnswer(h, id, sent, [{ state: "not_tried", code: "other_repo", checks: GREEN }, { state: "waiting", ...RED_WAIT }, { state: "not_tried", code: "other_repo" }]);
    const at = crOf(h, id, "web")?.merge?.forge_read?.checked_at as string;
    expect(at >= before && at <= new Date().toISOString()).toBe(true);
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: id, repo: "acme/web", state: "merged", checks: "passing" });
    const cr = crOf(h, id, "web");
    // The page takes the poll when it is not older than the read.
    expect(cr?.state).toBe("merged");
    expect((cr?.checked_at as string) >= at).toBe(true);
  });

  it("does not show the checks of the delivered commit for another head", () => {
    const { h, id } = merging();
    answer(h, id, command(h), { state: "refused", code: "head_moved", checks: GREEN });
    expect(run(h, id).state).toBe("needs_attention");
    expect(run(h, id).merge?.forge_read).toMatchObject({ state: "open", head_moved: true });
    expect(run(h, id).merge?.forge_read?.checks).toBeUndefined();

    const w = shop();
    const ws = wsMerging(w);
    wsAnswer(w, ws, wsMergeCommand(w), [{ state: "not_tried", code: "other_repo", checks: GREEN }, { code: "head_moved", checks: GREEN }, { state: "not_tried", code: "other_repo" }]);
    expect(crOf(w, ws, "web")?.merge?.forge_read).toMatchObject({ state: "open", head_moved: true });
    expect(crOf(w, ws, "web")?.merge?.forge_read?.checks).toBeUndefined();
    expect(crOf(w, ws, "api")?.merge?.forge_read?.checks).toBe("passing");
  });

  it("shows no earlier read when the stop came with a command that has no answer", () => {
    const { h, id } = merging();
    answer(h, id, command(h), RED_WAIT);
    command(h);
    expect(run(h, id).merge?.forge_read?.checks).toBe("failing");
    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    expect(run(h, id).merge?.forge_read).toBeUndefined();

    const w = shop();
    const ws = wsMerging(w);
    wsAnswer(w, ws, wsMergeCommand(w), ["not_tried", { state: "waiting", ...RED_WAIT }, "not_tried"]);
    wsMergeCommand(w);
    w.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    for (const repo of ["api", "web", "docs"]) {
      expect(crOf(w, ws, repo)?.merge).toMatchObject({ state: "not_known" });
      expect(crOf(w, ws, repo)?.merge?.forge_read).toBeUndefined();
    }
  });

  it.each<[string, Partial<MergeRepoResult>]>([
    ["an answer about another commit", { commit_sha: "d".repeat(40), checks: GREEN }],
    ["a merge without a clear answer", { state: "refused", code: "merge_unconfirmed", checks: GREEN }],
    ["a state the server does not know", { state: "new_word", code: "x", checks: GREEN }],
    ["an entry that says merged in an answer that waits", { state: "merged" }],
  ])("shows no read after %s", (_name, over) => {
    const { h, id } = merging();
    answer(h, id, command(h), RED_WAIT);
    const sent = command(h);
    const target = sent.repos[0] as MergeCommand["repos"][number];
    const entry: MergeRepoResult = { repo: target.repo, commit_sha: target.commit_sha, state: "waiting", ...over };
    h.emit(id, { type: "merge.finished", command_id: sent.command_id as string, kind: "delivery", state: entry.state === "merged" ? "waiting" : entry.state, repos: [entry] });
    expect(run(h, id)).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    expect(run(h, id).merge?.forge_read).toBeUndefined();
  });

  // What the runner sends for docs when a person acts on it after api was merged.
  it.each<[string, Partial<MergeRepoResult>, object]>([
    ["closed it", { code: "not_open", change_request: "closed", checks: GREEN }, { state: "closed" }],
    ["merged it", { code: "not_open", change_request: "merged", checks: GREEN }, { state: "merged" }],
    ["made it a draft", { code: "draft", checks: GREEN }, { state: "open", checks: "passing" }],
    ["changed its base", { code: "base_branch_differs", checks: GREEN }, { state: "open", checks: "passing" }],
    ["pushed to it", { code: "head_moved", checks: GREEN }, { state: "open", head_moved: true }],
  ])("shows each repo after a person %s", (_name, over, docs) => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), [{ state: "merged", merge_commit_sha: "f".repeat(40), checks: GREEN }, { state: "not_tried", code: "other_repo", checks: GREEN }, over]);
    const shown = (repo: string) => {
      const read = crOf(h, id, repo)?.merge?.forge_read;
      return read === undefined ? undefined : { ...read, checked_at: undefined };
    };
    expect(shown("api")).toEqual({ state: "merged", checks: "passing" });
    expect(shown("web")).toEqual({ state: "open", checks: "passing" });
    expect(shown("docs")).toEqual(docs);
  });

  it("has it for each repo of a workspace run, while it waits and after it stopped", () => {
    const h = shop();
    const id = wsMerging(h);
    wsAnswer(h, id, wsMergeCommand(h), [{ state: "not_tried", code: "other_repo", checks: GREEN }, { state: "waiting", ...RED_WAIT }, { state: "not_tried", code: "other_repo" }]);
    const shown = () => ["api", "web", "docs"].map((repo) => crOf(h, id, repo)?.merge?.forge_read?.checks);
    expect(run(h, id).state).toBe("merging");
    expect(shown()).toEqual(["passing", "failing", undefined]);
    expect(run(h, id).merge?.repos?.map((repo) => repo.forge_read?.checks)).toEqual(["passing", "failing", undefined]);

    h.orchestrator.checkMerges(later(MERGE_WAIT_MS));
    expect(run(h, id).state).toBe("needs_attention");
    expect(shown()).toEqual(["passing", "failing", undefined]);
  });
});

describe("the read of one entry of an answer", () => {
  const entry = (over: Partial<MergeRepoResult>): MergeRepoResult => ({ repo: "acme/web", commit_sha: COMMIT, state: "waiting", ...over });

  it.each<[string, Partial<MergeRepoResult>, string | undefined]>([
    ["a failed suite", { checks: { ...GREEN, suites_failed: 1 } }, "failing"],
    ["a check at work", { checks: { total: 2, passed: 1, pending: 1, failed: 0 } }, "pending"],
    ["a suite at work", { checks: { total: 0, passed: 0, pending: 0, failed: 0, suites_pending: 1 } }, "pending"],
    ["no check", { checks: { total: 0, passed: 0, pending: 0, failed: 0 } }, "none"],
    ["passed", { checks: GREEN }, "passing"],
  ])("%s", (_name, over, checks) => {
    expect(forgeRead(entry(over), AT)).toEqual({ state: "open", checks, checked_at: AT });
  });

  it("takes the word of the forge for a change request that is not open", () => {
    expect(forgeRead(entry({ state: "refused", code: "not_open", change_request: "closed" }), AT)).toEqual({ state: "closed", checked_at: AT });
    expect(forgeRead(entry({ state: "refused", code: "not_open" }), AT)).toBeNull();
    expect(forgeRead(entry({ state: "refused", code: "not_open", change_request: "reopened" }), AT)).toBeNull();
  });

  it("says merged for a merged change request, whatever its code says", () => {
    expect(forgeRead(entry({ state: "merged", code: "head_moved", checks: GREEN }), AT)).toEqual({ state: "merged", checks: "passing", checked_at: AT });
  });

  it("reads nothing from a refusal that did not reach the forge", () => {
    for (const code of ["unreadable", "not_delivered", "run_untrusted", "command_seen", "a_new_code"]) {
      expect(forgeRead(entry({ state: "refused", code }), AT)).toBeUndefined();
    }
  });
});
