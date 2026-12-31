// @vitest-environment jsdom
import { DECISION_CHECKS, FULL_PRESET, MAX_INSTRUCTIONS_LENGTH, QUICK_PRESET, type DeliveryDecision, type EvidencePack, type EvidenceRepo, type GateResult, type GateRound, type Machine, type Run, type Settings } from "@brt/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run, stored } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { RoutedRun } from "../../testing/routed-run.tsx";
import { onAnnounce } from "../../announce.ts";
import { NewRunPage } from "../new-run/NewRun.tsx";
import { NextRun } from "../run/NextRun.tsx";
import { FindingsSection, GatesSection } from "./details.tsx";
import { RunView } from "../run/RunView.tsx";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let pack: EvidencePack;
let evidenceGate: Promise<void> | null = null;
let evaluateGate: Promise<void> | null = null;
let answersGate: Promise<void> | null = null;
let reverted: (method: string) => { status: number; body: unknown } = () => ({ status: 200, body: { allowed: false, reason: "not set" } });
let looked: () => { status: number; body: unknown } = () => ({ status: 500, body: { error: "not set" } });
let limitReply: { status: number; body: unknown } | null = null;
let evaluateReply: (call: Call) => { status: number; body: unknown } = () => ({ status: 202, body: ticketRun({ state: "delivering" }) });

const ticketRun = (over: Partial<Run> = {}): Run =>
  run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a csv flag", stage: "evaluate", state: "to_evaluate", fix_rounds: 1, ...over });

const round = (n: number, passed: boolean): GateRound => ({
  round: n,
  passed,
  results: [{ gate_id: "tests", round: n, required: true, status: passed ? "passed" : "failed", exit_code: passed ? 0 : 1, duration_ms: 900, output_tail: "1 failed", failing_tests: passed ? [] : ["t::new"] }],
  verdicts: [{ gate_id: "tests", required: true, verdict: passed ? "passed" : "failed", new_failures: passed ? [] : ["t::new"], fixed: [] }],
});

const basePack = (over: Partial<EvidencePack> = {}): EvidencePack => ({
  run_id: "r1",
  ticket: { repo: "o/solar", number: 12, title: "Add a csv flag", body: "We need CSV." },
  branch: "feature/GH-12",
  gates_configured: true,
  sandbox_rounds: [1, 2, 3, 4, 5].map((n) => ({ round: n, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true })),
  baseline: { round: 0, results: [{ gate_id: "tests", round: 0, required: true, status: "passed", exit_code: 0, duration_ms: 800, output_tail: "" }] },
  latest: round(1, true),
  rounds: [round(1, true)],
  gates_passed: true,
  tree: "abc1234def5678",
  changed_during_gates: [],
  fix_rounds: 1,
  report: { summary: "Added the flag.", open_decisions: ["Used a comma as separator."] },
  review: { summary: "", findings: [{ severity: "major", title: "Flags can be combined", detail: "", file: "src/cli.py", line: 47 }] },
  report_problems: [],
  report_problem_details: [],
  policy_denials: [],
  commit_title: "feat(GH-12): add a csv flag",
  diff: {
    files: [{ path: "src/cli.py", status: "modified", added: 1, removed: 0, binary: false }],
    added: 1,
    removed: 0,
    patch: "diff --git a/src/cli.py b/src/cli.py\n--- a/src/cli.py\n+++ b/src/cli.py\n@@ -1 +1,2 @@\n x\n+csv = True\n",
    truncated: false,
  },
  ...over,
});

// Approve, and confirm when the pack has items to check.
const approve = () => {
  decide();
  fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
  const confirm = screen.queryByRole("button", { name: "Yes, approve and deliver" });
  if (confirm) fireEvent.click(confirm);
};

// The time read by the confirmation steps. By default each read is a second later, as when a person reads before
// confirming; the double-click tests freeze it.
const clock = { now: 0, frozen: false };

let answersReply: () => { status: number; body: unknown };
beforeEach(() => {
  answersReply = () => ({ status: 202, body: ticketRun() });
  clock.now = 0;
  clock.frozen = false;
  vi.spyOn(performance, "now").mockImplementation(() => (clock.frozen ? clock.now : (clock.now += 1000)));
  calls = [];
  pack = basePack();
  evidenceGate = null;
  evaluateGate = null;
  answersGate = null;
  evaluateReply = () => ({ status: 202, body: ticketRun({ state: "delivering" }) });
  limitReply = null;
  // A large window: the form of a change request is in the decision bar.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-"), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (url === "/api/runs/r1/evidence") {
      if (evidenceGate) await evidenceGate;
      return new Response(JSON.stringify(pack), { status: 200 });
    }
    if (url === "/api/runs/r1/revert") {
      const { status, body } = reverted(call.method);
      return new Response(JSON.stringify(body), { status });
    }
    if (url === "/api/runs/r1/looked-at") {
      const { status, body } = looked();
      return new Response(JSON.stringify(body), { status });
    }
    if (url === "/api/runs/r1/evaluate") {
      if (evaluateGate) await evaluateGate;
      const { status, body } = evaluateReply(call);
      return new Response(JSON.stringify(body), { status });
    }
    if (url === "/api/runs/r1/answers") {
      if (answersGate) await answersGate;
      const { status, body } = answersReply();
      return new Response(JSON.stringify(body), { status });
    }
    if (url === "/api/runs/r1/cost-limit" && limitReply) return new Response(JSON.stringify(limitReply.body), { status: limitReply.status });
    if (url === "/api/runs/r1/cost-limit") return new Response(JSON.stringify(ticketRun({ state: "running", limits: { max_cost_usd: (call.body as { max_cost_usd: number }).max_cost_usd } })), { status: 200 });
    if (url === "/api/runs") return new Response(JSON.stringify(ticketRun({ state: "queued", machine_id: null })), { status: 201 });
    return new Response("{}", { status: 202 });
  });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// A check of the verdict, by its label.
