import { afterEach, describe, expect, it } from "vitest";
import { FORGE_ACTS } from "../testing/local-forge-test-support.ts";
import { World, REPOS, CODES, removeWorlds } from "../testing/test-support-act-in-command.ts";

// A person acts on the change request of one repo while the runner is inside a merge of three repos.

afterEach(removeWorlds);

describe("a person acts inside a command of a workspace run", { timeout: 60_000 }, () => {
  it.each(FORGE_ACTS)("on docs, right after api is merged (%s): web is not merged", async (act) => {
    const w = new World();
    expect((await w.deliver("one")).whole).toMatchObject({ ok: true });
    w.forge.personAfter("pr merge o/api", "o/docs", act);
    const { state, repos } = await w.merge();
    expect(state).toBe("refused");
    expect(repos.map((r) => [r.state, r.code])).toEqual([["merged", undefined], ["not_tried", "other_repo"], ["refused", CODES[act]]]);
    expect(repos[1]?.error).toContain("repo o/docs ended with");
    expect(w.forge.merges()).toEqual(["o/api"]);
    expect(w.mains()).toEqual([true, false, act === "merge"]);
  });

  it("on web, right after api is merged (another base): it is not merged into that base, and docs is not tried", async () => {
    const w = new World();
    await w.deliver("one");
    w.forge.personAfter("pr merge o/api", "o/web", "base");
    expect((await w.merge()).repos.map((r) => [r.state, r.code])).toEqual([["merged", undefined], ["refused", "base_branch_differs"], ["not_tried", "other_repo"]]);
    expect(w.forge.startedAfterAct()).toEqual([]);
  });

  it.each([["o/web", REPOS], ["o/api", ["api"]]] as const)("on %s, at the moment of its merge call (another base): it is not called a clean merge, and nothing more is merged", async (project, repos) => {
    const w = new World();
    await w.deliver("one");
    w.forge.personBefore(`pr merge ${project}`, project, "base");
    const event = await w.merge(repos);
    expect(event.state).toBe(repos.length === 1 ? "merged" : "refused");
    expect(event.repos.find((r) => r.repo === project)).toMatchObject({ state: "merged", code: "merged_other_base", other_base: "next" });
    expect(w.forge.merges()).toEqual(repos.length === 1 ? ["o/api"] : ["o/api", "o/web"]);
    expect(w.forge.startedAfterAct()).toEqual([`pr merge ${project}`]);
  });

  it("a repo that cannot be read any more after the first merge stops the rest", async () => {
    const w = new World();
    await w.deliver("one");
    w.forge.failAfter("pr merge o/api", "list", "o/docs");
    expect((await w.merge()).repos.map((r) => [r.state, r.code])).toEqual([["merged", undefined], ["not_tried", "other_repo"], ["refused", "unreadable"]]);
    expect(w.forge.merges()).toEqual(["o/api"]);
  });

  it("the base of a later repo moves right after api is merged: nothing more is merged", async () => {
    const w = new World();
    await w.deliver("one");
    w.forge.personAfter("pr merge o/api", "o/docs", "push_base");
    expect((await w.merge()).repos.map((r) => [r.state, r.code])).toEqual([["merged", undefined], ["not_tried", "other_repo"], ["refused", "base_moved"]]);
  });

  // The checks are the last read before the call.
  it.each(["base", "push_base"] as const)("a run on one repo: %s during the reads of the checks makes no merge call", async (act) => {
    const w = new World();
    await w.deliver("one");
    w.forge.personAfter("api commits o/api", "o/api", act);
    expect((await w.merge(["api"])).repos).toMatchObject([{ state: "refused", code: act === "base" ? "base_branch_differs" : "base_moved" }]);
    expect(w.forge.startedAfterAct()).toEqual([]);
  });
});
