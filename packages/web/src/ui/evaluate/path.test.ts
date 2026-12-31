import { describe, expect, it } from "vitest";
import type { EvidencePack } from "@brt/protocol";
import { basePack, PARITY_CASES } from "./warnings-parity.fixtures.ts";
import { checksLine, gatesProblem, changesOf, decisionsOf, fileRank, firstStop, nextStop, openForApproval, shortTexts, staleNotes, type PathDraft, type Stop } from "./path.ts";
import { gatesState } from "./verdict.tsx";
import { NOTHING_OPEN, groupOf, openCount, openItems, openText, type Warning } from "./warnings.tsx";

const question = (id: string, done = false): Stop => ({ id, name: id, question: true, done });
const read = (id: string, done = false): Stop => ({ id, name: id, question: false, done });

describe("the order of Next", () => {
  const stops = [question("decision:0"), question("blocker:1"), read("point:gates"), read("report"), read("file:a")];

  it("only goes forward: an unanswered question stays open and never comes back by itself", () => {
    expect(firstStop(stops)).toBe("decision:0");
    const walk: string[] = [];
    for (let at = firstStop(stops); at !== "decide" && walk.length < 10; at = nextStop(at, stops)) walk.push(at);
    expect(walk).toEqual(["decision:0", "blocker:1", "point:gates", "report", "file:a"]);
  });

  it("leaves out what is settled or read, and ends at the decision", () => {
    const answered = stops.map((s) => (s.question ? { ...s, done: true } : s));
    expect(nextStop("decision:0", answered)).toBe("point:gates");
    expect(nextStop("report", answered.map((s) => (s.id === "file:a" ? { ...s, done: true } : s)))).toBe("decide");
    expect(nextStop("checks", stops)).toBe("decision:0");
  });

  it("starts at the first open item of step 1, else at the report", () => {
    expect(firstStop([read("point:gates"), read("report")])).toBe("point:gates");
    expect(firstStop([read("decision:0"), read("report")])).toBe("decision:0");
    expect(firstStop([read("point:gates", true), read("report"), read("file:a")])).toBe("report");
  });

  it("reads source files first, then tests, then the rest", () => {
    expect(["README.md", "tests/test_a.py", "src/a.py"].sort((a, b) => fileRank(a) - fileRank(b))).toEqual(["src/a.py", "tests/test_a.py", "README.md"]);
  });
});

const two = (short?: string[]) => basePack({ report: { summary: "s", open_decisions: ["First, in full.", "Second, in full."], ...(short ? { open_decisions_short: short } : {}) } });

describe("the short texts of a report", () => {
  it("are used only when there is one for each decision", () => {
    expect(shortTexts(two(["One.", "Two."]).report)).toEqual(["One.", "Two."]);
    expect(shortTexts(two(["One."]).report)).toEqual([]);
    expect(shortTexts(two().report)).toEqual([]);
    expect(decisionsOf(two(["One."])).map((d) => [d.short, d.text])).toEqual([[undefined, "First, in full."], [undefined, "Second, in full."]]);
    expect(decisionsOf(two(["One.", "  "])).map((d) => d.short)).toEqual(["One.", undefined]);
  });
});

describe("answers and the approval", () => {
  const stored = (entry: number, decision: string, open: boolean) => ({ report: 2, entry, decision, open, ...(open ? {} : { answer: "accept" as const }) });
  const pack = { ...two(), decisions: [stored(0, "First, in full.", false), stored(1, "Second, in full.", true)] };
  const rows: Warning[] = [0, 1].map((decision) => ({ key: `item-${decision}`, tone: "attention", decision, body: "" }));
  const draft: PathDraft = { changes: { "2:1:Second, in full.": " Use a comma. " } };

  it("names a change and a typed request that were not sent", () => {
    expect(openForApproval(rows, decisionsOf(pack), [], draft, "t", "Also rename it.").map((w) => w.key)).toEqual(["item-0", "item-1", "unsent-reason"]);
    expect(openForApproval(rows, decisionsOf(pack), [], draft, "t", "Also rename it.").map(groupOf)).toEqual(["questions", "unsent", "unsent"]);
  });

  it("keeps the text for a decision that is not asked any more", () => {
    const later = decisionsOf({ ...pack, decisions: [stored(0, "First, in full.", false), stored(1, "Second, in full.", false)] });
    expect(staleNotes(later, [], draft, "t")).toEqual([{ kind: "change", key: "2:1:Second, in full.", label: "Second, in full.", text: " Use a comma. " }]);
    expect(staleNotes(decisionsOf(pack), [], draft, "t")).toEqual([]);
    expect(openForApproval([], later, [], draft, "t").map((w) => w.key)).toEqual(["unsent-change-2:1:Second, in full."]);
  });

  it("keeps the text for a blocker of an earlier change", () => {
    const old: PathDraft = { blockers: { "1": { subject: "before", answer: "still", text: "Keep the rows." } } };
    expect(staleNotes([], [], old, "now").map((n) => n.text)).toEqual(["Keep the rows."]);
  });

  it("sends changes to decisions as answers", () => {
    expect(changesOf(decisionsOf(pack), [], draft, "t").answers).toEqual({ report: 2, answers: [{ entry: 1, decision: "Second, in full.", answer: "change", text: "Use a comma." }] });
  });

  it("offers no answer without the decisions of the server", () => {
    expect(decisionsOf(two()).some((d) => d.open || d.answered)).toBe(false);
  });
});

