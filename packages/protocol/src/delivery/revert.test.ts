import { describe, expect, it } from "vitest";
import { Command } from "../wire/commands.ts";
import { Event } from "../wire/events.ts";
import { REVERT_STATES, RevertBranch, RevertTitle, revertCanRepeat, revertText, type RunRevert } from "./revert.ts";

const base: RunRevert = { state: "open", attempt: 1, requested_at: "2026-12-22T10:00:00.000Z", requested_by: { login: "0123abcd" }, merge_commit: "c".repeat(40), branch: "chore/GH-1-revert-ccccccc", pr_url: "https://github.com/acme/solar/pull/8", pr_state: "open" };
const of = (over: Partial<RunRevert>, forge?: string): string => {
  const { title, text } = revertText({ ...base, ...over }, forge);
  return `${title}. ${text}`;
};

describe("the revert of an earlier change", () => {
  it("is never said to take back the delivery of now, in any state", () => {
    for (const state of REVERT_STATES)
      for (const pr_state of [undefined, "open", "closed"] as const) {
        const { title, text } = revertText({ ...base, state, pr_state }, "github", true);
        expect(title).toMatch(/^Revert of the earlier change /);
        expect(text).not.toContain("The delivery");
      }
    expect(revertText({ ...base, state: "merged", merged_by: "brt" }, "github", true).text).toContain("The earlier change is taken back on the default branch");
    expect(revertText({ ...base, state: "merged", merged_by: "brt" }, "github").text).toContain("The delivery is taken back on the default branch");
  });
});

describe("the branch and the title of a revert", () => {
  it.each(["main", "chore/GH-1", "feat/GH-1-revert-ccccccc", "chore/GH-1-revert-ccc", "chore/GH-1-revert-ccccccc/x", "chore/../GH-1-revert-ccccccc", "chore/GH-1-revert-CCCCCCC"])("refuses the branch %s", (name) => {
    expect(RevertBranch.safeParse(name).success).toBe(false);
    const command = { type: "change_request.revert", run_id: "r1", command_id: "c", repo: "solar", project: { forge: "github", host: "github.com", path: "acme/solar" }, merge_commit: "c".repeat(40), delivered_commit: "d".repeat(40), title: "t", body: "b" };
    expect(Command.safeParse({ ...command, branch: name }).success).toBe(false);
    expect(Command.safeParse({ ...command, branch: base.branch }).success).toBe(true);
    expect(Command.safeParse({ ...command, branch: base.branch, merge_commit: "ccccccc" }).success).toBe(false);
  });
  it("refuses a title of two lines", () => {
    expect(RevertTitle.safeParse("a\nb").success).toBe(false);
  });
  it("takes a revert.finished without a commit only as text, never as a short id", () => {
    const event = { type: "revert.finished", command_id: "c", ok: true, branch: base.branch };
    expect(Event.safeParse(event).success).toBe(true);
    expect(Event.safeParse({ ...event, commit_sha: "abc" }).success).toBe(false);
  });
});

describe("the revert in words", () => {
  it("says that the delivery is taken back only when the forge merged the revert", () => {
    for (const state of ["making", "failed", "waiting", "open", "unknown"] as const) expect(of({ state })).not.toMatch(/taken back|Revert merged/);
    expect(of({ state: "merged", merged_by: "brt" })).toContain("The delivery is taken back on the default branch.");
    expect(of({ state: "merged", merged_by: "brt", code: "merged_other_base" })).not.toContain("taken back");
  });
  it("says that brt merged it only when brt did", () => {
    expect(of({ state: "merged", merged_by: "forge" })).toBe("Revert merged on the forge. The revert pull request is merged. It was merged on the forge, not by BRT.");
    expect(of({ state: "merged", merged_by: "not_known" })).toContain("It is not known whether BRT or a person merged it.");
    expect(of({ state: "merged", merged_by: "brt" })).toContain("Revert merged automatically");
  });
  it("names what a person does next", () => {
    expect(of({ held: true, reason: "automatic delivery is stopped" })).toContain("The revert pull request is open. It is not merged automatically because automatic delivery is stopped. Merge it on the forge.");
    expect(of({ reason: "the change request has a conflict with its base branch" }, "gitlab")).toContain("Revert not merged: the change request has a conflict with its base branch. Merge or fix it on the forge.");
    expect(of({ state: "failed", failed_step: "revert", reason: "a conflict in a.txt" })).toContain(`Revert by hand the merge commit ${base.merge_commit}`);
    expect(of({ state: "unknown", pr_state: undefined })).toContain("It is not known whether the revert pull request is merged.");
    expect(of({ state: "unknown" })).toContain("was open, and not merged, when the forge was last read");
    expect(of({ state: "open", pr_state: "closed" })).toContain("closed on the forge without a merge");
  });
  it("lets a person ask again only after a revert that failed", () => {
    expect(revertCanRepeat(undefined)).toBe(true);
    expect((["making", "failed", "waiting", "merged", "open", "unknown"] as const).filter((state) => revertCanRepeat({ ...base, state }))).toEqual(["failed"]);
  });
});
