import { describe, expect, it } from "vitest";
import { continuePrompt, costLimitRaisedPrompt, fixPrompt, followUpPrompt, implementPrompt, reportOf, requestChangesPrompt, reviewBlockersPrompt, reviewPrompt } from "./prompts.ts";

const issue = { repo: "acme/solar", number: 1, title: "t", body: "b" };
const reports: Record<string, string> = {
  implement: implementPrompt({ issue, branch: "b" }),
  fix: fixPrompt({ round: 1, verdicts: [], results: [], baseline: [], diff: { kind: "empty" } }),
  "review blockers": reviewBlockersPrompt([]),
  "request changes": requestChangesPrompt("x"),
  "follow up": followUpPrompt("x"),
  "cost limit": costLimitRaisedPrompt(),
  continue: continuePrompt({ issue, branch: "b", baseSha: "abc", summary: undefined, openDecisions: [], instruction: followUpPrompt("x") }),
};

describe("the rule on open decisions", () => {
  it.each(Object.entries(reports))("the %s prompt says what an open decision is, what it is not, and to list it when in doubt", (_name, prompt) => {
    expect(prompt.split("An open decision is a choice that changes what the person gets")).toHaveLength(2);
    for (const none of ["routine steps", "notes on the sandbox", "details the issue already answers", "nobody asked for"]) expect(prompt).toContain(none);
    expect(prompt).toContain("An empty list is a normal result. Never leave out a real decision: when in doubt, list it.");
  });

  it("does not say what the list is used for", () => {
    const rule = followUpPrompt("");
    expect(rule).toContain("open_decisions");
    expect(rule).not.toMatch(/automatic|approv|deliver|merge|warning|without a (person|human)/i);
    for (const prompt of [...Object.values(reports), reviewPrompt({ issue, baseSha: "abc" })]) expect(prompt).not.toMatch(/automatic|auto-?(deliver|merge)/i);
  });
});

describe("the rule on the title, the headline and the summary", () => {
  const plan = { plan: { goal: "g", changes: [], checks: [], not_doing: [], questions: [] }, answers: [], asked: [] };
  const rounds: Record<string, string> = {
    "first round": reports.implement ?? "",
    "first round of a typed task": implementPrompt({ issue: { repo: "acme/solar", title: "t", body: "b" }, branch: "b" }),
    "first round of a workspace run": implementPrompt({ issue, branch: "b", repos: [{ repo: "acme/solar", project: "solar", path: "solar" }] }),
    "change request": reports["request changes"] ?? "",
    "message after an interrupt": reports["follow up"] ?? "",
    "fix round after a failed gate": reports.fix ?? "",
    "fix round after a review": reports["review blockers"] ?? "",
    "round after a raised cost limit": reports["cost limit"] ?? "",
    "new session for a later round": reports.continue ?? "",
    "change request of a run with a plan": reportOf(requestChangesPrompt("x"), plan, ["x"]),
  };

  it.each(Object.entries(rounds))("the %s asks for the whole change", (_name, prompt) => {
    expect(prompt.split('"commit_subject", "headline" and "summary" are about the whole change of this run since its base commit, in every round, not only about what you did in this turn.')).toHaveLength(2);
    expect(prompt).toContain('"summary" also says in one sentence, after the whole change, what this round changed.');
  });
});

describe("the review prompt and the words of the person", () => {
  it("puts them after the issue, keeps their layout and says what wins", () => {
    const prompt = reviewPrompt({ issue, baseSha: "abc", requests: ["first\n```\nx\n```", "second"] });
    expect(prompt).toContain("````text\nfirst\n```\nx\n```\n````\n\n```text\nsecond\n```");
    expect(prompt).toContain("Where they differ from the issue, from the instructions the run started with, or from each other, the newest one wins.");
    expect(prompt).toContain("A security problem or a loss of data stays a blocker, also when they ask for it.");
    expect(prompt).toContain("Do not quote these texts");
  });

  it("says that a request adds to the issue and to the earlier rounds", () => {
    const prompt = reviewPrompt({ issue, baseSha: "abc", requests: ["add one sentence to the docs, and nothing else"] });
    expect(prompt).toContain("Review the whole change since the base commit against the issue and all of these texts together, in their order.");
    expect(prompt).toContain("A request for changes adds to the issue and to the earlier rounds, unless it says that something must go or be different.");
    expect(prompt).toContain('Words such as "only this" or "nothing else" limit what the implementer does in answer to that one text: the work of the issue and of earlier texts stays, and is not out of scope for that.');
    expect(prompt).toContain("Work in the change that neither the issue nor any of these texts asks for is still a finding.");
    expect(reviewPrompt({ issue, baseSha: "abc" })).not.toContain("adds to the issue");
  });

  it("is the same as before without them", () => {
    expect(reviewPrompt({ issue, baseSha: "abc", requests: [] })).toBe(reviewPrompt({ issue, baseSha: "abc" }));
  });
});
