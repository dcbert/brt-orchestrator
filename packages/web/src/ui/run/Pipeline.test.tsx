// @vitest-environment jsdom
import type { Event, Run } from "@brt/protocol";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { machine, run, stored } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { GatesPanel, GatesTable } from "./Pipeline.tsx";
import { RunView } from "./RunView.tsx";
import { StateBadge } from "../shared/state.tsx";

afterEach(cleanup);

const gatesRound = (configured: boolean): Event[] => [
  { type: "stage.started", stage: "gates", round: 1 },
  { type: "gates.finished", round: 1, configured },
  { type: "stage.ended", stage: "gates", round: 1, outcome: "passed" },
];

const checkStation = () => {
  const el = document.querySelector<HTMLElement>('[data-station="check"]');
  if (!el) throw new Error("no Check station");
  return el;
};

const openRun = async (configured: boolean) => {
  const { socket } = renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, stage: "evaluate", state: "to_evaluate" })] });
  act(() => gatesRound(configured).forEach((e, i) => socket.receive({ type: "event", event: stored(i + 1, e, { origin: "orchestrator" }) })));
  await screen.findByText(configured ? "Passed in round 1" : "No gates configured");
};

describe("the stations of a run", () => {
  it("shows the Check station of a run without configured gates as no gates, not as passed", async () => {
    await openRun(false);
    const station = checkStation();
    expect(station.dataset.state).toBe("none");
    expect(station.textContent).toContain("Check: no gates, gates.");
    expect(station.textContent).not.toMatch(/passed|done/i);
    expect(station.querySelector("svg")).toBeNull();
    act(() => fireEvent.focus(within(station).getByRole("tab")));
    expect((await screen.findByRole("tooltip")).textContent).toContain("No gate is configured for this repo");
  });

  it("shows configured gates that passed as passed", async () => {
    await openRun(true);
    expect(checkStation().dataset.state).toBe("past");
    expect(checkStation().textContent).toContain("Passed in round 1");
  });
});

describe("the stations of a delivered run", () => {
  const openDelivered = async (over: Partial<Run>, outcome: "passed" | "failed" = "passed") => {
    const events: Event[] = [
      { type: "stage.started", stage: "gates", round: 1 },
      { type: "gates.finished", round: 1, configured: true },
      { type: "stage.ended", stage: "gates", round: 1, outcome },
      ...(outcome === "passed" ? [{ type: "stage.started", stage: "review", round: 1 } as const, { type: "stage.ended", stage: "review", round: 1, outcome } as const] : []),
      { type: "stage.started", stage: "deliver" },
      { type: "stage.ended", stage: "deliver", outcome: "passed" },
    ];
    const delivered = run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, stage: "deliver", state: "delivered", gates_passed: outcome === "passed", ...over });
    const { socket } = renderWithFeed(<RunView runId="r1" />, { machines: [machine()], runs: [delivered] });
    act(() => events.forEach((e, i) => socket.receive({ type: "event", event: stored(i + 1, e, { origin: "orchestrator" }) })));
    await screen.findAllByText(outcome === "passed" ? "Passed in round 1" : "Failed in round 1");
    return screen.getByTestId("run-line");
  };

  it("does not say that a person approved what BRT merged by itself, and draws another mark", async () => {
    const line = await openDelivered({ delivered_by: "auto" });
    expect(line.textContent).toContain("Merged: automatically, evaluation. Without a person");
    expect(line.textContent).not.toMatch(/approved/);
    const merged = line.querySelector('[data-station="you"] svg path')?.getAttribute("d");
    cleanup();
    const approved = await openDelivered({});
    expect(approved.textContent).toContain("You: approved, evaluation. Delivered");
    expect(approved.querySelector('[data-station="you"] svg path')?.getAttribute("d")).not.toBe(merged);
  });

  it("gives the check of an approval in the header only to a run that a person approved", () => {
    const mark = (over: Partial<Run>) => {
      const { container } = render(<StateBadge run={run({ kind: "ticket", state: "delivered", stage: "deliver", ...over })} />);
      expect(container.textContent).toBe("Delivered");
      return container.querySelector("[data-slot=mark]")?.getAttribute("data-kind") ?? null;
    };
    const merge = { state: "refused", code: "not_open", delivered_commit: "c", method: "merge", since: "2026-12-13T10:00:00.000Z" } as const;
    expect(mark({})).toBe("approved");
    expect(mark({ merge: { ...merge, merged_by: "forge" } })).toBe("merged");
    expect(mark({ merge: { ...merge, merged_by: "not_known" } })).toBeNull();
    expect(mark({ kind: "prompt" })).toBeNull();
  });

  it("keeps gates that failed on the line of a run that a person approved anyway, also on a phone", async () => {
    await openDelivered({}, "failed");
    expect(checkStation().dataset.state).toBe("failed");
    expect(checkStation().textContent).toContain("Check: failed, gates. Failed in round 1");
    // Under the stations a phone has no room for what each one found.
    const problems = screen.getByTestId("line-problems");
    expect(problems.textContent).toBe("Check: Failed in round 1");
    expect(problems.className).toContain("sm:hidden");
  });

  it("has no line of problems when every station went well", async () => {
    await openDelivered({});
    expect(screen.queryByTestId("line-problems")).toBeNull();
  });
});

