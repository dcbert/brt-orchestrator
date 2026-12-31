import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { Event, Run } from "@brt/protocol";
import { pushRefusal } from "./branch-push.ts";
import { emptyFacts } from "./facts.ts";
import { Harness, dirs, toEvaluate } from "../testing/test-support-delivery.ts";

const CAPABLE = ["ticket", "merge", "change_request_check", "push_branch"];
const harness = (capabilities = CAPABLE, path?: string): Harness => new Harness(path, { loginRequired: true }, capabilities);
const ASKED = { round: 1, tree: "tree1" };
const push = (h: Harness, id: string, request: { round: number; tree: string } = ASKED) => h.orchestrator.pushBranch(id, request);
const view = (h: Harness, id: string) => h.orchestrator.evidence(id).branch_push;
const pushed = (h: Harness, command_id: string, ok = true): Event => ({
  type: "branch.pushed",
  command_id,
  ok,
  repos: [{ tree: "tree1", ok, ...(ok ? { commit_sha: "abc123" } : { error: "rejected" }) }],
});

describe("the push of the run branch before the approval", () => {
  it("sends one command for the tree the person saw and leaves the run waiting", () => {
    const h = harness();
    const id = toEvaluate(h);
    push(h, id);
    expect(() => push(h, id)).toThrow(/being pushed/);
    const { command, command_id } = h.take("run.push_branch");
    expect(command).toMatchObject({ run_id: id, commit_title: "feat(GH-12): add the dry-run flag", trees: [{ tree: "tree1" }] });
    expect(h.commandTypes().filter((type) => type === "run.push_branch")).toHaveLength(1);
    expect(view(h, id)).toMatchObject({ pushing: true, pushed: [] });
    h.emit(id, pushed(h, command_id));
    expect(view(h, id)).toEqual({ command_id, pushed: [expect.objectContaining({ tree: "tree1", commit_sha: "abc123" })] });
    expect(h.store.getRun(id)?.state).toBe("to_evaluate");
    expect(h.commandTypes()).not.toContain("run.deliver");
  });

  it("refuses a stale round or tree, a run that does not wait and a runner that cannot push", () => {
    const h = harness();
    const id = toEvaluate(h);
    expect(() => push(h, id, { round: 2, tree: "tree1" })).toThrow(/newer change/);
    expect(() => push(h, id, { round: 1, tree: "other" })).toThrow(/newer change/);
    h.orchestrator.evaluate(id, { decision: "discard", override: false });
    h.take("run.stop");
    expect(() => push(h, id)).toThrow(/run is discarded/);

    const old = harness(["ticket", "merge"]);
    const waiting = toEvaluate(old);
    expect(() => push(old, waiting)).toThrow(/update the runner/);
    expect(old.events(waiting).map((e) => e.type)).not.toContain("branch.push_requested");
  });

  it("is never offered where a change request could change, or where nothing is delivered", () => {
    const h = harness();
    const run = h.store.getRun(toEvaluate(h)) as Run;
    expect(pushRefusal(run, emptyFacts())).toBeUndefined();
    expect(pushRefusal({ ...run, follow_up_of: "earlier" }, emptyFacts())).toContain("change request of an earlier run");
    expect(pushRefusal({ ...run, mode: "verify" }, emptyFacts())).toContain("verify-only");
    const opened = emptyFacts();
    opened.change_requests.set("api", "https://github.com/acme/api/pull/1");
    expect(pushRefusal(run, opened)).toContain("has a change request already");
  });

  it("refuses a run that started from the local copy, and an empty change, and the page says why", () => {
    const h = harness();
    const run = h.store.getRun(toEvaluate(h)) as Run;
    const facts = emptyFacts();
    facts.workspace = { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "origin/main", base_sha: "b", fetched: false };
    expect(pushRefusal(run, facts)).toContain("local copy of the default branch");
    facts.workspace = { ...facts.workspace, fetched: true, repos: [{ repo: "api", project: "o/api", path: "/w/api", base_ref: "origin/main", base_sha: "b", fetched: false }] };
    expect(pushRefusal(run, facts)).toContain("local copy of the default branch");

    const empty = emptyFacts();
    empty.capture = { type: "diff.captured", round: 1, base_sha: "b", files: [], patch: "", truncated: false, tree: "t" };
    expect(pushRefusal(run, empty)).toContain("The change is empty");
  });

  it("says that the result is not known when the run ended before it came", () => {
    const h = harness();
    const id = toEvaluate(h);
    push(h, id);
    h.take("run.push_branch", false);
    h.orchestrator.evaluate(id, { decision: "discard", override: false });
    h.take("run.stop");
    expect(view(h, id)).toMatchObject({ unknown: true, pushed: [] });
    expect(view(h, id)?.pushing).toBeUndefined();
  });

  it("after the delivery shows what the delivery pushed, not an older push", () => {
    const h = harness();
    const id = toEvaluate(h);
    push(h, id);
    h.emit(id, pushed(h, h.take("run.push_branch").command_id, false));
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree1" });
    const { command_id } = h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "def456", pr_url: "https://github.com/acme/solar/pull/1", command_id });
    const shown = view(h, id);
    expect(shown?.pushed).toEqual([expect.objectContaining({ tree: "tree1", commit_sha: "def456" })]);
    expect([shown?.old, shown?.error, shown?.unknown]).toEqual([undefined, undefined, undefined]);
  });

  it("counts on from the number the runner has seen, as after a restore from a backup", () => {
    const h = harness();
    const id = toEvaluate(h);
    push(h, id);
    const { command_id } = h.take("run.push_branch");
    h.emit(id, { type: "branch.pushed", command_id, ok: false, repos: [], error: "seen", last_attempt: 7 });
    push(h, id);
    expect(h.take("run.push_branch").command_id).toBe(`${id}:push:8`);
  });

  it("records the refusal of the runner as the result", () => {
    const h = harness();
    const id = toEvaluate(h);
    push(h, id);
    h.result(h.take("run.push_branch", false), { error: "no such run" });
    expect(view(h, id)).toMatchObject({ pushed: [], error: expect.stringContaining("no such run") });
    push(h, id);
    expect(h.take("run.push_branch").command_id).toBe(`${id}:push:2`);
  });

  it("sends a push that waits again after a restart, with the same id, and takes its result once", () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-push-"));
    dirs.push(dir);
    const h = harness(CAPABLE, join(dir, "server.sqlite"));
    const id = toEvaluate(h);
    push(h, id);
    const first = h.take("run.push_branch", false);
    h.restart();
    h.connect(CAPABLE);
    const again = h.take("run.push_branch");
    expect(again.command_id).toBe(first.command_id);
    h.emit(id, pushed(h, again.command_id));
    expect(view(h, id)?.pushed).toHaveLength(1);
    h.restart();
    h.connect(CAPABLE);
    expect(h.commandTypes()).not.toContain("run.push_branch");
  });

  it("an older runner at the reconnect fails the push that waits", () => {
    const h = harness();
    const id = toEvaluate(h);
    push(h, id);
    h.take("run.push_branch", false);
    h.connect(["ticket", "merge"]);
    expect(view(h, id)?.error).toBeDefined();
    expect(view(h, id)?.pushing).toBeUndefined();
  });
});