const tile = (label: string) => within(screen.getByTestId("verdict-strip")).getByText(label, { selector: "dt" }).closest('[data-slot="check"]') as HTMLElement;
// The visible text that a control names as its description.
const describedText = (el: HTMLElement) => (el.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
const showEveryDiff = () => {
  for (const b of screen.getAllByRole("button", { name: "Show every diff" })) fireEvent.click(b);
};

// The actions are in the last step, so most tests start there.
const decide = () => {
  const link = screen.queryByRole("button", { name: "Go to the decision" });
  if (link) fireEvent.click(link);
};
const see = (stop: string) => {
  const find = () => document.querySelector<HTMLElement>(`[data-stop="${stop}"]`);
  // An item of a step is listed only while its step is unfolded.
  if (!find()) fireEvent.click(within(screen.getByTestId(/^(decision|blocker|point):/.test(stop) ? "step-1" : "step-2")).getAllByRole("button")[0] as HTMLElement);
  fireEvent.click(find() as HTMLElement);
};

const evaluations = () => calls.filter((c) => c.url === "/api/runs/r1/evaluate").map((c) => c.body);

async function open(r: Run = ticketRun(), tab?: "evaluate", machines: Machine[] = [machine()]) {
  const view = renderWithFeed(<RunView runId="r1" tab={tab ?? "transcript"} tabChosen={tab !== undefined} />, { runs: [r], machines });
  await screen.findByTestId("verdict-strip");
  decide();
  return view;
}

describe("EvaluationView", () => {
  it("says at least on the cost tile when a turn was cut before its cost was known", async () => {
    pack = basePack({ usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.42 } });
    const view = await open(undefined, "evaluate");
    expect(tile("Cost").textContent).toContain("$0.42");
    expect(tile("Cost").textContent).not.toContain("at least");
    view.unmount();
    pack = basePack({ usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.42, incomplete: true } });
    await open(undefined, "evaluate");
    expect(tile("Cost").textContent).toContain("at least $0.42");
    expect(tile("Cost").textContent).toContain("the real cost is higher");
  });

  it("opens by default for a run to evaluate and shows the open decisions and the findings", async () => {
    await open();
    expect(screen.getByRole("tab", { name: /^You: .*evaluation/ }).getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByTestId("open-decisions")).getByText("Used a comma as separator.")).toBeTruthy();
    expect(within(screen.getByTestId("review")).getByText("src/cli.py:47")).toBeTruthy();
    expect(screen.getByTestId("commit-title").textContent).toBe("feat(GH-12): add a csv flag");
    expect(screen.queryByTestId("no-gates")).toBeNull();
  });

  const skippedGate = () => {
    const e2e = { gate_id: "e2e", required: true, status: "passed" as const, exit_code: 0, duration_ms: 1, output_tail: "", failing_tests: [], tests_total: 10 };
    const r1 = round(1, true);
    const now = { ...r1, results: [...r1.results, { ...e2e, round: 1, tests_passed: 0 }], verdicts: [...(r1.verdicts ?? []), { gate_id: "e2e", required: true, verdict: "passed" as const, new_failures: [], fixed: [] }] };
    return basePack({ latest: now, rounds: [now], report: { summary: "s", open_decisions: [] }, review: { summary: "", findings: [] }, baseline: { round: 0, results: [...(basePack().baseline?.results ?? []), { ...e2e, round: 0, tests_passed: 10 }] } });
  };

  it("names a changed environment of the gates with the exact file names", async () => {
    pack = basePack({ report: { summary: "s", open_decisions: [] }, review: { summary: "", findings: [] }, environments: [{ folder: ".venv", files: ["lib/__init__.py"] }] });
    await open(ticketRun({ gates_passed: true }), "evaluate");
    expect(document.body.textContent).toContain("The Python environment of the gates changed: .venv");
    fireEvent.click(barButton("Approve and deliver"));
    expect(screen.getByTestId("approve-confirm").textContent).toContain("lib/__init__.py");
    expect(evaluations()).toEqual([]);
  });

  it("shows some fewer passed tests without a question before the approval", async () => {
    const r1 = round(1, true);
    const count = (list: GateResult[], passed: number) => list.map((r) => ({ ...r, tests_total: 10, tests_passed: passed }));
    const now = { ...r1, results: count(r1.results, 8) };
    pack = basePack({ latest: now, rounds: [now], report: { summary: "s", open_decisions: [] }, review: { summary: "", findings: [] }, baseline: { round: 0, results: count(r1.results.map((r) => ({ ...r, round: 0 })), 10) } });
    await open(ticketRun({ gates_passed: true }), "evaluate");
    expect(document.body.textContent).toContain("8 of 10, before 10 of 10");
    expect(screen.getByTestId("checks-line").textContent).toBe("Check passed, fewer tests passed than before");
    fireEvent.click(barButton("Approve and deliver"));
    await waitFor(() => expect(evaluations()).toHaveLength(1));
  });

  it("asks before it approves a change whose required gate skipped every test, and names the gate", async () => {
    pack = skippedGate();
    await open(ticketRun({ gates_passed: true, gates_checked: "part" }), "evaluate");
    fireEvent.click(within(screen.getByTestId("decision-bar")).getByRole("button", { name: /^Approve/ }));
    expect(screen.getByTestId("approve-confirm").textContent).toContain("e2e skipped every test, and 10 passed before the change");
    expect(evaluations()).toEqual([]);
  });

  it("says that only the size is over the limit, and also that nothing was checked", async () => {
    const r1 = round(1, true);
    const size = { gate_id: "brt:diff-size", required: true, verdict: "failed" as const, new_failures: [], fixed: [] };
    const run = ticketRun({ state: "needs_attention", gates_passed: false, only_too_large: true, attention_reason: "large change: 6,000 changed lines" });
    const show = async (verdicts: NonNullable<typeof r1.verdicts>) => {
      const latest = { ...r1, passed: false, verdicts: [...verdicts, size] };
      pack = basePack({ latest, rounds: [latest], gates_passed: false });
      const view = await open(run, "evaluate");
      const bar = screen.getByTestId("decision-bar").textContent ?? "";
      fireEvent.click(screen.getByRole("button", { name: "Approve anyway…" }));
      const dialog = screen.getByTestId("override-confirm").textContent ?? "";
      view.unmount();
      for (const text of [bar, dialog]) expect(text).not.toMatch(/did not pass|failing checks/);
      return { bar, dialog };
    };
    const only = await show(r1.verdicts ?? []);
    expect(only.dialog).toContain("Deliver a change over the size limit?");
    expect(only.dialog).not.toContain("Nothing was checked");
    const optional = await show([...(r1.verdicts ?? []), { gate_id: "lint", required: false, verdict: "failed", new_failures: [], fixed: [] }]);
    expect(optional.bar).toContain("no required gate found a new failure");
    expect(optional.bar + optional.dialog).not.toMatch(/no gate found/);
    const both = await show((r1.verdicts ?? []).map((v) => ({ ...v, verdict: "baseline_broken" as const })));
    expect(both.bar).toContain("Nothing was checked");
    expect(both.dialog).toContain("Nothing was checked");
  });

  it("does not say that a round passed that checked nothing, after new work", async () => {
    const r1 = round(1, true);
    const latest = { ...r1, verdicts: (r1.verdicts ?? []).map((v) => ({ ...v, verdict: "baseline_broken" as const })) };
    pack = basePack({ latest, rounds: [latest], gates_passed: false });
    await open(ticketRun({ state: "needs_attention", gates_passed: false, gates_checked: "none" }), "evaluate");
    expect(document.body.textContent).toContain("Nothing was checked");
    expect(document.body.textContent).not.toMatch(/Check passed|They passed/);
  });

  it("approves when the gates passed", async () => {
    await open();
    approve();
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("offers only discard when no agent worked on the run", async () => {
    pack = basePack({ baseline: undefined, latest: undefined, rounds: [], report: undefined, review: undefined, usage: undefined, tree: undefined, diff: undefined });
    renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun({ state: "needs_attention", attention_reason: "could not fetch origin/main of repo solar" })], machines: [machine()] });
    await screen.findByTestId("verdict-strip");
    decide();
    const button = screen.getByRole("button", { name: "Request changes" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(describedText(button)).toMatch(/No agent worked on this run/);
    expect((screen.getByRole("button", { name: "Discard" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["the machine is offline", [machine({ online: false })], "machine atlas is offline"],
    ["the machine is not in the feed", [], "machine m1 is offline"],
  ] as const)("disables approve and request changes with the reason of the server when %s, and keeps discard", async (_name, machines, reason) => {
    const view = renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun()], machines: [...machines] });
    await screen.findByTestId("verdict-strip");
    decide();
    for (const name of ["Approve and deliver", "Request changes"]) {
      const button = screen.getByRole("button", { name }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(describedText(button)).toBe(reason);
    }
    expect((screen.getByRole("button", { name: "Discard" }) as HTMLButtonElement).disabled).toBe(false);
    view.unmount();
  });

  it.each([
    ["the machine is offline", [machine({ online: false })], "machine atlas is offline"],
    ["the machine is not in the feed", [], "machine m1 is offline"],
  ] as const)("disables approve anyway when %s, and describes approve with both reasons", async (_name, machines, reason) => {
    pack = basePack({ gates_passed: false, latest: round(2, false), rounds: [round(1, false), round(2, false)] });
    renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun({ state: "needs_attention" })], machines: [...machines] });
    await screen.findByTestId("verdict-strip");
    decide();
    const approve = screen.getByRole("button", { name: "Approve and deliver" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(approve.getAttribute("aria-describedby")).toBe("evaluate-offline-reason approve-reason");
    const anyway = screen.getByRole("button", { name: "Approve anyway…" }) as HTMLButtonElement;
    expect(anyway.disabled).toBe(true);
    expect(describedText(anyway)).toBe(reason);
  });

  it("shows why the last round could not be checked instead of a generic check of the orchestrator", async () => {
    const reason = ".git/hooks/pre-commit changed in the clone";
    const refused: GateRound = {
      round: 2,
      passed: false,
      capture_error: reason,
      results: [{ gate_id: "tests", round: 2, required: true, status: "error", exit_code: null, duration_ms: 0, output_tail: "", error: `not run: ${reason}` }],
      verdicts: [{ gate_id: "brt:diff-capture", required: true, verdict: "failed", new_failures: [], fixed: [] }],
    };
    pack = basePack({ gates_passed: false, latest: refused, rounds: [round(1, true), refused] });
    await open(ticketRun({ state: "needs_attention" }), "evaluate");
    const gates = screen.getByTestId("gates");
    expect(within(gates).getByTestId("round-not-checked").textContent).toBe(`Round 2 could not be checked: ${reason}`);
    expect(within(gates).queryByText("The round failed on a check of the orchestrator, not on a gate.")).toBeNull();
  });

  it("disables approve without passed gates and sends override only after the second confirmation", async () => {
    pack = basePack({ gates_passed: false, latest: round(2, false), rounds: [round(1, false), round(2, false)] });
    await open(ticketRun({ state: "needs_attention", attention_reason: "The gates still fail after 3 fix rounds." }));
    expect(screen.getByTestId("attention").textContent).toContain("The gates still fail after 3 fix rounds.");
    const approve = screen.getByRole("button", { name: "Approve and deliver" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByText(/Check did not pass: tests\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve anyway…" }));
    expect(evaluations()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("override-confirm")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve anyway…" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, deliver anyway" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", override: true, tree: "abc1234def5678" }]));
  });

  it("needs a text to request changes", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    const send = screen.getByRole("button", { name: "Send the request" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "   " } });
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "Make the flags exclusive." } });
    fireEvent.click(send);
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: "Make the flags exclusive." }]));
  });

  it("asks before it discards", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(evaluations()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard" }]));
  });

  it("offers to accept an empty change without a delivery, or to request the change", async () => {
    const empty = { gate_id: "brt:empty-diff", required: true, verdict: "failed" as const, new_failures: [], fixed: [] };
    const latest: GateRound = { ...round(1, true), passed: false, verdicts: [...(round(1, true).verdicts ?? []), empty] };
    pack = basePack({ gates_passed: false, latest, rounds: [latest], diff: { files: [], added: 0, removed: 0, patch: "", truncated: false } });
    await open(ticketRun({ gates_passed: false, nothing_to_change: true }));
    expect(screen.getByTestId("nothing-to-change").textContent).toContain("The session changed no file.");
    expect((screen.getByRole("button", { name: "Approve and deliver" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("The change is empty, so there is nothing to deliver.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve anyway…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Accept, nothing to change" }));
    expect(evaluations()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Yes, end the run" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard", text: "Nothing to change." }]));
  });

  it.each([
    ["needs attention after empty fix rounds", ticketRun({ state: "needs_attention", gates_passed: false, attention_reason: "the gates still fail after 3 fix rounds: brt:empty-diff" })],
    ["is to evaluate without the nothing-to-change stop", ticketRun({ gates_passed: false })],
  ])("keeps the plain discard for an empty change when the run %s", async (_name, r) => {
    const empty = { gate_id: "brt:empty-diff", required: true, verdict: "failed" as const, new_failures: [], fixed: [] };
    const latest: GateRound = { ...round(1, true), passed: false, verdicts: [...(round(1, true).verdicts ?? []), empty] };
    pack = basePack({ gates_passed: false, latest, rounds: [latest], diff: { files: [], added: 0, removed: 0, patch: "", truncated: false } });
    await open(r, "evaluate");
    expect(screen.queryByTestId("nothing-to-change")).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept, nothing to change" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard" }]));
  });

  it("shows a verify-only run with its report, no approve, a follow-up question and a close", async () => {
    pack = basePack({ gates_passed: false, latest: undefined, rounds: [], baseline: undefined, tree: undefined, diff: undefined, review: undefined, commit_title: undefined, fix_rounds: 0, report: { summary: "The flag is already there.", open_decisions: [] } });
    const verifyRun = ticketRun({ mode: "verify", fix_rounds: 0, gates_passed: undefined });
    evaluateReply = () => ({ status: 202, body: verifyRun });
    await open(verifyRun, "evaluate");
    expect(screen.getByTestId("verify-badge").textContent).toBe("Verify only");
    expect(screen.getByTestId("verify-only-note").textContent).toContain("nothing is delivered");
    expect(screen.queryByRole("button", { name: "Approve and deliver" })).toBeNull();
    expect(screen.queryByTestId("commit-title")).toBeNull();
    expect(within(screen.getByTestId("report")).getByText("The flag is already there.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ask a follow-up question" }));
    fireEvent.change(screen.getByLabelText("What should the session check?"), { target: { value: "And the docs?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send the question" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: "And the docs?" }]));
    fireEvent.click(screen.getByRole("button", { name: "Close the run" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, close the run" }));
    await waitFor(() => expect(evaluations()).toContainEqual({ decision: "discard", text: "Closed after verify." }));
  });

  it("warns hard when no gates are configured", async () => {
    pack = basePack({ gates_configured: false, baseline: undefined, latest: { round: 1, results: [], verdicts: [], passed: true }, rounds: [] });
    await open();
    expect(screen.getByTestId("no-gates").textContent).toContain("No gates are configured for this repo: nothing mechanical checked this run.");
    expect(within(tile("Check")).getByText("Not checked")).toBeTruthy();
  });

  it("keeps the three actions in one bar under the scroll area, with the verdict and a link to the warnings", async () => {
    pack = basePack({ gates_configured: false, changed_during_gates: [".coverage"] });
    await open();
    const bar = screen.getByTestId("decision-bar");
    const scroll = screen.getByTestId("evaluation-scroll");
    // A sibling after the scroll area: always in view, and it takes its own height instead of covering the evidence.
    expect(bar.parentElement).toBe(scroll.parentElement);
    expect(scroll.nextElementSibling).toBe(bar);
    expect(scroll.contains(bar)).toBe(false);
    // The scroll area takes what is left of the height and the bar keeps its own, so the actions stay in the window.
    for (const c of ["flex", "flex-col", "min-h-0", "flex-1"]) expect(screen.getByTestId("evaluation").classList).toContain(c);
    // The scroll area keeps at least 40% of the window (240 px at least); an open step scrolls inside the bar instead.
    for (const c of ["flex-1", "min-h-[max(240px,30vh)]", "overflow-y-auto"]) expect(scroll.classList).toContain(c);
    expect(screen.getByTestId("decision-actions").classList).toContain("shrink-0");
    for (const name of ["Approve and deliver", "Request changes", "Discard"]) {
      expect(screen.getAllByRole("button", { name })).toHaveLength(1);
      expect(bar.contains(screen.getByRole("button", { name }))).toBe(true);
    }
    expect(within(bar).getByRole("heading").textContent).toContain("nothing was checked");
    const after = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    for (const id of ["verdict-strip", "check-before", "no-gates", "changed-during-gates"]) expect(after(screen.getByTestId(id), screen.getByTestId("decision-column"))).toBe(true);
    const link = within(bar).getByTestId("bar-warnings");
    expect(link.textContent).toBe(screen.getByTestId("warning-counts").textContent);
    fireEvent.click(link);
    expect(document.activeElement).toBe(screen.getByTestId("check-before"));
  });

  it("orders the warnings by severity and gives the split in the list and the verdict", async () => {
    pack = basePack({ changed_during_gates: [".coverage"], review: { summary: "", findings: [{ severity: "blocker", title: "Data is lost", detail: "" }] }, diff: { ...(basePack().diff as NonNullable<EvidencePack["diff"]>), truncated: true } });
    await open(ticketRun({ state: "needs_attention" }));
    const tones = [...screen.getByTestId("check-before").querySelectorAll("li[data-tone]")].map((li) => li.getAttribute("data-tone"));
    const rank: Record<string, number> = { failed: 0, attention: 1, info: 2 };
    expect(tones).toEqual([...tones].sort((a, b) => (rank[a ?? ""] ?? 3) - (rank[b ?? ""] ?? 3)));
    expect(tones[0]).toBe("failed");
    const counts = screen.getByTestId("warning-counts").textContent ?? "";
    expect(counts).toBe("2 problems, 1 question, 1 remark");
    expect(screen.getByTestId("verdict").textContent).toContain(counts);
    expect(screen.getByTestId("check-before").querySelector('li[data-tone="failed"]')?.textContent).toMatch(/^Problem:/);
  });

  it("lists what needs checking above the evidence and links the finding to its line in the change", async () => {
    await open();
    const block = screen.getByTestId("check-before");
    expect(block.textContent).toContain("Major finding: Flags can be combined (src/cli.py:47)");
    expect(block.textContent).toContain("Decided without you: Used a comma as separator.");
    // The block comes before the other parts of the checks.
    see("checks");
    const first = document.querySelector('[data-testid="checks"] section');
    expect(first?.getAttribute("data-testid")).toBe("check-before");
    // Line 47 is not in the change, so the finding points to the file; line 2 is.
    const place = within(screen.getByTestId("review")).getByRole("button", { name: "src/cli.py:47" });
    expect(place.getAttribute("data-target")).toBe("patch-file-0");
    // The diff of a file opens on demand; the link of a finding opens its file.
    expect(document.getElementById("patch-file-0-L2")).toBeNull();
    fireEvent.click(place);
    expect(document.getElementById("patch-file-0-L2")?.textContent).toContain("csv = True");
  });

  it("folds what the agent was told and puts it after the change", async () => {
    pack = basePack({ agent_context: { items: [] } });
    await open();
    const context = screen.getByTestId("agent-context") as HTMLDetailsElement;
    expect(context.tagName).toBe("DETAILS");
    expect(context.open).toBe(false);
    expect(screen.getByTestId("change").compareDocumentPosition(context) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("folds the memory the run saw, one row per note with a link, and says when a note was retired or deleted since", async () => {
    const a = "mem_aaaaaaaaaaaaaaaaaaaa";
    const b = "mem_bbbbbbbbbbbbbbbbbbbb";
    const c = "mem_cccccccccccccccccccc";
    const d = "mem_dddddddddddddddddddd";
    pack = basePack({
      memory_served: [
        { node_id: a, stage: "implement", via: "prompt", status: "active", repo: "solar", kind: "rejection", title: "Do not poll the queue" },
        { node_id: b, stage: "implement", via: "prompt", status: "deleted" },
        { node_id: c, stage: "implement", via: "prompt", status: "retired", workspace: "work", kind: "constraint", title: "Keep the API" },
        { node_id: a, stage: "review", round: 1, via: "prompt", status: "active", repo: "solar", kind: "rejection", title: "Do not poll the queue" },
        { node_id: a, stage: "fix", via: "tool", status: "active", repo: "solar", kind: "rejection", title: "Do not poll the queue" },
        { node_id: d, stage: "review", round: 1, via: "tool", status: "active", repo: "solar", kind: "note", title: "Asked for" },
      ],
    });
    await open();
    see("checks");
    const part = screen.getByTestId("memory-served") as HTMLDetailsElement;
    expect(part.tagName).toBe("DETAILS");
    expect(part.open).toBe(false);
    expect(within(part).getByText("4 notes, 2 retired or deleted since")).toBeTruthy();
    expect(screen.getByTestId("change").compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rows = within(part).getAllByTestId("memory-served-row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Do not poll the queueRejected approach, in the implement, review 1 prompt, asked for in the fix session",
      `Deleted node ${b}Deleted since the run saw it, in the implement prompt`,
      "Keep the APIConstraint, retired since the run saw it, in the implement prompt",
      "Asked forNote, asked for in the review 1 session",
    ]);
    expect(within(rows[0] as HTMLElement).getByRole("link", { name: "Do not poll the queue" }).getAttribute("href")).toBe(`#/memory/repo/solar?node=${a}`);
    expect(within(rows[1] as HTMLElement).queryByRole("link")).toBeNull();
    expect(within(rows[2] as HTMLElement).getByRole("link").getAttribute("href")).toBe(`#/memory/workspace/work?node=${c}`);
  });

  it("marks a note the run saw as useful or wrong, takes the mark away, and shows a refusal", async () => {
    const a = "mem_aaaaaaaaaaaaaaaaaaaa";
    const b = "mem_bbbbbbbbbbbbbbbbbbbb";
    pack = basePack({
      memory_served: [
        { node_id: a, stage: "implement", via: "prompt", status: "active", repo: "solar", kind: "rejection", title: "Do not poll the queue" },
        { node_id: b, stage: "implement", via: "prompt", status: "deleted" },
      ],
    });
    const inner = globalThis.fetch;
    let marks: Record<string, string> = { [a]: "wrong" };
    let refuse = false;
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (url !== "/api/runs/r1/memory-marks") return inner(url, init);
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { node_id: string; mark: string | null };
        sent.push(body);
        if (refuse) return new Response(JSON.stringify({ error: "memory is off for repo solar" }), { status: 409 });
        marks = body.mark === null ? {} : { [body.node_id]: body.mark };
      } else sent.push("GET");
      return new Response(JSON.stringify({ marks }), { status: 200 });
    });
    await open();
    see("checks");
    const part = screen.getByTestId("memory-served") as HTMLDetailsElement;
    // The evaluation never waits for the marks: they are read when the part opens.
    expect(sent).toEqual([]);
    part.open = true;
    fireEvent(part, new Event("toggle"));
    const group = await within(part).findByRole("radiogroup", { name: "Your mark for the note Do not poll the queue" });
    expect(within(part).getAllByRole("radiogroup")).toHaveLength(1);
    const item = (name: string) => within(group).getByRole("radio", { name });
    expect(item("Wrong or outdated").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(item("Useful"));
    await waitFor(() => expect(item("Useful").getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(item("Useful"));
    await waitFor(() => expect(item("Useful").getAttribute("aria-checked")).toBe("false"));
    refuse = true;
    fireEvent.click(item("Wrong or outdated"));
    expect((await within(part).findByRole("alert")).textContent).toBe("The mark was not saved: memory is off for repo solar");
    expect(item("Wrong or outdated").getAttribute("aria-checked")).toBe("false");
    expect(sent).toEqual(["GET", { node_id: a, mark: "useful" }, { node_id: a, mark: null }, { node_id: a, mark: "wrong" }]);
  });

  it("keeps the keyboard focus on a mark while it is saved, and ignores a press until then", async () => {
    const a = "mem_aaaaaaaaaaaaaaaaaaaa";
    pack = basePack({ memory_served: [{ node_id: a, stage: "implement", via: "prompt", status: "active", repo: "solar", kind: "note", title: "Keep it" }] });
    const inner = globalThis.fetch;
    const sent: unknown[] = [];
    let save = () => {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (url !== "/api/runs/r1/memory-marks") return inner(url, init);
      if (init.method !== "POST") return new Response(JSON.stringify({ marks: {} }), { status: 200 });
      const body = JSON.parse(String(init.body)) as { mark: string | null };
      sent.push(body.mark);
      await new Promise<void>((done) => (save = done));
      return new Response(JSON.stringify({ marks: body.mark === null ? {} : { [a]: body.mark } }), { status: 200 });
    });
    await open();
    see("checks");
    const part = screen.getByTestId("memory-served") as HTMLDetailsElement;
    part.open = true;
    fireEvent(part, new Event("toggle"));
    const useful = await within(part).findByRole("radio", { name: "Useful" });
    useful.focus();
    fireEvent.click(useful);
    await waitFor(() => expect(sent).toEqual(["useful"]));
    await waitFor(() => expect(within(part).getByRole("radiogroup").getAttribute("aria-busy")).toBe("true"));
    expect((useful as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(useful);
    fireEvent.click(within(part).getByRole("radio", { name: "Wrong or outdated" }));
    save();
    await waitFor(() => expect(useful.getAttribute("aria-checked")).toBe("true"));
    expect(sent).toEqual(["useful"]);
    fireEvent.click(useful);
    await waitFor(() => expect(sent).toEqual(["useful", null]));
    save();
    await waitFor(() => expect(useful.getAttribute("aria-checked")).toBe("false"));
  });

  it("keeps the old mark when a save fails, says so, and takes the next press", async () => {
    const a = "mem_aaaaaaaaaaaaaaaaaaaa";
    pack = basePack({ memory_served: [{ node_id: a, stage: "implement", via: "prompt", status: "active", repo: "solar", kind: "note", title: "Keep it" }] });
    const inner = globalThis.fetch;
    let mark = "useful";
    let fail = true;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (url !== "/api/runs/r1/memory-marks") return inner(url, init);
      if (init.method === "POST") {
        if (fail) return new Response(JSON.stringify({ error: "the server is busy" }), { status: 500 });
        mark = (JSON.parse(String(init.body)) as { mark: string }).mark;
      }
      return new Response(JSON.stringify({ marks: { [a]: mark } }), { status: 200 });
    });
    await open();
    see("checks");
    const part = screen.getByTestId("memory-served") as HTMLDetailsElement;
    part.open = true;
    fireEvent(part, new Event("toggle"));
    const useful = await within(part).findByRole("radio", { name: "Useful" });
    const wrong = within(part).getByRole("radio", { name: "Wrong or outdated" });
    fireEvent.click(wrong);
    expect((await within(part).findByRole("alert")).textContent).toBe("The mark was not saved: the server is busy");
    expect(useful.getAttribute("aria-checked")).toBe("true");
    expect(wrong.getAttribute("aria-checked")).toBe("false");
    fail = false;
    fireEvent.click(wrong);
    await waitFor(() => expect(wrong.getAttribute("aria-checked")).toBe("true"));
    expect(within(part).queryByRole("alert")).toBeNull();
  });

  it("says when a note could not be read and how many notes did not fit", async () => {
    const a = "mem_aaaaaaaaaaaaaaaaaaaa";
    pack = basePack({
      memory_served: [{ node_id: a, stage: "implement", via: "prompt", status: "unknown" }],
      memory_left_out: [{ stage: "implement", count: 2 }, { stage: "review", round: 1, count: 1 }],
    });
    await open();
    const part = screen.getByTestId("memory-served");
    expect(within(part).getByText("1 note, 1 could not be read")).toBeTruthy();
    expect(within(part).getByTestId("memory-served-row").textContent).toBe(`Note ${a}Could not be read now, in the implement prompt`);
    expect(within(part).queryByRole("link")).toBeNull();
    expect(within(part).getAllByTestId("memory-left-out").map((p) => p.textContent)).toEqual([
      "2 more notes did not fit in the implement prompt (at most 5 notes and 600 characters).",
      "1 more note did not fit in the review 1 prompt (at most 5 notes and 600 characters).",
    ]);
  });

  it("shows no memory part when the run saw no note", async () => {
    await open();
    expect(screen.queryByTestId("memory-served")).toBeNull();
  });

  it("asks once more before approving a pack with open items, and lists them", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(evaluations()).toEqual([]);
    const confirm = screen.getByTestId("approve-confirm");
    expect(confirm.textContent).toContain("Approve with 1 problem, 1 question?");
    expect(confirm.textContent).toContain("Major finding: Flags can be combined (src/cli.py:47)");
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("approve-confirm")).toBeNull();
    expect(evaluations()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, approve and deliver" }));
    await waitFor(() => expect(evaluations()).toHaveLength(1));
  });

  const pageRows = () => [...screen.getByTestId("check-before").querySelectorAll('li[data-tone]:not([data-tone="info"]) > div')].map((div) => (div.textContent ?? "").replace(/^(Problem|Warning): ?/, ""));
  const boxRows = (box: HTMLElement) => [...within(box).getByTestId("open-items").querySelectorAll("li[data-tone] > div")].map((div) => (div.textContent ?? "").replace(/^Problem: ?/, ""));
  const manyOpen: Partial<EvidencePack> = {
    review: { summary: "", findings: [{ severity: "blocker", title: "Data is lost", detail: "" }, ...Array.from({ length: 20 }, (_, i) => ({ severity: "major" as const, title: `Finding ${i}`, detail: "" }))] },
    policy_denials: [{ name: "WebFetch", reason: "no network" }],
    report_problems: ["no json block"],
    sandbox_opened: { home_ro: [".cargo"], home_rw: [], network_off: false },
    unfetched_bases: [{ base_ref: "origin/main", base_sha: "abc1234" }],
    lost_events: 2,
  };

  it("confirms the same items as the page lists and the bar counts", async () => {
    pack = basePack(manyOpen);
    await open();
    expect(screen.getByTestId("bar-warnings").textContent).toBe("24 problems, 1 question, 2 remarks");
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    const box = screen.getByTestId("approve-confirm");
    expect(box.textContent).toContain("Approve with 24 problems, 1 question, 2 remarks?");
    expect(boxRows(box)).toHaveLength(27);
    expect(boxRows(box)).toEqual(pageRows());
    // Only the items scroll: the question and the buttons are outside the scroll area, which the keyboard can reach.
    const body = within(box).getByRole("group", { name: "Details" });
    expect(body.classList).toContain("overflow-y-auto");
    expect(body.tabIndex).toBe(0);
    expect(body.contains(within(box).getByTestId("open-items"))).toBe(true);
    for (const el of [within(box).getByRole("heading"), within(box).getByRole("button", { name: "Cancel" }), within(box).getByRole("button", { name: "Yes, approve and deliver" })]) expect(body.contains(el)).toBe(false);
  });

  it("asks before an approval when the only item is one the page counts, such as a policy refusal", async () => {
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] }, policy_denials: [{ name: "WebFetch", reason: "no network" }] });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(evaluations()).toEqual([]);
    expect(screen.getByTestId("approve-confirm").textContent).toContain("Approve with 1 remark?");
  });

  it("does not ask for a note that only repeats a choice of the person", async () => {
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] }, remote_branches: [{ found: false }], branch_choices: [{ decision: "use_other_branch", branch: "feature/GH-12-b" }] });
    await open();
    expect(screen.getByTestId("check-before").querySelector('[data-tone="info"]')).toBeTruthy();
    expect(screen.queryByTestId("bar-warnings")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    await waitFor(() => expect(evaluations()).toHaveLength(1));
  });

  it("names the failed gates and the open items before an override", async () => {
    pack = basePack({ ...manyOpen, gates_passed: false, latest: round(2, false), rounds: [round(2, false)] });
    await open(ticketRun({ state: "needs_attention" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve anyway…" }));
    const box = screen.getByTestId("override-confirm");
    expect(within(box).getByRole("region", { name: "Problems" }).textContent).toContain("Problems 25");
    expect(boxRows(box)[0]).toBe("Check did not pass: tests");
    expect(boxRows(box)).toEqual(pageRows());
  });

  it("closes a confirmation on Cancel or Escape and gives the focus back to the button that opened it", async () => {
    await open();
    const approveButton = screen.getByRole("button", { name: "Approve and deliver" });
    fireEvent.click(approveButton);
    fireEvent.click(within(screen.getByTestId("approve-confirm")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(approveButton));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Yes, discard" }), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Discard" })));
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.keyDown(screen.getByLabelText("What must change?"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Request changes" })));
    expect(evaluations()).toEqual([]);
  });

  it("sends nothing on a double click or Enter pressed twice on Approve with open items, and once from its confirm control", async () => {
    await open();
    clock.frozen = true;
    const approveButton = screen.getByRole("button", { name: "Approve and deliver" });
    fireEvent.click(approveButton);
    fireEvent.click(approveButton);
    // The second click of a double click can land on the confirm control of the dialog.
    fireEvent.click(screen.getByRole("button", { name: "Yes, approve and deliver" }));
    // Enter pressed twice lands on Cancel.
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.click(document.activeElement as HTMLElement);
    await waitFor(() => expect(document.activeElement).toBe(approveButton));
    expect(evaluations()).toEqual([]);
    fireEvent.click(approveButton);
    clock.now += 600;
    const yes = screen.getByRole("button", { name: "Yes, approve and deliver" });
    fireEvent.click(yes);
    fireEvent.click(yes);
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("never approves while Enter is held down on Approve, and approves on a fresh press after the key is released", async () => {
    await open();
    const approveButton = screen.getByRole("button", { name: "Approve and deliver" });
    fireEvent.keyDown(approveButton, { key: "Enter" });
    fireEvent.click(approveButton);
    const yes = screen.getByRole("button", { name: "Yes, approve and deliver" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    expect(fireEvent.keyDown(cancel, { key: "Enter", repeat: true })).toBe(false);
    // Key repeat: each repeated keydown would activate the focused button; the quiet time is over by now.
    for (let i = 0; i < 20; i++) {
      const repeat = fireEvent.keyDown(yes, { key: "Enter", repeat: true });
      expect(repeat).toBe(false);
      fireEvent.click(yes);
    }
    expect(evaluations()).toEqual([]);
    expect(yes.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyUp(yes, { key: "Enter" });
    await waitFor(() => expect(yes.getAttribute("aria-disabled")).toBeNull());
    fireEvent.keyDown(yes, { key: "Enter" });
    fireEvent.click(yes);
    fireEvent.keyUp(yes, { key: "Enter" });
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("asks in a dialog named by its question, and an Escape outside its buttons closes it too", async () => {
    await open();
    const discard = screen.getByRole("button", { name: "Discard" });
    fireEvent.click(discard);
    expect(screen.getByRole("alertdialog", { name: "Discard this run?" })).toBe(screen.getByTestId("discard-confirm"));
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(discard));
    expect(evaluations()).toEqual([]);
  });

  it("keeps a refused approval in the open question, and in the bar after it closes", async () => {
    evaluateReply = () => ({ status: 400, body: { error: "The machine is busy." } });
    await open();
    approve();
    const box = screen.getByTestId("approve-confirm");
    expect((await within(box).findByRole("alert")).textContent).toBe("The machine is busy.");
    fireEvent.click(within(box).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("approve-confirm")).toBeNull());
    expect(within(screen.getByTestId("decision-bar")).getByRole("alert").textContent).toBe("The machine is busy.");
    // The question before another decision does not repeat it as its own.
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(within(screen.getByTestId("discard-confirm")).queryByRole("alert")).toBeNull();
  });

  const NEWER = "The run has a newer change than the one you looked at. Reload the evaluation.";
  const CHANGED = "What the page shows now is new, and it is not what you were asked about. Close this and look at it before you decide.";
  const ended = () => screen.queryByTestId("question-ended");
  // A question that is over has one button, and closing it moves the focus to the bar.
  const closeEnded = async () => {
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    const close = within(dialog).getByRole("button", { name: "Close" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await barFocused();
  };
  type View = Awaited<ReturnType<typeof open>>;
  const event = (view: View, seq: number) => act(() => void view.socket.receive({ type: "event", event: stored(seq, { type: "turn.ended", outcome: "success" }, { session_id: "s1" }) }));
  const barButton = (name: string) => within(screen.getByTestId("decision-actions")).getByRole("button", { name }) as HTMLButtonElement;
  const barFocused = () => waitFor(() => expect(document.activeElement).toBe(within(screen.getByTestId("decision-bar")).getByRole("heading")));
  const loads = () => calls.filter((c) => c.url === "/api/runs/r1/evidence").length;
  const gate = () => {
    let release = () => {};
    evidenceGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => act(async () => release());
  };
  const clean = { review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] } };

  it("ends the question on a 409: it says that the change is new, and a second click where Yes was sends nothing", async () => {
    evaluateReply = () => ({ status: 409, body: { error: NEWER } });
    await open();
    fireEvent.click(barButton("Approve and deliver"));
    pack = basePack({ tree: "fff0000fff0000", ...clean });
    const yes = screen.getByRole("button", { name: "Yes, approve and deliver" });
    const place = yes.parentElement as HTMLElement;
    fireEvent.click(yes);
    await waitFor(() => expect(ended()?.textContent).toBe(CHANGED + NEWER));
    expect(screen.getByRole("alertdialog", { name: "The run changed" })).toBeTruthy();
    // The empty place keeps the size of the control that was there.
    const empty = place.lastElementChild as HTMLButtonElement;
    expect(empty.textContent).toBe("Yes, approve and deliver");
    expect(empty.classList).toContain("invisible");
    expect(empty.disabled).toBe(true);
    fireEvent.click(empty);
    fireEvent.click(yes);
    await closeEnded();
    expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]);
    fireEvent.click(barButton("Approve and deliver"));
    await waitFor(() => expect(evaluations()).toHaveLength(2));
    expect(evaluations()[1]).toEqual({ decision: "approve", tree: "fff0000fff0000" });
  });

  it("keeps every approve control off while the evidence loads after a 409, and says that it loads", async () => {
    evaluateReply = () => ({ status: 409, body: { error: NEWER } });
    await open();
    const release = gate();
    pack = basePack({ tree: "fff0000fff0000" });
    approve();
    await within(await screen.findByRole("alertdialog", { name: "The server refused this decision" })).findByTestId("evidence-refreshing");
    expect(ended()?.textContent).toBe(NEWER);
    await closeEnded();
    expect(barButton("Approve and deliver").disabled).toBe(true);
    expect(within(screen.getByTestId("decision-lines")).getByTestId("evidence-refreshing")).toBeTruthy();
    fireEvent.click(barButton("Approve and deliver"));
    expect(evaluations()).toHaveLength(1);
    await release();
    await waitFor(() => expect(barButton("Approve and deliver").disabled).toBe(false));
    // Nothing of the old question is left: no dialog, and no refusal in the next question.
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(barButton("Approve and deliver"));
    expect(ended()).toBeNull();
    expect(within(screen.getByTestId("approve-confirm")).queryByRole("alert")).toBeNull();
  });

  it("shows only the server's text when the evidence after a 409 is the same", async () => {
    evaluateReply = () => ({ status: 409, body: { error: "The run is delivering; it cannot be evaluated now." } });
    await open();
    const before = loads();
    approve();
    await waitFor(() => expect(loads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByTestId("evidence-refreshing")).toBeNull());
    expect(ended()?.textContent).toBe("The run is delivering; it cannot be evaluated now.");
    await closeEnded();
    expect(barButton("Approve and deliver").disabled).toBe(false);
  });

  it("says at the buttons why Approve is off when the evidence does not load after a 409", async () => {
    evaluateReply = () => ({ status: 409, body: { error: NEWER } });
    await open();
    const fetched = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => (url === "/api/runs/r1/evidence" ? new Response(JSON.stringify({ error: "broken" }), { status: 500 }) : fetched(url, init)));
    approve();
    const WHY = "The new evidence did not load, so you cannot approve. Reload the page to try again.";
    await waitFor(() => expect(screen.getByTestId("evidence-refreshing").textContent).toBe(WHY), { timeout: 4000 });
    await closeEnded();
    expect(within(screen.getByTestId("decision-lines")).getByTestId("evidence-refreshing").textContent).toBe(WHY);
    expect(barButton("Approve and deliver").disabled).toBe(true);
  });

  it("does not approve the new change with the second click of a double click on an approval without a question", async () => {
    pack = basePack(clean);
    evaluateReply = () => ({ status: 409, body: { error: NEWER } });
    await open();
    clock.frozen = true;
    clock.now += 600;
    pack = basePack({ tree: "fff0000fff0000", ...clean });
    fireEvent.click(barButton("Approve and deliver"));
    await waitFor(() => expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers tree fff0000"));
    await waitFor(() => expect(barButton("Approve and deliver").disabled).toBe(false));
    clock.now += 250;
    fireEvent.click(barButton("Approve and deliver"));
    await act(async () => {});
    expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(within(screen.getByTestId("decision-lines")).getByRole("alert").textContent).toBe(NEWER);
    clock.now += 600;
    fireEvent.click(barButton("Approve and deliver"));
    await waitFor(() => expect(evaluations()).toHaveLength(2));
  });

  it("ends the question when a new tree with the same items arrives, and sends nothing", async () => {
    const view = await open();
    fireEvent.click(barButton("Approve and deliver"));
    const release = gate();
    pack = basePack({ tree: "fff0000fff0000" });
    event(view, 9);
    const box = screen.getByTestId("approve-confirm");
    await within(box).findByTestId("evidence-refreshing");
    expect((within(box).getByRole("button", { name: "Yes, approve and deliver" }) as HTMLButtonElement).disabled).toBe(true);
    await release();
    await waitFor(() => expect(ended()?.textContent).toBe(CHANGED));
    expect(screen.getByTestId("approve-confirm")).toBe(box);
    expect(within(box).queryByTestId("open-items")).toBeNull();
    // It stays over when the old tree comes back.
    pack = basePack();
    event(view, 10);
    await waitFor(() => expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers tree abc1234"));
    expect(ended()?.textContent).toBe(CHANGED);
    await closeEnded();
    expect(evaluations()).toEqual([]);
    approve();
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("keeps the question open when the loaded evidence is unchanged, and approves its tree", async () => {
    const view = await open();
    fireEvent.click(barButton("Approve and deliver"));
    const box = screen.getByTestId("approve-confirm");
    const release = gate();
    event(view, 9);
    await within(box).findByTestId("evidence-refreshing");
    await release();
    const yes = within(box).getByRole("button", { name: "Yes, approve and deliver" }) as HTMLButtonElement;
    await waitFor(() => expect(yes.disabled).toBe(false));
    expect(ended()).toBeNull();
    fireEvent.click(yes);
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("ends the discard question when it would become another question, and keeps the typed reason", async () => {
    const latest: GateRound = { ...round(1, true), passed: false };
    const noChange = { files: [], added: 0, removed: 0, patch: "", truncated: false };
    pack = basePack({ gates_passed: false, latest, rounds: [latest], diff: noChange });
    const settings: Settings = { repo_limits: {}, templates: [], memory: { repos: { solar: { enabled: true } }, workspaces: {} } };
    const view = renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun({ gates_passed: false, nothing_to_change: true })], machines: [machine()], settings });
    await screen.findByTestId("verdict-strip");
    decide();
    fireEvent.click(barButton("Accept, nothing to change"));
    expect(screen.getByRole("alertdialog", { name: "End the run without a change?" })).toBeTruthy();
    pack = basePack();
    event(view, 9);
    await waitFor(() => expect(ended()?.textContent).toBe(CHANGED));
    await closeEnded();
    fireEvent.click(barButton("Discard"));
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "Wrong approach." } });
    pack = basePack({ tree: "fff0000fff0000" });
    event(view, 10);
    await waitFor(() => expect(ended()?.textContent).toBe(CHANGED));
    await closeEnded();
    fireEvent.click(barButton("Discard"));
    expect((screen.getByLabelText("Why? (optional)") as HTMLTextAreaElement).value).toBe("Wrong approach.");
    expect(evaluations()).toEqual([]);
  });

  it("ends a question that no longer applies, and does not open it again by itself", async () => {
    const view = await open();
    fireEvent.click(barButton("Approve and deliver"));
    pack = basePack({ gates_passed: false });
    event(view, 9);
    await waitFor(() => expect(ended()?.textContent).toBe(CHANGED));
    await closeEnded();
    pack = basePack();
    event(view, 10);
    await waitFor(() => expect(barButton("Approve and deliver").disabled).toBe(false));
    fireEvent.click(barButton("Approve and deliver"));
    act(() => view.socket.receive({ type: "run", run: ticketRun({ state: "running" }) }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    act(() => view.socket.receive({ type: "run", run: ticketRun() }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Go to the decision" })).toBeTruthy());
    decide();
    await waitFor(() => expect(barButton("Approve and deliver")).toBeTruthy());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(evaluations()).toEqual([]);
  });

  it("puts the focus on Cancel when a refused approval left it nowhere", async () => {
    evaluateReply = () => ({ status: 400, body: { error: "The machine is busy." } });
    await open();
    fireEvent.click(barButton("Approve and deliver"));
    const yes = screen.getByRole("button", { name: "Yes, approve and deliver" });
    let answer = () => {};
    evaluateGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    fireEvent.click(yes);
    await waitFor(() => expect((yes as HTMLButtonElement).disabled).toBe(true));
    // A browser takes the focus from a button that is switched off; jsdom does not.
    (document.activeElement as HTMLElement).blur();
    answer();
    await within(screen.getByTestId("approve-confirm")).findByRole("alert");
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
  });

  it("shows the confirm control as not available during the quiet time, then available", async () => {
    await open();
    clock.frozen = true;
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    const yes = screen.getByRole("button", { name: "Yes, discard" });
    expect(yes.getAttribute("aria-disabled")).toBe("true");
    expect(yes.classList).toContain("opacity-40");
    clock.now += 600;
    await waitFor(() => expect(yes.getAttribute("aria-disabled")).toBeNull());
    expect(yes.classList).not.toContain("opacity-40");
  });

  it.each([
    ["a problem", () => basePack({ review: { summary: "", findings: [{ severity: "blocker", title: "Data is lost", detail: "" }] } }), "danger", "1 problem"],
    ["a finding and a decision", () => basePack(), "attention", "1 problem, 1 question"],
    ["nothing open", () => basePack({ review: { summary: "", findings: [] }, report: { summary: "Added the flag.", open_decisions: [] } }), "ok", null],
  ] as const)("gives the bar and the verdict the tone of the worst open item: %s", async (_, make, tone, countText) => {
    pack = make();
    await open();
    expect(screen.getByTestId("bar-tone").getAttribute("data-tone")).toBe(tone);
    expect(screen.getByTestId("verdict").getAttribute("data-tone")).toBe(tone);
    const link = screen.queryByTestId("bar-warnings");
    if (countText === null) expect(link).toBeNull();
    else expect(link?.textContent).toContain(countText);
  });

  it("skips to the decision bar from the top of the evaluation", async () => {
    await open();
    const skip = screen.getByRole("button", { name: "Skip to the decision" });
    expect(screen.getByTestId("evaluation-scroll").querySelector("button")).toBe(skip);
    fireEvent.click(skip);
    expect(document.activeElement).toBe(within(screen.getByTestId("decision-bar")).getByRole("heading"));
  });

  it("approves a clean pack with one click, and a double click sends one request", async () => {
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "Added the flag.", open_decisions: [] } });
    await open();
    clock.frozen = true;
    const approveButton = screen.getByRole("button", { name: "Approve and deliver" });
    fireEvent.click(approveButton);
    fireEvent.click(approveButton);
    expect(screen.queryByTestId("approve-confirm")).toBeNull();
    await waitFor(() => expect(evaluations()).toHaveLength(1));
    await act(async () => {});
    expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]);
  });

  it("sends nothing on a double click or Enter pressed twice on Discard or Approve anyway, and starts their confirmation on Cancel", async () => {
    pack = basePack({ gates_passed: false, latest: round(2, false), rounds: [round(2, false)] });
    await open();
    clock.frozen = true;
    for (const [opener, yes] of [
      ["Discard", "Yes, discard"],
      ["Approve anyway…", "Yes, deliver anyway"],
    ] as const) {
      const button = screen.getByRole("button", { name: opener });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(document.activeElement?.textContent).toBe("Cancel");
      fireEvent.click(screen.getByRole("button", { name: yes }));
      fireEvent.click(document.activeElement as HTMLElement);
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: opener })));
      expect(screen.queryByRole("button", { name: yes })).toBeNull();
    }
    expect(evaluations()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    clock.now += 600;
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard" }]));
  });

  it("sends a typed change request at once and only once, and nothing from a double click on Request changes", async () => {
    await open();
    clock.frozen = true;
    const button = screen.getByRole("button", { name: "Request changes" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(evaluations()).toEqual([]);
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "Use a semicolon." } });
    fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
    fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: "Use a semicolon." }]));
  });

  it("stops a run with a remote branch only from Stop for good, with the focus on Keep the run, and Escape gives the focus back", async () => {
    await open(ticketRun({ state: "needs_attention", stage: "prepare", remote_branch_found: true }));
    clock.frozen = true;
    const stop = screen.getByTestId("stop-run");
    fireEvent.click(stop);
    fireEvent.click(stop);
    expect(document.activeElement?.textContent).toBe("Keep the run");
    fireEvent.click(screen.getByTestId("confirm-stop-run"));
    fireEvent.click(document.activeElement as HTMLElement);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("stop-run")));
    expect(screen.queryByTestId("confirm-stop-run")).toBeNull();
    fireEvent.click(screen.getByTestId("stop-run"));
    fireEvent.keyDown(screen.getByTestId("confirm-stop-run"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("stop-run")));
    expect(evaluations()).toEqual([]);
    fireEvent.click(screen.getByTestId("stop-run"));
    clock.now += 600;
    fireEvent.click(screen.getByTestId("confirm-stop-run"));
    fireEvent.click(screen.getByTestId("confirm-stop-run"));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard" }]));
  });

  it("retries a failed delivery whose gates did not pass only from its confirm control, with the focus on Cancel", async () => {
    pack = basePack({ gates_passed: false, latest: round(2, false), rounds: [round(2, false)], delivery: { ok: false, failed_step: "pr", error: "gh failed" } });
    await open(ticketRun({ state: "needs_attention", stage: "deliver" }));
    clock.frozen = true;
    const retry = within(await screen.findByTestId("delivery-failed")).getByRole("button", { name: "Retry the delivery" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.click(screen.getByRole("button", { name: "Yes, deliver anyway" }));
    fireEvent.keyDown(screen.getByTestId("retry-confirm"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(retry));
    expect(evaluations()).toEqual([]);
    fireEvent.click(retry);
    clock.now += 600;
    fireEvent.click(screen.getByRole("button", { name: "Yes, deliver anyway" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, deliver anyway" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", override: true, tree: "abc1234def5678" }]));
  });

  it("retries a failed delivery with passed gates once on a double click", async () => {
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] }, delivery: { ok: false, failed_step: "pr", error: "gh failed" } });
    await open(ticketRun({ state: "needs_attention", stage: "deliver" }));
    clock.frozen = true;
    clock.now += 600;
    const retry = within(await screen.findByTestId("delivery-failed")).getByRole("button", { name: "Retry the delivery" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(evaluations()).toHaveLength(1));
    await act(async () => {});
    expect(evaluations()).toHaveLength(1);
  });

  describe("the retry of a failed delivery", () => {
    const delivery = { ok: false, failed_step: "push", error: "remote: protected branch" } as const;
    const failedGates = { gates_passed: false, latest: round(2, false), rounds: [round(2, false)], delivery };
    const failedRun = (over: Partial<Run> = {}) => ticketRun({ state: "needs_attention", stage: "deliver", ...over });
    const retryButton = () => within(screen.getByTestId("delivery-failed")).getByRole("button", { name: "Retry the delivery" }) as HTMLButtonElement;
    const ask = () => {
      fireEvent.click(retryButton());
      return screen.getByRole("button", { name: "Yes, deliver anyway" }) as HTMLButtonElement;
    };

    it("lists the open items as the bar does, and sends the approval only after they are confirmed", async () => {
      pack = basePack({ delivery });
      await open(failedRun());
      fireEvent.click(retryButton());
      const box = screen.getByRole("alertdialog", { name: "Deliver with 1 problem, 1 question?" });
      const listed = within(box).getByTestId("open-items").textContent;
      expect(listed).toContain("Major finding: Flags can be combined (src/cli.py:47)");
      expect(evaluations()).toEqual([]);
      fireEvent.click(within(box).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(document.activeElement).toBe(retryButton()));
      fireEvent.click(barButton("Approve and deliver"));
      expect(screen.getByTestId("open-items").textContent).toBe(listed);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(retryButton());
      fireEvent.click(screen.getByRole("button", { name: "Yes, deliver" }));
      await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: pack.tree }]));
    });

    it("asks first when a required gate skipped every test, and names the gate", async () => {
      pack = { ...skippedGate(), delivery };
      await open(failedRun({ gates_passed: true, gates_checked: "part" }));
      fireEvent.click(retryButton());
      expect(screen.getByTestId("retry-confirm").textContent).toContain("e2e skipped every test, and 10 passed before the change");
      await act(async () => {});
      expect(evaluations()).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "Yes, deliver" }));
      await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: pack.tree }]));
    });

    it("lists the open items also when the gates did not pass", async () => {
      pack = basePack(failedGates);
      await open(failedRun());
      ask();
      expect(screen.getByTestId("retry-confirm").textContent).toContain("Check did not pass");
      expect(screen.getByTestId("open-items").children.length).toBeGreaterThan(1);
    });

    it("ends its question when the gates of the same tree stop passing, and does not turn into an override", async () => {
      pack = basePack({ delivery });
      const view = await open(failedRun());
      fireEvent.click(retryButton());
      const yes = screen.getByRole("button", { name: "Yes, deliver" });
      pack = basePack(failedGates);
      event(view, 9);
      await waitFor(() => expect(ended()?.textContent).toBe(CHANGED));
      fireEvent.click(yes);
      await act(async () => {});
      expect(evaluations()).toEqual([]);
    });

    it("ends its question when a new tree arrives, and sends nothing", async () => {
      pack = basePack(failedGates);
      const view = await open(failedRun());
      const yes = ask();
      pack = basePack({ ...failedGates, tree: "fff0000fff0000" });
      event(view, 9);
      await waitFor(() => expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers tree fff0000"));
      fireEvent.click(yes);
      await act(async () => {});
      expect(evaluations()).toEqual([]);
      expect(ended()?.textContent).toBe(CHANGED);
      await closeEnded();
      fireEvent.click(ask());
      await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", override: true, tree: "fff0000fff0000" }]));
    });

    it("ends its question on a 409, and keeps the retry off while the evidence loads", async () => {
      evaluateReply = () => ({ status: 409, body: { error: NEWER } });
      pack = basePack(failedGates);
      await open(failedRun());
      const yes = ask();
      const release = gate();
      pack = basePack({ ...failedGates, tree: "fff0000fff0000" });
      fireEvent.click(yes);
      await within(await screen.findByRole("alertdialog", { name: "The server refused this decision" })).findByTestId("evidence-refreshing");
      expect(ended()?.textContent).toBe(NEWER);
      fireEvent.click(yes);
      await closeEnded();
      expect(retryButton().disabled).toBe(true);
      expect(within(screen.getByTestId("delivery-failed")).getByRole("alert").textContent).toBe(NEWER);
      await release();
      await waitFor(() => expect(retryButton().disabled).toBe(false));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(evaluations()).toEqual([{ decision: "approve", override: true, tree: "abc1234def5678" }]);
      ask();
      expect(within(screen.getByTestId("retry-confirm")).queryByRole("alert")).toBeNull();
    });

    it("keeps its question open to say that the run changed when the failed delivery is gone from the page", async () => {
      pack = basePack(failedGates);
      const view = await open(failedRun());
      ask();
      pack = basePack({ tree: "fff0000fff0000" });
      act(() => view.socket.receive({ type: "run", run: ticketRun({ updated_at: "2026-07-01T12:00:00Z" }) }));
      await waitFor(() => expect(screen.queryByTestId("delivery-failed")).toBeNull());
      await waitFor(() => expect(ended()?.textContent).toBe(CHANGED));
      await closeEnded();
      expect(evaluations()).toEqual([]);
    });

    it("closes its question when the run needs no decision any more, and does not open it again by itself", async () => {
      pack = basePack(failedGates);
      const view = await open(failedRun());
      ask();
      act(() => view.socket.receive({ type: "run", run: failedRun({ state: "running" }) }));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      act(() => view.socket.receive({ type: "run", run: failedRun() }));
      await screen.findByTestId("delivery-failed");
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("does not send the new tree with the second click of a double click after a 409", async () => {
      evaluateReply = () => ({ status: 409, body: { error: NEWER } });
      pack = basePack({ ...clean, delivery });
      await open(failedRun());
      clock.frozen = true;
      clock.now += 600;
      pack = basePack({ ...clean, delivery, tree: "fff0000fff0000" });
      fireEvent.click(retryButton());
      await waitFor(() => expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers tree fff0000"));
      await waitFor(() => expect(retryButton().disabled).toBe(false));
      clock.now += 250;
      fireEvent.click(retryButton());
      await act(async () => {});
      expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]);
      clock.now += 600;
      fireEvent.click(retryButton());
      await waitFor(() => expect(evaluations()).toHaveLength(2));
    });

    it("does not approve with the second click of a double click on Close, from the bar or from the banner", async () => {
      pack = basePack(failedGates);
      const view = await open(failedRun());
      const settle = async (seq: number, tree: string) => {
        pack = basePack({ ...clean, delivery, tree });
        event(view, seq);
        await waitFor(() => expect(ended()?.textContent).toBe(CHANGED));
        clock.frozen = true;
        clock.now += 600;
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        clock.now += 250;
        fireEvent.click(barButton("Approve and deliver"));
        fireEvent.click(retryButton());
        await act(async () => {});
        expect(evaluations()).toEqual([]);
        clock.frozen = false;
      };
      ask();
      await settle(9, "fff0000fff0000");
      fireEvent.click(barButton("Discard"));
      await settle(10, "eee0000eee0000");
    });
  });

  describe("typed text", () => {
    const memoryOn: Settings = { repo_limits: {}, templates: [], memory: { repos: { solar: { enabled: true } }, workspaces: {} } };
    const openEvaluate = async () => {
      const view = renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun(), ticketRun({ id: "r2" })], machines: [machine()], settings: memoryOn });
      await screen.findByTestId("verdict-strip");
      decide();
      return view;
    };
    const changesText = () => screen.getByLabelText("What must change?") as HTMLTextAreaElement;
    const reasonText = () => screen.getByLabelText("Why? (optional)") as HTMLTextAreaElement;
    const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
    // A run update asks for new evidence; the server refuses it, also the second time, and then answers again.
    const failThenLoad = async (view: View, whileFailed: () => void) => {
      const fetched = globalThis.fetch;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => (url === "/api/runs/r1/evidence" ? new Response(JSON.stringify({ error: "restarting" }), { status: 500 }) : fetched(url, init)));
      act(() => view.socket.receive({ type: "run", run: ticketRun({ updated_at: "2026-07-01T12:00:00Z" }) }));
      await screen.findByText(/restarting/);
      whileFailed();
      vi.stubGlobal("fetch", fetched);
      act(() => view.socket.receive({ type: "run", run: ticketRun({ updated_at: "2026-07-01T12:01:00Z" }) }));
      await waitFor(() => expect(screen.queryByText(/restarting/)).toBeNull());
      await waitFor(() => expect(screen.queryByTestId("evidence-refreshing")).toBeNull());
    };

    it("stays in the open form when the evidence fails to load and loads again, and no approval is possible until then", async () => {
      const view = await openEvaluate();
      fireEvent.click(barButton("Request changes"));
      type(changesText(), "Use a semicolon.");
      await failThenLoad(view, () => {
        expect(changesText().value).toBe("Use a semicolon.");
        expect(barButton("Approve and deliver").disabled).toBe(true);
      });
      expect(changesText().value).toBe("Use a semicolon.");
      expect(barButton("Approve and deliver").disabled).toBe(false);
    });

    it("stays in the open discard dialog, with the focus, when the evidence fails to load and loads again", async () => {
      const view = await openEvaluate();
      fireEvent.click(barButton("Discard"));
      const field = reasonText();
      field.focus();
      type(field, "Wrong approach.");
      await failThenLoad(view, () => expect(reasonText()).toBe(field));
      expect(reasonText()).toBe(field);
      expect(field.value).toBe("Wrong approach.");
      expect(document.activeElement).toBe(field);
    });

    it("comes back when the person looks at another tab or run, and only for its own run", async () => {
      const view = await openEvaluate();
      fireEvent.click(barButton("Request changes"));
      type(changesText(), "Use a semicolon.");
      view.unmount();
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ...pack, run_id: "r2" }), { status: 200 }));
      const other = renderWithFeed(<RunView runId="r2" tab="evaluate" tabChosen />, { runs: [ticketRun({ id: "r2" })], machines: [machine()] });
      await screen.findByTestId("verdict-strip");
      decide();
      fireEvent.click(barButton("Request changes"));
      expect(changesText().value).toBe("");
      other.unmount();
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify(pack), { status: 200 }));
      await openEvaluate();
      fireEvent.click(barButton("Request changes"));
      expect(changesText().value).toBe("Use a semicolon.");
    });

    it("is dropped when a decision was sent, from the bar or as a retry, and kept when the server refused it", async () => {
      evaluateReply = () => ({ status: 400, body: { error: "The machine is busy." } });
      pack = basePack({ delivery: { ok: false, failed_step: "push", error: "protected" } });
      await open(ticketRun({ state: "needs_attention", stage: "deliver" }));
      fireEvent.click(barButton("Request changes"));
      type(changesText(), "Use a semicolon.");
      fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
      await within(screen.getByTestId("decision-bar")).findByRole("alert");
      expect(changesText().value).toBe("Use a semicolon.");
      evaluateReply = () => ({ status: 202, body: ticketRun({ state: "needs_attention", stage: "deliver" }) });
      fireEvent.click(screen.getByRole("button", { name: "Retry the delivery" }));
      fireEvent.click(screen.getByRole("button", { name: "Yes, deliver" }));
      await waitFor(() => expect(changesText().value).toBe(""));
      type(changesText(), "Use a comma.");
      fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
      await waitFor(() => expect(evaluations()).toHaveLength(3));
      await waitFor(() => expect(screen.queryByLabelText("What must change?")).toBeNull());
      fireEvent.click(barButton("Request changes"));
      expect(changesText().value).toBe("");
    });
  });

  describe("Request changes in a small window", () => {
    const small = () => vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const openForm = () => {
      fireEvent.click(barButton("Request changes"));
      return screen.getByRole("alertdialog", { name: "What must change?" });
    };
    const field = () => screen.getByRole("textbox", { name: "What must change?" }) as HTMLTextAreaElement;
    const sendButton = () => screen.getByRole("button", { name: "Send the request" }) as HTMLButtonElement;

    it("is a dialog that starts in the text field, keeps the text when it closes, and sends it once", async () => {
      small();
      evaluateReply = () => ({ status: 202, body: ticketRun() });
      await open();
      const dialog = openForm();
      expect(screen.queryByTestId("decision-step")).toBeNull();
      expect(document.activeElement).toBe(field());
      expect(sendButton().disabled).toBe(true);
      fireEvent.change(field(), { target: { value: " Use a semicolon. " } });
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(document.activeElement).toBe(barButton("Request changes")));
      clock.frozen = true;
      openForm();
      expect(field().value).toBe(" Use a semicolon. ");
      expect(field().selectionStart).toBe(" Use a semicolon. ".length);
      // The second click of a double click on Request changes can land here.
      fireEvent.click(sendButton());
      clock.now += 600;
      fireEvent.click(sendButton());
      fireEvent.click(sendButton());
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(evaluations()).toEqual([{ decision: "request_changes", text: "Use a semicolon." }]);
      expect(screen.getByText(/^Your request was sent\./)).toBeTruthy();
    });

    it.each([[true, 0], [false, 1]])("stays the same form while a person types, also when the window changes (opened in a large window: %s)", async (large, dialogs) => {
      let matches = large;
      const changed = new Set<() => void>();
      vi.stubGlobal("matchMedia", () => ({ get matches() { return matches; }, addEventListener: (_: string, f: () => void) => changed.add(f), removeEventListener: (_: string, f: () => void) => changed.delete(f) }));
      const resize = (next: boolean) => act(() => { matches = next; for (const f of [...changed]) f(); });
      await open();
      fireEvent.click(barButton("Request changes"));
      const typed = field();
      typed.focus();
      fireEvent.change(typed, { target: { value: "Hello world." } });
      typed.setSelectionRange(5, 5);
      fireEvent.select(typed);
      for (const next of [!large, large]) {
        resize(next);
        expect(screen.queryAllByRole("alertdialog")).toHaveLength(dialogs);
        expect(field()).toBe(typed);
        expect(document.activeElement).toBe(typed);
        expect(typed.value).toBe("Hello world.");
        expect([typed.selectionStart, typed.selectionEnd]).toEqual([5, 5]);
      }
      // The next time it opens where the window has room for it.
      resize(!large);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(barButton("Request changes"));
      expect(screen.queryAllByRole("alertdialog")).toHaveLength(1 - dialogs);
      expect(field().value).toBe("Hello world.");
    });

    it("stays the same form when a notice takes its room", async () => {
      const measures = new Set<() => void>();
      vi.stubGlobal("ResizeObserver", class { constructor(measure: () => void) { measures.add(measure); } observe() {} unobserve() {} disconnect() {} });
      const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
      await open();
      fireEvent.click(barButton("Request changes"));
      const typed = field();
      typed.focus();
      fireEvent.change(typed, { target: { value: "Hello world." } });
      height.mockReturnValue(368);
      act(() => { for (const measure of [...measures]) measure(); });
      expect(screen.queryAllByRole("alertdialog")).toHaveLength(0);
      expect(field()).toBe(typed);
      expect(document.activeElement).toBe(typed);
      // It takes the room of the evidence, so that it does not cover its own buttons.
      expect(screen.getByTestId("decision-bar").dataset.tight).toBe("true");
      height.mockReturnValue(700);
      act(() => { for (const measure of [...measures]) measure(); });
      expect(screen.getByTestId("decision-bar").dataset.tight).toBeUndefined();
      vi.restoreAllMocks();
    });

    it.each([[368, 1], [567, 0]])("opens as a dialog when the page has %i px for the evidence and the form together: %i", async (height, dialogs) => {
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
      await open();
      fireEvent.click(barButton("Request changes"));
      expect(screen.queryAllByRole("alertdialog")).toHaveLength(dialogs);
      expect(field().value).toBe("");
      vi.restoreAllMocks();
    });

    it("says in the dialog that the evidence did not load, and still sends the request", async () => {
      small();
      const view = await open();
      const dialog = openForm();
      expect(within(dialog).queryByTestId("evidence-refreshing")).toBeNull();
      const fetched = globalThis.fetch;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => (url === "/api/runs/r1/evidence" ? new Response(JSON.stringify({ error: "restarting" }), { status: 500 }) : fetched(url, init)));
      event(view, 9);
      await waitFor(() => expect(within(dialog).getByText(/did not load/)).toBeTruthy());
      fireEvent.change(field(), { target: { value: "Use a semicolon." } });
      expect(sendButton().disabled).toBe(false);
    });

    it("stays open with the text when the server refuses it or a new tree arrives, and says the refusal once", async () => {
      small();
      evaluateReply = () => ({ status: 409, body: { error: "The session is still working." } });
      const view = await open();
      const dialog = openForm();
      fireEvent.change(field(), { target: { value: "Use a semicolon." } });
      fireEvent.click(sendButton());
      expect((await within(dialog).findByRole("alert")).textContent).toBe("The session is still working.");
      expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
      pack = basePack({ tree: "fff0000fff0000" });
      event(view, 9);
      await waitFor(() => expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers tree fff0000"));
      expect(ended()).toBeNull();
      expect(field().value).toBe("Use a semicolon.");
      expect(sendButton().disabled).toBe(false);
    });

    it("closes when the run needs no decision any more, does not open again by itself, and keeps the text", async () => {
      small();
      const view = await open();
      openForm();
      fireEvent.change(field(), { target: { value: "Use a semicolon." } });
      act(() => view.socket.receive({ type: "run", run: ticketRun({ state: "running" }) }));
      act(() => view.socket.receive({ type: "run", run: ticketRun() }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Go to the decision" })).toBeTruthy());
      decide();
      await waitFor(() => expect(barButton("Request changes")).toBeTruthy());
      expect(screen.queryByRole("alertdialog")).toBeNull();
      openForm();
      expect(field().value).toBe("Use a semicolon.");
    });
  });

  it("shows a one-click Approve and Retry as not available while they ignore a click, and keeps the focus on them", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      pack = basePack({ ...clean, delivery: { ok: false, failed_step: "push", error: "protected" } });
      await open(ticketRun({ state: "needs_attention", stage: "deliver" }));
      const buttons = () => [barButton("Approve and deliver"), screen.getByRole("button", { name: "Retry the delivery" })];
      const off = () => buttons().map((b) => b.getAttribute("aria-disabled") === "true" && b.classList.contains("opacity-40"));
      fireEvent.click(barButton("Discard"));
      clock.frozen = true;
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(off()).toEqual([true, true]);
      for (const b of buttons()) {
        expect((b as HTMLButtonElement).disabled).toBe(false);
        fireEvent.click(b);
      }
      expect(evaluations()).toEqual([]);
      clock.now += 520;
      act(() => void vi.advanceTimersByTime(520));
      expect(off()).toEqual([false, false]);
      fireEvent.click(barButton("Approve and deliver"));
      await waitFor(() => expect(evaluations()).toHaveLength(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a press on Yes take the focus during the quiet time", async () => {
    await open();
    clock.frozen = true;
    fireEvent.click(barButton("Approve and deliver"));
    const yes = screen.getByRole("button", { name: "Yes, approve and deliver" });
    // A browser moves the focus on a press unless its default is prevented; fireEvent gives false then.
    expect(fireEvent.mouseDown(yes)).toBe(false);
    clock.now += 600;
    expect(fireEvent.mouseDown(yes)).toBe(true);
  });

  describe("a blocker that went to a fix round", () => {
    const found = { severity: "blocker" as const, title: "Support staff can change orders", detail: "no role check", file: "src/cli.py", line: 47 };
    const sent = (later_reviews: { review: number; blockers: number }[], fix = 1, review = 1) => ({ fix, review, blockers: [found], later_reviews, same_tree: false });
    const clean = { fix_rounds: 0, report: { summary: "Done.", open_decisions: [] }, review: { summary: "", findings: [] } };
    const part = () => within(screen.getByTestId("review")).getByTestId("sent-to-fix");

    it("says that no blocker was reported since, and never that it is fixed", async () => {
      pack = basePack({ ...clean, blockers_sent_to_fix: [sent([{ review: 2, blockers: 0 }])] });
      await open(ticketRun(), "evaluate");
      expect(screen.getByTestId("verdict").textContent).toBe("Check passed. An earlier review found 1 blocker. No blocker was reported after review fix round 1. Before you approve: 1 question.");
      expect(tile("Review").textContent).toBe("ReviewNo blocker 0 findings in the last review, 1 earlier blocker, none reported since");
      expect(tile("Fix rounds").textContent).toBe("Fix rounds0 of 3 for gate failures, and 1 after a review");
      expect(screen.getByTestId("facts").textContent).toContain("0 of 3 for gate failures, and 1 after a review");
      expect(part().textContent).toContain("No blocker after review fix round 1");
      expect(part().textContent).toContain("Found by review 1. Review 2 reported no blocker after this fix round. This fix round changed something, but that is no proof that it answered the review.");
      expect(screen.getByTestId("evaluation-scroll").textContent).not.toMatch(/fixed/i);
      expect(within(part()).getByText(found.title)).toBeTruthy();
      expect(within(part()).getByText("src/cli.py:47").tagName).toBe("SPAN");
      expect(document.body.textContent).not.toContain("no fix was needed");
    });

    it("is never called fixed when a later review reported a blocker", async () => {
      pack = basePack({ ...clean, review: { summary: "", findings: [found] }, blockers_sent_to_fix: [sent([{ review: 2, blockers: 1 }])] });
      await open(ticketRun({ state: "needs_attention" }), "evaluate");
      expect(screen.getByTestId("verdict").textContent).toContain("The reviewer found 1 blocker. An earlier review found 1 blocker, sent to a fix round.");
      expect(tile("Review").textContent).toContain("1 earlier blocker, sent to a fix");
      expect(part().textContent).toContain("Sent to review fix round 1");
      expect(part().textContent).toContain("After this fix round, review 2 reported 1 blocker.");
      expect(screen.getByTestId("evaluation-scroll").textContent).not.toMatch(/fixed/i);
    });

    it("is not called fixed without a valid review after it", async () => {
      pack = basePack({ ...clean, review: undefined, blockers_sent_to_fix: [sent([])] });
      await open(ticketRun({ state: "needs_attention" }), "evaluate");
      expect(part().textContent).toContain("No valid review ran after this fix round, so nothing shows that it worked.");
      expect(screen.getByTestId("verdict").textContent).toContain("This change has no review. An earlier review found 1 blocker, sent to a fix round.");
      expect(tile("Review").textContent).toBe("ReviewNone not for this change, 1 earlier blocker, sent to a fix");
      expect(screen.getByTestId("review").textContent).not.toContain("did not run");
      expect(screen.getByTestId("evaluation-scroll").textContent).not.toMatch(/fixed/i);
    });

    it("is not called fixed when the change is another one since the later review", async () => {
      pack = basePack({ ...clean, review: undefined, blockers_sent_to_fix: [sent([{ review: 2, blockers: 0 }])] });
      await open(ticketRun({ state: "needs_attention" }), "evaluate");
      expect(part().textContent).toContain("Review 2 reported no blocker after this fix round, but no valid review read this change.");
      expect(part().textContent).toContain("Sent to review fix round 1");
    });

    it("asks to read the blockers when the fix round left the change as it was", async () => {
      const two = { ...sent([{ review: 2, blockers: 0 }]), blockers: [found, { ...found, title: "The export leaks names" }], same_tree: true };
      pack = basePack({ ...clean, blockers_sent_to_fix: [two] });
      await open(ticketRun(), "evaluate");
      expect(screen.getByTestId("verdict").textContent).toBe("Check passed. An earlier review found 2 blockers. No blocker was reported after review fix round 1. After review fix round 1, the change was the same as before it. Before you approve: 1 question.");
      expect(screen.getByTestId("verdict").getAttribute("data-tone")).toBe("attention");
      expect(tile("Review").textContent).toContain("2 earlier blockers, none reported since");
      expect(part().textContent).toContain("After this fix round, the change was the same as before it.");
      expect(within(part()).getByText("The export leaks names")).toBeTruthy();
    });

    it.each([[true, "After this fix round, the change was the same as before it."], [undefined, "It is not known whether this fix round changed anything."], [false, "This fix round changed something, but that is no proof that it answered the review."]])("asks before an approval, with the blockers, when same_tree is %s", async (same_tree, words) => {
      const answered = { fix: 1, review: 1, blockers: [found], later_reviews: [{ review: 2, blockers: 0 }] };
      pack = basePack({ ...clean, blockers_sent_to_fix: [same_tree === undefined ? answered : { ...answered, same_tree }] });
      await open(ticketRun(), "evaluate");
      expect(screen.getByTestId("check-before").textContent).toContain(words);
      fireEvent.click(barButton("Approve and deliver"));
      expect(evaluations()).toEqual([]);
      const items = within(screen.getByTestId("approve-confirm")).getByTestId("open-items");
      expect(items.textContent).toContain(words);
      expect(items.textContent).toContain("Support staff can change orders src/cli.py:47");
      fireEvent.click(screen.getByRole("button", { name: "Yes, approve and deliver" }));
      await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678", confirmed_disputes: [1] }]));
    });

    it.each([[true, "Yes, deliver", {}], [false, "Yes, deliver anyway", { override: true }]])("asks before a failed delivery is tried again, gates passed: %s", async (gates_passed, yes, more) => {
      pack = basePack({ ...clean, gates_passed, delivery: { ok: false, failed_step: "push", error: "rejected" }, blockers_sent_to_fix: [{ ...sent([{ review: 2, blockers: 0 }]), same_tree: true }] });
      await open(ticketRun({ state: "needs_attention", stage: "deliver" }), "evaluate");
      fireEvent.click(screen.getByRole("button", { name: "Retry the delivery" }));
      expect(evaluations()).toEqual([]);
      expect(within(screen.getByTestId("retry-confirm")).getByTestId("open-items").textContent).toContain("Support staff can change orders");
      fireEvent.click(screen.getByRole("button", { name: yes }));
      await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", ...more, tree: "abc1234def5678", confirmed_disputes: [1] }]));
    });

    it("does not say that a review read this change when the session worked after it", async () => {
      pack = basePack({ ...clean, gates_passed: false, blockers_sent_to_fix: [sent([{ review: 2, blockers: 0 }])] });
      await open(ticketRun(), "evaluate");
      expect(part().querySelector("[data-state]")?.getAttribute("data-state")).toBe("change_not_reviewed");
      expect(part().textContent).toContain("but no valid review read this change.");
      expect(screen.getByTestId("verdict").textContent).toContain("An earlier review found 1 blocker, sent to a fix round.");
    });

    it("stays in the verdict while the change with the new base is not checked", async () => {
      pack = basePack({ ...clean, review: undefined, tree: undefined, diff: undefined, gates_passed: false, base_merges: [{ state: "merged", from_base_sha: "b0", base_sha: "b1", delivered_commit: "c1", rounds: [] }], blockers_sent_to_fix: [sent([{ review: 2, blockers: 0 }])] });
      await open(ticketRun({ state: "needs_attention" }), "evaluate");
      expect(screen.getByTestId("verdict").textContent).toBe("The new base is merged into the run branch, and Check did not run on that change yet. An earlier review found 1 blocker, sent to a fix round.");
    });

    it("says per fix round what the later reviews reported", async () => {
      pack = basePack({ ...clean, blockers_sent_to_fix: [sent([{ review: 2, blockers: 0 }, { review: 3, blockers: 1 }, { review: 4, blockers: 0 }]), sent([{ review: 4, blockers: 0 }], 2, 3)] });
      await open(ticketRun(), "evaluate");
      expect([...part().querySelectorAll("[data-state]")].map((e) => e.getAttribute("data-state"))).toEqual(["blocker_after", "no_blocker_since"]);
      expect(part().textContent).toContain("After this fix round, review 3 reported 1 blocker. Review 4 reported none.");
      expect(screen.getByTestId("verdict").textContent).toContain("Earlier reviews found 2 blockers. No blocker was reported after review fix round 2.");
    });
  });

  describe("a review that the run did not use", () => {
    const found = { severity: "blocker" as const, title: "Support staff can change orders", detail: "no role check", file: "src/cli.py", line: 47 };
    const clean = { fix_rounds: 0, report: { summary: "Done.", open_decisions: [] }, review: { summary: "", findings: [] } };
    const unused = { fix: 1, review: 1, blockers: [found], later_reviews: [{ review: 2, blockers: 0 }], not_sent: true as const };
    const part = () => within(screen.getByTestId("review")).getByTestId("sent-to-fix");

    it("shows its blocker, counts no fix round and asks before an approval", async () => {
      pack = basePack({ ...clean, blockers_sent_to_fix: [unused] });
      await open(ticketRun(), "evaluate");
      expect(screen.getByTestId("verdict").textContent).toBe("Check passed. Review 1 found 1 blocker, and the run did not use it. Before you approve: 1 question.");
      expect(tile("Review").textContent).toBe("ReviewNo blocker 0 findings in the last review, 1 review not used");
      expect(tile("Fix rounds").textContent).toBe("Fix rounds0 of 3 no fix was needed");
      expect(part().textContent).toContain("Review 1 not usedThe run was stopped, or went on, without using this review, so no session was told of it. Review 2 reported no blocker after it.");
      expect(part().textContent).not.toContain("fix round");
      expect(screen.getByTestId("check-before").textContent).toContain("Review 1 found 1 blocker. The run was stopped, or went on, without using this review, so no session was told of it. It may still be open, and no later review was told about it:");
      fireEvent.click(barButton("Approve and deliver"));
      expect(evaluations()).toEqual([]);
      expect(within(screen.getByTestId("approve-confirm")).getByTestId("open-items").textContent).toContain("Support staff can change orders src/cli.py:47");
      fireEvent.click(screen.getByRole("button", { name: "Yes, approve and deliver" }));
      await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678", confirmed_disputes: [1] }]));
    });

    it("has its own words for a review that went to a person", async () => {
      pack = basePack({ ...clean, blockers_sent_to_fix: [{ ...unused, to_person: true }] });
      await open(ticketRun(), "evaluate");
      expect(screen.getByTestId("verdict").textContent).toBe("Check passed. Review 1 found 1 blocker, and a person sent the run on after it. Before you approve: 1 question.");
      expect(tile("Review").textContent).toContain("1 review sent to a person");
      expect(part().textContent).toContain("Review 1 sent to a personThe run stopped for a person with this review, and a person sent it on. It is not known whether a session was told of it. Review 2 reported no blocker after it.");
      expect(screen.getByTestId("check-before").textContent).toContain("It may still be open, and no later review was told about it:");
      expect(screen.getByTestId("evaluation-scroll").textContent).not.toMatch(/not used|no session was told|did not use/);
    });

    it("says that nobody knows whether an unreadable report had a blocker", async () => {
      pack = basePack({ ...clean, blockers_sent_to_fix: [{ ...unused, blockers: [], unreadable: true }] });
      await open(ticketRun(), "evaluate");
      expect(screen.getByTestId("verdict").textContent).toContain("Review 1 gave a report that could not be read, and the run did not use it.");
      expect(screen.getByTestId("check-before").textContent).toContain("Its report could not be read, so it is not known whether it found a blocker.");
      expect(screen.getByTestId("evaluation-scroll").textContent).not.toContain("0 blockers");
    });
  });

  it("the page of the review starts with its result and shows every finding with its text formatted", () => {
    const review = {
      summary: "Works, **but** see below.",
      findings: [
        { severity: "minor" as const, title: "A name", detail: "Rename `x`." },
        { severity: "blocker" as const, title: "Charges `twice`", detail: "1. pay\n2. pay again" },
      ],
    };
    render(<FindingsSection pack={basePack({ review })} links={false} />);
    expect(screen.getByTestId("review-lead").textContent).toBe("The reviewer found 1 blocker and 1 minor finding");
    const rows = [...document.querySelectorAll("[data-severity]")];
    expect(rows.map((r) => r.getAttribute("data-severity"))).toEqual(["blocker", "minor"]);
    expect(rows[0]?.querySelectorAll("ol > li")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Show as written" }));
    expect(rows[0]?.textContent).toContain("Charges `twice`");
    expect(rows[0]?.textContent).toContain("1. pay\n2. pay again");
  });

  it("shows a finding with an unknown severity as a note with its own word", () => {
    // The protocol parse refuses such a pack today; the page must still not crash on one.
    render(<FindingsSection pack={basePack({ review: { summary: "", findings: [{ severity: "critical" as never, title: "A new kind of finding", detail: "" }] } })} />);
    fireEvent.click(within(screen.getByTestId("review")).getByRole("button", { name: /Show 1 more/ }));
    const row = within(screen.getByTestId("review")).getByText("A new kind of finding").closest("li") as HTMLElement;
    expect(row.textContent).toContain("critical");
  });

  it("opens the gate table when a new round does not pass, and keeps a table the person opened", () => {
    const view = render(<GatesSection pack={basePack({ gates_passed: false, latest: round(1, false), rounds: [round(1, false)] })} />);
    const toggle = () => screen.getByRole("button", { name: /gate table/ });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    view.rerender(<GatesSection pack={basePack({ gates_passed: false, latest: round(2, false), rounds: [round(1, false), round(2, false)] })} />);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    view.rerender(<GatesSection pack={basePack({ latest: round(3, true), rounds: [round(1, false), round(2, false), round(3, true)] })} />);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle());
    view.rerender(<GatesSection pack={basePack({ latest: round(4, true), rounds: [round(1, false), round(2, false), round(3, true), round(4, true)] })} />);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("shows a continued remote branch, its earlier commits and the pull request that gets a new title, before the decision", async () => {
    pack = basePack({
      branch: "feature/GH-12",
      remote_branches: [{ found: true, sha: "0123456789abcdef", fetched: true, fast_forward: false, continued: true, ahead: 2, change_request_url: "https://github.com/acme/solar/pull/40" }],
      branch_choices: [{ decision: "use_remote_branch" }],
    });
    await open();
    const warnings = screen.getByTestId("check-before");
    const continued = within(warnings).getByTestId("continued-branch").textContent ?? "";
    expect(continued).toContain("2 commits");
    expect(continued).toContain("https://github.com/acme/solar/pull/40");
    expect(within(warnings).getByTestId("remote-branch").textContent).toContain("A person chose to continue it");
    // One row, not the short item and the note both.
    expect(warnings.querySelectorAll('[data-kind="remote_branch"]')).toHaveLength(1);
    expect(warnings.compareDocumentPosition(screen.getByTestId("decision-column")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("approves a clean pack with one click", async () => {
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "Added the flag.", open_decisions: [] } });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.queryByTestId("approve-confirm")).toBeNull();
    await waitFor(() => expect(evaluations()).toHaveLength(1));
  });

  it("shows the server's 409 text as it is", async () => {
    evaluateReply = () => ({ status: 409, body: { error: "The run is delivering; it cannot be evaluated now." } });
    await open();
    approve();
    expect(await screen.findByText("The run is delivering; it cannot be evaluated now.")).toBeTruthy();
  });

  it("shows a failed delivery from the pack and retries it by approving again", async () => {
    pack = basePack({ delivery: { ok: false, failed_step: "push", error: "remote: protected branch" } });
    await open(ticketRun({ state: "needs_attention", stage: "deliver", attention_reason: "The delivery failed." }));
    const failed = await screen.findByTestId("delivery-failed");
    expect(failed.textContent).toContain("It failed at the push: ");
    expect(failed.textContent).toContain("remote: protected branch");
    fireEvent.click(within(failed).getByRole("button", { name: "Retry the delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, deliver" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("asks for the second confirmation before it retries a delivery whose gates did not pass", async () => {
    pack = basePack({ gates_passed: false, latest: round(2, false), rounds: [round(2, false)], delivery: { ok: false, failed_step: "pr", error: "gh failed" } });
    await open(ticketRun({ state: "needs_attention", stage: "deliver" }));
    const failed = await screen.findByTestId("delivery-failed");
    fireEvent.click(within(failed).getByRole("button", { name: "Retry the delivery" }));
    expect(evaluations()).toEqual([]);
    const confirm = screen.getByTestId("retry-confirm");
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(evaluations()).toEqual([]);
    fireEvent.click(within(screen.getByTestId("delivery-failed")).getByRole("button", { name: "Retry the delivery" }));
    fireEvent.click(within(screen.getByTestId("retry-confirm")).getByRole("button", { name: "Yes, deliver anyway" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", override: true, tree: "abc1234def5678" }]));
  });

  it("offers no retry when new work started after a failed delivery", async () => {
    pack = basePack({ delivery: { ok: false, failed_step: "push", error: "old" } });
    await open(ticketRun({ state: "needs_attention", stage: "implement" }));
    expect(screen.queryByTestId("delivery-failed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry the delivery" })).toBeNull();
  });

  it("shows the tree that an approval delivers", async () => {
    await open();
    expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers tree abc1234");
  });

  it("says before the decision that the run started from the local copy", async () => {
    pack = basePack({ unfetched_bases: [{ base_ref: "main", base_sha: "5e1d0c4a9b7f", error: "could not resolve host" }] });
    await open();
    const note = within(screen.getByTestId("check-before")).getByTestId("unfetched-base");
    expect(note.textContent).toContain("The run started from the local copy of the default branch");
    expect(note.textContent).toContain("main at 5e1d0c4 (could not resolve host)");
    expect(note.compareDocumentPosition(screen.getByTestId("decision-column")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("lists the files that changed while the gates ran", async () => {
    pack = basePack({ changed_during_gates: ["__snapshots__/a.snap", "coverage.xml"] });
    await open();
    const note = screen.getByTestId("changed-during-gates");
    expect(note.textContent).toContain("These files changed while the gates ran. They are not delivered:");
    expect(within(note).getByText("coverage.xml")).toBeTruthy();
  });

  it("warns when the run branch was already on the remote, with its open pull request, and says nothing otherwise", async () => {
    pack = basePack({ remote_branches: [{ found: false }] });
    await open();
    see("checks");
    expect(screen.queryByTestId("remote-branch")).toBeNull();
    cleanup();
    pack = basePack({ branch: "feature/GH-12", remote_branches: [{ found: true, sha: "0123456789abcdef", fetched: true, fast_forward: true, change_request_url: "https://github.com/acme/solar/pull/40" }] });
    await open();
    see("checks");
    const note = screen.getByTestId("remote-branch");
    expect(note.textContent).toContain("The branch feature/GH-12 already existed on the remote when the run was prepared.");
    expect(note.textContent).toContain(". The push of the delivery will move that branch forward, and its open pull request will get the new title and body.");
    expect(note.textContent).not.toContain("refused");
    expect(within(note).getByRole("link", { name: "https://github.com/acme/solar/pull/40" }).getAttribute("href")).toBe("https://github.com/acme/solar/pull/40");
    cleanup();
    pack = basePack({ remote_branches: [{ found: true, sha: "0123456789abcdef", fetched: true, fast_forward: false }] });
    await open();
    see("checks");
    expect(screen.getByTestId("remote-branch").textContent).toContain("The push of the delivery will be refused while that branch holds other commits.");
    cleanup();
    pack = basePack({ remote_branches: [{ repo: "web", found: false, error: "could not look for feature/GH-12 on origin: git ls-remote: timed out" }] });
    await open();
    see("checks");
    expect(screen.getByTestId("remote-branch").textContent).toBe("web: not checked (could not look for feature/GH-12 on origin: git ls-remote: timed out)");
  });

  it("lists the instruction files and skills the agent was told, with source, hash and text, and nothing for a pack without them", async () => {
    await open();
    expect(screen.queryByTestId("agent-context")).toBeNull();
    cleanup();
    pack = basePack({
      agent_context: {
        items: [
          { kind: "instruction", name: "AGENTS.md", source: "repo", path: "AGENTS.md", sha256: "a1b2c3d4e5f6a7b8c9d0", bytes: 14, text: "# <b>rules</b>" },
          { kind: "instruction", name: "AGENTS.md", source: "kit", path: "../AGENTS.md", sha256: "ffeeddccbbaa99887766", bytes: 10, text: "kit rules\n" },
          { kind: "skill", name: "conventions", source: "declared_repo", path: ".claude/skills/conventions", sha256: "0011223344556677", bytes: 9, text: "be brief\n", truncated: true, files: [{ path: "SKILL.md", sha256: "9988776655443322", bytes: 9 }] },
          { kind: "skill", name: "notes", source: "declared_global", path: ".claude/skills/notes", sha256: "", bytes: 0, note: "not a plain folder; not read" },
        ],
        skipped: [{ name: "lint", source: "declared_global", reason: "the repo has its own skill of this name" }],
        incomplete: true,
      },
    });
    await open();
    const card = screen.getByTestId("agent-context");
    expect(card.textContent).toContain("2 instruction files, 2 skills");
    const items = within(card).getAllByTestId("context-item");
    expect(items.map((item) => within(item).getByTestId("context-source").textContent)).toEqual(["repo", "worker kit", "declared for this repo", "declared for all repos"]);
    expect(items[0]?.textContent).toContain("a1b2c3d4e5f6");
    // The text of a repo is shown as text, never as markup.
    expect(within(items[0] as HTMLElement).getByTestId("context-text").textContent).toBe("# <b>rules</b>");
    expect((items[0] as HTMLElement).querySelector("b")).toBeNull();
    expect(items[2]?.textContent).toContain("SKILL.md 9 bytes");
    expect(items[2]?.textContent).toContain("The text is cut at a size limit.");
    expect(items[3]?.textContent).toContain("not a plain folder; not read");
    expect(items[3]?.textContent).toContain("The runner did not send the text.");
    expect(screen.getByTestId("context-skipped").textContent).toContain("lint (declared for all repos): the repo has its own skill of this name.");
    expect(card.textContent).toContain("The list is not complete");
  });

  it("says next to the gates what the repo's sandbox settings opened, and nothing when they opened nothing", async () => {
    await open();
    expect(screen.queryByTestId("sandbox-opened")).toBeNull();
    cleanup();
    pack = basePack({ sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches", ".m2/repository"], network_off: true } });
    await open();
    const note = screen.getByTestId("sandbox-opened");
    expect(note.textContent).toContain("gates.json changes the gate sandbox for this repo.");
    expect(note.textContent).toContain("Gate code could read:~/tools/sdk");
    expect(note.textContent).toContain("Gate code could write (files stay on the worker after the run):~/.gradle/caches~/.m2/repository");
    expect(note.textContent).toContain("The gates of this repo ran without the network.");
    cleanup();
    pack = basePack({ sandbox_rounds: undefined, sandbox_opened: { home_ro: [], home_rw: [".gradle/caches"], network_off: false } });
    await open();
    expect(screen.getByTestId("sandbox-opened").textContent).not.toContain("could read");
    expect(screen.getByTestId("sandbox-opened").textContent).not.toContain("without the network");
    expect(screen.getByTestId("sandbox-opened").textContent).toContain("As the run was prepared.");
  });

  it("names the gate rounds that opened each folder, and the rounds that ran without the gate sandbox", async () => {
    pack = basePack({
      sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: true },
      sandbox_rounds: [
        { round: 0, home_ro: ["tools/sdk"], home_rw: [], network_off: true, gate_sandbox: true },
        { round: 1, home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: false, gate_sandbox: true },
        { round: 2, home_ro: [], home_rw: [], network_off: false, gate_sandbox: false },
      ],
    });
    await open();
    const note = screen.getByTestId("sandbox-opened");
    expect(note.textContent).toContain("Gate code could read:~/tools/sdk (rounds 0, 1)");
    expect(note.textContent).toContain("~/.gradle/caches (round 1)");
    expect(note.textContent).toContain("The gates of round 0 ran without the network.");
    expect(note.textContent).toContain("The gates of round 2 ran without the gate sandbox.");
    expect(note.textContent).not.toContain("As the run was prepared.");
    cleanup();
    pack = basePack({
      sandbox_rounds: [
        { round: 0, home_ro: [], home_rw: [], network_off: false, gate_sandbox: false },
        { round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: false },
      ],
    });
    await open();
    expect(screen.getByTestId("sandbox-opened").textContent).toBe("This worker ran the gates without the gate sandbox.");
    cleanup();
    pack = basePack({ sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true }] });
    await open();
    expect(screen.queryByTestId("sandbox-opened")).toBeNull();
    cleanup();
    pack = basePack({ sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true, gate_net: "proxy", gate_cache: "overlay" }] });
    await open();
    expect(screen.queryByTestId("sandbox-opened")).toBeNull();
  });

  it("names the targets that the worker opens to the gates, not for gates without the network", async () => {
    const round = { home_ro: [], home_rw: [], gate_sandbox: true, gate_net: "proxy" as const, gate_allow: ["10.1.2.3:5432 (as 127.0.0.1:15432)"] };
    pack = basePack({ sandbox_rounds: [{ round: 1, network_off: false, ...round }] });
    await open();
    expect(screen.getByTestId("gate-allow").textContent).toContain("10.1.2.3:5432 (as 127.0.0.1:15432)");
    expect(screen.queryByTestId("sandbox-opened")).toBeNull();
    cleanup();
    pack = basePack({ sandbox_rounds: [{ round: 1, network_off: true, ...round }] });
    await open();
    expect(screen.queryByTestId("gate-allow")).toBeNull();
  });

  it("says when the gates used the worker's network or its shared caches", async () => {
    pack = basePack({
      sandbox_rounds: [
        { round: 0, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true, gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" },
        { round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true, gate_net: "host", gate_cache: "shared" },
      ],
    });
    await open();
    const note = screen.getByTestId("sandbox-opened").textContent;
    expect(screen.getByTestId("sandbox-net-fallback").textContent).toContain("Gate network: host (proxy unavailable). The gates of round 0 could reach the services on the worker's loopback address.");
    expect(note).toContain("Gate network: host. The gates of round 1 could reach");
    expect(note).toContain("Tool caches: shared. The gates of round 1 could leave files");
  });

  it("says when setup used the worker's network, and never says it of gates that ran without the network", async () => {
    pack = basePack({
      setup_sandbox: { gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" },
      sandbox_rounds: [{ round: 0, home_ro: [], home_rw: [], network_off: true, gate_sandbox: true, gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" }],
    });
    await open();
    const note = screen.getByTestId("sandbox-net-fallback").textContent;
    expect(note).toContain("Gate network: host (proxy unavailable). The setup steps could reach the services on the worker's loopback address.");
    expect(note).not.toContain("The gates of round 0 could reach");
    cleanup();
    pack = basePack({ sandbox_rounds: [{ round: 0, home_ro: [], home_rw: [], network_off: true, gate_sandbox: true, gate_net: "host", gate_net_fallback: true }] });
    await open();
    expect(screen.queryByTestId("sandbox-net-fallback")).toBeNull();
  });

  it("names what the gate sandbox denied, the setting that would allow it, and whether the base commit named it too", async () => {
    const failed = round(1, false);
    const result = failed.results[0];
    if (!result) throw new Error("no result");
    result.sandbox_hints = [
      { kind: "hidden", certainty: "checked", target: "~/tools/data/in.csv", settings: [{ where: "gates.json", name: "sandbox.home_ro", value: "tools/data" }] },
      { kind: "read_only", certainty: "guess", target: "~/.nvm/bin", settings: [], no_setting: 'sandbox.home_rw: ".nvm/bin" holds programs or start files (~/.nvm) that run outside the sandbox, so it cannot be writable' },
      { kind: "no_network", certainty: "checked", target: "registry.npmjs.org", settings: [{ where: "worker", name: "BRT_SANDBOX_GATE_NET", value: "1" }] },
    ];
    const base = basePack().baseline;
    if (!base?.results[0]) throw new Error("no baseline");
    result.sandbox_hints.push({ kind: "read_only", certainty: "checked", target: "~/tools/sdk", settings: [{ where: "gates.json", name: "sandbox.home_rw", value: "tools/sdk", move_from: "sandbox.home_ro" }] });
    base.results[0] = {
      ...base.results[0],
      status: "failed",
      exit_code: 1,
      sandbox_hints: [
        { kind: "no_network", certainty: "checked", target: "registry.npmjs.org", settings: [] },
        { kind: "read_only", certainty: "checked", target: "~/tools/sdk", settings: [] },
      ],
    };
    pack = basePack({ gates_passed: false, latest: failed, rounds: [failed], baseline: base });
    await open(ticketRun({ state: "needs_attention" }), "evaluate");
    see("checks");
    const gates = screen.getByTestId("gates");
    expect(within(gates).getAllByText(/, sandbox$/)).toHaveLength(2);
    // The text of a result cell may wrap, so ", sandbox" never runs into the next column.
    for (const cell of within(gates).getAllByTestId("gate-result")) {
      expect(cell.className).not.toContain("whitespace-nowrap");
      expect(cell.querySelector('[class*="whitespace-nowrap"], [class*="truncate"]')).toBeNull();
    }
    fireEvent.click(within(gates).getByRole("button", { name: "Show the details of tests" }));
    const note = screen.getByTestId("sandbox-hints");
    const text = note.textContent ?? "";
    expect(text).toContain("This note does not change the result of the gate.");
    expect(text).toContain("which code written by the agent can print");
    const items = within(note).getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("data-hint"))).toEqual(["hidden", "read_only", "no_network", "read_only"]);
    const [hidden, guess, network, moved] = items.map((li) => li.textContent ?? "");
    expect(hidden).toContain("~/tools/data/in.csv Checked by the runner after the failure: it exists on the worker and is missing in the gate sandbox.");
    expect(hidden).toContain("The name comes from agent-written output; the gate may never have touched it.");
    expect(hidden).toContain("No setting is offered, because the base commit did not name it.");
    expect(hidden).not.toContain("Would allow it");
    expect(guess).toContain("Guess, from the error text only:");
    expect(guess).toContain("No setting opens it: sandbox.home_rw:");
    expect(network).toContain("Would allow it: set BRT_SANDBOX_GATE_NET=1 in the runner's environment on the worker.");
    expect(network).toContain("The base commit named it too.");
    expect(network).not.toContain("agent-written output");
    expect(moved).toContain('Would allow it: move "tools/sdk" from sandbox.home_ro to sandbox.home_rw in this repo\'s entry of agent-docs/gates.json.');
  });

  it("does not offer approve when the passed verdict is about an older change", async () => {
    pack = basePack({ gates_passed: false, latest: round(1, true) });
    await open(ticketRun({ state: "needs_attention" }));
    expect((screen.getByRole("button", { name: "Approve and deliver" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/The session worked after the last gate round/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve anyway…" })).toBeTruthy();
  });

  it("offers no override when no change was captured", async () => {
    pack = basePack({ gates_passed: false, tree: undefined, latest: undefined, rounds: [], diff: undefined });
    await open(ticketRun({ state: "needs_attention" }));
    expect(screen.getByText("There is no captured change to deliver. Let Check run once.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve anyway…" })).toBeNull();
  });

  it("disables approve while it reloads the evidence after the session worked again", async () => {
    const view = await open();
    const approve = () => screen.getByRole("button", { name: "Approve and deliver" }) as HTMLButtonElement;
    await waitFor(() => expect(approve().disabled).toBe(false));
    let release = () => {};
    evidenceGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    pack = basePack({ gates_passed: false });
    act(() => {
      view.socket.receive({ type: "event", event: stored(9, { type: "turn.ended", outcome: "success" }, { session_id: "s1" }) });
    });
    await screen.findByTestId("evidence-refreshing");
    expect(approve().disabled).toBe(true);
    act(() => release());
    await waitFor(() => expect(screen.queryByTestId("evidence-refreshing")).toBeNull());
    expect(approve().disabled).toBe(true);
    expect(within(tile("Check")).getByText("Out of date")).toBeTruthy();
  });

  it("reads the review problem from the details, not from the text", async () => {
    pack = basePack({ review: undefined, report_problems: ["the review of the code is missing"], report_problem_details: [{ stage: "implement", problem: "the review of the code is missing" }] });
    await open();
    expect(within(tile("Review")).getByText("None")).toBeTruthy();
    expect(tile("Review").textContent).toContain("not for this change");
    cleanup();
    pack = basePack({ review: undefined, report_problems: ["no json block"], report_problem_details: [{ stage: "review", problem: "no json block" }] });
    await open();
    expect(within(tile("Review")).getByText("Invalid")).toBeTruthy();
    expect(tile("Review").textContent).toContain("report not valid");
  });

  const badReport: Partial<EvidencePack> = { review: undefined, report_problems: ["no json block"], report_problem_details: [{ stage: "review", problem: "no json block" }] };
  it.each<[string, Partial<Run>, Partial<EvidencePack>, { tile: string; headline: string; section: string; warning: string | null }]>([
    ["the review runs", { state: "running", stage: "review" }, { review: undefined }, { tile: "Running not finished yet", headline: "The review is running.", section: "The review is running.", warning: null }],
    ["a new round works", { state: "running", stage: "implement" }, { review: undefined, gates_passed: false }, { tile: "Not yet starts after the gates pass", headline: "This change has no review yet.", section: "This change has no review yet.", warning: null }],
    ["a fix works on the blockers of a review", { state: "running", stage: "fix" }, { review: undefined, gates_passed: false }, { tile: "Not yet starts after the gates pass", headline: "This change has no review yet.", section: "This change has no review yet.", warning: null }],
    ["the gates failed after the fix of a review blocker", { state: "needs_attention", stage: "gates" }, { review: undefined, gates_passed: false }, { tile: "None not for this change", headline: "This change has no review.", section: "This change has no review.", warning: "No review: nobody but you reads this change." }],
    ["a review did not finish and a person approved", { state: "delivered", stage: "deliver" }, { review: undefined }, { tile: "None not for this change", headline: "This change has no review.", section: "This change has no review.", warning: "No review: nobody but you reads this change." }],
    ["the review ended without a valid report", { state: "needs_attention", stage: "review" }, badReport, { tile: "Invalid report not valid", headline: "The review gave no valid report.", section: "There is no valid review.", warning: "The review gave no valid report. Nobody but you reads this change." }],
    ["the review was stopped", { state: "needs_attention", stage: "review" }, { review: undefined }, { tile: "None did not finish", headline: "The review did not finish.", section: "The review started and did not finish.", warning: "The review did not finish. Nobody but you reads this change." }],
    ["the run waits without a review", { state: "to_evaluate", stage: "evaluate" }, { review: undefined }, { tile: "None not for this change", headline: "This change has no review.", section: "This change has no review.", warning: "No review: nobody but you reads this change." }],
    ["the run ended without a review", { state: "discarded", stage: "evaluate" }, { review: undefined }, { tile: "None not for this change", headline: "This change has no review.", section: "This change has no review.", warning: "No review: nobody but you reads this change." }],
  ])("says what is true about a missing review when %s", async (_name, over, packOver, want) => {
    pack = basePack(packOver);
    await open(ticketRun(over), "evaluate");
    expect(tile("Review").textContent).toBe(`Review${want.tile}`);
    const verdict = screen.getByTestId("verdict").textContent ?? "";
    expect(verdict).toContain(want.headline);
    if (want.headline !== "This change has no review.") expect(verdict).not.toContain("This change has no review.");
    expect(screen.getByTestId("review").textContent).toContain(want.section);
    expect(document.querySelector('[data-testid="check-before"] [data-kind="no_review"]')?.textContent ?? null).toBe(want.warning === null ? null : `Warning: ${want.warning}Show`);
  });

  it("names the preset of a run without a review next to the approval and in the facts", async () => {
    pack = basePack({ review: undefined, preset: QUICK_PRESET });
    await open(ticketRun({ preset: QUICK_PRESET }), "evaluate");
    expect(tile("Review").textContent).toBe("ReviewNone the preset has no review");
    expect(screen.getByTestId("preset-badge").textContent).toBe("Preset Quick");
    expect(screen.getByTestId("review").textContent).toContain("the preset of the run has none");
    expect(document.querySelector('[data-testid="check-before"] [data-kind="no_review"]')?.textContent).toBe("Warning: No review: preset Quick. Nobody but you reads this change.Show");
    expect(screen.getByTestId("facts").textContent).toContain("Quick. No review: a person must approve.");
  });

  it("shows the model and the cost limit that the run used, not only those of the preset", async () => {
    const preset = { ...FULL_PRESET, id: "own-a1b2", name: "Own", max_cost_usd: 8, model: "haiku" };
    pack = basePack({ preset });
    await open(ticketRun({ preset, model: "haiku", limits: { max_cost_usd: 8 } }), "evaluate");
    expect(screen.getByTestId("fact-model").textContent).toContain("haiku, from the preset");
    expect(screen.getByTestId("fact-cost-limit").textContent).toContain("$8.00, from the preset");
    cleanup();
    await open(ticketRun({ preset, model: "sonnet", limits: { max_cost_usd: 9 } }), "evaluate");
    expect(screen.getByTestId("fact-model").textContent).toContain("sonnet instead of haiku, the value of the preset");
    expect(screen.getByTestId("fact-cost-limit").textContent).toContain("$9.00 instead of $8.00, the value of the preset");
  });

  it("shows the limits and the instructions of a preset", async () => {
    const preset = { ...FULL_PRESET, id: "own-a1b2", name: "Own", fix_rounds: 1, review_model: "opus", implement_instructions: "Write a <b>test</b>.", review_instructions: "Look at errors." };
    pack = basePack({ preset, fix_rounds: 1 });
    await open(ticketRun({ preset }), "evaluate");
    expect(tile("Fix rounds").textContent).toContain("1 of 1");
    expect(screen.getByTestId("preset-implement").textContent).toContain("Write a <b>test</b>.");
    expect(screen.getByTestId("preset-review").textContent).toContain("Look at errors.");
    expect(screen.getByTestId("facts").textContent).toContain("opus");
  });

  it("does not blame a check of the orchestrator while a new round works on a change that passed", async () => {
    pack = basePack({ gates_passed: false, review: undefined });
    await open(ticketRun({ state: "running", stage: "implement" }), "evaluate");
    expect(screen.getByTestId("gates").textContent).not.toContain("check of the orchestrator");
    cleanup();
    pack = basePack({ gates_passed: false, latest: { ...round(1, true), passed: false } });
    await open(ticketRun({ state: "needs_attention" }), "evaluate");
    expect(screen.getByTestId("gates").textContent).toContain("The round failed on a check of the orchestrator, not on a gate.");
  });

  it("shows the instructions of the run with the ticket", async () => {
    pack = basePack({ instructions: "Keep the old flag name." });
    await open();
    expect(screen.getByTestId("instructions").textContent).toContain("Keep the old flag name.");
    cleanup();
    pack = basePack();
    await open();
    expect(screen.queryByTestId("instructions")).toBeNull();
  });

  it("renders only web links", async () => {
    pack = basePack({ ticket: { repo: "o/solar", number: 12, title: "Add a csv flag", body: "x", url: "javascript:alert(1)" } });
    await open();
    expect(screen.queryByRole("link", { name: /open/ })).toBeNull();
  });

  it("reloads the evidence on a 409 to an approval and shows the server's text", async () => {
    evaluateReply = () => ({ status: 409, body: { error: "The run has a newer change than the one you looked at. Reload the evaluation." } });
    await open();
    const loads = () => calls.filter((c) => c.url === "/api/runs/r1/evidence").length;
    await waitFor(() => expect((screen.getByRole("button", { name: "Approve and deliver" }) as HTMLButtonElement).disabled).toBe(false));
    const before = loads();
    pack = basePack({ tree: "fedcba9876" });
    approve();
    expect(await screen.findByText("The run has a newer change than the one you looked at. Reload the evaluation.")).toBeTruthy();
    await waitFor(() => expect(loads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers tree fedcba9"));
    expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]);
  });

  it("draws every changed file: quoted names, unusual names, binary text, blocks off the list and files without content", async () => {
    const patch = [
      'diff --git "a/src/ut\\303\\257ls.ts" "b/src/ut\\303\\257ls.ts"',
      "--- a/src/ut\u00EFls.ts",
      '+++ "b/src/ut\\303\\257ls.ts"',
      "@@ -1 +1 @@",
      "-old utils",
      "+new utils",
      'diff --git "a/evil\\342\\200\\256txt.sh" "b/evil\\342\\200\\256txt.sh"',
      "--- /dev/null",
      '+++ "b/evil\\342\\200\\256txt.sh"',
      "@@ -0,0 +1 @@",
      "+rm -rf /",
      "diff --git a/logo.bin b/logo.bin",
      "--- a/logo.bin",
      "+++ b/logo.bin",
      "@@ -1 +1 @@",
      "-PNG old",
      "+PNG new",
      "diff --git a/stray.txt b/stray.txt",
      "--- a/stray.txt",
      "+++ b/stray.txt",
      "@@ -1 +1 @@",
      "+stray line",
      "",
    ].join("\n");
    const files = [
      { path: "src/ut\u00EFls.ts", status: "modified" as const, added: 1, removed: 1, binary: false },
      { path: "evil\u202Etxt.sh", status: "added" as const, added: 1, removed: 0, binary: false },
      { path: "logo.bin", status: "modified" as const, added: 1, removed: 1, binary: true },
      { path: "hidden.ts", status: "modified" as const, added: 3, removed: 0, binary: false },
    ];
    pack = basePack({ diff: { files, added: 6, removed: 2, patch, truncated: false } });
    await open();
    see("all-files");
    const change = screen.getByTestId("change");
    // Each file of the list shows its warnings before its diff is opened.
    expect(within(change).getByTestId("file-list").textContent).toContain("content not in the patch");
    expect(screen.getByTestId("check-before").textContent).toContain("1 changed file is not in the patch in full");
    showEveryDiff();
    expect(within(change).getByText("new utils")).toBeTruthy();
    expect(within(change).getByText("rm -rf /")).toBeTruthy();
    expect(within(change).getByText("PNG new")).toBeTruthy();
    expect(within(change).getByText("stray line")).toBeTruthy();
    expect(change.textContent).not.toContain("\u202E");
    expect(change.textContent).toContain("evil\\u202Etxt.sh");
    expect(within(change).getAllByTestId("unusual-name").length).toBeGreaterThan(0);
    expect(within(change).getByTestId("missing-content").textContent).toContain("The content of this file is not in the patch.");
    expect(within(change).getByTestId("missing-warning").textContent).toContain("1 changed file is not in the patch in full");
    expect(within(change).getByTestId("extra-warning")).toBeTruthy();
    expect(change.textContent).toContain("binary, shown as text");
    expect(within(tile("Change")).getByText("1 file not shown")).toBeTruthy();
  });

  it("says what a cut patch hides and does not point to a branch", async () => {
    const files = [
      { path: "src/cli.py", status: "modified" as const, added: 1, removed: 0, binary: false },
      { path: "src/after.py", status: "added" as const, added: 900, removed: 0, binary: false },
    ];
    pack = basePack({ gates_passed: false, diff: { files, added: 901, removed: 0, patch: basePack().diff?.patch ?? "", truncated: true } });
    await open(ticketRun({ state: "needs_attention" }));
    see("all-files");
    const note = screen.getByTestId("truncated");
    expect(note.textContent).toContain("1 of 2 files are not shown in full");
    expect(screen.getByTestId("unreadable-files").textContent).toContain("The patch was cut at the size limit");
    showEveryDiff();
    expect(note.textContent).toContain("src/cli.py");
    expect(note.textContent).not.toMatch(/branch/);
    expect(screen.getByTestId("missing-content").textContent).toContain("Not shown: the patch was cut at the size limit before this file.");
    const after = within(screen.getByTestId("file-list")).getByText("src/after.py").closest("li") as HTMLElement;
    expect(within(after).getByTestId("file-empty-mark").textContent).toBe("not shown: patch cut");
    const shown = within(screen.getByTestId("file-list")).getByText("src/cli.py").closest("li") as HTMLElement;
    expect(within(shown).queryByTestId("file-empty-mark")).toBeNull();
    expect(within(tile("Change")).getByText("1 file not shown")).toBeTruthy();
  });

  it("says in each file row why it shows no line", async () => {
    const files = [
      { path: "new.txt", status: "renamed" as const, added: 0, removed: 0, binary: false },
      { path: "img.png", status: "modified" as const, added: 0, removed: 0, binary: true },
      { path: "run.sh", status: "modified" as const, added: 0, removed: 0, binary: false },
      { path: "gone.txt", status: "deleted" as const, added: 0, removed: 3, binary: false },
    ];
    const patch = [
      "diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n",
      "diff --git a/img.png b/img.png\nindex 1..2 100644\nBinary files a/img.png and b/img.png differ\n",
      "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
    ].join("");
    pack = basePack({ diff: { files, added: 0, removed: 3, patch, truncated: false } });
    await open();
    const mark = (path: string) => within(within(screen.getByTestId("file-list")).getByText(path).closest("li") as HTMLElement).queryByTestId("file-empty-mark")?.textContent;
    expect(mark("new.txt")).toBe("renamed, no line changed");
    expect(mark("run.sh")).toBe("no line changed");
    expect(mark("gone.txt")).toBe("not shown: content not in the patch");
    const binary = within(screen.getByTestId("file-list")).getByText("img.png").closest("li") as HTMLElement;
    expect(binary.textContent).toContain("binary, no text in the patch");
  });

  it("shows the pull request once delivered", async () => {
    pack = basePack({ delivery: { ok: true, pr_url: "https://github.com/o/solar/pull/42" } });
    await open(ticketRun({ state: "delivered", pr_url: "https://github.com/o/solar/pull/42" }), "evaluate");
    await screen.findByTestId("delivered");
    expect(screen.getByTestId("pr-link").getAttribute("href")).toBe("https://github.com/o/solar/pull/42");
    expect(screen.queryByRole("button", { name: "Approve and deliver" })).toBeNull();
    expect(screen.queryByTestId("ticket-comment")).toBeNull();
  });

  it("says so when the runner's link was outside the repo's project, and shows no link", async () => {
    pack = basePack({ delivery: { ok: true, commit_sha: "f00ba47", link_refused: true } });
    await open(ticketRun({ state: "delivered" }), "evaluate");
    const banner = await screen.findByTestId("delivered");
    expect(screen.getByTestId("link-refused").textContent).toBe("The runner reported a link outside this repo's project; not shown.");
    expect(within(banner).queryByRole("link")).toBeNull();
  });

  it("says merge request for a run delivered on GitLab", async () => {
    const mr = "https://gitlab.example.com/g/sub/solar/-/merge_requests/42";
    pack = basePack({ delivery: { ok: true, pr_url: mr }, ticket_comment: { ok: true, tracker: "jira", ticket: "PROJ-123" } });
    await open(ticketRun({ state: "delivered", forge: "gitlab", pr_url: mr, pr_state: "open" }), "evaluate");
    const banner = await screen.findByTestId("delivered");
    expect(banner.textContent).toContain("The merge request is open. Nothing was merged.");
    expect(screen.getByTestId("ticket-comment").textContent).toBe("The runner added a comment with the merge request link to PROJ-123.");
    expect(banner.textContent).not.toMatch(/pull request/i);
  });

  it("shows the comment on the ticket after the delivery, and a failed one without changing the delivery", async () => {
    pack = basePack({
      delivery: { ok: true, pr_url: "https://github.com/o/solar/pull/42" },
      ticket_comment: { ok: true, tracker: "jira", ticket: "PROJ-123", url: "https://acme.atlassian.net/browse/PROJ-123?focusedCommentId=1" },
    });
    await open(ticketRun({ state: "delivered", pr_url: "https://github.com/o/solar/pull/42" }), "evaluate");
    const note = await screen.findByTestId("ticket-comment");
    expect(note.textContent).toBe("The runner added a comment with the pull request link to PROJ-123 (open).");
    expect(within(note).getByRole("link").getAttribute("href")).toBe("https://acme.atlassian.net/browse/PROJ-123?focusedCommentId=1");
    cleanup();

    pack = basePack({ delivery: { ok: true, pr_url: "https://github.com/o/solar/pull/42" }, ticket_comment: { ok: false, tracker: "jira", ticket: "PROJ-123", error: "twg is not logged in" } });
    await open(ticketRun({ state: "delivered", pr_url: "https://github.com/o/solar/pull/42" }), "evaluate");
    expect((await screen.findByTestId("ticket-comment")).textContent).toBe("The comment on PROJ-123 failed: twg is not logged in. BRT will not try again. You can paste the links above into the ticket by hand. The delivery is not changed.");
    expect(screen.getByTestId("pr-link").getAttribute("href")).toBe("https://github.com/o/solar/pull/42");
    cleanup();

    pack = basePack({ delivery: { ok: true, pr_url: "https://github.com/o/solar/pull/42" } });
    const delivered = (updated_at: string, machine_id = "m1") =>
      ticketRun({ state: "delivered", pr_url: "https://github.com/o/solar/pull/42", ticket: { key: "PROJ-123" }, updated_at, machine_id });
    await open(delivered(new Date(Date.now() - 13 * 86_400_000).toISOString()), "evaluate");
    expect((await screen.findByTestId("ticket-comment")).textContent).toBe(
      "The comment with the pull request link on PROJ-123 is pending. The server asks the runner again when its machine reconnects.",
    );
    cleanup();

    const given_up = "The comment with the pull request link on PROJ-123 was not written, and BRT no longer asks for it. You can paste the links above into the ticket by hand.";
    await open(delivered(new Date(Date.now() - 15 * 86_400_000).toISOString()), "evaluate");
    expect((await screen.findByTestId("ticket-comment")).textContent).toBe(given_up);
    cleanup();

    await open(delivered(new Date().toISOString(), "removed-machine"), "evaluate");
    expect((await screen.findByTestId("ticket-comment")).textContent).toBe(given_up);
  });

  describe("comment again", () => {
    const PR = "https://github.com/o/solar/pull/42";
    const AUTH = "twg is not logged in on this machine: run 'twg login' as the runner's user (AUTH_REQUIRED)";
    const delivered = () => ticketRun({ state: "delivered", pr_url: PR, ticket: { key: "PROJ-123" } });
    const retrying = machine({ capabilities: ["ticket", "ticket_key", "ticket_comment", "ticket_comment_retry"] });
    const retryCalls = () => calls.filter((c) => c.url === "/api/runs/r1/retry-comment");

    it("offers it after a failure that reached no tracker, and asks the server once", async () => {
      pack = basePack({ delivery: { ok: true, pr_url: PR }, ticket_comment: { ok: false, tracker: "jira", ticket: "PROJ-123", error: AUTH, not_written: true } });
      await open(delivered(), "evaluate", [retrying]);
      expect((await screen.findByTestId("ticket-comment")).textContent).toBe(
        `The comment on PROJ-123 failed: ${AUTH}. Nothing was written on the ticket. Fix the cause, then comment again, or paste the links above into the ticket by hand. The delivery is not changed.`,
      );
      const button = screen.getByTestId("comment-again") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(screen.getByTestId("comment-again-note").textContent).toBe("The runner writes one comment on the ticket.");
      fireEvent.click(button);
      await waitFor(() => expect(screen.getByTestId("comment-again-note").textContent).toBe("The runner was asked to write the comment. Wait for the result."));
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      expect(retryCalls()).toEqual([{ url: "/api/runs/r1/retry-comment", method: "POST", body: {} }]);
    });

    it("is not offered for a comment that may have been written, or that is written", async () => {
      pack = basePack({ delivery: { ok: true, pr_url: PR }, ticket_comment: { ok: false, tracker: "jira", ticket: "PROJ-123", error: "the runner stopped while it wrote the comment" } });
      await open(delivered(), "evaluate", [retrying]);
      expect((await screen.findByTestId("ticket-comment")).textContent).toContain("BRT will not try again.");
      expect(screen.queryByTestId("comment-again")).toBeNull();
      cleanup();

      pack = basePack({ delivery: { ok: true, pr_url: PR }, ticket_comment: { ok: true, tracker: "jira", ticket: "PROJ-123" } });
      await open(delivered(), "evaluate", [retrying]);
      await screen.findByTestId("ticket-comment");
      expect(screen.queryByTestId("comment-again")).toBeNull();
      expect(retryCalls()).toEqual([]);
    });

    it("says why it cannot be used on an older runner or an offline machine", async () => {
      pack = basePack({ delivery: { ok: true, pr_url: PR }, ticket_comment: { ok: false, tracker: "unknown", ticket: "PROJ-123", error: "no capability", not_written: true } });
      await open(delivered(), "evaluate", [machine({ capabilities: ["ticket", "ticket_comment"] })]);
      expect(((await screen.findByTestId("comment-again")) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId("comment-again-note").textContent).toBe("The runner of machine atlas cannot comment again. Upgrade the runner.");
      cleanup();

      await open(delivered(), "evaluate", [{ ...retrying, online: false }]);
      expect(((await screen.findByTestId("comment-again")) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId("comment-again-note").textContent).toBe("machine atlas is offline");
      expect(retryCalls()).toEqual([]);
    });
  });
});

describe("EvaluationView of a workspace run", () => {
  const wsRound = (n: number, passed: boolean): GateRound => ({
    round: n,
    passed,
    results: [
      { repo: "api", gate_id: "tests", round: n, required: true, status: "passed", exit_code: 0, duration_ms: 900, output_tail: "" },
      { repo: "web", gate_id: "tests", round: n, required: true, status: passed ? "passed" : "failed", exit_code: passed ? 0 : 1, duration_ms: 700, output_tail: "1 failed" },
    ],
    verdicts: [
      { repo: "api", gate_id: "tests", required: true, verdict: "passed", new_failures: [], fixed: [] },
      { repo: "web", gate_id: "tests", required: true, verdict: passed ? "passed" : "failed", new_failures: passed ? [] : ["w::new"], fixed: [] },
      { gate_id: "brt:empty-diff", required: true, verdict: "passed", new_failures: [], fixed: [] },
    ],
  });
  const patch = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n x\n+y\n`;
  const repoDiff = (path: string) => ({ files: [{ path, status: "modified" as const, added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: patch(path), truncated: false });
  const wsPack = (over: Partial<EvidencePack> = {}): EvidencePack =>
    basePack({
      tree: undefined,
      diff: undefined,
      base_sha: undefined,
      workspace: "work",
      baseline: {
        round: 0,
        results: [
          { repo: "api", gate_id: "tests", round: 0, required: true, status: "passed", exit_code: 0, duration_ms: 800, output_tail: "" },
          { repo: "web", gate_id: "tests", round: 0, required: true, status: "passed", exit_code: 0, duration_ms: 600, output_tail: "" },
        ],
      },
      latest: wsRound(1, true),
      rounds: [wsRound(1, true)],
      repos: [
        { repo: "api", project: "acme/api", base_sha: "a1a1a1a1a1", tree: "aaa1111222", diff: repoDiff("server.ts"), gates_configured: true, changed_during_gates: [] },
        { repo: "web", project: "acme/web", base_sha: "b1b1b1b1b1", tree: "bbb3333444", diff: repoDiff("page.tsx"), gates_configured: true, changed_during_gates: ["dist/x.js"] },
      ],
      trees: [
        { repo: "api", tree: "aaa1111222" },
        { repo: "web", tree: "bbb3333444" },
      ],
      review: {
        summary: "",
        findings: [
          { severity: "major", title: "Page breaks on empty list", detail: "", repo: "web" },
          { severity: "minor", title: "Both sides log the field", detail: "" },
        ],
      },
      ...over,
    });

  it("shows the change, the gates and the findings per repo, and approves with the tree of every repo", async () => {
    pack = wsPack();
    await open(ticketRun({ workspace: "work" }), "evaluate");
    see("checks");
    expect(screen.queryByText("No change was captured yet.")).toBeNull();
    expect(within(screen.getByTestId("change-repo-api")).getByText("Change in repo api")).toBeTruthy();
    expect(within(screen.getByTestId("change-repo-api")).getByTestId("file-list").textContent).toContain("server.ts");
    expect(within(screen.getByTestId("change-repo-web")).getByTestId("file-list").textContent).toContain("page.tsx");
    expect(within(screen.getByTestId("change-repo-web")).getByText("dist/x.js")).toBeTruthy();
    expect(tile("Change").textContent).toContain("2 files");
    expect(tile("Change").textContent).toContain("in 2 repos");
    fireEvent.click(within(screen.getByTestId("gates")).getByRole("button", { name: /Show the gate table/ }));
    expect(within(screen.getByTestId("gates-repo-api")).getByTestId("gates-table").querySelector('[data-gate="api/tests"]')).toBeTruthy();
    expect(within(screen.getByTestId("gates-repo-web")).getByTestId("gates-table").querySelector('[data-gate="web/tests"]')).toBeTruthy();
    expect(within(screen.getByTestId("gates-whole-run")).getByTestId("gates-table").querySelector('[data-gate="brt:empty-diff"]')).toBeTruthy();
    expect(within(screen.getByTestId("findings-repo-web")).getByText("Page breaks on empty list")).toBeTruthy();
    // Minor findings are one click away; the major one is always shown.
    expect(within(screen.getByTestId("findings-whole-run")).queryByText("Both sides log the field")).toBeNull();
    fireEvent.click(within(screen.getByTestId("findings-whole-run")).getByRole("button", { name: /Show 1 more/ }));
    expect(within(screen.getByTestId("findings-whole-run")).getByText("Both sides log the field")).toBeTruthy();
    expect(screen.getByTestId("delivers-tree").textContent).toBe("delivers 2 trees: repo api aaa1111, repo web bbb3333");
    approve();
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", trees: [{ repo: "api", tree: "aaa1111222" }, { repo: "web", tree: "bbb3333444" }] }]));
  });

  it("ends the question when the tree of one repo changes, not when only the order of the repos does", async () => {
    pack = wsPack();
    const view = await open(ticketRun({ workspace: "work" }), "evaluate");
    const event = (seq: number) => act(() => void view.socket.receive({ type: "event", event: stored(seq, { type: "turn.ended", outcome: "success" }, { session_id: "s1" }) }));
    const loads = () => calls.filter((c) => c.url === "/api/runs/r1/evidence").length;
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    pack = wsPack({ trees: [{ repo: "web", tree: "bbb3333444" }, { repo: "api", tree: "aaa1111222" }] });
    const before = loads();
    event(9);
    await waitFor(() => expect(loads()).toBeGreaterThan(before));
    await waitFor(() => expect((screen.getByRole("button", { name: "Yes, approve and deliver" }) as HTMLButtonElement).disabled).toBe(false));
    pack = wsPack({ trees: [{ repo: "api", tree: "aaa1111222" }, { repo: "web", tree: "ccc5555666" }] });
    event(10);
    expect(await screen.findByTestId("question-ended")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(evaluations()).toEqual([]);
    approve();
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", trees: [{ repo: "api", tree: "aaa1111222" }, { repo: "web", tree: "ccc5555666" }] }]));
  });

  it("names the repo of a blocker that went to a fix round", async () => {
    pack = wsPack({ blockers_sent_to_fix: [{ fix: 1, review: 1, blockers: [{ severity: "blocker", title: "No role check", detail: "", file: "server.ts", line: 4, repo: "api" }], later_reviews: [{ review: 2, blockers: 0 }] }] });
    await open(ticketRun({ workspace: "work" }), "evaluate");
    expect(within(screen.getByTestId("sent-to-fix")).getByText("api/server.ts:4")).toBeTruthy();
  });

  it("says which repos the run cloned, and whether the person picked them", async () => {
    pack = wsPack({ workspace_repos: ["api", "web", "docs"] });
    const view = await open(ticketRun({ workspace: "work" }), "evaluate");
    expect(screen.getByTestId("run-repos").textContent).toBe("Repos of this run: api, web, docs. Every repo of the workspace work.");
    view.unmount();
    cleanup();
    pack = wsPack({ workspace_repos: ["api", "web"], picked_repos: ["api", "web"] });
    const second = await open(ticketRun({ workspace: "work", repo: "api", picked_repos: ["api", "web"] }), "evaluate");
    expect(screen.getByTestId("run-repos").textContent).toBe(
      "Repos of this run: api, web. Picked when the run started: the other repos of the workspace work were not cloned, checked or delivered.",
    );
    expect(screen.queryByTestId("issue-not-picked")).toBeNull();
    second.unmount();
    cleanup();
    pack = wsPack({ workspace_repos: ["api"], picked_repos: ["api"] });
    await open(ticketRun({ workspace: "work", repo: "web", ticket: { number: 12 }, picked_repos: ["api"] }), "evaluate");
    expect(screen.getByTestId("issue-not-picked").textContent).toBe("web has the issue but is not picked: no change request will close #12.");
    expect(screen.getByTestId("check-before").textContent).toContain("web has the issue but is not picked: no change request will close #12.");
  });

  it("names a repo that could not be captured or whose setup failed, and says when no repo changed", async () => {
    pack = wsPack({
      gates_passed: false,
      latest: wsRound(1, false),
      rounds: [wsRound(1, false)],
      repos: [
        { repo: "api", gates_configured: true, changed_during_gates: [], capture_error: "a nested git repository at sub" },
        { repo: "web", tree: "bbb3333444", diff: repoDiff("page.tsx"), gates_configured: true, changed_during_gates: [], setup_error: "the setup command `npm ci` failed with exit code 1 in the base copy" },
      ],
      trees: [{ repo: "web", tree: "bbb3333444" }],
    });
    const view = await open(ticketRun({ workspace: "work", state: "needs_attention" }), "evaluate");
    expect(within(screen.getByTestId("change-repo-api")).getByText("The change of this repo could not be captured: a nested git repository at sub")).toBeTruthy();
    expect(within(screen.getByTestId("change-repo-web")).getByText("No gate of this repo ran: the setup command `npm ci` failed with exit code 1 in the base copy")).toBeTruthy();
    expect(screen.getByTestId("check-before").textContent).toContain("Repo web: No gate of this repo ran: the setup command npm ci failed");
    expect(screen.getByText(/Check did not pass: web\/tests\./)).toBeTruthy();
    view.unmount();
    cleanup();

    pack = wsPack({ repos: [], trees: [], gates_passed: false });
    await open(ticketRun({ workspace: "work", state: "needs_attention" }), "evaluate");
    expect(screen.getByText("No repo differs from its base commit in gate round 1.")).toBeTruthy();
    expect(screen.queryByText("No change was captured yet.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve anyway…" })).toBeNull();
  });

  const API_PR = "https://github.com/acme/api/pull/3";
  const WEB_PR = "https://github.com/acme/web/pull/4";

  it("after a partial delivery names each repo with its link or its failed step, and the retry sends the trees again", async () => {
    const base = wsPack();
    pack = wsPack({
      delivery: { ok: false, failed_at: "repos", error: "repo web failed at the step push: rejected" },
      repos: [
        { ...(base.repos?.[0] as EvidenceRepo), delivery: { ok: true, commit_sha: "c1", pr_url: API_PR } },
        { ...(base.repos?.[1] as EvidenceRepo), delivery: { ok: false, commit_sha: "c2", failed_step: "push", error: "rejected (fetch first)" } },
      ],
    });
    await open(ticketRun({ workspace: "work", state: "needs_attention", stage: "deliver" }), "evaluate");
    const banner = screen.getByTestId("delivery-failed");
    expect(banner.textContent).toContain("Some repos are not delivered yet.");
    expect(within(screen.getByTestId("repo-delivery-api")).getByRole("link").getAttribute("href")).toBe(API_PR);
    expect(screen.getByTestId("repo-delivery-web").textContent).toContain("failed at the push: rejected (fetch first)");
    expect(banner.textContent).toContain("no second pull request is opened");
    fireEvent.click(within(banner).getByRole("button", { name: "Retry the delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, deliver" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", trees: [{ repo: "api", tree: "aaa1111222" }, { repo: "web", tree: "bbb3333444" }] }]));
  });

  it("ends the question of a retry when the tree of one repo changes, and sends nothing", async () => {
    const failed = { gates_passed: false, latest: wsRound(2, false), rounds: [wsRound(2, false)], delivery: { ok: false, failed_at: "repos", error: "repo web failed at the step push: rejected" } } as const;
    pack = wsPack({ ...failed, rounds: [...failed.rounds] });
    const view = await open(ticketRun({ workspace: "work", state: "needs_attention", stage: "deliver" }), "evaluate");
    fireEvent.click(screen.getByRole("button", { name: "Retry the delivery" }));
    const yes = screen.getByRole("button", { name: "Yes, deliver anyway" });
    const trees = [{ repo: "api", tree: "aaa1111222" }, { repo: "web", tree: "ccc5555666" }];
    pack = wsPack({ ...failed, rounds: [...failed.rounds], trees });
    act(() => void view.socket.receive({ type: "event", event: stored(9, { type: "turn.ended", outcome: "success" }, { session_id: "s1" }) }));
    await waitFor(() => expect(screen.getByTestId("delivers-tree").textContent).toContain("repo web ccc5555"));
    fireEvent.click(yes);
    await act(async () => {});
    expect(evaluations()).toEqual([]);
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "The run changed" })).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry the delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, deliver anyway" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", override: true, trees }]));
  });

  it("says that no repo was pushed when the check before the push failed, and marks a draft", async () => {
    const base = wsPack();
    pack = wsPack({
      delivery: { ok: false, failed_at: "before_push", error: "nothing was pushed by this try: repo web failed at the step push: the check before the push failed: rejected" },
      repos: [
        { ...(base.repos?.[0] as EvidenceRepo), delivery: { ok: true, commit_sha: "c1", pr_url: API_PR, draft: true } },
        { ...(base.repos?.[1] as EvidenceRepo), delivery: { ok: false, commit_sha: "c2", failed_step: "push", error: "the check before the push failed: rejected" } },
      ],
    });
    await open(ticketRun({ workspace: "work", state: "needs_attention", stage: "deliver" }), "evaluate");
    const banner = screen.getByTestId("delivery-failed");
    expect(banner.textContent).toContain("No repo was pushed, because one repo cannot be pushed.");
    expect(banner.textContent).toContain("nothing was pushed by this try");
    expect(screen.getByTestId("repo-delivery-api").textContent).toContain("draft");
    expect(screen.getByTestId("repo-delivery-web").textContent).not.toContain("draft");
  });

  it("says which change requests are still drafts when marking them ready failed", async () => {
    pack = wsPack({ delivery: { ok: false, failed_at: "ready", error: "every repo is pushed, but these change requests are still drafts: repo web: HTTP 403" } });
    await open(ticketRun({ workspace: "work", state: "needs_attention", stage: "deliver" }), "evaluate");
    const banner = screen.getByTestId("delivery-failed");
    expect(banner.textContent).toContain("Every repo is pushed, but some pull requests are still drafts.");
    expect(banner.textContent).toContain("repo web: HTTP 403");
  });

  it("shows every change request of a delivered run, and one that new work dropped", async () => {
    const base = wsPack();
    pack = wsPack({
      delivery: { ok: true },
      repos: [
        { ...(base.repos?.[0] as EvidenceRepo), delivery: { ok: true, commit_sha: "c1", pr_url: API_PR } },
        { repo: "web", project: "acme/web", gates_configured: false, changed_during_gates: [], no_longer_changed: true, delivery: { ok: true, commit_sha: "c2", pr_url: WEB_PR } },
      ],
      trees: [{ repo: "api", tree: "aaa1111222" }],
    });
    await open(ticketRun({ workspace: "work", state: "delivered", stage: "deliver" }), "evaluate");
    const banner = screen.getByTestId("delivered");
    expect(within(screen.getByTestId("repo-delivery-api")).getByRole("link").getAttribute("href")).toBe(API_PR);
    expect(within(screen.getByTestId("repo-delivery-web")).getByRole("link").getAttribute("href")).toBe(WEB_PR);
    expect(screen.getByTestId("repo-delivery-web").textContent).toContain("not part of the approved change any more; close it by hand");
    expect(banner.textContent).toContain("Each pull request lists the others. BRT merged nothing.");
    expect(banner.textContent).not.toContain("link was not reported");
  });

  it("marks a delivery of an older tree as stale, and names a pushed branch that new work dropped", async () => {
    const base = wsPack();
    pack = wsPack({
      delivery: { ok: false, failed_at: "repos", error: "repo web failed at the step pr: HTTP 502" },
      repos: [
        { ...(base.repos?.[0] as EvidenceRepo), delivery: { ok: true, commit_sha: "c1", pr_url: API_PR, stale: true } },
        { repo: "web", project: "acme/web", gates_configured: false, changed_during_gates: [], branch_without_change_request: true, delivery: { ok: false, commit_sha: "c2", failed_step: "pr", error: "HTTP 502" } },
      ],
      trees: [{ repo: "api", tree: "aaa1111222" }],
    });
    await open(ticketRun({ workspace: "work", state: "needs_attention", stage: "deliver" }), "evaluate");
    expect(screen.getByTestId("repo-delivery-api").textContent).toContain("from an earlier delivery; the change shown for this repo is not delivered yet");
    expect(screen.getByTestId("repo-delivery-web").textContent).toContain("its branch was pushed with no pull request, delete it by hand");
  });
});

const describedBy = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();

describe("cost limit", () => {
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 1.2 };
  const stopped = () =>
    ticketRun({ state: "needs_attention", stage: "implement", limits: { max_cost_usd: 1 }, usage, attention_reason: "the cost limit of $1.00 is reached", cost_limit_reached: true });
  const limitCalls = () => calls.filter((c) => c.url === "/api/runs/r1/cost-limit").map((c) => c.body);

  it("raises the limit of a run the limit stopped from the attention banner", async () => {
    await open(stopped(), "evaluate");
    const banner = screen.getByTestId("raise-cost-limit");
    expect(banner.textContent).toContain("The run spent $1.20 of its $1.00 limit.");
    const input = within(banner).getByLabelText("New limit (USD)") as HTMLInputElement;
    expect(input.value).toBe("3");
    const raise = within(banner).getByRole("button", { name: "Raise and continue" }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "1.2" } });
    expect(raise.disabled).toBe(true);
    expect(describedBy(raise)).toBe("The new limit must be more than the $1.20 the run has already spent.");
    fireEvent.change(input, { target: { value: "2.5" } });
    expect(raise.disabled).toBe(false);
    fireEvent.click(raise);
    await waitFor(() => expect(limitCalls()).toEqual([{ max_cost_usd: 2.5 }]));
  });

  it("keeps the usual hint when the run needs attention for another reason, even with the cost above the limit", async () => {
    await open(ticketRun({ ...stopped(), cost_limit_reached: undefined, attention_reason: "the turn of the implement session ended with outcome error" }), "evaluate");
    expect(screen.queryByTestId("raise-cost-limit")).toBeNull();
    expect(screen.getByTestId("attention").textContent).toContain("You can approve, request changes, send a message to the agent, or discard.");
  });

  it("shows the refusal of the server while the interrupted turn is still open", async () => {
    limitReply = { status: 409, body: { error: "The session is still working." } };
    await open(stopped(), "evaluate");
    const banner = screen.getByTestId("raise-cost-limit");
    fireEvent.click(within(banner).getByRole("button", { name: "Raise and continue" }));
    expect((await within(banner).findByRole("alert")).textContent).toBe("The session is still working.");
    expect(limitCalls()).toEqual([{ max_cost_usd: 3 }]);
  });

  it("needs the runner to raise the limit of a run the limit stopped", async () => {
    renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [stopped()], machines: [machine({ online: false })] });
    await screen.findByTestId("verdict-strip");
    decide();
    const raise = within(screen.getByTestId("raise-cost-limit")).getByRole("button", { name: "Raise and continue" }) as HTMLButtonElement;
    expect(raise.disabled).toBe(true);
    expect(describedBy(raise)).toBe("machine atlas is offline");
  });

  it("shows the limit in the run facts and changes it only when the run does no work", async () => {
    const view = renderWithFeed(<RunView runId="r1" tab="transcript" tabChosen />, { runs: [ticketRun({ state: "running", limits: { max_cost_usd: 5 } })], machines: [machine()] });
    const fact = screen.getByTestId("cost-limit");
    expect(fact.textContent).toContain("$5.00");
    const change = within(fact).getByRole("button", { name: "Change" }) as HTMLButtonElement;
    expect(change.disabled).toBe(true);
    expect(describedBy(change)).toBe("The run is working. Interrupt it first, or wait until it needs you.");
    expect(within(fact).getByTestId("cost-limit-why").getAttribute("aria-label")).toBe("Why Change is off: The run is working. Interrupt it first, or wait until it needs you.");
    act(() => view.socket.receive({ type: "run", run: ticketRun({ state: "to_evaluate", limits: { max_cost_usd: 5 } }) }));
    fireEvent.click(within(screen.getByTestId("cost-limit")).getByRole("button", { name: "Change" }));
    fireEvent.change(screen.getByLabelText("New limit (USD)"), { target: { value: "0.5" } });
    expect(screen.getByRole("dialog").textContent).toContain("Under $1 a run may stop before its review.");
    fireEvent.change(screen.getByLabelText("New limit (USD)"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(limitCalls()).toEqual([{ max_cost_usd: 8 }]));
  });
});

describe("NewRunPage", () => {
  const atlas: Machine = machine({ id: "atlas", repos: ["solar"] });
  // The form remembers the last kind; each test starts from a first visit.
  beforeEach(() => localStorage.clear());

  it("starts a ticket run by default and sends the issue number, change type and cost limit", async () => {
    renderWithFeed(<NewRunPage />, { machines: [atlas] });
    expect(screen.getByRole("radio", { name: "Ticket" }).getAttribute("aria-checked")).toBe("true");
    const start = screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("Change type"), { target: { value: "fix" } });
    fireEvent.change(screen.getByLabelText("Max cost in USD"), { target: { value: "2.5" } });
    expect(screen.getByTestId("placement").textContent).toContain("Will start on atlas");
    fireEvent.click(start);
    await waitFor(() => expect(calls.find((c) => c.url === "/api/runs")?.body).toEqual({
      kind: "ticket",
      repo: "solar",
      ticket_number: 12,
      change_type: "fix",
      labels: [],
      limits: { max_cost_usd: 2.5 },
    }));
  });

  it("sends the instructions of a ticket run trimmed, and refuses them when too long", async () => {
    renderWithFeed(<NewRunPage />, { machines: [atlas] });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    const start = screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "x".repeat(MAX_INSTRUCTIONS_LENGTH + 1) } });
    expect(start.disabled).toBe(true);
    expect(screen.getByText(/Too long/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "  Keep the old flag name.\n" } });
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    await waitFor(() => expect(calls.find((c) => c.url === "/api/runs")?.body).toEqual({
      kind: "ticket",
      repo: "solar",
      ticket_number: 12,
      instructions: "Keep the old flag name.",
      labels: [],
      limits: {},
    }));
  });

  it("places a ticket run only on a machine that can do ticket runs", async () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "atlas", repos: ["solar"], capabilities: [] })] });
    // No machine does ticket runs, so the form opens on Prompt; the person can still choose Ticket.
    fireEvent.click(screen.getByRole("radio", { name: /Ticket/ }));
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    expect(screen.getByTestId("placement").textContent).toContain("No machine that can do ticket runs has the repo solar");
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    expect(screen.getByTestId("placement").textContent).toContain("Will start on atlas");
  });

  it("places a run with a ticket key only on a machine whose runner knows keys", async () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "atlas", repos: ["solar"], capabilities: ["ticket"] })] });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: " proj-123 " } });
    expect(screen.getByTestId("placement").textContent).toContain("No machine that can do ticket runs with a ticket key (a Jira worker, BRT_TRACKER=jira) has the repo solar");
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "12" } });
    expect(screen.getByTestId("placement").textContent).toContain("Will start on atlas");
  });

  it("sends a ticket key such as PROJ-123 in upper case instead of a number, and refuses other text", async () => {
    renderWithFeed(<NewRunPage />, { machines: [machine({ id: "atlas", repos: ["solar"], capabilities: ["ticket", "ticket_key"] })] });
    const start = screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement;
    for (const bad of ["12", "PROJ-", "PROJ-0", "-12", "PROJ 12", "PR;J-1", "PROJ-12-3"]) {
      fireEvent.change(screen.getByRole("textbox", { name: "Ticket key" }), { target: { value: bad } });
      expect(start.disabled).toBe(true);
    }
    fireEvent.change(screen.getByRole("textbox", { name: "Ticket key" }), { target: { value: "my_proj-123" } });
    expect(screen.getByTestId("placement").textContent).toContain("Will start on atlas");
    fireEvent.click(start);
    await waitFor(() => expect(calls.find((c) => c.url === "/api/runs")?.body).toEqual({ kind: "ticket", repo: "solar", ticket_key: "MY_PROJ-123", labels: [], limits: {} }));
  });

  it("refuses an issue number that is not a whole number and keeps prompt runs", async () => {
    renderWithFeed(<NewRunPage />, { machines: [atlas] });
    fireEvent.change(screen.getByLabelText("Issue number or key"), { target: { value: "1.5" } });
    expect((screen.getByRole("button", { name: "Start run" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Prompt" }));
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "count the tests" } });
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await waitFor(() => expect(calls.find((c) => c.url === "/api/runs")?.body).toEqual({ kind: "prompt", repo: "solar", prompt: "count the tests", labels: [], limits: {} }));
  });
});

describe("Remember this", () => {
  const saved = (over: Record<string, unknown> = {}) => ({ evaluation: 7, results: [{ repo: "solar", node_id: "mem_aaaaaaaaaaaaaaaaaaaa", ...over }] });
  let rememberReply: (call: Call) => { status: number; body: unknown } = () => ({ status: 200, body: saved() });
  let matchesReply: (call: Call) => { status: number; body: unknown } = () => ({ status: 200, body: { matches: [] } });
  const memorySettings = (on: boolean, extra: Partial<NonNullable<Settings["memory"]>> = {}): Settings => ({ repo_limits: {}, templates: [], memory: { repos: on ? { solar: { enabled: true } } : {}, workspaces: {}, ...extra } });
  const remembers = () => calls.filter((c) => c.url === "/api/runs/r1/remember").map((c) => c.body);
  const lookups = () => calls.filter((c) => c.url === "/api/runs/r1/memory-matches").map((c) => c.body);
  const box = (name = "solar") => screen.getByRole("checkbox", { name: `Remember this for later runs of ${name}` });
  const ticked = () => box().getAttribute("aria-checked") === "true";

  beforeEach(() => {
    rememberReply = () => ({ status: 200, body: saved() });
    matchesReply = () => ({ status: 200, body: { matches: [] } });
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const reply = url === "/api/runs/r1/remember" ? rememberReply : url === "/api/runs/r1/memory-matches" ? matchesReply : null;
      if (reply === null) return inner(url, init);
      const call = { url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
      calls.push(call);
      const { status, body } = reply(call);
      return new Response(JSON.stringify(body), { status });
    });
  });

  async function openWith(on: boolean | Settings, r: Run = ticketRun()) {
    renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [r], machines: [machine()], settings: typeof on === "boolean" ? memorySettings(on) : on });
    await screen.findByTestId("verdict-strip");
    decide();
  }

  it("is not offered when memory is off: one quiet line that says how it is switched on, and the bodies stay as before", async () => {
    await openWith(false);
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(screen.getByTestId("memory-off").textContent).toBe("Memory is off for solar, so this is not kept for later runs. Switch it on on the Memory page");
    expect(within(screen.getByTestId("memory-off")).getByRole("link", { name: "Switch it on on the Memory page" }).getAttribute("href")).toBe("#/memory/repo/solar");
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "Use a semicolon." } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByTestId("memory-off")).toBeTruthy();
    expect(screen.queryByLabelText("Why? (optional)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard" }]));
    expect(lookups()).toEqual([]);
  });

  it("is ticked by default for a discard and not for request changes, and the bodies stay as before when not ticked", async () => {
    evaluateReply = () => ({ status: 202, body: ticketRun() });
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(ticked()).toBe(false);
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "Use a semicolon." } });
    fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: "Use a semicolon." }]));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(ticked()).toBe(true);
    expect(screen.getByText("Write a reason to keep it in memory.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: "Use a semicolon." }, { decision: "discard" }]));
    expect(remembers()).toEqual([]);
    expect(lookups()).toEqual([]);
  });

  it("approves with the same body as before", async () => {
    await openWith(true);
    approve();
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("sends the person's text with a title and the paths the person removed, edited and added", async () => {
    const diff = basePack().diff;
    if (!diff) throw new Error("no diff");
    const file = (path: string) => ({ path, status: "modified" as const, added: 1, removed: 0, binary: false });
    pack = basePack({ diff: { ...diff, files: [file("src/cli.py"), file("docs/a.md"), file(`src/ghp_${"A1b2C3d4E5".repeat(3)}abcdef.txt`)] } });
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "  Keep the old flag.  " } });
    fireEvent.click(box());
    expect(screen.getByTestId("remember-summary").textContent).toBe("Titled by the first line of the text, 2 paths, 1 left out.");
    fireEvent.click(screen.getByRole("button", { name: "Edit title and paths" }));
    expect(screen.getByText("1 changed path was left out: it looks like a credential or is not a repo path.")).toBeTruthy();
    expect(within(screen.getByTestId("remember-anchors")).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["docs/a.md", "src/cli.py"]);
    fireEvent.click(screen.getByRole("button", { name: "Remove the path docs/a.md" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit the path src/cli.py" }));
    const add = screen.getByLabelText("Add a path") as HTMLInputElement;
    expect(add.value).toBe("src/cli.py");
    fireEvent.change(add, { target: { value: "../etc" } });
    expect(screen.getByText("Give a path relative to the repo, with / between folders, without .. and without a credential.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(add, { target: { value: "src/" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Old flag stays" } });
    fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: "Keep the old flag.", remember: { title: "Old flag stays", anchors: [{ path: "src/" }] } }]));
  });

  it("keeps the typed text and a touched box when the person switches action; an untouched box takes the default of the new action", async () => {
    await openWith(true);
    const cancel = () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "Wrong approach." } });
    expect(ticked()).toBe(true);
    cancel();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect((screen.getByLabelText("What must change?") as HTMLTextAreaElement).value).toBe("Wrong approach.");
    expect(ticked()).toBe(false);
    fireEvent.click(box());
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(ticked()).toBe(true);
    fireEvent.click(box());
    cancel();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(ticked()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(ticked()).toBe(false);
    expect((screen.getByLabelText("Why? (optional)") as HTMLTextAreaElement).value).toBe("Wrong approach.");
    cancel();
    expect(evaluations()).toEqual([]);
    expect(remembers()).toEqual([]);
  });

  it("shows up to three notes already in memory after a pause, as text, and This was already known sends the repeat and no new note", async () => {
    matchesReply = () => ({ status: 200, body: { matches: [{ id: "mem_bbbbbbbbbbbbbbbbbbbb", repo: "solar", kind: "rejection", title: "Flags <b>stay</b>", excerpt: "Scripts call them." }] } });
    evaluateReply = () => ({ status: 202, body: { ...ticketRun({ state: "discarded" }), memory: { evaluation: 7, results: [{ repo: "solar", node_id: "mem_bbbbbbbbbbbbbbbbbbbb", repeated: true }] } } });
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "K" } });
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "Keep the flag name." } });
    const line = screen.getByTestId("memory-matches-line");
    expect(line.getAttribute("aria-live")).toBe("polite");
    await waitFor(() => expect(line.textContent).toBe("1 note may already say this."), { timeout: 2000 });
    expect(lookups()).toEqual([{ text: "Keep the flag name.", anchors: [{ path: "src/cli.py" }] }]);
    // Compact until asked for: one line and a control, no list.
    expect(screen.queryByTestId("memory-matches")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    const list = screen.getByTestId("memory-matches");
    expect(within(list).getByText("Flags <b>stay</b>")).toBeTruthy();
    expect(list.querySelector("b")).toBeNull();
    const known = within(list).getByRole("button", { name: "This was already known" });
    fireEvent.click(known);
    expect(known.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("remember-summary").textContent).toBe("No new note: this run is counted as a repeat of “Flags <b>stay</b>”.");
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard", text: "Keep the flag name.", remember: { anchors: [{ path: "src/cli.py" }], already_known: "mem_bbbbbbbbbbbbbbbbbbbb" } }]));
    expect(await screen.findByText("Counted as a repeat of a note of solar.")).toBeTruthy();
  });

  it("keeps the evidence area at a usable height: the reason shrinks, the memory part is one line and its details open above the bar", async () => {
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "Keep the flag." } });
    fireEvent.click(box());
    const scroll = screen.getByTestId("evaluation-scroll");
    const bar = screen.getByTestId("decision-bar");
    const step = screen.getByTestId("decision-step");
    const actions = screen.getByTestId("decision-actions");
    for (const c of ["min-h-[max(240px,30vh)]", "flex-1", "overflow-y-auto"]) expect(scroll.classList).toContain(c);
    for (const c of ["flex", "flex-col", "min-h-0"]) expect(bar.classList).toContain(c);
    expect(bar.classList).not.toContain("shrink-0");
    for (const c of ["flex", "flex-col", "min-h-0"]) expect(step.classList).toContain(c);
    // Only the reason gives up height (down to its minimum, then it scrolls itself); nothing else in the step scrolls.
    const fields = within(step).getByTestId("step-fields");
    for (const c of ["flex", "flex-col", "min-h-0"]) expect(fields.classList).toContain(c);
    expect(fields.classList).not.toContain("overflow-y-auto");
    const reason = screen.getByLabelText("What must change?");
    for (const c of ["shrink", "min-h-14", "max-h-[30vh]", "resize-y"]) expect(reason.classList).toContain(c);
    const line = screen.getByTestId("remember");
    for (const c of ["h-6", "flex", "items-center"]) expect(line.classList).toContain(c);
    expect(line.parentElement?.classList).toContain("shrink-0");
    expect(screen.getByTestId("remember-summary").classList).toContain("truncate");
    expect(line.contains(screen.getByTestId("memory-matches-line"))).toBe(true);
    expect(screen.queryByTestId("remember-details")).toBeNull();
    const send = within(step).getByRole("button", { name: "Send the request" });
    expect(fields.contains(send)).toBe(false);
    expect(send.parentElement?.classList).toContain("shrink-0");
    expect(actions.classList).toContain("shrink-0");
    expect(step.contains(actions)).toBe(false);
    for (const name of ["Approve and deliver", "Request changes", "Discard"]) expect(actions.contains(screen.getByRole("button", { name }))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Edit title and paths" }));
    const details = screen.getByTestId("remember-details");
    expect(bar.contains(details)).toBe(false);
    for (const c of ["max-h-[min(50vh,360px)]", "overflow-y-auto", "snap-y", "border-y"]) expect(details.classList).toContain(c);
    // Escape closes only the editor, not the open step.
    fireEvent.keyDown(screen.getByLabelText("Title"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("remember-details")).toBeNull());
    expect(screen.getByLabelText("What must change?")).toBeTruthy();
  });

  it("shows nothing when the lookup fails, and the decision still goes", async () => {
    matchesReply = () => ({ status: 500, body: { error: "internal error" } });
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "Wrong approach." } });
    await waitFor(() => expect(lookups()).toHaveLength(1), { timeout: 2000 });
    expect(screen.queryByTestId("memory-matches")).toBeNull();
    expect(screen.queryByText(/internal error/)).toBeNull();
  });

  it("sends one discard with the memory part on a double click, and shows the redaction notice after the run ended", async () => {
    evaluateReply = () => ({ status: 202, body: { ...ticketRun({ state: "discarded" }), memory: saved({ notice: "A part of the text looked like a credential and was replaced by [redacted]." }) } });
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "Wrong approach." } });
    clock.frozen = true;
    clock.now += 600;
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard", text: "Wrong approach.", remember: { anchors: [{ path: "src/cli.py" }] } }]));
    const outcome = await screen.findByTestId("memory-outcome");
    expect(within(outcome).getByRole("status").textContent).toBe("Kept in the memory of solar. A part of the text looked like a credential and was replaced by [redacted].");
  });

  it("says the note was not kept when an older server answers without memory", async () => {
    evaluateReply = () => ({ status: 202, body: ticketRun({ state: "discarded" }) });
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "Wrong approach." } });
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    const outcome = await screen.findByTestId("memory-outcome");
    expect(within(outcome).getByRole("status").textContent).toContain("The note was not kept: the server did not say anything about memory");
    expect(within(outcome).queryByRole("button", { name: "Try again…" })).toBeNull();
  });

  it("shows a failed memory write after the decision, and tries again once, keeping the text after a refusal", async () => {
    evaluateReply = () => ({ status: 202, body: { ...ticketRun({ state: "running" }), memory: { evaluation: 7, results: [{ repo: "solar", error: "the memory node could not be saved; try again" }] } } });
    window.history.replaceState(null, "", "#/runs/r1?tab=evaluate");
    await openWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByLabelText("What must change?"), { target: { value: "Keep the <b>old</b> flag." } });
    fireEvent.click(box());
    fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
    const outcome = await screen.findByTestId("memory-outcome");
    expect(window.location.hash).toBe("#/runs/r1?tab=evaluate");
    window.history.replaceState(null, "", "#/");
    expect(within(outcome).getByRole("status").textContent).toContain("Not kept for solar: the memory node could not be saved; try again.");
    expect(evaluations()).toHaveLength(1);
    fireEvent.click(within(outcome).getByRole("button", { name: "Try again…" }));
    const text = within(outcome).getByLabelText("Text of the note") as HTMLTextAreaElement;
    expect(text.value).toBe("Keep the <b>old</b> flag.");
    expect(outcome.querySelector("b")).toBeNull();
    rememberReply = () => ({ status: 400, body: { error: "the title is longer than 120 characters" } });
    fireEvent.click(within(outcome).getByRole("button", { name: "Keep in memory" }));
    await within(outcome).findByText("the title is longer than 120 characters");
    expect((within(outcome).getByLabelText("Text of the note") as HTMLTextAreaElement).value).toBe("Keep the <b>old</b> flag.");
    rememberReply = () => ({ status: 200, body: saved() });
    fireEvent.click(within(outcome).getByRole("button", { name: "Remove the path src/cli.py" }));
    fireEvent.click(within(outcome).getByRole("button", { name: "Keep in memory" }));
    fireEvent.click(within(outcome).getByRole("button", { name: "Keep in memory" }));
    await waitFor(() => expect(within(screen.getByTestId("memory-outcome")).getByRole("status").textContent).toBe("Kept in the memory of solar."));
    expect(remembers()).toEqual([
      { evaluation: 7, body: "Keep the <b>old</b> flag.", anchors: [{ path: "src/cli.py" }] },
      { evaluation: 7, body: "Keep the <b>old</b> flag.", anchors: [] },
    ]);
  });

  it("on a workspace run says before saving which repos keep the note and which do not, and after saving per repo", async () => {
    const ws = ticketRun({ workspace: "work", repo: "solar", workspace_repos: ["solar", "web"] });
    const repo = (name: string, path: string): EvidenceRepo => ({
      repo: name,
      base_sha: "a1a1a1a1a1",
      tree: `${name}1111222`,
      diff: { files: [{ path, status: "modified", added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n x\n+y\n`, truncated: false },
      gates_configured: true,
      changed_during_gates: [],
    });
    pack = basePack({ tree: undefined, diff: undefined, base_sha: undefined, workspace: "work", repos: [repo("solar", "src/api.py"), repo("web", "src/Gpu.tsx")], trees: [{ repo: "solar", tree: "solar1111222" }, { repo: "web", tree: "web1111222" }], workspace_repos: ["solar", "web"] });
    evaluateReply = () => ({ status: 202, body: { ...ws, state: "discarded", memory: { evaluation: 7, results: [{ repo: "solar", node_id: "mem_aaaaaaaaaaaaaaaaaaaa" }, { repo: "web", error: "memory is off for repo web" }] } } });
    await openWith(memorySettings(true, { workspaces: { work: { enabled: true } } }), ws);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.change(screen.getByLabelText("Why? (optional)"), { target: { value: "No GPU calls from the page." } });
    expect(box("work")).toBeTruthy();
    expect(screen.getByTestId("remember-summary").textContent).toBe("Titled by the first line of the text, 2 paths, for solar, off for web.");
    fireEvent.click(screen.getByRole("button", { name: "Edit title and paths" }));
    expect(screen.getByTestId("remember-targets").textContent).toBe("Kept in the memory of the repo solar. Not kept for web: memory is off there.");
    fireEvent.click(screen.getByRole("button", { name: "Remove the path solar/src/api.py" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove the path web/src/Gpu.tsx" }));
    expect(screen.getByTestId("remember-targets").textContent).toBe("Kept in the memory of the workspace work.");
    fireEvent.change(screen.getByLabelText("Add a path"), { target: { value: "solar/src/api.py" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByLabelText("Add a path"), { target: { value: "web/src/Gpu.tsx" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "discard", text: "No GPU calls from the page.", remember: { anchors: [{ path: "solar/src/api.py" }, { path: "web/src/Gpu.tsx" }] } }]));
    const outcome = await screen.findByTestId("memory-outcome");
    expect(within(outcome).getByRole("status").textContent).toBe("Kept in the memory of solar.Not kept for web: memory is off for repo web.");
    expect(within(outcome).queryByRole("button", { name: "Try again…" })).toBeNull();
  });
});

describe("an automatic delivery", () => {
  const PR = "https://github.com/o/solar/pull/7";
  const merge = (over: Partial<NonNullable<Run["merge"]>> = {}): NonNullable<Run["merge"]> => ({ state: "waiting", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z", no_independent_check: true, ...over });
  const automatic = (over: Partial<Run>): Run => ticketRun({ stage: "deliver", pr_url: PR, ...over });
  const WARNING = "No independent check";

  it("says that the words about the gates are BRT's, beside a red check on the forge", async () => {
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] } });
    const forge_read = { state: "open" as const, checks: "failing" as const, checked_at: "2026-12-13T12:01:00.000Z" };
    await open(automatic({ state: "needs_attention", merge: merge({ state: "stopped", code: "checks_failed", forge_read }) }), "evaluate");
    expect((await screen.findByTestId("checks-line")).textContent).toBe("BRT's gates: check passed, no problem found");
    expect(screen.getByTestId("pr-status").textContent).toContain("checks failing");
  });

  it("says that no person approved while the change waits for its merge, with the warning and no decision buttons", async () => {
    await open(automatic({ state: "merging", automatic_delivery: true, merge: merge({ code: "checks_pending" }) }), "evaluate");
    const banner = await screen.findByTestId("merging");
    expect(banner.textContent).toContain("No person approved this change");
    expect(banner.textContent).toContain("has not finished");
    expect(banner.textContent).toContain(WARNING);
    expect(within(banner).getByTestId("pr-link").getAttribute("href")).toBe(PR);
    expect(screen.queryByRole("button", { name: "Approve and deliver" })).toBeNull();
    expect((await screen.findByTestId("decision-closed")).textContent).toContain("No person approved this run");
  });

  it("says that another merge of the repo goes first, with a link to that run", async () => {
    await open(automatic({ state: "merging", automatic_delivery: true, merge: merge({ waits_for: "run-ahead" }) }), "evaluate");
    const turn = within(await screen.findByTestId("merging")).getByTestId("merge-turn");
    expect(turn.textContent).toContain("one change at a time for each repo");
    expect(screen.getByTestId("merging").textContent).not.toContain("After 60 minutes");
    expect(within(turn).getByRole("link", { name: "another run" }).getAttribute("href")).toContain("run-ahead");
  });

  it("says delivered automatically with the merge commit, never that a person approved or that nothing was merged", async () => {
    await open(automatic({ state: "delivered", delivered_by: "auto", merge: merge({ state: "merged", commit: "e".repeat(40) }) }), "evaluate");
    const banner = await screen.findByTestId("delivered");
    expect(screen.getByRole("heading", { level: 2, name: "Delivered automatically" })).toBeTruthy();
    expect(banner.textContent).toContain("No person approved this run");
    expect(within(banner).queryByRole("button")).toBeNull();
    expect(banner.textContent).toContain("eeeeeee");
    expect(banner.textContent).toContain(WARNING);
    expect(document.body.textContent).not.toMatch(/Nothing was merged|You approved/);
  });

  const done = (over: Partial<Run> = {}) => automatic({ state: "delivered", delivered_by: "auto", merge: merge({ state: "merged", commit: "e".repeat(40), at: "2026-12-13T12:06:00.000Z" }), ...over });
  const decided = (over: Partial<DeliveryDecision> = {}): DeliveryDecision => ({
    mode: "auto",
    shadow: false,
    version: 4,
    checks: DECISION_CHECKS.map((id) => ({ id, ok: true, reasons: [] })),
    policy: {
      levels: [{ level: "repo", name: "solar", stored: true, enabled: true, bound: true, allowed: true, changed_at: "2026-12-10T08:00:00.000Z", changed_by: { login: "0123abcd", name: "Dana" }, bound_project: "github.com/o/solar" }],
      login_required: true,
      setting_readable: true,
      builtin_protected_paths: [".github/**"],
      limits: [{ protected_paths: ["docs/**"], merge_method: "merge", max_changed_lines: 400, max_files: 15, changed_lines: 7, files: 2 }],
    },
    runner: { online: true, can_merge: true },
    person_acted: false,
    forge_protection: "unprotected",
    forge_protection_claims: [{ state: "unprotected", read_at: "2026-12-13T11:00:00.000Z", machines: ["m1"], differ: false, required_checks: 0, reason: "no_required_check" }],
    ...over,
  });
  const plain = (el: HTMLElement) => (el.textContent ?? "").replace(/[\u2068\u2069]/g, "");

  it("shows the setting, the values the server decided on and the claim with its age, and offers no decision", async () => {
    pack = basePack({ delivery_decision: decided(), delivery_decided_at: "2026-12-13T12:00:00.000Z" });
    await open(done({ branch: "feature/GH-12" }), "evaluate");
    expect(plain(await screen.findByTestId("delivered"))).toMatch(/under the setting of repo solar, last changed .* by shared login 0123abcd, typed “Dana”, not checked\./);
    const evidence = await screen.findByTestId("server-decision");
    expect(within(evidence).getByTestId("merged-at").textContent).toContain("6m 00s after the decision");
    expect(within(evidence).getByTestId("check-size").textContent).toContain("7 changed lines (limit 400), 2 files (limit 15)");
    expect(plain(within(evidence).getByTestId("check-setting"))).toContain("bound to github.com/o/solar");
    expect(evidence.textContent).toContain("e".repeat(40));
    const claim = within(evidence).getByTestId("decision-protection");
    expect(claim.dataset.protected).toBe("false");
    expect(plain(claim)).toMatch(/Not protected on the forge.*no required check.*by the runner of m1, 1 h before the decision/);
    for (const name of ["Approve and deliver", "Request changes", "Discard"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByTestId("new-run-ticket")).toBeNull();
    expect(within(screen.getByTestId("result")).getByTestId("follow-up").getAttribute("href")).toBe(`#/new?ticket=12&ticket_repo=solar&follow_up=${done().id}`);
  });

  it("says not known for a claim that could not be read, and when the decision is missing", async () => {
    pack = basePack({ delivery_decision: decided({ forge_protection: "unknown", forge_protection_claims: [] }) });
    await open(done(), "evaluate");
    expect((await screen.findByTestId("decision-protection")).textContent).toContain("Not known whether the default branch is protected");
    cleanup();
    pack = basePack();
    await open(done(), "evaluate");
    expect((await screen.findByTestId("no-decision")).textContent).toContain("cannot be shown");
  });

  it("marks the run as looked at with the note and the name, once, and says that it approves nothing", async () => {
    const looked_at = { at: "2026-12-13T13:00:00.000Z", actor: { login: "0123abcd", name: "Dana" }, note: "Read it <b>all</b>" };
    looked = () => ({ status: 200, body: done({ looked_at }) });
    await open(done(), "evaluate");
    const section = await screen.findByTestId("looked-at");
    expect(section.textContent).toContain("Not looked at yet");
    expect(section.textContent).toContain("It approves nothing");
    fireEvent.change(within(section).getByLabelText("Note (optional)"), { target: { value: "x".repeat(301) } });
    expect((within(section).getByRole("button", { name: "Mark as looked at" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(section).getByRole("alert").textContent).toContain("1 character too long");
    fireEvent.change(within(section).getByLabelText("Note (optional)"), { target: { value: " Read it <b>all</b> " } });
    fireEvent.change(within(section).getByLabelText("Your name (optional)"), { target: { value: "Dana" } });
    fireEvent.click(within(section).getByRole("button", { name: "Mark as looked at" }));
    const by = await screen.findByTestId("looked-at-by");
    expect(calls.filter((c) => c.url.endsWith("/looked-at")).map((c) => c.body)).toEqual([{ name: "Dana", note: "Read it <b>all</b>" }]);
    expect(plain(by)).toMatch(/Looked at .* by shared login 0123abcd, typed “Dana”, not checked\. This is not an approval\.Note: Read it <b>all<\/b>/);
    expect(screen.queryByRole("button", { name: "Mark as looked at" })).toBeNull();
    expect(document.activeElement?.textContent).toBe("Look at this delivery");
  });

  it("shows the refusal of the server when the mark fails", async () => {
    looked = () => ({ status: 401, body: { error: "log in first" } });
    await open(done(), "evaluate");
    fireEvent.click(await screen.findByRole("button", { name: "Mark as looked at" }));
    await waitFor(() => expect(screen.getByTestId("looked-at").textContent).toContain("log in first"));
    expect(screen.queryByTestId("looked-at-by")).toBeNull();
  });

  it("names the delivery in the header, and links to the evidence from the other tabs", async () => {
    const view = renderWithFeed(<RunView runId="r1" tab="transcript" tabChosen />, { runs: [done()], machines: [machine()] });
    expect(screen.getByText("Delivered automatically")).toBeTruthy();
    const line = screen.getByTestId("automatic-line");
    expect(line.textContent).toContain("No person approved this run.");
    expect(line.textContent).toContain("Not looked at yet");
    expect(within(line).getByRole("link").getAttribute("href")).toBe("#/runs/r1?tab=evaluate");
    view.unmount();
  });

  const SHA = "e".repeat(40);
  const PREVIEW = { allowed: true, merge_commit: SHA, branch: "chore/GH-12-revert-eeeeeee", title: 'chore(GH-12): revert "feat(GH-12): add a flag"' };
  const REVERT = { state: "waiting", attempt: 1, requested_at: "2026-12-13T13:00:00.000Z", requested_by: { login: "0123abcd", name: "Dana" }, merge_commit: SHA, branch: PREVIEW.branch, pr_url: "https://github.com/o/solar/pull/8" } as const;
  const posts = () => calls.filter((c) => c.url.endsWith("/revert") && c.method === "POST");

  it("reverts after one confirmation, once, with the name, and shows what the server answers", async () => {
    reverted = (method) => (method === "POST" ? { status: 202, body: done({ revert: { ...REVERT, state: "making", pr_url: undefined } }) } : { status: 200, body: PREVIEW });
    await open(done(), "evaluate");
    const section = await screen.findByTestId("revert");
    const opener = await within(section).findByRole("button", { name: "Revert…" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("alertdialog");
    expect(posts()).toEqual([]);
    expect(dialog.textContent).toContain(SHA);
    expect(dialog.textContent).toContain(PREVIEW.title);
    expect(within(dialog).getByTestId("revert-brt-merges")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(posts()).toEqual([]);
    fireEvent.click(opener);
    const again = await screen.findByRole("alertdialog");
    fireEvent.change(within(again).getByLabelText("Your name (optional)"), { target: { value: " Dana " } });
    const confirm = within(again).getByRole("button", { name: "Revert the delivery" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(section.dataset.state).toBe("making"));
    expect(posts().map((c) => c.body)).toEqual([{ name: "Dana" }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Take this delivery back"));
    expect(within(section).getByTestId("revert-state").textContent).toContain("The delivery is still on the default branch.");
    expect(within(section).queryByTestId("revert-open")).toBeNull();
  });

  it("says before the confirmation that a person merges it, and keeps the dialog with the refusal of the server", async () => {
    reverted = (method) => (method === "POST" ? { status: 409, body: { error: "a revert of this run was asked for already" } } : { status: 200, body: { ...PREVIEW, person_merges: "automatic delivery is stopped" } });
    await open(done(), "evaluate");
    fireEvent.click(await screen.findByTestId("revert-open"));
    expect(plain(await screen.findByTestId("revert-person-merges"))).toBe("BRT will not merge it, because automatic delivery is stopped. You merge the pull request on the forge.");
    const confirm = screen.getByTestId("revert-confirm") as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByRole("alertdialog").textContent).toContain("asked for already"));
  });

  it("has no button when the server does not allow it, and says why and what to revert by hand", async () => {
    reverted = () => ({ status: 200, body: { ...PREVIEW, allowed: false, reason: "the runner of the machine m1 is too old to make a revert" } });
    await open(done(), "evaluate");
    const off = await screen.findByTestId("revert-off");
    expect(plain(off)).toContain("the runner of the machine m1 is too old to make a revert");
    expect(screen.getByTestId("revert").textContent).toContain(SHA);
    expect(screen.queryByTestId("revert-open")).toBeNull();
  });

  it.each([
    ["waiting", {}, "The delivery is still on the default branch."],
    ["open", { held: true, reason: "automatic delivery is stopped" }, "It is not merged automatically because automatic delivery is stopped. Merge it on the forge."],
    ["unknown", { reason: "the answer is missing" }, "It is not known whether the revert pull request is merged"],
    ["merged", { merged_by: "forge" }, "It was merged on the forge, not by BRT."],
    ["merged", { merged_by: "brt" }, "The delivery is taken back on the default branch."],
  ] as const)("shows a revert that is %s with its link and no second button", async (state, over, words) => {
    reverted = () => ({ status: 200, body: PREVIEW });
    await open(done({ revert: { ...REVERT, state, ...over } }), "evaluate");
    expect(plain(await screen.findByTestId("revert-state"))).toContain(words);
    expect(screen.getByTestId("revert-link").getAttribute("href")).toBe(REVERT.pr_url);
    expect(screen.queryByTestId("revert-open")).toBeNull();
    if (state !== "merged") expect(document.body.textContent).not.toMatch(/taken back on|Reverted/);
  });

  it("a failed revert says at which step, and can be asked for again", async () => {
    reverted = () => ({ status: 200, body: PREVIEW });
    await open(done({ revert: { ...REVERT, state: "failed", pr_url: undefined, failed_step: "revert", reason: "conflicts in <b>a.txt</b>" } }), "evaluate");
    expect(plain(await screen.findByTestId("revert-state"))).toContain('failed at the step "reverting the merge commit": conflicts in <b>a.txt</b>');
    expect(await screen.findByRole("button", { name: "Ask again…" })).toBeTruthy();
  });

  it("shows each base merge with its commits and the new decision, and that nothing went into the base branch by it", async () => {
    const [from, to, commit] = ["1", "2", "3"].map((c) => c.repeat(40)) as [string, string, string];
    pack = basePack({
      base_merges: [
        { state: "merged", from_base_sha: from, base_sha: to, delivered_commit: "4".repeat(40), commit, base_commits: 3, baseline: "failed", sent_on: true, rounds: [{ round: 2, passed: true }], decision: "auto" },
        { state: "failed", from_base_sha: to, base_sha: "5".repeat(40), delivered_commit: commit, code: "conflict", paths: ["src/<b>a</b>.ts"], paths_left_out: 2, rounds: [] },
        { state: "merging", unanswered: true, from_base_sha: to, base_sha: "6".repeat(40), delivered_commit: commit, rounds: [] },
      ],
    });
    await open(done({ base_merge: { count: 1 } }), "evaluate");
    const section = await screen.findByTestId("base-merges");
    expect(section.textContent).toContain("That puts nothing on the base branch");
    const [first, second, third] = within(section).getAllByTestId("base-merge");
    expect(first?.textContent).toContain("Could not run");
    expect(first?.textContent).toContain("By a person, after this base merge.");
    expect(third?.textContent).toContain("No answer from the runner: it is not known whether the new base is in the run branch");
    for (const text of [from, to, commit, "3 commits of the base branch", "round 2 passed", "Automatic: every check passed again"]) expect(first?.textContent).toContain(text);
    expect(plain(second as HTMLElement)).toContain("src/<b>a</b>.ts");
    for (const text of ["New base not merged into the run branch", "conflicts", "and 2 more"]) expect(second?.textContent).toContain(text);
    expect(screen.getByTestId("base-merged").textContent).toContain("merged the new base into the run branch 1 time");
  });

  it("a base merge that nothing checked: no approval, and the way on for the person", async () => {
    pack = basePack({ tree: undefined, diff: undefined, review: undefined, gates_passed: false, base_merges: [{ state: "merged", from_base_sha: "1".repeat(40), base_sha: "2".repeat(40), delivered_commit: "4".repeat(40), commit: "3".repeat(40), rounds: [] }] });
    await open(automatic({ state: "needs_attention", automatic_delivery: undefined, attention_reason: "stopped", merge: merge({ state: "refused", code: "base_moved" }), base_merge: { count: 1, unchecked: true } }), "evaluate");
    const banner = await screen.findByTestId("attention");
    expect(banner.textContent).toContain("No check ran on the result yet.");
    expect(banner.textContent).toContain("BRT merged nothing into the base branch.");
    expect(banner.textContent).not.toContain("BRT merged nothing. ");
    expect(banner.textContent).not.toContain("Approve");
    await waitFor(() => expect(within(tile("Check")).getByText("Out of date")).toBeTruthy());
    expect(tile("Check").textContent).toContain(`new base merged after round ${pack.latest?.round}`);
    expect(screen.getByTestId("verdict").textContent).toBe("BRT's gates: the new base is merged into the run branch, and Check did not run on that change yet.");
    expect(document.getElementById("approve-reason")?.textContent).toContain("Request changes runs Check and Review on it");
    expect(screen.queryByRole("button", { name: "Approve anyway…" })).toBeNull();
    expect((screen.getByRole("button", { name: /^Approve and/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  const commit = "3".repeat(40);
  it.each([["forge", "No person approved this run here: the pull request was merged on the forge."], ["not_known", "This run has ended: the pull request is merged. It is not known whether a person approved it."]] as const)("a second delivery stopped by a merge (%s): which commit is live, and no word of an approval", async (merged_by, closed) => {
    await open(automatic({ state: "delivered", merge: merge({ state: "refused", code: "not_open", merged_by }), pr_state: "merged", base_merge: { count: 1 }, delivery_stopped: { commit, merged: true } }), "evaluate");
    const banner = await screen.findByTestId("delivered");
    expect(banner.textContent).toContain("The pull request has the commit 3333333, which BRT delivered before, and that commit is merged. The commit with the new base was not pushed");
    expect((await screen.findByTestId("decision-closed")).textContent).toBe(closed);
    expect(document.body.textContent).not.toContain("You approved");
  });

  it("a change that BRT merged late: nobody is named as the one who approved it", async () => {
    await open(ticketRun({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/7", pr_state: "merged", merge: merge({ state: "merged" }) }), "evaluate");
    expect((await screen.findByTestId("decision-closed")).textContent).toBe("This run has ended: the pull request is merged. It is not known whether a person approved it.");
  });

  it("a second delivery stopped by a closed one: approve delivers, and the page says what that does", async () => {
    await open(automatic({ state: "needs_attention", attention_reason: "closed", merge: merge({ state: "refused", code: "not_open" }), pr_state: "closed", base_merge: { count: 1 }, delivery_stopped: { commit } }), "evaluate");
    expect((await screen.findByTestId("attention")).textContent).toContain("Approve delivers the new commit in a new pull request, and BRT merges nothing. BRT never pushes with force, so the push is refused while the run branch has a commit that BRT did not make.");
    expect(await screen.findByRole("button", { name: "Approve and deliver" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve and end the run" })).toBeNull();
  });

  it("a second delivery stopped by a merge with a commit of a person: the page does not promise a push that is refused", async () => {
    await open(automatic({ state: "needs_attention", attention_reason: "merged", merge: merge({ state: "refused", code: "not_open", merged_by: "forge" }), pr_state: "merged", delivery_stopped: { commit, other_commit: true } }), "evaluate");
    const text = (await screen.findByTestId("attention")).textContent;
    expect(text).toContain("The pull request was merged at another commit than the one that BRT delivered before. If BRT did not make that commit, Approve cannot deliver the new one while the run branch has it: BRT never pushes with force. Delete the run branch on the forge first, or take that commit off it. Approve then opens a new pull request, and BRT merges nothing.");
    expect(text).not.toContain("Approve delivers");
  });

  it("a second delivery stopped by another commit: the page does not promise a push that is refused", async () => {
    await open(automatic({ state: "needs_attention", attention_reason: "moved", merge: merge({ state: "refused", code: "head_moved" }), base_merge: { count: 1 }, delivery_stopped: { commit } }), "evaluate");
    const text = (await screen.findByTestId("attention")).textContent;
    expect(text).toContain("Approve cannot deliver the new commit while the run branch has a commit that BRT did not make: BRT never pushes with force. Take that commit off the branch first, or go on in the pull request yourself. Request changes starts new work on it, and a person approves that too.");
    expect(text).not.toContain("Approve delivers");
  });

  it("a result of the delivery that came late: the link and the words in every state, once", async () => {
    const url = "https://github.com/o/solar/pull/7";
    const text = "The runner answered later: it had delivered the change. BRT did not go on with it and merged nothing of it";
    const late_delivery = { at: "2026-12-13T12:00:00.000Z", ok: true, text, links: [{ url }] };
    const states = [{ state: "to_evaluate" }, { state: "running" }, { state: "discarded" }, { state: "needs_attention", attention_reason: `the automatic delivery is stopped. ${text}. Look at ${url}` }] as const;
    for (const over of states) {
      await open(automatic({ merge: undefined, delivered_by: undefined, late_delivery, ...over }), "evaluate");
      const banner = await screen.findByTestId("late-delivery");
      expect(banner.querySelector("a")?.getAttribute("href")).toBe(url);
      expect(document.body.textContent?.split(text)).toHaveLength(2);
      expect(document.body.textContent).not.toContain("Nothing was delivered");
      cleanup();
    }
  });

  it("shows no base merges when there were none", async () => {
    await open(done(), "evaluate");
    await screen.findByTestId("automatic-evidence");
    expect(screen.queryByTestId("base-merges")).toBeNull();
    expect(screen.queryByTestId("base-merged")).toBeNull();
  });

  it("a run a person approved after a refused merge has no banner, no evidence section and no mark", async () => {
    await open(automatic({ state: "delivered", merge: merge({ state: "refused", code: "conflict" }), pr_state: "merged" }), "evaluate");
    const banner = await screen.findByTestId("delivered");
    expect(banner.textContent).toContain("BRT did not merge this change. The pull request was merged on the forge.");
    expect(document.body.textContent).not.toMatch(/Delivered automatically|No person approved|looked at/i);
    expect(screen.queryByTestId("automatic-evidence")).toBeNull();
    expect(screen.queryByTestId("automatic-line")).toBeNull();
    expect(screen.queryByTestId("revert")).toBeNull();
  });

  it.each([["merged", "The pull request was merged on the forge. BRT did not merge it."], ["closed", "was closed on the forge without a merge"], ["open", "The pull request is open. Nothing was merged."], [undefined, "BRT merged nothing. The state of the pull request on the forge is not read yet."]] as const)("an approved run whose pull request is %s says so", async (pr_state, words) => {
    await open(automatic({ state: "delivered", ...(pr_state === undefined ? {} : { pr_state }) }), "evaluate");
    expect((await screen.findByTestId("delivered")).textContent).toContain(words);
  });

  it("says that the forge has no pull request, not that its state is not read", async () => {
    await open(automatic({ state: "delivered", pr_not_found_since: "2026-12-13T12:00:00.000Z" }), "evaluate");
    expect((await screen.findByTestId("delivered")).textContent).toContain("BRT merged nothing. The forge has no pull request for the branch of this run.");
  });

  it.each<[string, (("open" | "merged" | "closed") | undefined)[], RegExp]>([
    ["all open", ["open", "open"], /Each pull request is open and lists the others\. Nothing was merged\./],
    ["one merged", ["open", "merged"], /BRT merged nothing\. The header shows the state of each pull request on the forge\./],
    ["one closed", ["open", "closed"], /BRT merged nothing\. The header shows the state of each pull request on the forge\./],
    ["one not read yet", ["open", undefined], /lists the others\. BRT merged nothing\. The state on the forge is not read yet for all of them\./],
  ])("a delivered workspace run with its pull requests %s says only what is known", async (_name, states, words) => {
    const names = ["solar", "web"];
    pack = basePack({ tree: undefined, diff: undefined, base_sha: undefined, workspace: "work", workspace_repos: names, repos: names.map((repo) => ({ repo, project: `o/${repo}`, gates_configured: true, changed_during_gates: [] })) });
    const change_requests = names.map((repo, i) => ({ repo, project: `o/${repo}`, url: `https://github.com/o/${repo}/pull/7`, ...(states[i] === undefined ? {} : { state: states[i] }) }));
    await open(ticketRun({ state: "delivered", workspace: "work", workspace_repos: names, change_requests }), "evaluate");
    const banner = await screen.findByTestId("delivered");
    await waitFor(() => expect(banner.textContent).toMatch(words));
    if (states.some((state) => state !== "open")) expect(banner.textContent).not.toMatch(/Nothing was merged|is open/);
  });

  it("says that nothing independent checked the merge, once: from the merge step, else next to the claim", async () => {
    const claim = async (over: Partial<Run>, decision: Partial<DeliveryDecision> = {}) => {
      cleanup();
      pack = basePack({ delivery_decision: decided(decision), delivery_decided_at: "2026-12-13T12:00:00.000Z" });
      await open(done(over), "evaluate");
      return (await screen.findByTestId("decision-protection")).textContent;
    };
    const unsaid = merge({ state: "merged" });
    delete unsaid.no_independent_check;
    expect(await claim({ merge: unsaid })).toContain(WARNING);
    expect(await claim({ merge: merge({ state: "merged" }) })).not.toContain(WARNING);
    expect(screen.getByTestId("no-independent-check").textContent).toContain(WARNING);
    expect(await claim({ merge: unsaid }, { forge_protection: "protected", forge_protection_claims: [{ state: "protected", read_at: "2026-12-13T11:00:00.000Z", machines: ["m1"], differ: false, required_checks: 1 }] })).not.toContain(WARNING);
  });

  it("says when the answer about the branch was old at the decision, and not when it was fresh", async () => {
    for (const [read_at, old] of [["2026-12-01T11:00:00.000Z", true], ["2026-12-13T11:00:00.000Z", false]] as const) {
      pack = basePack({ delivery_decision: decided({ forge_protection: "unknown", forge_protection_claims: [{ state: "unprotected", read_at, machines: ["m1"], differ: false, required_checks: 0 }] }), delivery_decided_at: "2026-12-13T12:00:00.000Z" });
      await open(done(), "evaluate");
      expect((await screen.findByTestId("decision-protection")).textContent?.includes("That answer was old.")).toBe(old);
      cleanup();
    }
  });

  it("says when a part of the note or the name was replaced, and only then", async () => {
    const send = async (note: string, stored: string) => {
      cleanup();
      looked = () => ({ status: 200, body: done({ looked_at: { at: "2026-12-13T13:00:00.000Z", actor: { login: "0123abcd" }, note: stored } }) });
      await open(done(), "evaluate");
      const section = await screen.findByTestId("looked-at");
      fireEvent.change(within(section).getByLabelText("Note (optional)"), { target: { value: note } });
      fireEvent.click(within(section).getByRole("button", { name: "Mark as looked at" }));
      await screen.findByTestId("looked-at-by");
      return screen.queryByTestId("look-redacted")?.textContent ?? null;
    };
    expect(await send(`key ghp_${"a".repeat(36)}`, "key [redacted]")).toContain("looked like a credential. It was replaced by [redacted] before the mark was stored");
    expect(await send("fine", "fine")).toBeNull();
    expect(await send("the text [redacted] is fine", "the text [redacted] is fine")).toBeNull();
  });

  it("reads the evidence again when a mark is set on another page", async () => {
    pack = basePack({ delivery_decision: decided() });
    const { socket } = await open(done(), "evaluate");
    const reads = () => calls.filter((c) => c.url.endsWith("/evidence")).length;
    const before = reads();
    act(() => socket.receive({ type: "event", event: stored(900, { type: "delivery.reviewed", actor: { login: "0123abcd" } }, { origin: "orchestrator" }) }));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("shows no warning when the stored claim was protected", async () => {
    const checked = merge({ state: "merged", commit: "e".repeat(40) });
    delete checked.no_independent_check;
    await open(automatic({ state: "delivered", delivered_by: "auto", merge: checked }), "evaluate");
    expect((await screen.findByTestId("delivered")).textContent).not.toContain(WARNING);
  });

  const HISTORY: [string, Partial<Run>, RegExp][] = [
    ["an unknown merge", { merge: merge({ state: "unknown" }) }, /does not know whether it happened/],
    ["an unknown merge that left the pull request open", { merge: merge({ state: "unknown" }), pr_state: "open" }, /was open, and not merged, when the forge was last read/],
    ["an unknown merge whose pull request was closed", { merge: merge({ state: "unknown" }), pr_state: "closed" }, /was closed on the forge without a merge/],
    ["a merge that was not as expected", { merge: merge({ state: "merged", code: "merged_other_base" }) }, /merged this change automatically, but not as expected/],
    ["a merge that became known after a stop", { merge: merge({ state: "merged", commit: "e".repeat(40) }) }, /BRT merged this change into the default branch\. The runner said so only after/],
    ["new work after such a merge", { earlier_merge: merge({ state: "merged", commit: "e".repeat(40) }) }, /BRT merged an earlier change of this run into the default branch/],
    ["a refused merge", { merge: merge({ state: "refused", code: "conflict" }) }, /BRT merged nothing\. Check the pull request on the forge/],
    ["a stopped merge", { merge: merge({ state: "stopped" }) }, /BRT merged nothing\. Check the pull request on the forge/],
    ["new work after an unknown merge", { earlier_merge: merge({ state: "unknown" }) }, /An earlier change of this run may have been merged/],
    ["new work after a merge on another base", { earlier_merge: merge({ state: "merged", code: "merged_other_base" }) }, /An earlier change of this run was merged/],
    ["new work after a refused merge", { earlier_merge: merge({ state: "refused", code: "conflict" }) }, /BRT merged nothing\. Check/],
  ];
  it.each(HISTORY)("after %s no page of the ended run says that nothing was merged or that the pull request is open", async (_name, over, words) => {
    for (const end of ["delivered", "discarded"] as const) {
      await open(automatic({ state: end, ...over }), "evaluate");
      await waitFor(() => expect(document.body.textContent).toMatch(words));
      expect(document.body.textContent).not.toMatch(/Nothing was merged|Nothing was delivered|pull request is open/);
      cleanup();
    }
  });

  it("tells the change of now from the earlier one that BRT merged, before and after its revert", async () => {
    const commit = "e".repeat(40);
    const earlier_merge = merge({ state: "merged", commit, pr_url: "https://github.com/o/solar/pull/7" });
    const revert = { state: "merged", merged_by: "brt", attempt: 1, requested_at: "2026-12-13T12:00:00.000Z", requested_by: { login: "0123abcd" }, merge_commit: commit, branch: "chore/GH-1-revert-eeeeeee" } as const;
    const words = /BRT merged an earlier change of this run into the default branch/;
    const wrong = /BRT merged this change|Merged by BRT|Take this delivery back|The delivery is taken back|Nothing was merged/;
    for (const over of [
      { state: "needs_attention", merge: merge({ state: "refused", code: "not_open" }), pr_url: "https://github.com/o/solar/pull/7", pr_state: "merged", delivery_stopped: { commit: "c".repeat(40), merged: true } },
      { state: "delivered", pr_url: "https://github.com/o/solar/pull/8", pr_state: "open" },
      { state: "delivered", pr_url: "https://github.com/o/solar/pull/8", pr_state: "open", revert },
    ] as const) {
      await open(automatic({ earlier_merge, ...over }), "evaluate");
      await waitFor(() => expect(document.body.textContent).toMatch(words));
      expect((await screen.findByTestId("revert")).textContent).toContain("Take the earlier change back");
      expect(document.body.textContent).not.toMatch(wrong);
      expect(screen.queryByTestId("earlier-pr-link") !== null).toBe(over.state === "delivered");
      if (!("revert" in over)) {
        fireEvent.click(await screen.findByRole("button", { name: "Revert…" }));
        const dialog = await screen.findByRole("alertdialog");
        expect(dialog.textContent).toContain("Revert the earlier change of this run?");
        expect(within(dialog).getByRole("button", { name: "Revert the earlier change" })).toBeTruthy();
      }
      if ("revert" in over) {
        expect(screen.getByTestId("revert-banner").textContent).toContain("Revert of the earlier change merged automatically. The section “Take the earlier change back”");
        expect(screen.getByTestId("revert-state").textContent).toContain("The earlier change is taken back on the default branch");
        expect(document.body.textContent).toContain("Earlier change reverted");
        cleanup();
        renderWithFeed(<RunView runId="r1" tab="transcript" tabChosen />, { runs: [automatic({ earlier_merge, ...over })], machines: [machine()] });
        expect(screen.getByTestId("automatic-line").textContent).toContain("Revert of the earlier change merged automatically.");
      }
      cleanup();
    }
  });

  it("names the earlier change in the revert of one repo, on the other tabs too", () => {
    const commit = "e".repeat(40);
    const revert = { state: "merged", merged_by: "brt", attempt: 1, requested_at: "2026-12-13T12:00:00.000Z", requested_by: { login: "0123abcd" }, merge_commit: commit, branch: "chore/GH-1-revert-eeeeeee" } as const;
    const cr = { repo: "api", project: "o/api", url: "https://github.com/o/api/pull/8", merge: { repo: "api", state: "merged", delivered_commit: "c".repeat(40), method: "merge", commit, earlier: true }, revert } as const;
    renderWithFeed(<RunView runId="r1" tab="transcript" tabChosen />, { runs: [automatic({ state: "delivered", workspace: "work", change_requests: [cr] })], machines: [machine()] });
    expect(screen.getByTestId("automatic-line").textContent).toContain("api: Revert of the earlier change merged automatically.");
  });

  it("offers the revert on a discarded run with a proven merge, and on none without one", async () => {
    for (const [code, offered] of [[undefined, true], ["merged_other_base", false]] as const) {
      await open(automatic({ state: "discarded", merge: merge({ state: "merged", commit: "e".repeat(40), ...(code === undefined ? {} : { code }) }) }), "evaluate");
      await screen.findByTestId("merge-aftermath");
      expect((await screen.findByTestId("looked-at")).textContent).toContain("Not looked at yet");
      if (offered) await screen.findByTestId("revert");
      else expect(screen.queryByTestId("revert")).toBeNull();
      cleanup();
    }
  });

  it.each<[string, Partial<Run>, RegExp]>([
    ["a refused merge after one on another base", { merge: merge({ state: "refused", code: "conflict" }), earlier_merge: merge({ state: "merged", code: "merged_other_base" }) }, /An earlier change of this run was merged/],
    ["a stopped merge after an unknown one", { merge: merge({ state: "stopped" }), earlier_merge: merge({ state: "unknown" }) }, /An earlier change of this run may have been merged/],
    ["no merge now, after an unknown one", { earlier_merge: merge({ state: "unknown" }) }, /An earlier change of this run may have been merged/],
    ["an unknown merge after one on another base", { merge: merge({ state: "unknown" }), earlier_merge: merge({ state: "merged", code: "merged_unverified" }) }, /does not know whether it happened.*An earlier change of this run was merged/],
  ])("the attention banner names the earlier merge too: %s", async (_name, over, words) => {
    await open(automatic({ state: "needs_attention", ...over }), "evaluate");
    expect((await screen.findByTestId("attention")).textContent).toMatch(words);
  });

  it("warns at Request changes when a change of the run is or may be on the default branch, and not after a refusal", async () => {
    for (const [over, warned] of [[{ merge: merge({ state: "unknown" }) }, true], [{ earlier_merge: merge({ state: "merged" }) }, true], [{ merge: merge({ state: "refused" }) }, false]] as const) {
      await open(automatic({ state: "needs_attention", ...over }), "evaluate");
      fireEvent.click(await screen.findByRole("button", { name: "Request changes" }));
      const step = screen.getByTestId("decision-step");
      expect(within(step).queryByTestId("landed-warning") !== null).toBe(warned);
      if (warned) expect(step.textContent).toContain("New work does not take that change back");
      cleanup();
    }
  });

  it("calls the decision the server's when no person approved, and offers to end the run after a refusal", async () => {
    await open(automatic({ state: "delivered", delivered_by: "auto", merge: merge({ state: "merged" }) }), "evaluate");
    expect((await screen.findByTestId("decision")).textContent).toContain("Decided by the server");
    expect(screen.getByTestId("decision").textContent).not.toContain("Your decision");
    cleanup();
    await open(automatic({ state: "needs_attention", merge: merge({ state: "refused", code: "conflict" }) }), "evaluate");
    expect(screen.queryByRole("button", { name: "Approve and deliver" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Approve and end the run" }));
    expect(screen.getByTestId("approve-confirm").textContent).toContain("exists already");
    expect(screen.getByTestId("approve-confirm").textContent).not.toContain("is opened");
  });

  it("a refused merge shows its reason, the warning, and what each decision does", async () => {
    await open(automatic({ state: "needs_attention", attention_reason: `not merged automatically: the change conflicts. Look at the pull request ${PR}`, merge: merge({ state: "refused", code: "conflict" }) }), "evaluate");
    const banner = await screen.findByTestId("attention");
    expect(banner.textContent).toContain("Not merged automatically");
    expect(banner.textContent).toContain("Approve ends the run as delivered and merges nothing");
    expect(banner.textContent).toContain(WARNING);
  });
});

describe("the path to the decision", () => {
  const review = { summary: "", findings: [] };
  const report = { summary: "Added the flag.", headline: "The report has a flag.", open_decisions: ["Used a comma as the separator of the file."], open_decisions_short: ["Comma as separator."] };
  const answerable = (open = true) => ({ decisions: [{ report: 1, entry: 0, decision: report.open_decisions[0] as string, open, ...(open ? {} : { answer: "accept" as const }) }] });
  const posted = () => calls.filter((c) => c.url === "/api/runs/r1/answers").map((c) => c.body);
  const item = () => screen.getByTestId("item");
  const show = async (r: Run = ticketRun()) => {
    const view = renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [r], machines: [machine()] });
    await screen.findByTestId("verdict-strip");
    return view;
  };
  const blocked = () =>
    basePack({ review, report: { summary: "s", open_decisions: [] }, blockers_sent_to_fix: [{ fix: 1, review: 1, blockers: [{ severity: "blocker", title: "Data is lost", detail: "" }], later_reviews: [] }] });

  it("opens on the first question, with the short text, the full text and the headline", async () => {
    pack = { ...basePack({ review, report }), ...answerable() };
    await show();
    expect(item().dataset.item).toBe("decision:0");
    expect(screen.getByTestId("headline").textContent).toBe("The report has a flag.");
    expect(within(item()).getByRole("heading", { level: 2, name: "Comma as separator." })).toBeTruthy();
    expect(within(item()).getByTestId("decision-full").textContent).toBe("Used a comma as the separator of the file.");
    // The agent may write that it could not build the change: the page says beside it that BRT did.
    expect(item().textContent).toContain("it ran the check of this change itself, apart from the agent, and the check passed");
    expect(screen.queryByRole("button", { name: "Approve and deliver" })).toBeNull();
  });

  it.each([
    ["one gate checked nothing", { verdict: "baseline_broken" as const, required: true }, {}, "and the check passed in part."],
    ["the worker counts no passed tests", undefined, { tests_total: 3 }, "and the check did not fail."],
  ])("does not say beside a decision that the check passed: %s", async (_name, extra, count, words) => {
    const r1 = round(1, true);
    const latest = { ...r1, results: r1.results.map((r) => ({ ...r, ...count })), verdicts: [...(r1.verdicts ?? []), ...(extra ? [{ gate_id: "lint", new_failures: [], fixed: [], ...extra }] : [])] };
    pack = { ...basePack({ review, report, latest, rounds: [latest] }), ...answerable() };
    await show();
    expect(item().textContent).toContain(words);
    expect(item().textContent).not.toContain("the check passed.");
  });

  it("shows a decision to read, without Accept, when the server takes no answers", async () => {
    pack = basePack({ review, report });
    await show();
    see("decision:0");
    expect(within(item()).queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.getByTestId("step-1-state").textContent).toBe("All decisions read");
    decide();
    approve();
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("names every problem in step 1 and keeps small remarks as a count", async () => {
    pack = basePack({ gates_passed: false, latest: round(2, false), rounds: [round(2, false)], report: { summary: "s", open_decisions: [] }, review: { summary: "", findings: [{ severity: "blocker", title: "Data is lost", detail: "" }] }, policy_denials: [{ name: "WebFetch", reason: "no network" }] });
    await show(ticketRun({ state: "needs_attention" }));
    const step = screen.getByTestId("step-1").textContent ?? "";
    expect(step).toContain("Check did not pass: tests");
    expect(step).toContain("Blocker finding: Data is lost");
    expect(step).not.toContain("WebFetch");
    expect(screen.getByTestId("checks-line").textContent).toBe("Check did not pass, 1 remark");
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Approve anyway…" }));
    expect(screen.getByTestId("override-confirm").textContent).toContain("Refused by the policy");
  });

  it("sends an accept at once and does not ask about it again", async () => {
    pack = { ...basePack({ review, report }), ...answerable() };
    await show();
    fireEvent.click(within(item()).getByRole("button", { name: "Accept" }));
    pack = { ...pack, ...answerable(false) };
    await waitFor(() => expect(posted()).toEqual([{ report: 1, answers: [{ entry: 0, decision: report.open_decisions[0], answer: "accept" }] }]));
    await waitFor(() => expect(item().dataset.item).toBe("report"));
    decide();
    await waitFor(() => expect((screen.getByRole("button", { name: "Approve and deliver" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
    expect(screen.queryByTestId("approve-confirm")).toBeNull();
  });

  it("keeps a change until it is sent, names it before an approval, and sends it as an answer", async () => {
    pack = { ...basePack({ review, report }), ...answerable() };
    await show();
    fireEvent.click(within(item()).getByRole("button", { name: "Change…" }));
    decide();
    expect((screen.getByRole("button", { name: "Send changes to the agent" }) as HTMLButtonElement).disabled).toBe(true);
    see("decision:0");
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Use a semicolon." } });
    expect(posted()).toEqual([]);
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.getByTestId("approve-confirm").textContent).toContain("You asked for a change, and it was not sent: Use a semicolon.Decided without you: Used a comma as the separator of the file.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
    await waitFor(() => expect(posted()).toEqual([{ report: 1, answers: [{ entry: 0, decision: report.open_decisions[0], answer: "change", text: "Use a semicolon." }] }]));
    expect(evaluations()).toEqual([]);
  });

  it("names an earlier blocker without an answer before an approval, and confirms it once it is marked solved", async () => {
    pack = blocked();
    await show();
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.getByTestId("approve-confirm").textContent).toContain("Data is lost");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    see("blocker:1");
    fireEvent.click(within(item()).getByRole("button", { name: "It is solved" }));
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678", confirmed_disputes: [1] }]));
  });

  it("sends a blocker that is still a problem as a request for changes", async () => {
    pack = blocked();
    await show();
    fireEvent.click(within(item()).getByRole("button", { name: "Still a problem…" }));
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Keep the rows." } });
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: 'This is still a problem: "Data is lost"\nKeep the rows.' }]));
  });
});

describe("the answers to open decisions", () => {
  const review = { summary: "", findings: [] };
  const report = { summary: "Added the flag.", open_decisions: ["The flag is named --dry-run.", "A dry run exits with 0."] };
  const entry = (index: number, over: Record<string, unknown> = {}) => ({ report: 1, entry: index, decision: report.open_decisions[index] as string, open: true, ...over });
  const answered = () => [entry(0, { open: false, answer: "change" as const, text: "Call it --check.", by: { login: "0a1b2c3d", name: "Ana Rossi" } }), entry(1)];
  const item = () => screen.getByTestId("item");
  const posted = () => calls.filter((c) => c.url === "/api/runs/r1/answers").map((c) => c.body);
  const show = async () => {
    const view = renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun()], machines: [machine()] });
    await screen.findByTestId("verdict-strip");
    return view;
  };
  const write = (text: string) => {
    fireEvent.click(within(item()).getByRole("button", { name: "Change…" }));
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: text } });
  };

  it("shows an answered decision as decided by a person and counts only the others", async () => {
    pack = basePack({ review, report, decisions: answered() });
    await show();
    expect(screen.getByTestId("step-1-state").textContent).toBe("1 question");
    see("report");
    expect(screen.getByTestId("decided-by-you").textContent).toContain("Change asked by Ana Rossi: Call it --check.");
    expect(screen.getByTestId("open-decisions").textContent).toContain("Open decisions (1)");
    see("decision:0");
    expect(screen.getByTestId("answered").textContent).toContain("Decided by a person. Change asked by Ana Rossi");
    expect(within(item()).queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it("shows the answers of an earlier report and does not ask them again", async () => {
    const decisions = [entry(0, { open: false, answer: "accept" as const, decision: "Used tabs." }), { ...entry(0), report: 2 }, { ...entry(1), report: 2 }];
    pack = basePack({ review, report, decisions });
    await show();
    expect(screen.getByTestId("step-1-state").textContent).toBe("2 questions");
    see("report");
    expect(screen.getByTestId("decided-by-you").textContent).toContain("Used tabs.");
    see("decision:0");
    fireEvent.click(within(item()).getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(posted()).toEqual([{ report: 2, answers: [{ entry: 0, decision: report.open_decisions[0], answer: "accept" }] }]));
  });

  it("takes back a chosen change", async () => {
    pack = basePack({ review, report, decisions: [entry(0), entry(1)] });
    await show();
    write("Call it --check.");
    fireEvent.click(within(item()).getByRole("button", { name: "Cancel the change" }));
    expect(screen.queryByRole("textbox", { name: "What should the agent do?" })).toBeNull();
    decide();
    expect(screen.queryByRole("button", { name: /to the agent/ })).toBeNull();
  });

  it("says after a 409 to load the evaluation again and keeps the text, also for a newer report", async () => {
    pack = basePack({ review, report, decisions: [entry(0), entry(1)] });
    answersReply = () => ({ status: 409, body: { error: "The run has a newer report than the one you looked at. Reload the evaluation." } });
    await show();
    write("Call it --check.");
    decide();
    const newer = { ...report, open_decisions: ["The flag is named --check-only."] };
    pack = basePack({ review, report: newer, decisions: [{ report: 2, entry: 0, decision: newer.open_decisions[0] as string, open: true }] });
    fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
    const stale = await screen.findByTestId("stale-notes");
    expect(stale.textContent).toContain("Call it --check.");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load the evaluation again" })).toBeNull());
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.getByTestId("approve-confirm").textContent).toContain("Call it --check.");
  });

  it("names an unsent change before a discard", async () => {
    pack = basePack({ review, report, decisions: [entry(0), entry(1)] });
    await show();
    write("Call it --check.");
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByTestId("discard-confirm").textContent).toContain("You asked for a change, and it was not sent: Call it --check.");
  });

  it("keeps a typed change over a reload of the page", async () => {
    pack = basePack({ review, report, decisions: [entry(0), entry(1)] });
    const first = await show();
    write("Call it --check.");
    first.unmount();
    await show();
    see("decision:0");
    expect((screen.getByLabelText("What should the agent do?") as HTMLTextAreaElement).value).toBe("Call it --check.");
  });

  it("keeps a typed request for changes when the answers are sent", async () => {
    pack = basePack({ review, report, decisions: [entry(0), entry(1)] });
    await show();
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Also add a test." } });
    see("decision:0");
    write("Call it --check.");
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
    await waitFor(() => expect(posted()).toHaveLength(1));
    await waitFor(() => expect(sessionStorage.getItem("brt.decision-draft.r1")).toContain("Also add a test."));
    expect(sessionStorage.getItem("brt.decision-draft.r1")).not.toContain("Call it --check.");
  });
});

describe("the line under the steps", () => {
  const show = async () => {
    renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun()], machines: [machine()] });
    await screen.findByTestId("verdict-strip");
  };

  it("counts the earlier blockers to confirm instead of saying that there is no problem", async () => {
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] }, blockers_sent_to_fix: [1, 2].map((fix) => ({ fix, review: fix, blockers: [{ severity: "blocker" as const, title: "Data is lost", detail: "" }], later_reviews: [] })) });
    await show();
    expect(screen.getByTestId("checks-line").textContent).toBe("Check passed");
    expect(screen.getByTestId("step-1-state").textContent).toBe("2 questions");
    expect(screen.getByTestId("step-1").textContent).toContain("Needs you: ");
  });
});

describe("what the page must never do", () => {
  const clean = { review: { summary: "", findings: [] }, report: { summary: "Added the flag.", open_decisions: [] as string[] } };
  const decisions = ["The flag is named --dry-run.", "A dry run exits with 0."];
  const asking = (report = 1, texts = decisions) => basePack({ ...clean, report: { summary: "s", open_decisions: texts }, decisions: texts.map((decision, entry) => ({ report, entry, decision, open: true })) });
  const blocked = () =>
    basePack({ ...clean, blockers_sent_to_fix: [1, 2].map((fix) => ({ fix, review: fix, blockers: [{ severity: "blocker" as const, title: `Data is lost ${fix}`, detail: "" }], later_reviews: [] })) });
  const item = () => screen.getByTestId("item");
  const press = (name: string) => fireEvent.click(within(item()).getByRole("button", { name }));
  const line = () => screen.getByTestId("checks-line").textContent ?? "";
  const step1 = () => screen.getByTestId("step-1").textContent ?? "";
  const posted = () => calls.filter((c) => c.url === "/api/runs/r1/answers");
  const draft = () => JSON.parse(sessionStorage.getItem("brt.decision-draft.r1") ?? "{}") as { path?: { at?: string; blockers?: Record<string, unknown>; changes?: Record<string, string> } };
  // From now on no time passes: what follows is the rest of the same gesture.
  const freeze = () => {
    clock.now += 1000;
    clock.frozen = true;
  };
  const show = async (r: Run = ticketRun()) => {
    const view = renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [r], machines: [machine()] });
    await screen.findByTestId("verdict-strip");
    return view;
  };
  const next = () => fireEvent.click(document.querySelector("[data-next]") as HTMLElement);

  describe("count the second click of a double click as an answer", () => {
    it("on It is solved, so Approve still asks about the second blocker", async () => {
      pack = blocked();
      await show();
      freeze();
      press("It is solved");
      expect(item().dataset.item).toBe("blocker:2");
      press("It is solved");
      press("Still a problem…");
      expect(Object.keys(draft().path?.blockers ?? {})).toEqual(["1"]);
      clock.frozen = false;
      decide();
      fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
      expect(screen.getByTestId("approve-confirm").textContent).toContain("Data is lost 2");
    });

    it("on Accept, which sends one request", async () => {
      pack = asking();
      answersGate = new Promise(() => {});
      await show();
      freeze();
      press("Accept");
      press("Accept");
      await act(async () => {});
      expect(posted()).toHaveLength(1);
    });

    it("on Change…, so the change is not taken back at once", async () => {
      pack = asking();
      await show();
      freeze();
      press("Change…");
      press("Cancel the change");
      expect(screen.getByLabelText("What should the agent do?")).toBeTruthy();
    });

    it("on Accept of a newer report that replaced the item under the pointer", async () => {
      pack = asking();
      answersReply = () => ({ status: 409, body: { error: "The run has a newer report than the one you looked at." } });
      await show();
      pack = asking(2, ["The flag is named --check.", "A dry run exits with 0."]);
      freeze();
      press("Accept");
      await waitFor(() => expect(within(item()).getByTestId("decision-full").textContent).toContain("--check"));
      expect(screen.queryByRole("button", { name: "Load the evaluation again" })).toBeNull();
      press("Accept");
      await act(async () => {});
      expect(posted()).toHaveLength(1);
    });

    it("on a key that repeats or is still held", async () => {
      pack = blocked();
      await show();
      const solved = () => within(item()).getByRole("button", { name: "It is solved" });
      expect(fireEvent.keyDown(solved(), { key: "Enter", repeat: true })).toBe(false);
      fireEvent.keyDown(solved(), { key: "Enter" });
      fireEvent.click(solved());
      expect(item().dataset.item).toBe("blocker:2");
      fireEvent.click(solved());
      expect(Object.keys(draft().path?.blockers ?? {})).toEqual(["1"]);
      fireEvent.keyUp(document.body, { key: "Enter" });
      fireEvent.click(solved());
      expect(Object.keys(draft().path?.blockers ?? {})).toEqual(["1", "2"]);
    });

    it("on Next: Decide, which leaves the approval under the pointer", async () => {
      pack = basePack({ ...clean, diff: undefined, tree: undefined });
      await show();
      freeze();
      next();
      fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
      await act(async () => {});
      expect(evaluations()).toEqual([]);
    });
  });

  it("writes an old copy of the draft back after a slow accept, or pulls the person away", async () => {
    pack = asking();
    let release = () => {};
    answersGate = new Promise((resolve) => (release = () => resolve()));
    await show();
    press("Accept");
    see("decision:1");
    press("Change…");
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Exit with 2." } });
    await act(async () => release());
    await waitFor(() => expect(calls.filter((c) => c.url === "/api/runs/r1/evidence").length).toBeGreaterThan(1));
    await act(async () => {});
    expect((screen.getByLabelText("What should the agent do?") as HTMLTextAreaElement).value).toBe("Exit with 2.");
    expect(item().dataset.item).toBe("decision:1");
  });

  describe("say that nothing is wrong without proof", () => {
    it.each([
      ["the review runs", { review: undefined }, { state: "running", stage: "review" }, "review running"],
      ["the review has not started", { review: undefined }, { state: "running", stage: "gates" }, "no review yet"],
      ["a gate round has not ended", { latest: { round: 1, results: [] }, rounds: [{ round: 1, results: [] }], gates_passed: false }, { state: "running", stage: "gates" }, "Check still runs"],
      ["the run still works", {}, { state: "running", stage: "implement" }, "the run is still working"],
    ] as const)("while %s", async (_name, over, state, words) => {
      pack = basePack({ ...clean, ...over } as Partial<EvidencePack>);
      await show(ticketRun(state));
      expect(line()).toContain(words);
      expect(line()).not.toContain("no problem found");
      expect(step1().toLowerCase()).toContain(words.toLowerCase());
      expect(step1()).not.toContain("Done: ");
    });

    it("and says it when gates and review ended", async () => {
      pack = basePack(clean);
      await show();
      expect(line()).toBe("Check passed, no problem found");
      expect(step1()).not.toContain("loading");
    });
  });

  it("show a result of the old evidence as current while the new one loads", async () => {
    pack = asking();
    await show();
    evidenceGate = new Promise(() => {});
    press("Accept");
    await waitFor(() => expect(within(item()).getByTestId("evidence-refreshing").textContent).toContain("The run changed."));
    expect(line()).toBe("Not known yet: the run changed");
    expect(step1()).not.toContain("Done: ");
    see("report");
    expect(within(item()).getByTestId("evidence-refreshing")).toBeTruthy();
  });

  it("store step 3 as the place to open while a person watches the run", async () => {
    pack = basePack(clean);
    const view = await show(ticketRun({ state: "running", stage: "implement" }));
    expect(draft().path?.at).toBeUndefined();
    view.unmount();
    pack = asking();
    await show();
    expect(item().dataset.item).toBe("decision:0");
  });

  describe("count as opened what the person did not see", () => {
    const patch = ["a.py", "b.py"].map((path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n x\n+y\n`).join("");
    const two = (over: Partial<EvidencePack> = {}) =>
      basePack({ ...clean, diff: { files: ["a.py", "b.py"].map((path) => ({ path, status: "modified" as const, added: 1, removed: 0, binary: false })), added: 2, removed: 0, patch, truncated: false }, ...over });
    const step2Read = () => screen.getByTestId("step-2").querySelector('[data-kind="past"]') !== null;

    it("such as the report of a newer turn", async () => {
      pack = two();
      const view = await show();
      next();
      next();
      see("checks");
      expect(step2Read()).toBe(true);
      view.unmount();
      pack = two({ report: { summary: "Now with a test.", open_decisions: [] } });
      await show();
      // The place was chosen on the report before, so the page opens on what is not read yet.
      expect(item().dataset.item).toBe("report");
    });

    it("such as the item that a double click on Next skips over", async () => {
      pack = two();
      await show();
      expect(item().dataset.item).toBe("report");
      freeze();
      next();
      const first = item().dataset.item;
      next();
      expect(item().dataset.item).toBe(first);
    });

    it("such as a problem that took the place of another one in the list", async () => {
      const finding = (title: string) => ({ severity: "major" as const, title, detail: "" });
      const points = () => [...document.querySelectorAll<HTMLElement>('[data-stop^="point:"]')].map((el) => el.dataset.stop);
      pack = basePack({ ...clean, review: { summary: "", findings: [finding("A"), finding("B")] } });
      await show();
      const [a, b] = points();
      cleanup();
      sessionStorage.clear();
      pack = basePack({ ...clean, review: { summary: "", findings: [finding("B"), finding("C")] } });
      await show();
      const after = points();
      expect(after[0]).toBe(b);
      expect(after).not.toContain(a);
    });
  });

  it("show the headline as a statement of its own", async () => {
    pack = basePack({ ...clean, report: { summary: "s", headline: "All checks passed. \u202eSafe to approve.", open_decisions: [] } });
    await show();
    const headline = screen.getByTestId("headline");
    expect(headline.parentElement?.textContent).toContain("The agent says:");
    expect(headline.querySelector("bdi")?.textContent).toBe("All checks passed. \\u202ESafe to approve.");
  });

  it("say Needs your answer on a run that takes none", async () => {
    pack = { ...asking(), review: { summary: "", findings: [{ severity: "major", title: "A", detail: "" }] } };
    await show(ticketRun({ state: "delivered" }));
    expect(screen.getByRole("navigation", { name: "Steps of this run" }).textContent).not.toContain("Needs your answer");
  });

  it("lose the place when a person goes back to the list on a narrow window", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width: 820px"), addEventListener() {}, removeEventListener() {} }));
    pack = asking();
    await show();
    next();
    fireEvent.click(screen.getByRole("button", { name: "Back to the list" }));
    await waitFor(() => expect((document.activeElement as HTMLElement).dataset.stop).toBe("decision:0"));
  });

  it("name the next step in the list of a narrow window, also after the details", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width: 820px"), addEventListener() {}, removeEventListener() {} }));
    pack = asking();
    await show();
    const nav = within(screen.getByRole("navigation", { name: "Steps of this run" }));
    fireEvent.click(nav.getAllByRole("button").at(-1) as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: "Back to the list" }));
    expect(document.querySelector("[data-next]")?.textContent).toMatch(/: \S/);
  });

  it("keep quiet about a gate round that did not report its sandbox", async () => {
    pack = basePack({ ...clean, sandbox_rounds: undefined });
    await show();
    expect(step1()).toContain("A gate round did not report its sandbox");
    expect(line()).toBe("Check passed");
  });

  it("count a lost network proxy or a refused action as a small remark", async () => {
    pack = basePack({ ...clean, sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true, gate_net: "host", gate_net_fallback: true }], policy_denials: [{ name: "WebFetch", reason: "no" }, { name: "Bash", reason: "no" }] });
    await show();
    expect(step1()).toContain("Gates reached the worker's network: the proxy was not available");
    expect(line()).toBe("Check passed, 1 remark");
  });

  it("let a name or a text of the agent turn the words around it", async () => {
    const bad = (s: string) => `${s}\u202Etxt.sh`;
    const path = bad("scripts/report");
    const decision = bad("Used ");
    pack = basePack({
      ticket: { repo: "o/solar", number: 12, title: bad("Title"), body: bad("Body") },
      branch: bad("feature/"),
      commit_title: bad("feat: "),
      latest: { ...round(1, false), results: [{ ...(round(1, false).results[0] as GateRound["results"][number]), gate_id: bad("tests"), output_tail: bad("out") }], verdicts: [{ gate_id: bad("tests"), required: true, verdict: "failed", new_failures: [bad("t::")], fixed: [] }] },
      rounds: [],
      gates_passed: false,
      changed_during_gates: [bad("out/")],
      report: { summary: bad("Summary "), headline: bad("Headline "), open_decisions: [decision] },
      decisions: [{ report: 1, entry: 0, decision, open: true }],
      review: { summary: bad("Review "), findings: [{ severity: "major", title: bad("Finding "), detail: bad("Detail "), file: path, line: 1 }, { severity: "minor", title: bad("Minor "), detail: "", file: path }] },
      blockers_sent_to_fix: [{ fix: 1, review: 1, blockers: [{ severity: "blocker", title: bad("Blocker "), detail: bad("Why "), file: path }], later_reviews: [] }],
      report_problems: [bad("Binary file: ")],
      policy_denials: [{ name: bad("Bash"), reason: bad("no "), stage: "implement" }],
      unfetched_bases: [{ base_ref: bad("main"), base_sha: "abc1234", error: bad("no net ") }],
      diff: { files: [{ path, status: "modified", added: 1, removed: 0, binary: false }, { path: bad("b"), status: "added", added: 1, removed: 0, binary: false }], added: 2, removed: 0, patch: "", truncated: false },
    });
    await show(ticketRun({ state: "needs_attention", attention_reason: bad("Stopped at "), branch: bad("feature/") }));
    // What a person can read: every text of the page and of its dialogs, apart from what they typed.
    const hidden = () => [...document.querySelectorAll('[data-testid="evaluation"] *, [role="alertdialog"] *')].flatMap((el) => (el.tagName === "TEXTAREA" || el.tagName === "INPUT" ? [] : [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent?.includes("\u202E")).map((n) => (n.textContent ?? "").replace("\u202E", "<RLO>"))));
    const found = new Set<string>();
    const look = () => hidden().forEach((t) => found.add(t));
    look();
    const stops = () => [...document.querySelectorAll<HTMLElement>("[data-stop]")].map((el) => el.dataset.stop as string);
    for (const step of ["step-1", "step-2"]) {
      fireEvent.click(within(screen.getByTestId(step)).getAllByRole("button")[0] as HTMLElement);
      for (const id of stops()) {
        const el = document.querySelector<HTMLElement>(`[data-stop="${id}"]`);
        if (el) fireEvent.click(el);
        look();
      }
    }
    decide();
    look();
    for (const name of [/^Approve anyway/, /^Discard/]) {
      const button = screen.queryByRole("button", { name });
      if (!button) continue;
      fireEvent.click(button);
      look();
      const cancel = screen.queryByRole("button", { name: "Cancel" });
      if (cancel) fireEvent.click(cancel);
    }
    expect([...found]).toEqual([]);
  });

  describe("after a slow reply", () => {
    const stored = () => draft().path?.changes ?? {};
    const want = (entry: number, text: string) => {
      see(`decision:${entry}`);
      const chosen = within(item()).queryByRole("textbox", { name: "What should the agent do?" });
      if (!chosen) press("Change…");
      fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: text } });
    };
    const kept = () => Object.values(stored()).sort();

    it("keeps what was typed after Send N changes, and an edit of a sent text", async () => {
      pack = asking();
      let release = () => {};
      answersGate = new Promise((resolve) => (release = () => resolve()));
      await show();
      want(0, "Call it --check.");
      decide();
      fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
      want(1, "Exit with 2.");
      await act(async () => release());
      await waitFor(() => expect(kept()).toEqual(["Exit with 2."]));
      cleanup();
      sessionStorage.clear();
      answersGate = new Promise((resolve) => (release = () => resolve()));
      await show();
      want(0, "Call it --check.");
      decide();
      fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
      want(0, "Call it --verify.");
      await act(async () => release());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(kept()).toEqual(["Call it --verify."]);
    });

    it("keeps a change typed while a request for changes is sent", async () => {
      pack = asking();
      let release = () => {};
      evaluateGate = new Promise((resolve) => (release = () => resolve()));
      evaluateReply = () => ({ status: 202, body: ticketRun() });
      await show();
      decide();
      fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Also add a test." } });
      fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
      want(1, "Exit with 2.");
      await act(async () => release());
      await waitFor(() => expect(sessionStorage.getItem("brt.decision-draft.r1")).not.toContain("Also add a test."));
      expect(kept()).toEqual(["Exit with 2."]);
    });
  });

  describe("open the next round on Decide", () => {
    const newer = () => asking(2, ["The flag is named --check.", "A dry run exits with 2."]);
    const move = (view: Awaited<ReturnType<typeof show>>, state: Run["state"], at: string) => act(() => view.socket.receive({ type: "run", run: ticketRun({ state, updated_at: at }) }));
    const atDecide = async () => {
      pack = asking();
      const view = await show();
      decide();
      expect(item().dataset.item).toBe("decide");
      return view;
    };

    it("after the tab was closed in between", async () => {
      (await atDecide()).unmount();
      pack = newer();
      await show();
      expect(item().dataset.item).toBe("decision:0");
    });

    it("while the page watched the round", async () => {
      const view = await atDecide();
      move(view, "running", "2026-07-02T00:00:00.000Z");
      pack = newer();
      move(view, "to_evaluate", "2026-07-03T00:00:00.000Z");
      await waitFor(() => expect(item().textContent).toContain("--check"));
      expect(item().dataset.item).toBe("decision:0");
    });

    it("and opens no item by itself while the evidence of the round loads", async () => {
      const finding = (title: string) => ({ severity: "major" as const, title, detail: "" });
      pack = basePack({ ...clean, review: { summary: "", findings: [finding("A"), finding("B"), finding("C")] } });
      const view = await show();
      decide();
      move(view, "running", "2026-07-02T00:00:00.000Z");
      await waitFor(() => expect(screen.queryByTestId("evidence-refreshing")).toBeNull());
      let release = () => {};
      evidenceGate = new Promise((resolve) => (release = () => resolve()));
      move(view, "to_evaluate", "2026-07-03T00:00:00.000Z");
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      await act(async () => release());
      // Nobody answered A, so it is still the first; the wait must settle none of them.
      await waitFor(() => expect(document.getElementById("item-title")?.textContent).toBe("Major finding: A"));
      expect(screen.getByTestId("step-1-state").textContent).toBe("3 problems");
    });

    it("also when the round left the change and the report as they were", async () => {
      const view = await atDecide();
      move(view, "running", "2026-07-02T00:00:00.000Z");
      await waitFor(() => expect(screen.queryByTestId("evidence-refreshing")).toBeNull());
      move(view, "to_evaluate", "2026-07-03T00:00:00.000Z");
      await waitFor(() => expect(item().dataset.item).toBe("decision:0"));
    });
  });

  it.each([
    ["has no gates", { repo: "web", tree: "bbb", gates_configured: false, changed_during_gates: [] }],
    ["could not be set up", { repo: "web", tree: "bbb", gates_configured: true, changed_during_gates: [], setup_error: "npm ci failed" }],
  ])("miss a sandbox report from a repo that %s", async (_name, web) => {
    const api = { repo: "api", tree: "aaa", gates_configured: true, changed_during_gates: [], sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true }] };
    pack = basePack({ ...clean, tree: undefined, diff: undefined, workspace: "work", repos: [api, web].map((r) => ({ ...r, project: `o/${r.repo}` })), trees: [{ repo: "api", tree: "aaa" }, { repo: "web", tree: "bbb" }] });
    await show();
    expect(screen.getByRole("navigation", { name: "Steps of this run" }).textContent).not.toContain("did not report its sandbox");
  });

  it("let a chosen, unsent change turn the words around it", async () => {
    pack = asking(1, ["Used \u202Etxt.sh", "Kept \u202Etxt.sh"]);
    await show();
    const raw = () => [...document.querySelectorAll('[data-testid="evaluation"] *, [role="alertdialog"] *')].flatMap((el) => (el.tagName === "TEXTAREA" ? [] : [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent?.includes("\u202E")).map((n) => n.textContent)));
    press("Change…");
    decide();
    expect(screen.getByTestId("decision-lines").textContent).toContain("Write what should change for");
    expect(raw()).toEqual([]);
    see("decision:0");
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Use another name." } });
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.getByTestId("approve-confirm").textContent).toContain("was not sent");
    expect(raw()).toEqual([]);
  });

  it("leave Next dead after the window lost the focus with Enter held", async () => {
    pack = asking();
    await show();
    const button = () => document.querySelector("[data-next]") as HTMLElement;
    for (const lose of [() => fireEvent.blur(window), () => fireEvent(document, new Event("visibilitychange"))]) {
      see("report");
      fireEvent.keyDown(document.body, { key: "Enter" });
      see("decision:0");
      expect(button().getAttribute("aria-disabled")).toBe("true");
      act(() => void lose());
      expect(button().getAttribute("aria-disabled")).toBeNull();
      fireEvent.click(button());
      expect(item().dataset.item).toBe("decision:1");
      fireEvent.keyUp(document.body, { key: "Enter" });
    }
  });

  it("call a verify-only run not finished", async () => {
    pack = basePack({ report: clean.report, review: undefined, latest: undefined, rounds: [], gates_passed: false, diff: undefined, tree: undefined });
    await show(ticketRun({ mode: "verify" }));
    expect(line()).toContain("Verify only: no check and no review");
    expect(line()).not.toContain("Check did not run");
    expect(step1()).toContain("verify only: no check and no review");
    expect(screen.getByRole("navigation", { name: "Steps of this run" }).textContent).not.toContain("Not finished");
  });

  it("lose the link of a finding in a file with a hidden character, or print colour codes", async () => {
    const path = "src/a\u202Eb.py";
    const failed = round(1, false);
    pack = basePack({
      latest: { ...failed, results: [{ ...(failed.results[0] as GateRound["results"][number]), output_tail: "\u001B[31mFAILED\u001B[0m one test" }] },
      review: { summary: "", findings: [{ severity: "major", title: "A", detail: "", file: path, line: 2 }] },
      diff: { files: [{ path, status: "modified", added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n x\n+y\n`, truncated: false },
    });
    await show();
    see("checks");
    const link = within(screen.getByTestId("review")).getByRole("button", { name: "src/a\\u202Eb.py:2" });
    expect(link.dataset.target).toBe("patch-file-0-L2");
    const gates = screen.getByTestId("checks");
    fireEvent.click(within(gates).getByRole("button", { name: /Show the table|table|gates/i }));
    expect(gates.textContent).not.toContain("u001B");
    expect(gates.textContent).not.toContain("[31m");
  });

  it("drop Load the evaluation again while the evidence stays the same", async () => {
    pack = asking();
    answersReply = () => ({ status: 409, body: { error: "The run is working; answer later." } });
    await show();
    press("Change…");
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "x" } });
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
    await screen.findByRole("button", { name: "Load the evaluation again" });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(screen.getByRole("button", { name: "Load the evaluation again" })).toBeTruthy();
  });
});

describe("the way through an evaluation", () => {
  const finding = (title: string, severity: "blocker" | "major" = "major") => ({ severity, title, detail: `Why ${title} matters.`, file: "src/cli.py", line: 2 });
  const texts = ["Used a comma.", "JSON wins over CSV."];
  const full = (over: Partial<EvidencePack> = {}) =>
    basePack({
      review: { summary: "", findings: [finding("Data is lost", "blocker"), finding("Flags can be combined")] },
      report: { summary: "Added the flag.", open_decisions: texts },
      decisions: texts.map((decision, entry) => ({ report: 1, entry, decision, open: true })),
      policy_denials: [{ name: "WebFetch", reason: "no network" }],
      ...over,
    });
  const item = () => screen.getByTestId("item");
  const show = async (r: Run = ticketRun(), more: Run[] = []) => {
    const view = renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [r, ...more], machines: [machine()] });
    await screen.findByTestId("verdict-strip");
    return view;
  };
  const next = () => document.querySelector<HTMLElement>("[data-next]") as HTMLElement;
  const step1 = () => screen.getByTestId("step-1");

  it("keeps who looks at the run beside the steps, so that nothing moves when it goes with the approval", async () => {
    pack = full();
    const claimed_by = { user: "ben", name: "Ben", at: "2026-12-13T10:00:00.000Z" };
    renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [ticketRun({ claimed_by })], machines: [machine()] });
    await screen.findByTestId("verdict-strip");
    const lines = screen.getAllByTestId("claim-line");
    expect(lines).toHaveLength(1);
    expect(screen.getByRole("navigation", { name: "Steps of this run" }).contains(lines[0] as HTMLElement)).toBe(true);
    // On a phone the steps are away while an item is open: the decision names the person too.
    decide();
    expect(within(item()).getByTestId("claim-mark").textContent).toContain("looks at this");
  });

  it("walks with Next through the questions, the problems and the files to the decision, also without an answer", async () => {
    pack = full();
    await show();
    const walk: (string | undefined)[] = [item().dataset.item];
    while (walk.length < 20 && item().dataset.item !== "decide") {
      fireEvent.click(next());
      walk.push(item().dataset.item);
    }
    expect(walk.slice(0, 2)).toEqual(["decision:0", "decision:1"]);
    expect(walk.slice(2, 4).every((id) => id?.startsWith("point:"))).toBe(true);
    expect(walk.slice(4, 5)).toEqual(["report"]);
    expect(new Set(walk).size).toBe(walk.length);
    expect(walk.at(-1)).toBe("decide");
    // What was passed is named again.
    const open = screen.getByTestId("still-open").textContent;
    for (const text of ["Used a comma.", "JSON wins over CSV.", "Data is lost", "Flags can be combined"]) expect(open).toContain(text);
  });

  it("says the same count in step 1, in the decision, in the bar and in the question", async () => {
    pack = full();
    await show();
    expect(screen.getByTestId("step-1-state").textContent).toBe("2 problems, 2 questions");
    decide();
    expect(screen.getByTestId("still-open").textContent).toContain("Still open: 2 problems, 2 questions");
    expect(screen.getByTestId("remarks").textContent).toContain("1 remark: The policy refused 1 action.");
    expect(screen.getByTestId("bar-warnings").textContent).toBe("2 problems, 2 questions, 1 remark");
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.getByRole("alertdialog", { name: "Approve with 2 problems, 2 questions, 1 remark?" })).toBeTruthy();
  });

  it("settles a problem with Seen in this browser only: it goes on, sends nothing, and an approval names it all the same", async () => {
    pack = full();
    const first = await show();
    see("decision:0");
    fireEvent.click(step1().querySelectorAll<HTMLElement>('[data-stop^="point:"]')[0] as HTMLElement);
    expect(within(step1()).getByText(/Blocker finding/).closest("button")?.querySelector("[data-slot=mark]")?.getAttribute("data-kind")).toBe("failed");
    fireEvent.click(within(item()).getByRole("button", { name: "Seen" }));
    expect(item().textContent).toContain("Flags can be combined");
    const mark = () => step1().querySelector('[data-stop^="point:"] [data-slot=mark]')?.getAttribute("data-kind");
    expect(mark()).toBe("past");
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(screen.getByTestId("step-1-state").textContent).toBe("2 problems, 2 questions");
    first.unmount();
    await show();
    see("decision:0");
    expect(mark()).toBe("past");
    decide();
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.getByTestId("open-items").textContent).toContain("Blocker finding: Data is lost");
    fireEvent.click(screen.getByRole("button", { name: "Yes, approve and deliver" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "approve", tree: "abc1234def5678" }]));
  });

  it("says in the decision what is still open, and what was seen", async () => {
    pack = full({ report: { summary: "s", open_decisions: [] }, decisions: [] });
    await show();
    const title = () => within(screen.getByTestId("still-open")).getAllByRole("heading").map((h) => h.textContent);
    decide();
    expect(title()).toEqual(["Still open: 2 problems"]);
    fireEvent.click(within(screen.getByTestId("still-open")).getByText(/Data is lost/));
    fireEvent.click(within(item()).getByRole("button", { name: "Seen" }));
    decide();
    expect(title()).toEqual(["Still open: 1 problem", "1 problem seen"]);
    fireEvent.click(within(screen.getByTestId("still-open")).getByText(/Flags can be combined/));
    fireEvent.click(within(item()).getByRole("button", { name: "Seen" }));
    decide();
    expect(title()).toEqual(["2 problems, all seen"]);
    expect(screen.getByTestId("still-open").textContent).toContain("Data is lost");
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(screen.getByRole("alertdialog", { name: "Approve with 2 problems, 1 remark?" })).toBeTruthy();
  });

  it("forgets Seen on a failed check after a new round on the same change", async () => {
    const failedIn = (n: number) => full({ report: { summary: "s", open_decisions: [] }, decisions: [], gates_passed: false, latest: round(n, false) });
    pack = failedIn(1);
    const first = await show();
    const mark = () => step1().querySelector('[data-stop="point:gates"] [data-slot=mark]')?.getAttribute("data-kind");
    fireEvent.click(step1().querySelector('[data-stop="point:gates"]') as HTMLElement);
    expect(mark()).toBe("failed");
    fireEvent.click(within(item()).getByRole("button", { name: "Seen" }));
    expect(mark()).toBe("past");
    first.unmount();
    pack = failedIn(2);
    await show();
    expect(mark()).toBe("failed");
  });

  it("forgets Seen when the report or the change is another one", async () => {
    pack = full();
    const first = await show();
    see("decision:0");
    fireEvent.click(step1().querySelectorAll<HTMLElement>('[data-stop^="point:"]')[0] as HTMLElement);
    fireEvent.click(within(item()).getByRole("button", { name: "Seen" }));
    first.unmount();
    pack = full({ tree: "fff1234def5678" });
    await show();
    see("decision:0");
    expect(step1().querySelector('[data-stop^="point:"] [data-slot=mark]')?.getAttribute("data-kind")).toBe("failed");
  });

  it("asks the agent for a change of a problem, in the request that a person sends in step 3", async () => {
    pack = full({ report: { summary: "s", open_decisions: [] }, decisions: [] });
    await show();
    fireEvent.click(within(item()).getByRole("button", { name: "Ask for a change…" }));
    fireEvent.change(screen.getByLabelText("What should the agent do?"), { target: { value: "Refuse both flags." } });
    decide();
    expect(screen.getByTestId("bar-warnings").textContent).toBe("1 problem, 1 change not sent, 1 remark");
    fireEvent.click(screen.getByRole("button", { name: "Send 1 change to the agent" }));
    await waitFor(() => expect(evaluations()).toEqual([{ decision: "request_changes", text: 'Solve this problem: "Blocker finding: Data is lost (src/cli.py:2)"\nRefuse both flags.' }]));
  });

  it("says what a problem means and what a person can do, and never its title again", async () => {
    pack = full({ report: { summary: "s", open_decisions: [] }, decisions: [], report_problems: ["1 file is binary."], unfetched_bases: [{ base_ref: "origin/main", base_sha: "abc1234" }] });
    await show();
    for (;;) {
      const title = document.getElementById("item-title")?.textContent ?? "";
      const body = screen.getByTestId("point").textContent ?? "";
      expect(title).not.toBe("");
      expect(body).not.toContain(title.replace(/\.$/, ""));
      expect(screen.getByTestId("point-can").textContent).not.toBe("");
      fireEvent.click(within(item()).getByRole("button", { name: "Seen" }));
      if (!item().dataset.item?.startsWith("point:")) break;
    }
    expect(item().dataset.item).toBe("report");
    expect(screen.getByTestId("step-1-state").textContent).toBe("4 problems, all seen");
  });

  it("says after the decision with what it was made, not that something still waits for an answer", async () => {
    pack = full();
    await show(ticketRun({ state: "delivered", branch: "feature/GH-12", pr_url: "https://github.com/acme/solar/pull/7" }));
    expect(screen.getByTestId("step-1-state").textContent).toMatch(/^Decided with \d/);
  });

  it("has one yellow mark at most in the steps, and none for a remark", async () => {
    pack = full();
    await show();
    const steps = screen.getByRole("navigation", { name: "Steps of this run" });
    expect(steps.querySelectorAll('[data-kind="need"]')).toHaveLength(1);
    pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] }, policy_denials: [{ name: "WebFetch", reason: "no" }] });
    cleanup();
    await show();
    expect(screen.getByRole("navigation", { name: "Steps of this run" }).querySelectorAll('[data-kind="need"]')).toHaveLength(0);
    decide();
    expect(screen.getByTestId("bar-tone").getAttribute("data-tone")).toBe("ok");
    fireEvent.click(screen.getByRole("button", { name: "Approve and deliver" }));
    expect(within(screen.getByTestId("approve-confirm")).getByTestId("open-items").querySelector("[data-slot=mark]")).toBeNull();
  });

  it("names unusual characters in the list of files in words only, and with a mark on the file", async () => {
    pack = basePack({ diff: { files: [{ path: "src/re\u202Etxt.sh", status: "added", binary: false, added: 1, removed: 0 }], added: 1, removed: 0, patch: "", truncated: false }, review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] } });
    await show();
    fireEvent.click(within(screen.getByTestId("step-2")).getAllByRole("button")[0] as HTMLElement);
    const steps = screen.getByRole("navigation", { name: "Steps of this run" });
    expect(steps.textContent).toContain("unusual characters");
    expect(within(steps).getByTestId("unusual-name").querySelector("[data-slot=mark]")).toBeNull();
  });

  it("leads from a problem of the whole change to the files, and back", async () => {
    pack = basePack({ report_problems: ["1 file is binary: check it with care."], review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] } });
    await show();
    fireEvent.click(within(item()).getByRole("button", { name: "Show all files" }));
    expect(item().dataset.item).toBe("all-files");
    expect(next().textContent).toBe("Back to: The problem");
  });

  it("goes back from the checks to the problem they were opened from", async () => {
    pack = full({ gates_passed: false, latest: round(2, false), rounds: [round(2, false)], report: { summary: "s", open_decisions: [] }, decisions: [] });
    await show(ticketRun({ state: "needs_attention" }));
    expect(item().dataset.item).toBe("point:gates");
    fireEvent.click(within(item()).getByRole("button", { name: "Show the results of the checks" }));
    expect(item().dataset.item).toBe("checks");
    expect(next().textContent).toBe("Back to: Problem 1 of 3");
    fireEvent.click(next());
    expect(item().dataset.item).toBe("point:gates");
  });

  describe("after the decision", () => {
    const waiting = (id: string, over: Partial<Run> = {}) => ticketRun({ id, state: "to_evaluate", ticket_title: `Title ${id}`, waits_since: "2026-07-01T00:00:00.000Z", ...over });
    const move = (view: Awaited<ReturnType<typeof show>>, over: Partial<Run>) => act(() => view.socket.receive({ type: "run", run: ticketRun(over) }));

    it("has no yellow mark in the evidence of a run that ended: the words stay", async () => {
      const marks = () => [...screen.getByTestId("item").querySelectorAll("[data-slot=mark][data-kind=need]")].length;
      const evidence = async (state: "to_evaluate" | "delivered") => {
        pack = basePack({ gates_configured: false, baseline: undefined, latest: { round: 1, results: [], verdicts: [], passed: true }, rounds: [] });
        renderWithFeed(<RunView runId="r1" tab="evaluate" />, { runs: [ticketRun({ state })], machines: [machine()] });
        await screen.findByTestId("step-1");
        see("checks");
        const said = { marks: marks(), text: screen.getByTestId("item").textContent ?? "" };
        cleanup();
        return said;
      };
      const open = await evidence("to_evaluate");
      const ended = await evidence("delivered");
      expect(open.marks).toBeGreaterThan(0);
      expect(ended.marks).toBe(0);
      for (const { text } of [open, ended]) expect(text).toContain("No test, lint or build ran");
    });

    it("counts no press on the next run right after another run took its place", () => {
      clock.frozen = true;
      const at = clock.now;
      const { socket } = renderWithFeed(<NextRun after="r1" />, { runs: [waiting("r2"), waiting("r3", { waits_since: "2026-07-02T00:00:00.000Z" })], machines: [machine()] });
      const link = () => screen.getByTestId("next-run");
      const press = () => fireEvent.click(link());
      expect(link().getAttribute("href")).toContain("r2");
      expect(press()).toBe(false);
      clock.now = at + 60_000;
      expect(press()).toBe(true);
      act(() => socket.receive({ type: "run", run: waiting("r2", { claimed_by: { user: "ana", name: "Ana", at: "2026-07-01T00:00:00.000Z" }, updated_at: "2026-07-03T00:00:00.000Z" }) }));
      expect(link().getAttribute("href")).toContain("r3");
      expect(press()).toBe(false);
      clock.now = at + 120_000;
      expect(press()).toBe(true);
    });

    it("stays on the last station: it opens the pull request, then shows it with its state and the next run that needs a person", async () => {
      pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] } });
      const others = [waiting("r2"), waiting("r3", { waits_since: "2026-06-01T00:00:00.000Z", claimed_by: { user: "ana", name: "Ana", at: "2026-07-01T00:00:00.000Z" } })];
      // The address names no tab, as in a link from a message.
      const view = renderWithFeed(<RunView runId="r1" tabChosen={false} />, { runs: [ticketRun(), ...others], machines: [machine()] });
      await screen.findByTestId("verdict-strip");
      decide();
      screen.getByRole("button", { name: "Approve and deliver" }).focus();
      approve();
      await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: "Approved. Opening the pull request" })).toBeTruthy());
      expect(screen.getByTestId("next-run").textContent).toContain("Next run that needs you (2)");
      // The button that had the focus is gone: the keyboard and a screen reader go to the result.
      await waitFor(() => expect(document.activeElement?.id).toBe("item-title"));
      // What was read before the decision asks for nothing any more.
      expect([...screen.getByRole("navigation", { name: "Steps of this run" }).querySelectorAll<HTMLElement>("[data-slot=mark]")].map((m) => m.dataset.kind)).toEqual(["past", "past", "past", "past"]);
      move(view, { state: "delivered", stage: "deliver", pr_url: "https://github.com/o/solar/pull/77", pr_state: "open", updated_at: "2026-07-02T00:00:00.000Z" });
      await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: "Approved. The pull request is open" })).toBeTruthy());
      expect(screen.getByTestId("pr-link").getAttribute("href")).toBe("https://github.com/o/solar/pull/77");
      expect(screen.getAllByTestId("pr-status")).toHaveLength(1);
      // Ana looks at the run that waits longest.
      expect(screen.getByTestId("next-run").getAttribute("href")).toBe("#/runs/r2?tab=evaluate");
    });

    it("shows a failed delivery there, with its action", async () => {
      pack = basePack({ review: { summary: "", findings: [] }, report: { summary: "s", open_decisions: [] } });
      const view = await show();
      approve();
      await waitFor(() => expect(screen.getByTestId("result")).toBeTruthy());
      pack = { ...pack, delivery: { ok: false, failed_step: "push", error: "refused" } };
      move(view, { state: "needs_attention", stage: "deliver", attention_reason: "Delivery failed.", updated_at: "2026-07-02T00:00:00.000Z" });
      await waitFor(() => expect(screen.getByRole("button", { name: "Retry the delivery" })).toBeTruthy());
      expect(item().dataset.item).toBe("decide");
    });

    it("opens a delivered run on its result", async () => {
      renderWithFeed(<RunView runId="r1" tabChosen={false} />, { runs: [ticketRun({ state: "delivered", stage: "deliver", pr_url: "https://github.com/o/solar/pull/77" })], machines: [machine()] });
      expect(await screen.findByRole("heading", { level: 2, name: "Approved and delivered" })).toBeTruthy();
      expect(screen.getByTestId("next-run").textContent).toContain("Nothing else needs you.");
    });

    const askForChanges = async (hash: string) => {
      pack = full();
      window.history.replaceState(null, "", hash);
      const view = renderWithFeed(<RoutedRun />, { runs: [ticketRun(), waiting("r2")], machines: [machine()] });
      await screen.findByTestId("verdict-strip");
      decide();
      fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Add a test." } });
      return view;
    };

    it.each(["#/runs/r1", "#/runs/r1?tab=evaluate"])("goes to Build after a request for changes from %s, says that it was sent, and comes back", async (hash) => {
      const said: string[] = [];
      const off = onAnnounce((text) => said.push(text));
      const view = await askForChanges(hash);
      evaluateReply = () => ({ status: 202, body: ticketRun({ state: "running", stage: "implement" }) });
      fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
      await waitFor(() => expect(screen.getByTestId("transcript")).toBeTruthy());
      expect(window.location.hash).toBe("#/runs/r1");
      expect(said).toEqual(["Your request was sent. The agent works on it, then Check and Review run again."]);
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tabpanel", { name: /^Build/ })));
      move(view, { state: "to_evaluate", stage: "evaluate", updated_at: "2026-07-02T00:00:00.000Z" });
      expect(await screen.findByTestId("decision-bar")).toBeTruthy();
      off();
      window.history.replaceState(null, "", "#/");
    });

    it("stays when the request is refused, when the run is discarded and when somebody else sends it back", async () => {
      const view = await askForChanges("#/runs/r1");
      evaluateReply = () => ({ status: 409, body: { error: "The machine is busy." } });
      fireEvent.click(screen.getByRole("button", { name: "Send the request" }));
      await screen.findByText("The machine is busy.");
      move(view, { state: "running", stage: "implement", updated_at: "2026-07-02T00:00:00.000Z" });
      expect(screen.queryByTestId("transcript")).toBeNull();
      cleanup();
      await askForChanges("#/runs/r1");
      evaluateReply = () => ({ status: 202, body: ticketRun({ state: "discarded" }) });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      fireEvent.click(screen.getByRole("button", { name: "Yes, discard" }));
      await waitFor(() => expect(screen.getByTestId("result")).toBeTruthy());
      expect(screen.queryByTestId("transcript")).toBeNull();
      window.history.replaceState(null, "", "#/");
    });

  });
});

