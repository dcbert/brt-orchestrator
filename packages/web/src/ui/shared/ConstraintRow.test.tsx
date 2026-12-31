// @vitest-environment jsdom
import type { EvidenceConstraint, EvidencePack, GateRound, GateVerdict } from "@brt/protocol";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { stored } from "../../testing/fixtures.ts";
import { buildTranscript } from "../../transcript/build.ts";
import { checkItems } from "../evaluate/checkItems.ts";
import { GatesSection } from "../evaluate/details.tsx";
import { GatesPanel } from "../run/Pipeline.tsx";

afterEach(cleanup);

const id = (n: number) => `mem_${String(n).padStart(20, "0")}`;
const at = "2026-12-24T10:00:00.000Z";
const row = (n: number, mode: "warn" | "block", verdict: "passed" | "failed", paths: string[], over: Partial<GateVerdict> = {}): GateVerdict => ({
  gate_id: `brt:constraint:${id(n)}`,
  required: mode === "block",
  verdict,
  new_failures: [],
  fixed: [],
  constraint: { node_id: id(n), repo: "solar", node_updated_at: at, type: "protected_paths", mode, paths },
  ...over,
});
const note = (n: number, over: Partial<EvidenceConstraint> = {}): EvidenceConstraint => ({ node_id: id(n), repo: "solar", node_updated_at: at, check: { type: "protected_paths", mode: "warn", paths: ["docs/**"] }, status: "active", title: `Rule ${n}`, ...over });
const pack = (verdicts: GateVerdict[], constraints: EvidenceConstraint[] | undefined, over: Partial<EvidencePack> = {}): EvidencePack => {
  const round: GateRound = { round: 1, passed: !verdicts.some((v) => v.required && v.verdict === "failed"), results: [], verdicts };
  return { run_id: "r1", gates_configured: true, latest: round, rounds: [round], gates_passed: round.passed === true, changed_during_gates: [], fix_rounds: 0, report_problems: [], report_problem_details: [], policy_denials: [], ...over, ...(constraints ? { constraints } : {}) } as EvidencePack;
};

describe("the constraint rows on Evaluate", () => {
  it("show the title, the mode, the paths and a link; the broken ones come first", () => {
    render(<GatesSection pack={pack([row(1, "warn", "passed", []), row(2, "warn", "failed", ["docs/a.md"]), row(3, "block", "failed", ["docs/b.md", "docs/c.md"])], [note(1), note(2, { status: "retired" }), note(3, { changed_since: true })])} />);
    const rows = within(screen.getByTestId("constraint-rows")).getAllByRole("listitem").filter((li) => li.dataset.verdict !== undefined);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^Broken, blocksRule 3These files changed and must not:docs\/b\.mddocs\/c\.mdrepo solar, blocks, changed since/),
      expect.stringMatching(/^Broken, warningRule 2.*docs\/a\.mdrepo solar, only warns, retired since/),
      expect.stringMatching(/^HoldsRule 1repo solar, only warns/),
    ]);
    expect(screen.getByRole("link", { name: "Rule 3" }).getAttribute("href")).toContain(id(3));
  });

  it("show the id of a deleted note, and say when the constraints could not be read", () => {
    render(<GatesSection pack={pack([row(1, "warn", "failed", ["docs/a.md"]), { gate_id: "brt:constraint:unread", required: false, verdict: "failed", new_failures: [], fixed: [] }], [note(1, { status: "deleted", title: undefined })])} />);
    expect(screen.getByTestId("constraint-rows").textContent).toContain(`Deleted constraint ${id(1)}`);
    expect(screen.getByTestId("constraint-rows").textContent).toContain("could not be read when the first gate round began");
  });

  it("say what to do when the repos of the run are not known, or a changed repo is not one of them", () => {
    const missed = (gate_id: string, repo?: string): GateVerdict => ({ ...(repo === undefined ? {} : { repo }), gate_id, required: false, verdict: "failed", new_failures: [], fixed: [] });
    const evidence = pack([missed("brt:constraint:unlisted"), missed("brt:constraint:uncovered", "other")], undefined);
    render(<GatesSection pack={evidence} />);
    for (const words of ["update the runner, or pick the repos when you start the run", "The constraints of the repo other were not checked", "A constraint that blocks may be among them"]) {
      expect(screen.getByTestId("constraint-rows").textContent).toContain(words);
      expect(checkItems(evidence).some((i) => i.kind === "constraint" && i.text.includes(words))).toBe(true);
    }
  });

  it("each broken one is an item to check before an approval, a warning too", () => {
    const evidence = pack([row(1, "warn", "failed", ["a", "b", "c", "d"]), row(2, "warn", "passed", []), row(3, "block", "failed", ["e"])], [note(1), note(2)], { review: { summary: "", findings: [] } });
    expect(checkItems(evidence)).toEqual([
      { kind: "constraint", tone: "attention", text: "Constraint broken, as a warning: Rule 1 (a, b, c and 1 more).", target: "evidence-gates" },
      { kind: "constraint", tone: "failed", text: `Constraint broken: ${id(3)} (e).`, target: "evidence-gates" },
    ]);
  });

  it("a check that was not computed says so", () => {
    const large = row(1, "block", "failed", []);
    const evidence = pack([{ ...large, constraint: large.constraint && { ...large.constraint, too_large: true } }], [note(1)]);
    render(<GatesSection pack={evidence} />);
    expect(screen.getByTestId("constraint-rows").textContent).toContain("the change has too many files");
    expect(checkItems(evidence).map((i) => i.text)).toContain("Constraint broken: Rule 1 (not checked: too many changed files).");
  });

  it("are shown without a gate too, and are not there without a constraint", () => {
    const { rerender } = render(<GatesSection pack={pack([row(1, "block", "failed", ["docs/a.md"])], [note(1)], { gates_configured: false })} />);
    expect(screen.getByTestId("constraint-rows")).toBeTruthy();
    rerender(<GatesSection pack={pack([], undefined)} />);
    expect(screen.queryByTestId("constraint-rows")).toBeNull();
  });
});

describe("the constraint rows while a run works", () => {
  const events = [
    stored(1, { type: "constraints.fixed", constraints: [{ node_id: id(1), repo: "solar", node_updated_at: at, check: { type: "protected_paths", mode: "block", paths: ["docs/**"] } }] }, { origin: "orchestrator" }),
    stored(2, { type: "gates.finished", round: 1, configured: true }),
    stored(3, { type: "gates.verdict", round: 1, passed: false, verdicts: [row(1, "block", "failed", ["docs/a.md"])] }, { origin: "orchestrator" }),
  ];

  it("the gates view names the row in words and opens to the paths", () => {
    render(<GatesPanel events={events} />);
    expect(screen.getByTestId("gates-summary").textContent).toContain(`constraint of the memory ${id(1)} failed`);
    expect(screen.getByRole("button", { name: /Hide the details of/ })).toBeTruthy();
    expect(screen.getByTestId("constraint-paths").textContent).toBe("These files changed and must not:docs/a.md");
    expect(screen.getByRole("link", { name: "Open the constraint in the memory" }).getAttribute("href")).toContain(id(1));
  });

  it("the transcript has a line for the checks of the run", () => {
    expect(JSON.stringify(buildTranscript([stored(1, { type: "constraints.fixed", constraints: [], repos: ["solar"] }, { origin: "orchestrator" })]))).not.toContain("constraints_fixed");
    expect(JSON.stringify(buildTranscript(events))).toContain('"kind":"constraints_fixed"');
    expect(JSON.stringify(buildTranscript(events))).not.toContain('"kind":"unknown"');
  });
});
