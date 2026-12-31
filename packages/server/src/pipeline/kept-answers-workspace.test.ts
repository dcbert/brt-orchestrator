import { expect, it } from "vitest";
import { askedDecisionIndexes, evidenceWarnings } from "@brt/protocol";
import { run, shop, wsDecision, wsNextRound, type DeliverCommand } from "../testing/test-support-workspace.ts";

const TEST = "No test was added.";
const NAME = "Kept the old name.";

it.each([
  ["stood twice from the start", [TEST, TEST, NAME], [TEST, TEST, NAME]],
  ["stands twice now", [TEST, NAME], [TEST, TEST, NAME]],
])("a workspace run asks again about a text that %s, and names it in every change request", (_, first, second) => {
  const h = shop();
  h.openDecisions = first;
  const id = wsDecision(h);
  h.orchestrator.answerDecisions(id, { report: 1, answers: [{ entry: 0, decision: TEST, answer: "accept" }, { entry: first.length - 1, decision: NAME, answer: "accept" }] });
  h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Write the name in capitals." });
  h.openDecisions = second;
  wsNextRound(h, id, 2);
  const pack = h.orchestrator.evidence(id);
  expect(askedDecisionIndexes(pack)).toEqual([0, 1]);
  expect(pack.decisions?.find((d) => d.report === 2 && d.entry === 2)?.kept).toMatchObject({ report: 1 });
  // The kept one too: it still stops an automatic delivery.
  expect(evidenceWarnings(pack, run(h, id)).filter((w) => w.kind === "open_decision")).toHaveLength(3);
  h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: (pack.repos ?? []).flatMap((r) => (r.tree ? [{ repo: r.repo, tree: r.tree }] : [])) });
  const { repos } = h.take("workspace.deliver").command as DeliverCommand;
  expect(repos.length).toBeGreaterThan(1);
  for (const { pr_body } of repos) {
    const open = (pr_body.split("## Open decisions")[1] ?? "").split("\n## ")[0] ?? "";
    expect(open.split(TEST)).toHaveLength(3);
    expect(open).not.toContain(NAME);
  }
});