type Gate = Extract<Event, { type: "gate.finished" }>;
const gate = (gate_id: string, round: number, over: Partial<Gate> = {}): Gate => ({
  type: "gate.finished",
  gate_id,
  round,
  required: true,
  status: "passed",
  exit_code: 0,
  duration_ms: 1200,
  output_tail: "ok",
  ...over,
});

const rowOf = (id: string) => {
  const row = screen.getByTestId("gates-table").querySelector<HTMLElement>(`[data-gate="${id}"]`);
  if (!row) throw new Error(`no row ${id}`);
  return row;
};

describe("Gates view", () => {
  it("says that the gates have not run yet, with what comes next", () => {
    render(<GatesPanel events={[]} />);
    expect(screen.getByText("The gates have not run yet")).toBeTruthy();
    expect(screen.queryByTestId("gates-table")).toBeNull();
  });

  it("opens the gate that skipped every test, does not count it as passed, and calls the size over the limit", () => {
    const row = (gate_id: string, verdict: "passed" | "failed") => ({ gate_id, required: true, verdict, new_failures: [], fixed: [] });
    const show = (verdicts: ReturnType<typeof row>[], passed: boolean) =>
      render(
        <GatesPanel
          events={[
            stored(1, gate("tests", 1)),
            stored(2, gate("e2e", 1, { tests_total: 10, tests_passed: 0, output_tail: "10 skipped" })),
            stored(3, { type: "gates.finished", round: 1, configured: true }),
            stored(4, { type: "gates.verdict", round: 1, passed, verdicts }),
          ]}
        />,
      );
    show([row("tests", "passed"), row("e2e", "passed")], true);
    expect(screen.getByTestId("gates-summary").textContent).toBe("Passed in part in round 1Round 1: 2 checks, 1 passed, 1 in which no test passed.e2e skipped every test.");
    expect(screen.getByText("10 skipped")).toBeTruthy();
    cleanup();
    show([row("tests", "passed"), row("brt:diff-size", "failed")], false);
    expect(screen.getByTestId("gates-summary").textContent).toContain("2 checks, 1 passed, 1 over the limit.");
    expect(rowOf("brt:diff-size").textContent).toContain("Over the limit");
    expect(screen.queryByTestId("gates-unnamed")).toBeNull();
  });

  it("names the failing gate and its new failures without opening anything, and every state in words", () => {
    const failures = ["t::a", "t::b", "t::c", "t::d"];
    render(
      <GatesPanel
        events={[
          stored(1, gate("tests", 0)),
          stored(2, gate("lint", 0, { status: "failed", exit_code: 1 })),
          stored(3, { type: "gates.finished", round: 0, configured: true }),
          stored(4, gate("tests", 1, { status: "failed", exit_code: 1, failing_tests: failures })),
          stored(5, gate("lint", 1, { status: "failed", exit_code: 1 })),
          stored(6, { type: "gates.finished", round: 1, configured: true }),
          stored(7, {
            type: "gates.verdict",
            round: 1,
            passed: false,
            verdicts: [
              { gate_id: "tests", required: true, verdict: "failed", new_failures: failures, fixed: [] },
              { gate_id: "lint", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] },
            ],
          }),
        ]}
      />,
    );
    const summary = screen.getByTestId("gates-summary").textContent ?? "";
    expect(summary).toContain("Failed in round 1");
    expect(summary).toContain("Round 1: 2 checks, 0 passed, 1 failed, 1 broken on the base commit.");
    expect(summary).toContain("tests failed: new failures t::a, t::b, t::c, t::d");

    const tests = rowOf("tests");
    expect(tests.textContent).toContain("failed, 4 failing");
    expect(tests.textContent).toContain("Failed");
    expect(tests.textContent).toContain("t::a");
    expect(tests.textContent).not.toContain("t::d");
    fireEvent.click(within(tests).getByRole("button", { name: "and 1 more" }));
    expect(screen.getByText("New failing tests (4)")).toBeTruthy();
    expect(screen.getAllByText("t::d").length).toBeGreaterThan(0);

    expect(rowOf("lint").textContent).toContain("Broken on the base commit");
    expect(screen.queryByTestId("gates-none")).toBeNull();
    expect(screen.getByRole("button", { name: /a failure that the base commit also had does not block/ })).toBeTruthy();
    expect(screen.getByTestId("gates-base").textContent).toBe("Base commit (round 0): 2 gates ran");
  });

  // The gate that a person reads first is open from the start.
  const expectOpen = () => expect(within(rowOf("lint")).getByRole("button", { name: "Hide the details of lint" }).getAttribute("aria-expanded")).toBe("true");

  it("does not say that the base commit had no failure when the gate could not run there", () => {
    render(
      <GatesPanel
        events={[
          stored(1, gate("lint", 0, { status: "error", exit_code: null, error: "not run: no copy" })),
          stored(2, { type: "gates.finished", round: 0, configured: true }),
          stored(3, gate("lint", 1, { status: "failed", exit_code: 1 })),
          stored(4, { type: "gates.finished", round: 1, configured: true }),
          stored(5, { type: "gates.verdict", round: 1, passed: false, verdicts: [{ gate_id: "lint", required: true, verdict: "failed", new_failures: [], fixed: [] }] }),
        ]}
      />,
    );
    expectOpen();
    expect(screen.getByText("Failed. The gate could not run on the base commit, so there is nothing to compare this failure with.")).toBeTruthy();
    expect(screen.queryByText(/that the base commit did not have/)).toBeNull();
  });

  const judged = (base: Parameters<typeof gate>[2], verdict: "failed" | "baseline_broken", names: string[] = []) => [
    stored(1, gate("lint", 0, base)),
    stored(2, { type: "gates.finished", round: 0, configured: true }),
    stored(3, gate("lint", 1, { status: "failed", exit_code: 1 })),
    stored(4, { type: "gates.finished", round: 1, configured: true }),
    stored(5, { type: "gates.verdict", round: 1, passed: verdict !== "failed", verdicts: [{ gate_id: "lint", required: true, verdict, new_failures: names, fixed: [] }] }),
  ];

  it("does not call failing tests new when the gate could not run on the base commit", () => {
    render(<GatesPanel events={judged({ status: "error", exit_code: null }, "failed", ["t::a"])} />);
    expect(screen.getByTestId("gates-summary").textContent).toContain("lint failed: failing tests t::a. The gate could not run on the base commit, so there is nothing to compare this failure with.");
    expect(rowOf("lint").textContent).toContain("nothing to compare with:");
    expectOpen();
    expect(screen.getByText("Failing tests (1)")).toBeTruthy();
    expect(screen.queryByText("New failing tests (1)")).toBeNull();
  });

  it("does not say of a stored run that a gate also failed on the base commit when it could not run there", () => {
    render(<GatesPanel events={judged({ status: "error", exit_code: null }, "baseline_broken")} />);
    expect(rowOf("lint").textContent).toContain("Not compared with the base commit");
    expectOpen();
    expect(
      screen.getByText("It does not block, because an older rule judged this run. The gate could not run on the base commit, so nothing shows that this failure is old. Check its output yourself."),
    ).toBeTruthy();
    expect(screen.queryByText(/also failed on the base commit, and/)).toBeNull();
  });

  it("says that a gate which failed on the base commit names no failing test", () => {
    render(<GatesPanel events={judged({ status: "failed", exit_code: 1 }, "baseline_broken")} />);
    expectOpen();
    expect(screen.getByText(/this gate also failed on the base commit, and it names no failing test/)).toBeTruthy();
  });

  it("says once that a judged round has no new failures, and marks a check without a command", () => {
    render(
      <GatesPanel
        events={[
          stored(1, gate("tests", 0)),
          stored(2, { type: "gates.finished", round: 0, configured: true }),
          stored(3, gate("tests", 1)),
          stored(4, { type: "gates.finished", round: 1, configured: true }),
          stored(5, {
            type: "gates.verdict",
            round: 1,
            passed: true,
            verdicts: [
              { gate_id: "tests", required: true, verdict: "passed", new_failures: [], fixed: [] },
              { gate_id: "brt:empty-diff", required: true, verdict: "passed", new_failures: [], fixed: [] },
            ],
          }),
        ]}
      />,
    );
    expect(screen.getByTestId("gates-none").textContent).toBe("Round 1: no new failures and no fixed tests.");
    expect(screen.queryByText("New failures")).toBeNull();
    expect(rowOf("brt:empty-diff").textContent).toContain("no command");
    expect(rowOf("brt:empty-diff").textContent).toContain("change is not empty");
  });

  it("does not say none while a gate has no verdict yet", () => {
    render(<GatesPanel events={[stored(1, gate("tests", 0)), stored(2, { type: "gate.started", gate_id: "lint", round: 0 })]} />);
    expect(screen.queryByTestId("gates-none")).toBeNull();
    expect(rowOf("lint").textContent).toContain("running");
    expect(rowOf("tests").textContent).toContain("passed");
    expect(rowOf("tests").textContent).toContain("no verdict");
  });

  it("opens the gate that failed, and a person can close it", () => {
    render(<GatesPanel events={judged({}, "failed", ["t::a"])} />);
    expectOpen();
    fireEvent.click(screen.getByRole("button", { name: "Hide the details of lint" }));
    expect(screen.queryByText("New failing tests (1)")).toBeNull();
  });

  it("never calls a round of a repo without gates passed", () => {
    render(
      <GatesPanel
        events={[
          stored(1, { type: "gates.finished", round: 0, configured: false }),
          stored(2, { type: "gates.finished", round: 1, configured: false }),
          stored(3, { type: "gates.verdict", round: 1, passed: true, verdicts: [] }),
        ]}
      />,
    );
    expect(screen.getByTestId("no-gates")).toBeTruthy();
    expect(screen.getByTestId("gates-summary").textContent).toBe("Not checkedNo gate is configured for this repo, so nothing ran in round 1.");
    const picker = screen.getByRole("group", { name: "Gate rounds" }).textContent ?? "";
    expect(picker).toContain("not checked");
    expect(picker).not.toContain("passed");
    expect(screen.queryByTestId("gates-table")).toBeNull();
  });

  it("says no new failures only when every gate passed, and names each gate that failed without a named test", () => {
    // One verdict of each kind judgeGate gives: a named test, an error, a test count problem, a gate without test
    // names (lint), a check of the orchestrator, and a gate broken on the base commit.
    render(
      <GatesPanel
        events={[
          stored(1, gate("tests", 0)),
          stored(2, gate("lint", 0)),
          stored(3, gate("build", 0)),
          stored(4, gate("count", 0, { tests_total: 10 })),
          stored(5, gate("docs", 0, { status: "failed", exit_code: 1 })),
          stored(6, { type: "gates.finished", round: 0, configured: true }),
          stored(7, gate("tests", 1, { status: "failed", exit_code: 1, failing_tests: ["t::new"] })),
          stored(8, gate("lint", 1, { status: "failed", exit_code: 1 })),
          stored(9, gate("build", 1, { status: "error", exit_code: null, error: "timed out" })),
          stored(10, gate("count", 1, { tests_total: 4 })),
          stored(11, gate("docs", 1, { status: "failed", exit_code: 1 })),
          stored(12, { type: "gates.finished", round: 1, configured: true }),
          stored(13, {
            type: "gates.verdict",
            round: 1,
            passed: false,
            verdicts: [
              { gate_id: "tests", required: true, verdict: "failed", new_failures: ["t::new"], fixed: [] },
              { gate_id: "lint", required: true, verdict: "failed", new_failures: [], fixed: [] },
              { gate_id: "build", required: true, verdict: "failed", new_failures: [], fixed: [] },
              { gate_id: "count", required: true, verdict: "failed", new_failures: [], fixed: [] },
              { gate_id: "docs", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] },
              { gate_id: "brt:empty-diff", required: true, verdict: "failed", new_failures: [], fixed: [] },
            ],
          }),
        ]}
      />,
    );
    expect(screen.queryByTestId("gates-none")).toBeNull();
    const unnamed = screen.getByTestId("gates-unnamed").textContent ?? "";
    for (const name of ["lint", "count"]) expect(unnamed).toContain(`${name} failed with no named test: read its output.`);
    expect(unnamed).toContain("build gave no result (error): open its row for the reason.");
    expect(unnamed).toContain("change is not empty failed with no named test");
    expect(unnamed).not.toContain("tests failed");
    expect(unnamed).not.toContain("docs");
    const summary = screen.getByTestId("gates-summary").textContent ?? "";
    expect(summary).toContain("lint failed with no named test");
    expect(summary).toContain("change is not empty failed. Checked by the orchestrator");
  });

  describe("the gate that is open", () => {
    const failed = (id: string, round: number) => gate(id, round, { status: "failed", exit_code: 1, output_tail: `${id} output ${round}` });
    const verdict = (round: number, ...ids: string[]) => ({ type: "gates.verdict" as const, round, passed: false, verdicts: ids.map((gate_id) => ({ gate_id, required: true, verdict: "failed" as const, new_failures: [], fixed: [] })) });
    const first = [stored(1, gate("lint", 1, { output_tail: "lint output 1" })), stored(2, gate("docs", 1, { output_tail: "docs output 1" }))];
    const second = [...first, stored(3, failed("tests", 1)), stored(4, { type: "gates.finished", round: 1, configured: true }), stored(5, verdict(1, "tests"))];
    const open = () => screen.queryAllByRole("button", { name: /^Hide the details of/ }).map((b) => b.getAttribute("aria-label")?.replace("Hide the details of ", ""));

    it("gives way to the first one that failed, when it opened by itself", () => {
      const { rerender } = render(<GatesPanel events={first} />);
      expect(open()).toEqual(["lint"]);
      rerender(<GatesPanel events={second} />);
      expect(open()).toEqual(["tests"]);
      // A failed one keeps its place, also when a gate above it fails later.
      rerender(<GatesPanel events={[...second, stored(6, verdict(1, "lint", "tests"))]} />);
      expect(open()).toEqual(["tests"]);
    });

    it("never changes when a person opened or closed it", () => {
      const { rerender } = render(<GatesPanel events={first} />);
      fireEvent.click(screen.getByRole("button", { name: "Show the details of docs" }));
      rerender(<GatesPanel events={second} />);
      expect(open()).toEqual(["docs"]);
      fireEvent.click(screen.getByRole("button", { name: "Hide the details of docs" }));
      rerender(<GatesPanel events={[...second, stored(6, verdict(1, "lint", "tests"))]} />);
      expect(open()).toEqual([]);
    });

    it("is chosen again when the next round does not have it", () => {
      const next = [...first, stored(3, gate("unit", 2, { output_tail: "unit output 2" }))];
      const { rerender } = render(<GatesPanel events={first} />);
      rerender(<GatesPanel events={next} />);
      expect(open()).toEqual(["unit"]);
      cleanup();
      const byHand = render(<GatesPanel events={first} />);
      fireEvent.click(screen.getByRole("button", { name: "Show the details of docs" }));
      byHand.rerender(<GatesPanel events={next} />);
      expect(open()).toEqual(["unit"]);
    });
  });

  it("names the repo in the round sentence of a table that shows one repo", () => {
    const one = { round: 1, results: [{ ...gate("tests", 1), repo: "web" }], verdicts: [{ gate_id: "tests", repo: "web", required: true, verdict: "passed" as const, new_failures: [], fixed: [] }] };
    render(<GatesTable baseline={undefined} round={one} />);
    expect(screen.getByTestId("gates-none").textContent).toBe("Round 1 in repo web: no new failures and no fixed tests.");
  });
});

