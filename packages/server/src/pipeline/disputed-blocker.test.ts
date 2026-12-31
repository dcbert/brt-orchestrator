import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evidenceWarnings, type Command, type Event, type RepoTrees, type Run } from "@brt/protocol";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { HASH, Harness, IMPL, fence, gate, dirs, gatesRound, toDecision, turn } from "../testing/test-support-delivery.ts";
import { SHOP, allOn, shop, treeOf, wsDecision, wsDelivered, wsGates } from "../testing/test-support-workspace.ts";

// The agent may have disputed a blocker that went to a fix round, whatever that round changed.

const ON = { loginRequired: true, autoDeliveryOn: true } satisfies Partial<OrchestratorOptions>;
const blocker = { severity: "blocker", title: "The flag is ignored", detail: "it is never read", file: "src/cli.ts", line: 4 };
const OPEN = "Blockers of an earlier review may still be open";
const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const count = (h: Harness, type: string): number => h.commandTypes().filter((t) => t === type).length;
// Each of these runs was sent on by a person, which holds it too; this is what else holds it.
const kinds = (h: Harness, id: string) => h.decisions(id).at(-1)?.checks.flatMap((c) => c.reasons.map((r) => r.kind ?? r.code)).filter((kind) => kind !== "person_stepped_in");
const approvals = (h: Harness, id: string) => h.events(id).filter((e): e is Extract<Event, { type: "evaluation.recorded" }> => e.type === "evaluation.recorded" && e.decision === "approve");

