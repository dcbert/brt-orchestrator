import { describe, expect, it } from "vitest";
import type { Run } from "@brt/protocol";
import type { Facts } from "./facts.ts";
import { implementPrompt, reviewPrompt } from "./prompts.ts";
import { commitText, commitTitle } from "./titles.ts";

const facts = (title: string, commit_subject: string) => ({ ticket: { ticket_key: "GH", number: 12, title, labels: [] }, report: { commit_subject }, workspace: { branch: "feature/GH-12" } }) as unknown as Facts;
const title = (issue: string, subject: string, over: object = {}) => commitTitle({ change_type: "feat", ...over } as unknown as Run, facts(issue, subject));

describe("the title of a commit is in English", () => {
  it("so the prompt asks for it, while the other texts follow the issue", () => {
    const prompt = implementPrompt({ issue: { repo: "o/r", number: 12, title: "Aggiungi un flag", body: "" }, branch: "feature/GH-12" });
    expect(prompt).toContain("in the language that the issue is written in");
    expect(prompt).toContain('"commit_subject" is always in English, also when the issue is in another language');
  });

  it("takes the subject of the agent when it is English, also with a name or for an issue in another language", () => {
    expect(title("添加一个标志", "add a dry-run flag")).toBe("feat(GH-12): add a dry-run flag");
    expect(title("Aggiungi un flag", "import the invoices of Müller")).toBe("feat(GH-12): import the invoices of Müller");
  });

  it.each([
    ["è ora possibile e più veloce", "Add a dry run"],
    ["flag für den Probelauf hinzufügen", "Add a dry run"],
    ["добавить flag", "Add a dry run"],
    ["добавить флаг", "Add a dry run"],
  ])("does not take %s", (subject, issue) => {
    expect(title(issue, subject)).toBe("feat(GH-12): add a dry run");
  });

  it.each(["show the café menu on the start page", "accept naïve dates in the import", "measure the delay in µs", "show the delay in μs", "show Ω and π in the unit list", "accept values in kΩ", "über menu"])("takes %s", (subject) => {
    expect(title("Aggiungi un flag", subject)).toBe(`feat(GH-12): ${subject}`);
  });

  it("marks a cut subject, and gives the whole one for the text below", () => {
    const long = "allow uploads of files larger than ten megabytes for administrators but not for guests";
    const text = commitText({ change_type: "feat" } as unknown as Run, facts("Uploads", `${long}.`));
    expect(text).toEqual({ title: "feat(GH-12): allow uploads of files larger than ten megabytes for administrators but…", full: long });
    const issue = commitText({ change_type: "feat" } as unknown as Run, facts(`Allow${long.slice(5)}`, ""));
    expect(issue).toEqual(text);
    for (const n of [68, 69, 70, 71, 72, 73, 74]) {
      const subject = (commitTitle({ change_type: "feat" } as unknown as Run, facts("Uploads", `${"a".repeat(30)} ${"b".repeat(n - 31)} ccc`)) ?? "").slice("feat(GH-12): ".length);
      expect(subject.length).toBeLessThanOrEqual(72);
      expect(subject.endsWith("…")).toBe(n + 4 > 72);
    }
  });

  it("does not take a long subject whose hidden part would do something on the forge or in git", () => {
    const long = "allow uploads of files larger than ten megabytes for administrators but not";
    for (const subject of [`${long} https://evil.example`, `${long} @bob`, `signed-off-by: somebody ${long}`, `${long} ${"a ".repeat(300)}`]) expect(commitText({ change_type: "feat" } as unknown as Run, facts("Uploads", subject))).toEqual({ title: "feat(GH-12): uploads" });
  });

  it("cuts an English subject that is only too long, and does not go back to the issue for it", () => {
    const long = "export csv with semicolon separator, decimal comma and utf-8 bom for italian excel";
    expect(title("Aggiungi l'esportazione in formato Excel", long)).toBe("feat(GH-12): export csv with semicolon separator, decimal comma and utf-8 bom for…");
    expect(title("Add a dry run", `${long} closes #7`)).toBe("feat(GH-12): add a dry run");
    expect(title("Add a dry run", `${long} GH-99`)).toBe("feat(GH-12): add a dry run");
  });

  it("builds a plain English title when the issue is not in English either", () => {
    expect(title("Ein Flag für Probeläufe hinzufügen", "Flag für Probelauf hinzufügen")).toBe("feat(GH-12): resolve issue 12");
    expect(title("Überall hinzufügen", "")).toBe("feat(GH-12): resolve issue 12");
    expect(title("", "", { task: { title: "Più velocità", text: "" } })).toBe("feat: apply the typed task");
  });
});

it("the reviewer checks what an accepted choice says about the code", () => {
  const prompt = reviewPrompt({ issue: { repo: "o/r", number: 12, title: "t", body: "" }, baseSha: "abc", requests: ["accepted"] });
  expect(prompt).toContain("What the text of such a choice says about the code is a claim of the implementer: check it");
});
