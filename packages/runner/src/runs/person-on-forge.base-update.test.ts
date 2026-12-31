import { rmSync } from "node:fs";
import type * as Fs from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Joined, MOMENTS, LINK, actSteps } from "../testing/test-support-person-on-forge.ts";

// A person acts on the pull request between the first delivery and the second one.

// The runner reads its environment once, when its modules load, so the ssh of github.com is named before.
const ssh = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).personSsh());
afterAll(() => rmSync(ssh, { recursive: true, force: true }));

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

describe("a person acts on the pull request while brt takes in the new base", { timeout: 60_000 }, () => {
  let j: Joined;
  beforeEach(() => {
    j = new Joined(ssh);
  });
  afterEach(() => j.close());

  const { finish, done, acts, reason, first } = actSteps(() => j);

  it("without a person the run delivers the merged change to the same pull request and merges it", async () => {
    await j.run();
    await j.toBaseMoved();
    await finish();
    expect(j.state).toMatchObject({ state: "delivered", delivered_by: "auto", base_merge: { count: 1 } });
    expect(j.state).not.toHaveProperty("delivery_stopped");
    expect(j.forge.prs()).toMatchObject([{ number: 7, state: "MERGED" }]);
    expect(j.forge.calls("pr create")).toHaveLength(1);
  });

  it.each(MOMENTS)("closes it %s: no push, no new pull request, no merge", async (_name, at) => {
    const before = await acts(at, () => j.forge.close());
    expect(done()).toEqual(before);
    expect(before).toMatchObject({ prs: 1, merges: 0 });
    expect(j.state).toMatchObject({ state: "needs_attention", pr_state: "closed", pr_url: LINK, merge: { state: "refused", code: "not_open" }, delivery_stopped: { commit: first() } });
    expect(j.state.attention_reason).toBe(`not merged automatically: the pull request ${LINK} was closed on the forge without a merge. BRT stopped: it did not push the commit with the new base, opened no other pull request and merged nothing`);
  });

  it.each(MOMENTS)("merges it %s: delivered as the first commit, not by brt, and nothing more is pushed", async (_name, at) => {
    const before = await acts(at, () => j.forge.merge());
    expect(done()).toEqual(before);
    expect(before).toMatchObject({ prs: 1, merges: 0 });
    expect(j.state).toMatchObject({ state: "delivered", pr_state: "merged", pr_url: LINK, merge: { merged_by: "forge", delivered_commit: first() }, base_merge: { count: 1 }, delivery_stopped: { commit: first(), merged: true } });
    expect(j.state).not.toHaveProperty("delivered_by");
    expect(j.h.orchestrator.evidence(j.id).delivery).toMatchObject({ ok: true, commit_sha: first(), pr_url: LINK });
    expect(reason()).toBe(`the pull request ${LINK} is merged at the delivered commit. It was merged on the forge, not by BRT. The merged commit is ${first()}, delivered before the base moved, not the commit with the new base. BRT stopped: it did not push the commit with the new base, opened no other pull request and merged nothing.`);
  });

  it("closes it before the base merge: nothing is merged into the branch, and no check runs again", async () => {
    const before = await acts((c) => c.type === "run.merge_base", () => j.forge.close());
    expect(done()).toEqual(before);
    expect(j.h.commandTypes().filter((type) => type === "run.deliver")).toHaveLength(1);
    expect(j.state).toMatchObject({ state: "needs_attention", pr_state: "closed", merge: { state: "refused", code: "not_open" }, base_merge: { count: 0 } });
    expect(j.state.attention_reason).toBe(`not merged automatically: the pull request ${LINK} was closed on the forge without a merge. BRT stopped: it did not merge the new base into the run branch, opened no other pull request and merged nothing`);
  });

  it.each([["before the base merge", false], ["while the runner merges the new base in", true]] as const)("merges it %s: delivered, not by brt", async (_name, during) => {
    const before = await acts((c) => c.type === "run.merge_base", () => (during ? j.mergeOnFetch() : j.forge.merge()));
    expect(done()).toEqual(before);
    expect(j.h.commandTypes().filter((type) => type === "run.deliver")).toHaveLength(1);
    // Not asked again because the base branch moved: the change request says why it moved.
    expect(j.h.commandTypes().filter((type) => type === "run.merge_base")).toHaveLength(1);
    expect(j.state).toMatchObject({ state: "delivered", pr_state: "merged", merge: { merged_by: "forge", delivered_commit: first() }, base_merge: { count: 0 } });
    expect(j.state).not.toHaveProperty("delivered_by");
    expect(reason()).toContain(`The merged commit is ${first()}, delivered before the base moved. BRT stopped: it did not merge the new base into the run branch`);
  });

  it.each<[string, () => void, string]>([
    ["sets it back to draft", () => j.forge.change({ draft: true }), "the change request is a draft"],
    ["gives it another base branch", () => j.forge.change({ base: "release" }), 'the change request targets another branch than the run\'s base branch ("release")'],
    ["deletes its branch, and the forge has not closed it yet", () => j.forge.deleteBranch(false), "the branch of the change request was deleted on the forge"],
    ["deletes its branch", () => j.forge.deleteBranch(), "was closed on the forge without a merge"],
    ["pushes to its branch", () => j.forge.commit(), "the head of the change request is not the delivered commit"],
    ["closes it and opens another one for the branch", () => (j.forge.close(), j.forge.openAnother()), "was closed on the forge without a merge"],
    ["does nothing, and the forge cannot be read", () => j.forge.unreadable(true), "an answer of the forge could not be read (the change request"],
  ])("%s: brt stops and touches nothing", async (_name, act, words) => {
    const before = await acts((c) => c.type === "run.deliver", act);
    expect(done()).toEqual(before);
    expect(before.merges).toBe(0);
    expect(j.state.state).toBe("needs_attention");
    expect(j.state.attention_reason).toContain(words);
    expect(j.state.attention_reason).toContain("it did not push the commit with the new base, opened no other pull request and merged nothing");
  });

  it("adds a commit and merges it: the page knows that the branch has a commit of somebody else", async () => {
    await acts((c) => c.type === "run.deliver", () => (j.forge.commit(), j.forge.merge()));
    expect(j.state).toMatchObject({ state: "needs_attention", merge: { code: "not_open", merged_by: "forge" }, delivery_stopped: { commit: first(), other_commit: true } });
    expect(j.state.delivery_stopped).not.toHaveProperty("merged");
  });

  describe("in the short moment between the last look of the runner and its push", () => {
    it("closes it: the branch has the new commit, and nothing more happens", async () => {
      await acts((c) => c.type === "run.deliver", () => j.forge.duringPush('pr.state = "CLOSED"'));
      expect(j.forge.prs()).toMatchObject([{ number: 7, state: "CLOSED" }]);
      expect(j.forge.calls("pr merge")).toEqual([]);
      expect(j.state).toMatchObject({ state: "needs_attention", pr_state: "closed", delivery_stopped: { pushed: true } });
      expect(j.state.attention_reason).toContain("BRT had pushed the commit with the new base to the run branch a moment before. It stopped, opened no other pull request and merged nothing");
    });

    it("closes it and opens another one: the other one is not merged", async () => {
      await acts((c) => c.type === "run.deliver", () => j.forge.duringPush('pr.state = "CLOSED"; state.prs.push({ ...pr, number: 8, state: "OPEN" })'));
      expect(j.forge.prs()).toMatchObject([{ state: "CLOSED" }, { number: 8, state: "OPEN" }]);
      expect(j.forge.calls("pr merge")).toEqual([]);
      expect(j.state).toMatchObject({ state: "needs_attention", pr_state: "closed" });
    });

    it("merges it: the first commit is live, and the page knows that the branch has one more", async () => {
      await acts((c) => c.type === "run.deliver", () => j.forge.duringPush('pr.state = "MERGED"; pr.merge_commit = pr.head'));
      expect(j.forge.calls("pr create")).toHaveLength(1);
      expect(j.state).toMatchObject({ state: "delivered", merge: { merged_by: "forge" }, delivery_stopped: { commit: first(), merged: true, pushed: true } });
    });
  });
});