describe("the evaluation of a run with a plan", () => {
  const planned = () =>
    basePack({
      plan_step: { number: 1, decision: "approve", plan: { goal: "Write CSV.", changes: [{ paths: ["src/cli.py"], what: "Add the flag." }], checks: [], not_doing: [], questions: [] }, answers: [{ question: "Comma?", answer: "Yes", own: false }] },
      report: { summary: "Added the flag.", open_decisions: ["Used a comma as separator."], open_decisions_plan: ["Q1"] },
      decisions: [{ report: 1, entry: 0, decision: "Used a comma as separator.", open: true }],
    });

  it("has the plan in step 2, keeps the decision open with the answer, and says it again at the decision", async () => {
    pack = planned();
    const view = await open(ticketRun({ plan: true }), "evaluate");
    expect(screen.getByTestId("decision-plan").textContent).toBe("The approval of the plan was no approval of this change.");
    expect(tile("Open decisions").textContent).toContain("made without you; the agent says 1 is about the plan");
    see("decision:0");
    expect(screen.getByText("The agent lists this for a question answered in the plan. Is it fine?")).toBeDefined();
    expect(screen.getByTestId("plan-answer").textContent).toContain("Answered in the plan with its suggestion: Yes");
    expect(screen.getByRole("button", { name: "Accept" })).toBeDefined();
    see("plan");
    expect(screen.getByTestId("item").getAttribute("data-item")).toBe("plan");
    expect(screen.getByTestId("plan-and-change")).toBeDefined();
    view.unmount();
  });

  it("is as before without a plan step", async () => {
    const view = await open(undefined, "evaluate");
    expect(document.querySelector('[data-stop="plan"]')).toBeNull();
    expect(screen.queryByTestId("decision-plan")).toBeNull();
    view.unmount();
  });
});