describe("the gates in a wide window", () => {
  it("show the details of one gate beside the table, with the output of the base commit", () => {
    const result = (gate_id: string, round: number, output_tail: string) => ({ gate_id, round, required: true, status: "passed" as const, exit_code: 0, duration_ms: 5, output_tail });
    const verdicts = ["lint", "unit"].map((gate_id) => ({ gate_id, required: true, verdict: "passed" as const, new_failures: [], fixed: [] }));
    render(<GatesTable first beside baseline={{ round: 0, results: [result("unit", 0, "9 tests")] }} round={{ round: 1, passed: true, results: [result("lint", 1, "no problem"), result("unit", 1, "12 tests")], verdicts }} />);
    const beside = () => within(screen.getByTestId("gate-beside"));
    expect(beside().getByRole("heading").textContent).toBe("unit");
    expect(beside().getByText("12 tests")).toBeTruthy();
    expect(beside().getByText("9 tests")).toBeTruthy();
    expect(within(screen.getByTestId("gates-table")).queryByText("12 tests")).toBeNull();
    const lint = screen.getByRole("button", { name: "Show the details of lint" });
    fireEvent.click(lint);
    expect(beside().getByText("no problem")).toBeTruthy();
    // There is always one gate beside the table.
    fireEvent.click(lint);
    expect(beside().getByText("no problem")).toBeTruthy();
  });
});
