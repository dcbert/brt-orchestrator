// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EvidencePack, GateRound, Run } from "@brt/protocol";
import { App } from "./App.tsx";
import { machine, run } from "./testing/fixtures.ts";
import { settleHistory } from "./testing/history.ts";
import { renderWithFeed } from "./testing/render.tsx";
import "./testing/dom-setup.ts";

// A browser that translates the page must not change a text that an agent, a reviewer, a ticket, a repo or a person
// wrote, nor a state, a count or the name of a button.

const ticketRun: Run = run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "ZQticket", repo: "ZQrepo", branch: "ZQbranch", stage: "evaluate", state: "to_evaluate" });

const finding = (n: string, severity: "blocker" | "major") => ({ severity, title: `ZQfinding-${n}`, detail: `ZQdetail-${n}`, file: `ZQfile-${n}.ts`, line: 4 });
const failed: GateRound = {
  round: 1,
  passed: false,
  results: [{ gate_id: "ZQgate", round: 1, required: true, status: "failed", exit_code: 1, duration_ms: 900, output_tail: "ZQoutput", failing_tests: ["ZQtest"] }],
  verdicts: [{ gate_id: "ZQgate", required: true, verdict: "failed", new_failures: ["ZQtest"], fixed: [] }],
};
const pack: EvidencePack = {
  run_id: "r1",
  ticket: { repo: "o/ZQrepo", number: 12, title: "ZQticket", body: "ZQbody" },
  branch: "ZQbranch",
  gates_configured: true,
  gates_passed: false,
  latest: failed,
  rounds: [failed],
  tree: "abc1234def5678",
  changed_during_gates: ["ZQchanged.ts"],
  fix_rounds: 0,
  report: { summary: "ZQsummary", open_decisions: ["ZQdecision"] },
  review: { summary: "ZQreview", findings: [finding("a", "blocker"), finding("b", "major")] },
  report_problems: ["ZQproblem"],
  report_problem_details: [],
  policy_denials: [{ name: "ZQtool", reason: "ZQreason" }],
  commit_title: "fix(GH-12): ZQcommit",
  diff: { files: [{ path: "ZQfile-a.ts", status: "modified", added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: "diff --git a/ZQfile-a.ts b/ZQfile-a.ts\n--- a/ZQfile-a.ts\n+++ b/ZQfile-a.ts\n@@ -1 +1,2 @@\n x\n+ZQline\n", truncated: false },
};

const texts = (root: Element, translated: boolean): string[] => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found: string[] = [];
  while (walker.nextNode()) {
    const { parentElement, nodeValue } = walker.currentNode;
    const kept = parentElement?.closest("[translate]")?.getAttribute("translate") === "no";
    if (nodeValue?.trim() && parentElement?.closest("script, style") === null && kept !== translated) found.push(nodeValue);
  }
  return found;
};

beforeEach(async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 1000));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-"), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (url: string) => (url === "/api/runs/r1/evidence" ? new Response(JSON.stringify(pack), { status: 200 }) : new Response(JSON.stringify({ error: "ZQerror" }), { status: 404 })));
  window.location.hash = "#/runs/r1?tab=evaluate";
  await settleHistory();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("what a browser may translate", () => {
  const show = () => renderWithFeed(<App />, { runs: [ticketRun], machines: [machine({ hostname: "ZQhost" })] });
  const expectKept = (root: Element, words: readonly string[]) => {
    const kept = texts(root, false).join("\n");
    for (const word of words) expect(kept).toContain(word);
    const free = texts(root, true);
    expect(free.filter((text) => text.includes("ZQ"))).toEqual([]);
    // What is left is a whole sentence of BRT.
    expect(free.filter((text) => text.trim().split(/\s+/).length < 7 && !/^Skip to the page$/.test(text))).toEqual([]);
  };

  it("is no text of others, no state and no button on the evaluation", async () => {
    show();
    await screen.findByTestId("verdict-strip");
    expectKept(document.body, ["ZQticket", "ZQsummary", "ZQdecision", "ZQfinding-a", "ZQfinding-b", "ZQgate", "ZQproblem", "ZQcommit"]);
  });

  it("is no text of others and no button in the question before an approval", async () => {
    show();
    await screen.findByTestId("verdict-strip");
    const link = screen.queryByRole("button", { name: "Go to the decision" });
    if (link) fireEvent.click(link);
    fireEvent.click(screen.getByRole("button", { name: /^Approve anyway/ }));
    const dialog = await screen.findByRole("alertdialog");
    expectKept(dialog, ["ZQfinding-a", "ZQdecision", "ZQproblem", "ZQgate", "Cancel"]);
  });

  it.each(["#/board", "#/needs-you", "#/fleet", "#/settings", "#/new", "#/memory", "#/runs/r1?tab=transcript", "#/runs/r1?tab=gates"])("is no text of others on %s", async (hash) => {
    window.location.hash = hash;
    await settleHistory();
    show();
    await screen.findByRole("main");
    expectKept(document.body, []);
  });
});
