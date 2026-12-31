import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerFrame, type RunChangeRequest } from "@brt/protocol";
import { CAPABLE, ON, allOn, crOf, later, run, shop, treeOf, wsAnswer, wsDelivered, wsMergeCommand, wsMerging, wsNextRound } from "../testing/test-support-workspace.ts";
import { dirs, type Harness } from "../testing/test-support-delivery.ts";

type Report = Extract<RunnerFrame, { type: "pr.status" }>;

const OLD = { state: "open", checks: "failing" } as const;

function said(h: Harness, id: string, repo: string, over: Partial<Report>): void {
  h.orchestrator.runnerPrStatus("m1", RunnerFrame.parse({ type: "pr.status", run_id: id, repo: `acme/${repo}`, ...over }) as Report);
}

const answer = (h: Harness, id: string, repo: string): Partial<RunChangeRequest> => {
  const { state, checks, checked_at, facts, look } = crOf(h, id, repo) as RunChangeRequest;
  return JSON.parse(JSON.stringify({ state, checks, checked_at, facts, look })) as Partial<RunChangeRequest>;
};

// An automatic merge stopped at web, a person merged api on the forge, the poll read all three, and the person asked
// for a change that leaves docs alone. asked: the repos whose last question has no answer yet.
function sentBack(path = ":memory:", asked: readonly string[] = []): { h: Harness; id: string } {
  const h = shop(ON, CAPABLE, path);
  allOn(h);
  const id = wsMerging(h, {}, false);
  wsAnswer(h, id, wsMergeCommand(h), ["not_tried", { code: "conflict" }, "not_tried"]);
  h.orchestrator.pollPrs(later());
  said(h, id, "api", { state: "merged", checks: "passing" });
  said(h, id, "web", OLD);
  said(h, id, "docs", OLD);
  h.orchestrator.pollPrs(later(600_000));
  if (!asked.includes("web")) said(h, id, "web", OLD);
  if (!asked.includes("docs")) said(h, id, "docs", OLD);
  h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Leave docs alone." });
  wsNextRound(h, id, 2, { changed: ["api", "web"] });
  return { h, id };
}

function approve(h: Harness, id: string): void {
  h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: ["api", "web"].map((repo) => ({ repo, tree: treeOf(repo, 2) })) });
  h.take("workspace.deliver");
}

describe("what a workspace run keeps of the forge after a new delivery", () => {
  it("keeps every answer while the new work goes on, and ends those of the delivered repos with the delivery", () => {
    const { h, id } = sentBack();
    expect(answer(h, id, "web")).toMatchObject({ state: "open", checks: "failing" });
    const docs = answer(h, id, "docs");
    approve(h, id);
    expect(answer(h, id, "web")).toEqual({});
    expect(answer(h, id, "docs")).toEqual(docs);
    expect(answer(h, id, "api")).toMatchObject({ state: "merged", checks: "passing" });

    wsDelivered(h, id, ["api", "web"]);
    expect(run(h, id).state).toBe("delivered");
    expect(answer(h, id, "web")).toEqual({});
    expect(answer(h, id, "docs")).toEqual(docs);
    expect(answer(h, id, "api")).toMatchObject({ state: "merged" });

    h.orchestrator.pollPrs(later(1_200_000));
    said(h, id, "web", { state: "open", checks: "pending" });
    expect(answer(h, id, "web")).toMatchObject({ state: "open", checks: "pending" });
  });

  it("drops the answer to a question that was asked before the new delivery, and takes the next one", () => {
    const { h, id } = sentBack(":memory:", ["web", "docs"]);
    approve(h, id);
    // While the delivery is at work.
    said(h, id, "docs", OLD);
    wsDelivered(h, id, ["api", "web"]);
    said(h, id, "web", OLD);
    expect(answer(h, id, "web")).toEqual({});
    said(h, id, "web", { state: "open", checks: "pending" });
    expect(answer(h, id, "web")).toMatchObject({ checks: "pending" });
  });

  it("shows nothing old after a delivery that failed in one repo", () => {
    const { h, id } = sentBack();
    const docs = answer(h, id, "docs");
    approve(h, id);
    wsDelivered(h, id, ["api", "web"], { web: { ok: false, pr_url: undefined, failed_step: "push", error: "rejected" } });
    expect(run(h, id).state).toBe("needs_attention");
    expect(answer(h, id, "web")).toEqual({});
    expect(answer(h, id, "docs")).toEqual(docs);
  });

  it("holds after a restart of the server during the delivery", { timeout: 30_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-"));
    dirs.push(dir);
    const { h, id } = sentBack(join(dir, "brt.db"));
    approve(h, id);
    h.restart();
    h.connect(CAPABLE);
    expect(answer(h, id, "web")).toEqual({});
    wsDelivered(h, id, ["api", "web"]);
    expect(run(h, id).state).toBe("delivered");
    expect(answer(h, id, "web")).toEqual({});
    expect(answer(h, id, "docs")).toMatchObject({ checks: "failing" });
  });
});