describe("the one count of what is open", () => {
  const row = (key: string, more: Partial<Warning> = {}): Warning => ({ key, tone: "attention", body: key, ...more });
  const rows = [row("a", { decision: 0 }), row("b", { fix: 1 }), row("c", { tone: "failed" }), row("d"), row("e", { remark: true }), row("f", { tone: "info" })];

  it("puts every row in one group, and the groups add up to the rows an approval names", () => {
    const count = openCount(rows);
    expect(count).toEqual({ questions: 2, problems: 2, unsent: 0, remarks: 1 });
    expect(Object.values(count).reduce((n, m) => n + m, 0)).toBe(openItems(rows).length);
    expect(openText(count)).toBe("2 problems, 2 questions, 1 remark");
    expect(openText(openCount([]))).toBe("");
  });

  it("moves a problem with a change that was not sent, and names it once", () => {
    const draft: PathDraft = { problems: { "point:c": { on: "s", row: "c", name: "c", text: "Fix it." } } };
    const open = openForApproval(rows, [], [], draft, "t", "", "s");
    expect(openText(openCount(open))).toBe("1 problem, 2 questions, 1 change not sent, 1 remark");
    expect(open.filter((w) => w.key === "c")).toEqual([{ ...rows[2], unsent: "You asked for a change, and it was not sent: Fix it." }]);
    expect(changesOf([], [], draft, "t", "s")).toEqual({ count: 1, missing: [], text: 'Solve this problem: "c"\nFix it.' });
  });

  it("keeps the text for a problem of an earlier change or report", () => {
    const draft: PathDraft = { problems: { "point:c": { on: "before", row: "c", name: "The problem", text: "Fix it." } } };
    expect(staleNotes([], [], draft, "t", "now")).toEqual([{ kind: "problem", key: "point:c", label: "The problem", text: "Fix it." }]);
    expect(changesOf([], [], draft, "t", "now").count).toBe(0);
  });
});

describe("the check in words", () => {
  const of = (name: string) => PARITY_CASES.find((c) => c.name === name) as (typeof PARITY_CASES)[number];
  const row = (gate_id: string, verdict: "passed" | "failed" | "baseline_broken") => ({ gate_id, required: true, verdict, new_failures: [], fixed: [] });
  const line = (over: Partial<EvidencePack>) => checksLine(basePack(over), NOTHING_OPEN, { missing: null, working: false, verify: false, forge: false });

  it("never says passed when every required gate failed before the change too", () => {
    const { run, pack } = of("baseline broken");
    expect(gatesState(pack)).toMatchObject({ value: "Not checked", passed: false });
    expect(gatesProblem(run, pack)).toBe("Nothing was checked: lint failed before the change too");
    expect(checksLine(pack, NOTHING_OPEN, { missing: null, working: false, verify: false, forge: false })).toMatchObject({ mark: expect.not.stringMatching(/^ok$/), text: expect.stringMatching(/^Nothing was checked: lint failed before the change too/) });
  });

  it("names the gate that did not check a part", () => {
    const pack = basePack({
      baseline: { round: 0, results: [{ gate_id: "lint", round: 0, required: true, status: "failed", exit_code: 1, duration_ms: 1, output_tail: "" }] },
      latest: { round: 1, results: [], passed: true, verdicts: [row("test", "passed"), row("lint", "baseline_broken")] },
    });
    expect(gatesState(pack)).toMatchObject({ value: "Passed in part", note: "lint failed before the change too" });
    expect(checksLine(pack, NOTHING_OPEN, { missing: null, working: false, verify: false, forge: false }).text).toMatch(/^Check passed in part/);
  });

  it("asks about a large change without calling the check failed", () => {
    const pack = basePack({ gates_passed: false, latest: { round: 1, results: [], passed: false, verdicts: [row("test", "passed"), row("brt:diff-size", "failed")] } });
    expect(gatesState(pack)).toMatchObject({ value: "Large change", tone: "attention", passed: false });
    expect(gatesProblem(of("clean").run, pack)).toMatch(/^Large change: [\d,]+ changed lines? in \d+ files?$/);
  });

  it("calls small findings what the run page calls them", () => {
    const note = { severity: "note" as const, title: "n", detail: "" };
    expect(line({ review: { summary: "", findings: [note, note] } }).text).toContain("review: 2 notes");
    expect(line({ review: { summary: "", findings: [note, { ...note, severity: "minor" }] } }).text).toContain("review: 1 minor, 1 note");
  });
});
