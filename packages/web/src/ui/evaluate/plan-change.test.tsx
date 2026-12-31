// @vitest-environment jsdom
import { PLAN_APPROVED_LINE, type EvidencePack } from "@brt/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reasonText } from "../../auto-delivery/decision.ts";
import { NOT_A_PROOF, NO_APPROVAL_OF_CHANGE, PlanAndChange, PlanAnswerNote, WITHOUT_PLAN } from "./plan-change.tsx";
import { decisionsOf } from "./path.ts";
import { checkItems } from "./checkItems.ts";
import { basePack } from "./warnings-parity.fixtures.ts";

afterEach(cleanup);

const step: NonNullable<EvidencePack["plan_step"]> = {
  number: 3,
  decision: "approve",
  plan: { goal: "A customer can use a code.", changes: [{ paths: ["src/api.js"], what: "Add the route." }, { paths: ["src/cart.js"], what: "Apply the code." }], checks: [], not_doing: [], questions: [] },
  answers: [{ question: "Before VAT?", answer: "Yes", own: false }],
};
const files = ["src/cart.js", "src/money.js"].map((path) => ({ path, status: "modified" as const, added: 1, removed: 0, binary: false }));
const planned = (over: Partial<EvidencePack> = {}): EvidencePack =>
  basePack({ plan_step: step, diff: { files, added: 2, removed: 0, patch: "", truncated: false }, report: { summary: "s", open_decisions: [] }, review: { summary: "", findings: [] }, ...over });

const show = (pack: EvidencePack, onReview = () => {}) => render(<PlanAndChange pack={pack} raw={pack} onReview={onReview} />);
const text = (id: string) => screen.getByTestId(id).textContent ?? "";

describe("plan and change", () => {
  it("shows three sources by name, the fixed line, and no mark that says the plan was kept", () => {
    const onReview = vi.fn();
    show(
      planned({
        report: { summary: "s", open_decisions: [], plan_changes: ["The rounding is in a new file."] },
        review: { summary: "", findings: [{ severity: "major", title: "Shipping uses the lower price", detail: "d", plan_difference: true }, { severity: "minor", title: "Other", detail: "" }] },
      }),
      onReview,
    );
    expect(text("plan-files")).toContain("In the plan, not changed (1)src/api.js");
    expect(text("plan-files")).toContain("Changed, not in the plan (1)src/money.js");
    expect(text("plan-agent")).toContain("The rounding is in a new file.");
    expect(text("plan-reviewer")).toContain("Major finding: Shipping uses the lower price");
    expect(text("plan-reviewer")).toContain("It has 1 other finding");
    fireEvent.click(within(screen.getByTestId("plan-reviewer")).getByRole("button", { name: /Shipping/ }));
    expect(onReview).toHaveBeenCalled();
    expect(screen.getByText(NOT_A_PROOF)).toBeDefined();
    expect(text("plan-and-change")).toContain(NO_APPROVAL_OF_CHANGE);
    expect(text("plan-and-change")).toContain("A customer can use a code.");
    expect(screen.getByTestId("plan-and-change").querySelector("svg, [data-tone]")).toBeNull();
  });

  it("tells silence apart from no difference", () => {
    show(planned({ review: undefined }));
    expect(text("plan-agent")).toContain("says nothing about the plan");
    expect(text("plan-reviewer")).toContain("There is no review");
    cleanup();
    show(planned({ report: { summary: "s", open_decisions: [], plan_changes: [] } }));
    expect(text("plan-agent")).toContain("It reports no difference from the plan.");
    expect(text("plan-reviewer")).toContain("It marks no finding as a difference");
  });

  it("compares a run over several repos by alias and path, repo by repo", () => {
    const change = (...paths: string[]) => ({ files: paths.map((path) => ({ path, status: "modified" as const, added: 1, removed: 0, binary: false })), added: 1, removed: 0, patch: "", truncated: false });
    const repo = (name: string, diff?: ReturnType<typeof change>, over: object = {}) => ({ repo: name, gates_configured: true, changed_during_gates: [], ...(diff ? { diff } : {}), ...over });
    const named = (...paths: string[]) => ({ ...step, plan: { goal: "g", changes: [{ paths, what: "w" }], checks: [], not_doing: [], questions: [] } });
    const workspace = (over: Partial<EvidencePack>) => planned({ diff: undefined, latest: { round: 1, passed: true } as EvidencePack["latest"], ...over });

    // Both repos have a package.json; only that of web changed. docs has no change at all.
    show(workspace({ plan_step: named("shop/package.json", "docs/guide.md"), repos: [repo("shop", change("src/a.js")), repo("web", change("package.json"))] }));
    expect(text("plan-files")).toContain("In the plan, not changed (2)shop/package.jsondocs/guide.md");
    expect(text("plan-files")).toContain("Changed, not in the plan (2)shop/src/a.jsweb/package.json");
    cleanup();
    show(workspace({ plan_step: named("shop/src/a.js", "web/page.js"), repos: [repo("shop", change("src/a.js")), repo("web", change("page.js"))] }));
    expect(text("plan-files")).toContain("Each file name of the plan has a changed file");
    cleanup();
    show(workspace({ plan_step: named("shop/src/a.js", "web/page.js"), repos: [repo("shop", change("src/a.js")), repo("web", undefined, { capture_error: "no" })] }));
    expect(text("plan-files")).toContain("The change of web was not captured");
    expect(text("plan-files")).not.toContain("In the plan, not changed");
    expect(text("plan-files")).not.toContain("Each file name of the plan");
  });

  it("says that nothing is captured, and names no file as unchanged, when a run over several repos captured nothing", () => {
    const repo = (name: string, over: object) => ({ repo: name, gates_configured: true, changed_during_gates: [], ...over });
    const plan_step = { ...step, plan: { goal: "g", changes: [{ paths: ["shop/a.js", "web/b.js"], what: "w" }], checks: [], not_doing: [], questions: [] } };
    for (const [latest, repos] of [
      [{ round: 1, capture_error: "the workspace was changed" }, []],
      [{ round: 1, passed: true }, [repo("shop", { tree: "t1" }), repo("web", { capture_error: "no" })]],
      [{ round: 1, passed: true }, [repo("shop", { capture_error: "no" }), repo("web", { capture_error: "no" })]],
    ] as const) {
      show(planned({ diff: undefined, latest: latest as unknown as EvidencePack["latest"], plan_step, repos: [...repos] }));
      expect(text("plan-files")).toContain("No change is captured, so there is nothing to compare.");
      expect(text("plan-files")).not.toContain("In the plan, not changed");
      expect(text("plan-files")).not.toContain("names no file");
      cleanup();
    }
    // A run that changed no repo has captured just that.
    show(planned({ diff: undefined, latest: { round: 1, passed: true } as EvidencePack["latest"], plan_step, repos: [] }));
    expect(text("plan-files")).toContain("In the plan, not changed (2)");
  });

  it("shows a long list of files in parts", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ path: `gen/${i}.ts`, status: "added" as const, added: 1, removed: 0, binary: false }));
    show(planned({ diff: { files: many, added: 0, removed: 0, patch: "", truncated: false } }));
    expect(within(screen.getByTestId("plan-files")).getAllByRole("listitem")).toHaveLength(22);
    fireEvent.click(screen.getByRole("button", { name: "Show 280 more" }));
    expect(within(screen.getByTestId("plan-files")).getAllByRole("listitem")).toHaveLength(302);
  });

  it("says that a run went without a plan, and compares nothing", () => {
    show(planned({ plan_step: { number: 1, decision: "without" } }));
    expect(text("plan-and-change")).toContain(WITHOUT_PLAN);
    expect(screen.queryByTestId("plan-files")).toBeNull();
    expect(text("plan-and-change")).not.toContain(PLAN_APPROVED_LINE);
  });
});

