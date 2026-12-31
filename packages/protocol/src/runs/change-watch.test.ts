import { describe, expect, it } from "vitest";
import { lookText, nextLook, type ChangeFacts } from "./change-watch.ts";
import { decodeRunnerFrame } from "../wire/frames.ts";

const WELL: ChangeFacts = { mergeable: "yes", changes_requested: 0, comments: 0 };

describe("nextLook", () => {
  it("names each reason, and none when all is well or the change request is not open", () => {
    expect(nextLook(undefined, { state: "open", checks: "failing", facts: { mergeable: "conflict", changes_requested: 1 } })).toEqual(["checks", "conflict", "changes_requested"]);
    expect(nextLook(["checks", "conflict"], { state: "open", checks: "passing", facts: WELL })).toEqual([]);
    for (const state of ["merged", "closed", undefined] as const) expect(nextLook(["checks"], { state, checks: "failing", facts: { mergeable: "conflict" } })).toEqual([]);
  });

  it("keeps a reason that the read does not know, and never makes one", () => {
    expect(nextLook(["conflict"], { state: "open", checks: "passing", facts: { mergeable: "unknown", changes_requested: 0 } })).toEqual(["conflict"]);
    expect(nextLook(["changes_requested"], { state: "open", checks: "passing", facts: { mergeable: "yes" } })).toEqual(["changes_requested"]);
    expect(nextLook(undefined, { state: "open", checks: "passing", facts: {} })).toEqual([]);
    expect(nextLook(undefined, { state: "open", checks: "passing", facts: { mergeable: "unknown" } })).toEqual([]);
  });

  it("knows only the checks of an older runner", () => {
    expect(nextLook(["conflict", "changes_requested"], { state: "open", checks: "failing" })).toEqual(["checks"]);
    expect(nextLook(["checks"], { state: "open", checks: "pending" })).toEqual([]);
  });

  it("says it in fixed words", () => {
    expect(lookText(["checks", "conflict"], undefined)).toBe("The pull request needs a look: checks fail, it conflicts with its base branch.");
    expect(lookText(["changes_requested"], "gitlab")).toBe("The merge request needs a look: a review asks for changes.");
  });
});

describe("the facts of a pr.status frame", () => {
  const decode = (facts: unknown) => decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", state: "open", checks: "failing", facts }));

  it("are optional, limited, and hold no other field", () => {
    expect(decode(undefined)).toMatchObject({ ok: true });
    expect(decode({ failing_checks: Array.from({ length: 21 }, () => "a") }).ok).toBe(false);
    expect(decode({ failing_checks: ["a".repeat(101)] }).ok).toBe(false);
    expect(decode({ changes_requested: -1 }).ok).toBe(false);
    const read = decode({ ...WELL, comment_texts: ["SECRET"], reviews: [{ body: "SECRET" }] });
    expect(read.ok && read.frame).toMatchObject({ facts: WELL });
    expect(JSON.stringify(read)).not.toContain("SECRET");
  });
});