function review(h: Harness, id: string, sid: string, findings: unknown[]): void {
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
  turn(h, id, sid, fence({ summary: "Read.", findings }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, sid);
}

function session(h: Harness, id: string): void {
  h.take("session.send");
  turn(h, id, IMPL, fence({ summary: "Done.", commit_subject: "add the dry-run flag", open_decisions: [] }));
}

// A person asks for more work; its review finds a blocker, the fix round captures `after`, and the next review is clean.
// The request holds the automatic delivery by itself: the case without a blocker below shows that nothing else does.
function blockerRound(h: Harness, id: string, after: (round: number) => void): void {
  h.orchestrator.evaluate(id, { decision: "request_changes", text: "Also the README.", override: false });
  session(h, id);
  after(2);
  review(h, id, "s-found", [blocker]);
  session(h, id);
  after(3);
  review(h, id, "s-clean", []);
}

// The first decision waits for a person, because the repo is switched on only after it.
function oneRepo(treeAfterFix: string, path = ":memory:"): { h: Harness; id: string } {
  const h = new Harness(path, ON);
  const id = toDecision(h);
  h.switchOn();
  h.tree = (round) => (round === 3 ? treeAfterFix : `tree${round}`);
  blockerRound(h, id, (round) => gatesRound(h, id, round));
  return { h, id };
}

describe("a review blocker that went to a fix round", () => {
  it("needs no confirmation for a finding that is not a blocker", () => {
    const h = new Harness(":memory:", ON);
    const id = toDecision(h);
    h.switchOn();
    h.orchestrator.evaluate(id, { decision: "request_changes", text: "Also the README.", override: false });
    session(h, id);
    gatesRound(h, id, 2);
    review(h, id, "s-minor", [{ ...blocker, severity: "minor" }]);
    expect(kinds(h, id)).toEqual([]);
    expect(run(h, id).state).toBe("to_evaluate");
  });

  it("stops automatic delivery and needs the confirmation when the fix round changed something", () => {
    const { h, id } = oneRepo("tree3");
    expect(h.orchestrator.evidence(id).blockers_sent_to_fix).toMatchObject([{ same_tree: false, later_reviews: [{ blockers: 0 }] }]);
    expect(h.decisions(id).at(-1)?.mode).toBe("person");
    expect(kinds(h, id)).toEqual(["disputed_blocker"]);
    expect(run(h, id).state).toBe("to_evaluate");
    const approve = { decision: "approve", override: false, tree: "tree3" } as const;
    expect(() => h.orchestrator.evaluate(id, approve)).toThrow(OPEN);
    expect(count(h, "run.deliver")).toBe(0);
    h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1] });
    expect(count(h, "run.deliver")).toBe(1);
  });

  it("holds after a restart, new work and forged events of the runner", { timeout: 30_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-disputed-"));
    dirs.push(dir);
    const { h, id } = oneRepo("tree3", join(dir, "db.sqlite"));
    const refused = (tree: string) => {
      expect(kinds(h, id)).toEqual(["disputed_blocker"]);
      expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree })).toThrow(OPEN);
    };
    const restart = () => {
      h.restart();
      h.connect(["ticket", "merge", "change_request_check"]);
    };
    restart();
    refused("tree3");
    for (const event of [
      { type: "stage.started", stage: "implement" },
      { type: "review.parsed", review: { summary: "", findings: [] }, blockers: [] },
      { type: "evaluation.recorded", decision: "approve", override: false, tree: "tree3", confirmed_disputes: [1] },
    ] as Event[]) h.emit(id, event);
    refused("tree3");
    h.orchestrator.evaluate(id, { decision: "request_changes", text: "Rename it.", override: false });
    session(h, id);
    gatesRound(h, id, 4);
    review(h, id, "s-last", []);
    refused("tree4");
    restart();
    refused("tree4");
    expect(count(h, "run.deliver")).toBe(0);
  });

  it("still counts when the fix session was lost and a new implement session did the work", () => {
    const h = new Harness(":memory:", ON);
    const id = toDecision(h);
    h.switchOn();
    h.orchestrator.evaluate(id, { decision: "request_changes", text: "Also the README.", override: false });
    session(h, id);
    gatesRound(h, id, 2);
    review(h, id, "s-found", [blocker]);
    h.take("session.send");
    h.emit(id, { type: "session.ended", outcome: "error", reason: "crashed" }, IMPL);
    expect(run(h, id).state).toBe("needs_attention");
    h.orchestrator.sendMessage(id, "Go on.");
    h.take("session.start");
    h.emit(id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "implement" }, "s-new");
    turn(h, id, "s-new", fence({ summary: "Done.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    gatesRound(h, id, 3);
    review(h, id, "s-clean", []);
    expect(kinds(h, id)).toEqual(["disputed_blocker"]);
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree3" })).toThrow(OPEN);
  });

  it("asks for a new blocker again, after an earlier one was confirmed", () => {
    const { h, id } = oneRepo("tree3");
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree3", confirmed_disputes: [1] });
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: false, failed_step: "push", error: "rejected" } as Event);
    h.orchestrator.evaluate(id, { decision: "request_changes", text: "Rename it.", override: false });
    session(h, id);
    gatesRound(h, id, 4);
    review(h, id, "s-found-2", [{ ...blocker, title: "The name is taken" }]);
    session(h, id);
    gatesRound(h, id, 5);
    review(h, id, "s-clean-2", []);
    expect(h.decisions(id).at(-1)?.mode).toBe("person");
    const approve = { decision: "approve", override: false, tree: "tree5" } as const;
    for (const confirmed_disputes of [[1], [2]]) expect(() => h.orchestrator.evaluate(id, { ...approve, confirmed_disputes })).toThrow(OPEN);
    h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1, 2] });
    expect(approvals(h, id).at(-1)).toMatchObject({ confirmed_disputes: [1, 2] });
  });

  it("stops automatic delivery when the change stayed the same, and the server refuses an approval that does not confirm it", () => {
    const { h, id } = oneRepo("tree2");
    expect(h.decisions(id).at(-1)?.mode).toBe("person");
    expect(kinds(h, id)).toEqual(["disputed_blocker"]);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(count(h, "run.deliver")).toBe(0);
    expect(evidenceWarnings(h.orchestrator.evidence(id), run(h, id))).toEqual([{ kind: "disputed_blocker", tone: "attention", index: 0, count: 1 }]);

    const approve = { decision: "approve", tree: "tree2" } as const;
    for (const override of [false, true]) expect(() => h.orchestrator.evaluate(id, { ...approve, override })).toThrow(OPEN);
    for (const confirmed_disputes of [[], [2]]) expect(() => h.orchestrator.evaluate(id, { ...approve, override: false, confirmed_disputes })).toThrow(OPEN);
    expect(approvals(h, id)).toEqual([]);
    expect(run(h, id).state).toBe("to_evaluate");

    // Only what was open is recorded.
    h.orchestrator.evaluate(id, { ...approve, override: false, confirmed_disputes: [1, 7] });
    expect(approvals(h, id)).toMatchObject([{ tree: "tree2", confirmed_disputes: [1] }]);
    const deliver = h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>;
    expect(deliver.tree).toBe("tree2");
    expect(deliver.pr_body).toContain("The human confirmed that the blockers of review fix round 1 may still be open.");
  });

  it.each([["tree2", true], ["tree4", false]])("still counts after a fix round for failed gates, and says whether that took the review fix back: %s", (last, same_tree) => {
    const h = new Harness(":memory:", ON);
    const id = toDecision(h);
    h.switchOn();
    h.tree = (round) => (round === 4 ? last : `tree${round}`);
    blockerRound(h, id, (round) => {
      if (round === 2) return gatesRound(h, id, round);
      h.take("gates.run");
      h.emit(id, { type: "diff.captured", round, base_sha: h.base, files: h.files, patch: h.patch, truncated: false, tree: "tree3" });
      h.emit(id, gate(round, { status: "failed", exit_code: 1 }));
      h.emit(id, { type: "gates.finished", round, configured: true, gates_hash: HASH, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true, gate_net: "proxy", gate_cache: "overlay" });
      expect(run(h, id)).toMatchObject({ state: "running", stage: "fix" });
      session(h, id);
      gatesRound(h, id, 4);
    });
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person", tree: last });
    expect(h.orchestrator.evidence(id).blockers_sent_to_fix).toMatchObject([{ same_tree }]);
    expect(kinds(h, id)).toEqual(["disputed_blocker"]);
    const approve = { decision: "approve", override: false, tree: last } as const;
    expect(() => h.orchestrator.evaluate(id, approve)).toThrow(OPEN);
    expect(count(h, "run.deliver")).toBe(0);
    h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1] });
    expect(count(h, "run.deliver")).toBe(1);
  });

  it("asks again when a failed delivery is tried again", () => {
    const { h, id } = oneRepo("tree2");
    const approve = { decision: "approve", override: false, tree: "tree2" } as const;
    h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1] });
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: false, failed_step: "push", error: "rejected" } as Event);
    expect(run(h, id).state).toBe("needs_attention");
    expect(() => h.orchestrator.evaluate(id, approve)).toThrow(OPEN);
    expect(count(h, "run.deliver")).toBe(1);
    h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1] });
    expect(count(h, "run.deliver")).toBe(2);
  });

  it("still counts after a person sent the run back to work and the change is another one", () => {
    const { h, id } = oneRepo("tree2");
    h.orchestrator.evaluate(id, { decision: "request_changes", text: "Rename it.", override: false });
    session(h, id);
    gatesRound(h, id, 4);
    review(h, id, "s-last", []);
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person", tree: "tree4" });
    expect(kinds(h, id)).toEqual(["disputed_blocker"]);
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree4" })).toThrow(OPEN);
  });

  describe("in a workspace run", () => {
    function workspace(trees: Partial<Record<string, string>>): { h: Harness; id: string; trees: RepoTrees } {
      const h = shop();
      const id = wsDecision(h);
      allOn(h);
      blockerRound(h, id, (round) => wsGates(h, id, round, round === 3 ? { trees } : {}));
      return { h, id, trees: SHOP.map((repo) => ({ repo, tree: trees[repo] ?? treeOf(repo, 3) })) };
    }
    const same = Object.fromEntries(SHOP.map((repo) => [repo, treeOf(repo, 2)]));

    it("needs the confirmation also when only one repo changed", () => {
      const { h, id, trees } = workspace({ ...same, web: treeOf("web", 3) });
      expect(h.decisions(id).at(-1)?.mode).toBe("person");
      expect(kinds(h, id)).toEqual(["disputed_blocker"]);
      expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, trees })).toThrow(OPEN);
      expect(count(h, "workspace.deliver")).toBe(0);
    });

    it("still counts when a later fix round takes the change back in only one repo", () => {
      const h = shop();
      const id = wsDecision(h);
      allOn(h);
      const last = { ...Object.fromEntries(SHOP.map((repo) => [repo, treeOf(repo, 4)])), web: treeOf("web", 2) };
      blockerRound(h, id, (round) => {
        if (round < 3) return wsGates(h, id, round);
        const failed = { status: "failed", exit_code: 1, failing_tests: ["x"] };
        wsGates(h, id, 3, { gate: { web: failed } });
        session(h, id);
        wsGates(h, id, 4, { trees: last });
      });
      expect(h.orchestrator.evidence(id).blockers_sent_to_fix).toMatchObject([{ same_tree: false }]);
      expect(kinds(h, id)).toEqual(["disputed_blocker"]);
      const trees = SHOP.map((repo) => ({ repo, tree: last[repo as keyof typeof last] }));
      expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, trees })).toThrow(OPEN);
      expect(count(h, "workspace.deliver")).toBe(0);
    });

    it("stops automatic delivery and needs the confirmation, also for the repos that are left after a failure", () => {
      const { h, id, trees } = workspace(same);
      expect(h.decisions(id).at(-1)?.mode).toBe("person");
      expect(kinds(h, id)).toEqual(["disputed_blocker"]);
      expect(count(h, "workspace.deliver")).toBe(0);
      const approve = { decision: "approve", override: false, trees } as const;
      expect(() => h.orchestrator.evaluate(id, approve)).toThrow(OPEN);
      h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1] });
      expect(approvals(h, id)).toMatchObject([{ trees, confirmed_disputes: [1] }]);
      const { repos } = h.take("workspace.deliver").command as Extract<Command, { type: "workspace.deliver" }>;
      for (const { pr_body } of repos) expect(pr_body).toContain("The human confirmed that the blockers of review fix round 1 may still be open.");
      wsDelivered(h, id, SHOP, { web: { ok: false, failed_step: "push", error: "rejected" } });
      expect(run(h, id).state).toBe("needs_attention");
      expect(() => h.orchestrator.evaluate(id, approve)).toThrow(OPEN);
      expect(count(h, "workspace.deliver")).toBe(1);
    });
  });
});