describe("what the panel may not claim", () => {
  const ALL = "Each file name of the plan has a changed file";
  const naming = (...paths: string[]) => ({ ...step, plan: { goal: "g", checks: [], not_doing: [], questions: [], changes: [{ paths, what: "w" }] } });

  it.each([
    ["a folder", ["src"]],
    ["words that are no path", ["src/cart.js", "src/money.js", "the command line"]],
  ])("does not say that every name matched for %s", (_name, paths) => {
    show(planned({ plan_step: naming(...paths) }));
    expect(text("plan-files")).not.toContain(ALL);
    expect(text("plan-files")).toContain("could not compare");
  });

  it("says it when it is exactly true", () => {
    show(planned({ plan_step: naming("src/cart.js", "src/money.js") }));
    expect(text("plan-files")).toContain(ALL);
  });

  it("does not take an earlier report for a word about the change as it is now", () => {
    const report = { summary: "s", open_decisions: [], plan_changes: [] };
    show(planned({ report, report_problem_details: [{ stage: "implement", problem: "no block" }] }));
    expect(text("plan-agent")).not.toContain("It reports no difference from the plan.");
    expect(text("plan-agent")).toContain("last report could not be read");
  });

  it("says which marks of the reviewer it could not read", () => {
    show(planned({ review: { summary: "", findings: [{ severity: "minor", title: "T", detail: "", plan_difference: "unread" }] } }));
    expect(text("plan-reviewer")).toContain("could not read");
    expect(text("plan-reviewer")).not.toContain("It marks no finding as a difference");
  });
});

describe("a decision about a question of the plan", () => {
  const report = { summary: "s", open_decisions: ["I used the price before VAT.", "I chose red."], open_decisions_plan: ["Q1", ""] };

  it("shows the answer beside it and stays open, as every other", () => {
    const [first, second] = decisionsOf(planned({ report }));
    expect(first?.plan).toMatchObject({ id: "Q1", answer: "Yes" });
    expect(second?.plan).toBeUndefined();
    expect(checkItems(planned({ report })).filter((i) => i.kind === "decision").map((i) => i.text)).toEqual([
      "Listed for a question answered in the plan: I used the price before VAT.",
      "Decided without you: I chose red.",
    ]);
    if (first?.plan === undefined) throw new Error("no answer");
    render(<PlanAnswerNote answer={first.plan} />);
    expect(screen.getByTestId("plan-answer").textContent).toContain("Answered in the plan with its suggestion: Yes");
  });

  it.each([
    ["no list", undefined],
    ["a list of another length", ["Q1"]],
    ["a question the plan has not", ["Q2", "Q9"]],
    ["a text that is no id", ["the VAT one", "Q1 and Q2"]],
  ])("takes nothing from %s", (_name, open_decisions_plan) => {
    const pack = planned({ report: { ...report, open_decisions_plan } });
    expect(decisionsOf(pack).map((d) => d.plan)).toEqual([undefined, undefined]);
  });
});

describe("why a run with a plan step waits", () => {
  it("says it in words, with and without a plan", () => {
    expect(reasonText({ code: "plan_step" }, { fileName: () => undefined })).toBe("A person approved a plan, not this change.");
    expect(reasonText({ code: "plan_step", detail: "without" }, { fileName: () => undefined })).toContain("went on without a plan");
  });
});
