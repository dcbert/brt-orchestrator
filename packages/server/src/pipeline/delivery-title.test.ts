import { describe, expect, it } from "vitest";
import type { Command, Run } from "@brt/protocol";
import { revertPlan } from "../delivery/revert.ts";
import { buildEvidence, underSubject } from "../runs/evidence.ts";
import { deriveFacts } from "../runs/facts.ts";
import { commitTitle } from "../runs/titles.ts";
import { Harness, IMPL, fence, gatesRound, toEvaluate, turn } from "../testing/test-support-delivery.ts";
import { SHOP, reviewed, shop, treeOf, wsDecision, wsGates, type DeliverCommand } from "../testing/test-support-workspace.ts";

const FULL = "allow uploads of files larger than ten megabytes for administrators but not for guests";
const TITLE = "feat(GH-12): allow uploads of files larger than ten megabytes for administrators but…";
type Deliver = Extract<Command, { type: "run.deliver" }>;

// The second report gives the subject.
function arrived(subject: string): { h: Harness; id: string } {
  const h = new Harness(":memory:", { loginRequired: true }, ["ticket", "merge", "change_request_check", "push_branch"]);
  const id = toEvaluate(h);
  h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "More." });
  h.take("session.send");
  turn(h, id, IMPL, fence({ summary: "Done.", commit_subject: subject, open_decisions: [] }));
  gatesRound(h, id, 2);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev2");
  turn(h, id, "s-rev2", fence({ summary: "ok", findings: [] }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, "s-rev2");
  return { h, id };
}

const approve = (h: Harness, id: string) => void h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: h.orchestrator.evidence(id).tree });

describe("a subject that is cut", () => {
  it("is whole as the first line of the commit body and of the change request, also in a push before the approval", () => {
    const { h, id } = arrived(FULL);
    h.orchestrator.pushBranch(id, { round: 2, tree: h.orchestrator.evidence(id).tree as string });
    const push = h.take("run.push_branch");
    expect(push.command).toMatchObject({ commit_title: TITLE, commit_body: FULL });
    h.emit(id, { type: "branch.pushed", command_id: push.command_id, ok: true, repos: [{ tree: h.orchestrator.evidence(id).tree as string, ok: true, commit_sha: "abc123" }] });
    approve(h, id);
    const command = h.take("run.deliver").command as Deliver;
    expect(command).toMatchObject({ commit_title: TITLE, commit_body: FULL, pr_title: TITLE });
    expect(command.pr_body.split("\n").slice(0, 3)).toEqual([FULL, "", "Closes #12"]);
  });

  it("adds nothing when the title holds the whole subject", () => {
    const { h, id } = arrived("add a flag");
    approve(h, id);
    const command = h.take("run.deliver").command as Deliver;
    expect(command.commit_body).toBeUndefined();
    expect(command.pr_body.split("\n")[0]).toBe("Closes #12");
  });

  it("stands in every repo of a workspace run", () => {
    const h = shop();
    const id = wsDecision(h);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "More." });
    h.take("session.send");
    turn(h, id, IMPL, fence({ summary: "Done.", commit_subject: FULL, open_decisions: [] }));
    wsGates(h, id, 2);
    reviewed(h, id, 2);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo, 2) })) });
    const command = h.take("workspace.deliver").command as DeliverCommand;
    expect(command).toMatchObject({ commit_title: TITLE, commit_body: FULL, pr_title: TITLE });
    expect(command.repos.map((repo) => repo.pr_body.split("\n")[0])).toEqual(SHOP.map(() => FULL));
  });

  it("is no markup in the change request", () => {
    expect(underSubject("show [a](b) and *c* in snake_case", "Closes #12")).toBe("show \\[a\\](b) and \\*c\\* in snake\\_case\n\nCloses #12");
    expect(underSubject("2. of all", "x")).toBe("2\\. of all\n\nx");
  });
});

describe("the title of a delivery", () => {
  // As if a later version of BRT made another title of the same report.
  const later = (h: Harness, id: string, stored = true) =>
    h.store.eventsAfter(id, 0).map(({ envelope }) => {
      const { event } = envelope;
      if (event.type === "report.parsed" && event.report !== undefined) return { ...envelope, event: { ...event, report: { ...event.report, commit_subject: "another subject" } } };
      if (event.type !== "stage.started" || stored) return envelope;
      return { ...envelope, event: { ...event, title: undefined } };
    });

  function delivered() {
    const { h, id } = arrived("add a flag");
    approve(h, id);
    const command_id = h.take("run.deliver").command_id;
    const open = later(h, id);
    h.emit(id, { type: "delivery.finished", ok: true, branch: h.branch, commit_sha: "c".repeat(40), pr_url: "https://github.com/acme/solar/pull/9", command_id });
    return { h, id, open };
  }

  it("is the one that was sent, on the page and in a revert", () => {
    const { h, id, open } = delivered();
    const run = h.store.getRun(id) as Run;
    expect(buildEvidence(run, open).commit_title).toBe("feat(GH-12): add a flag");
    const facts = deriveFacts(later(h, id));
    expect(commitTitle(run, facts)).toBe("feat(GH-12): another subject");
    expect(buildEvidence(run, later(h, id)).commit_title).toBe("feat(GH-12): add a flag");
    const merged = { ...run, delivered_by: "auto", merge: { state: "merged", commit: "d".repeat(40), delivered_commit: "c".repeat(40) } } as unknown as Run;
    expect(revertPlan(merged, facts)).toMatchObject({ title: `chore(GH-12): revert "feat(GH-12): add a flag"` });
  });

  it("is made from the report when an older server stored none", () => {
    const { h, id } = delivered();
    expect(buildEvidence(h.store.getRun(id) as Run, later(h, id, false)).commit_title).toBe("feat(GH-12): another subject");
  });
});
