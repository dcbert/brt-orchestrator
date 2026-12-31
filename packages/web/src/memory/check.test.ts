import { describe, expect, it } from "vitest";
import { NO_CHECK, checkDraftOf, checkProblems, draftCheck } from "./check.ts";

describe("the check editor's fields", () => {
  it("one pattern per line, without empty lines and repeats, and back", () => {
    const check = draftCheck("constraint", { ...NO_CHECK, type: "paired_paths", when: " src/api/** \n\nsrc/api/**\n", then: "docs/api.md" });
    expect(check).toEqual({ type: "paired_paths", mode: "warn", when: ["src/api/**"], then: ["docs/api.md"] });
    expect(draftCheck("constraint", checkDraftOf(check))).toEqual(check);
    expect(draftCheck("constraint", checkDraftOf({ type: "gate", gate_id: "arch" }))).toEqual({ type: "gate", gate_id: "arch" });
  });

  it("only a constraint has a check", () => {
    expect(draftCheck("note", { ...NO_CHECK, type: "protected_paths", paths: "a" })).toBeUndefined();
    expect(checkProblems("note", { ...NO_CHECK, type: "protected_paths" })).toEqual([]);
  });

  it("names the field that the server would refuse", () => {
    expect(checkProblems("constraint", { ...NO_CHECK, type: "paired_paths", when: "/etc/x" })).toEqual([
      { field: "when", text: expect.stringContaining("must be relative to the repo"), empty: false },
      { field: "then", text: "the check needs at least one pattern", empty: true },
    ]);
    expect(checkProblems("constraint", { ...NO_CHECK, type: "gate", gateId: "a b" })).toMatchObject([{ field: "gateId", empty: false }]);
  });
});
