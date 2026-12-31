import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MERGE_WAIT_MS } from "../../../server/src/delivery/automatic.ts";
import { must } from "../testing/test-support.ts";
import { Joined, OLDER, BRANCH, actSteps } from "../testing/test-support-person-on-forge.ts";

// What comes after the second delivery, and a person who decides about the request that brt stopped at.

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

  it("closes it and opens another one after the second delivery: the merge step merges neither", async () => {
    await acts((c) => c.type === "change_request.merge" && c.repos[0]?.commit_sha !== first(), () => (j.forge.close(), j.forge.openAnother()));
    expect(j.forge.prs()).toMatchObject([{ state: "CLOSED" }, { number: 8, state: "OPEN" }]);
    expect(j.forge.calls("pr merge")).toEqual([]);
    expect(j.state).toMatchObject({ state: "needs_attention", pr_state: "closed" });
  });

  it("merges it by hand with the new commit right after the second push: delivered with that commit", async () => {
    await acts((c) => c.type === "change_request.merge" && c.repos[0]?.commit_sha !== first(), () => j.forge.merge());
    expect(j.state).toMatchObject({ state: "delivered", merge: { merged_by: "forge", delivered_commit: j.forge.ref(BRANCH) } });
    expect(j.state).not.toHaveProperty("delivery_stopped");
  });

  it("an older runner delivers nothing by itself: a person decides", async () => {
    await j.run(OLDER);
    await finish();
    expect(j.h.commandTypes()).not.toContain("run.deliver");
    expect(j.state.state).toBe("to_evaluate");
    expect(j.h.orchestrator.evidence(j.id).delivery_decision?.checks.find((c) => c.id === "runner")).toMatchObject({ ok: false, reasons: [{ code: "runner_cannot_check" }] });
  });

  it("a runner that got older during the base merge gets no second delivery", async () => {
    const before = await acts((c) => c.type === "gates.run" && c.round > 1, () => void j.h.connect(OLDER(must(j.capabilities()))));
    expect(done()).toEqual(before);
    expect(j.state.state).toBe("to_evaluate");
    expect(j.h.orchestrator.evidence(j.id).delivery_decision?.checks.find((c) => c.id === "runner")).toMatchObject({ ok: false, reasons: [{ code: "runner_cannot_check" }] });
  });

  describe("and a person decides about the closed one", () => {
    const closed = async (): Promise<void> => {
      await acts((c) => c.type === "run.deliver", () => j.forge.close());
      expect(j.state.state).toBe("needs_attention");
    };

    it("approves: the change is delivered to a new pull request, as before, and brt merges nothing", async () => {
      await closed();
      j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
      await finish();
      expect(j.state).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/8" });
      expect(j.state).not.toHaveProperty("delivered_by");
      expect(j.state).not.toHaveProperty("delivery_stopped");
      expect(j.forge.calls("pr merge")).toEqual([]);
    });

    const says: Record<string, () => void> = {
      "writes a message": () => j.h.orchestrator.sendMessage(j.id, "Why did you stop?"),
      "requests changes": () => void j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Say it better." }),
    };
    it.each([["writes a message", true], ["writes a message", false], ["requests changes", true], ["requests changes", false]] as const)("%s (the session changes nothing: %s): the person's turn, and only an approval opens another one", async (what, frozen) => {
      await closed();
      j.frozen = frozen;
      const before = done();
      for (let i = 0; i < 2; i++) {
        says[what]?.();
        await finish();
        expect(j.state.state).toBe("to_evaluate");
        expect(reason()).toBe("not delivered automatically: a change request of the run branch was closed on the forge, so a person decides about every later delivery of this run");
        expect(j.h.orchestrator.evidence(j.id).delivery_decision?.checks.find((c) => !c.ok)).toMatchObject({ id: "run", reasons: expect.arrayContaining([expect.objectContaining({ code: "person_stepped_in" }), { code: "acted_on_forge", detail: "closed" }]) });
      }
      expect(done()).toEqual(before);
      j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
      await finish();
      expect(j.state).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/8" });
      expect(j.state).not.toHaveProperty("delivered_by");
      expect(done()).toMatchObject({ prs: 2, merges: 0 });
    });
  });

  // What the merge step can find, and then an approval without new work. The same as before brt looked again.
  it.each<[string, () => void, string, string?]>([
    ["closes it", () => j.forge.close(), "not_open"],
    ["merges it", () => j.forge.merge(), "", "delivered"],
    ["deletes its branch", () => j.forge.deleteBranch(), "not_open"],
    ["pushes a commit to it", () => (j.forge.commit(), j.forge.change({ head: j.forge.ref(BRANCH) as string })), "head_moved"],
    ["sets it back to draft", () => j.forge.change({ draft: true }), "draft"],
    ["gives it another base branch", () => j.forge.change({ base: "release" }), "base_branch_differs"],
    ["sets the merge of the forge", () => j.forge.change({ auto_merge: true }), "auto_merge_on"],
    ["does nothing, and it has a conflict", () => j.forge.change({ conflict: true }), "conflict"],
    ["does nothing, and a check of the forge failed", () => j.forge.patch('end(fixture("github-" + at[2] + ".handmade.json", main, at[1]));', 'end(fixture("github-" + at[2] + ".handmade.json", main, at[1]).replaceAll(/"success"/g, \'"failure"\'));'), "checks_failed"],
  ])("%s, the merge step stops, and a person approves without new work: delivered, and the runner writes nothing", async (_name, act, code, state = "needs_attention") => {
    await j.run();
    await j.until();
    expect(j.state.state).toBe("merging");
    act();
    j.time();
    await finish();
    // A check can still pass, so the server asks until its time limit.
    if (code === "checks_failed") {
      j.h.orchestrator.checkMerges(Date.now() + MERGE_WAIT_MS + 1_000);
      await finish();
    }
    expect(j.state).toMatchObject({ state, ...(code === "" ? {} : { merge: { code } }) });
    if (state === "delivered") return;
    const before = done();
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await finish();
    expect(j.state.state, j.state.attention_reason).toBe("delivered");
    expect(done()).toEqual(before);
    expect(reason()).toBe(code === "head_moved" ? "BRT pushed nothing now: the last time it looked, a pull request of the run had a commit that BRT did not make, so the delivered commit was not the last one there" : undefined);
  });

  it("the forge cannot be read, and a person approves without new work: the approval fails, and the next one is delivered", async () => {
    await j.run();
    await j.until();
    j.forge.unreadable(true);
    j.time();
    await finish();
    const approve = async (): Promise<void> => {
      j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
      await finish();
    };
    expect(j.state).toMatchObject({ state: "needs_attention", merge: { code: "unreadable" } });
    await approve();
    expect(j.state).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("this change was delivered before, and what became of") });
    j.forge.unreadable(false);
    await approve();
    expect(j.state.state).toBe("delivered");
    expect(done()).toMatchObject({ prs: 1, merges: 0 });
  });

  it("closes it before the base merge and requests changes twice: the run does not stop again with the same reason", async () => {
    await acts((c) => c.type === "change_request.merge", () => j.forge.close());
    expect(j.state.state).toBe("needs_attention");
    j.frozen = true;
    for (let i = 0; i < 2; i++) {
      j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Nothing to change." });
      await finish();
      expect(j.state.state).toBe("to_evaluate");
    }
    expect(done()).toMatchObject({ prs: 1, merges: 0 });
    // The runner delivered this tree to the closed one before.
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await finish();
    expect(j.state).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/8" });
    expect(done()).toMatchObject({ prs: 2, merges: 0 });
  });

  it.each(["close", "merge"] as const)("the runner ends after the second push reached the branch, and a person does: %s", async (what) => {
    await j.run();
    await j.toBaseMoved();
    expect(await j.until((c) => c.type === "run.deliver")).toBe(true);
    const at = join(j.root, "at");
    const go = join(j.root, "go");
    const hook = join(j.bare, "hooks", "post-receive");
    mkdirSync(join(j.bare, "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/bash\ntouch '${at}'\nfor i in $(seq 200); do [ -e '${go}' ] && exit 0; sleep 0.05; done\n`, { mode: 0o755 });
    await j.crash(at, go);
    rmSync(hook);
    const pushed = j.forge.ref(BRANCH);
    expect(pushed).not.toBe(first());
    j.forge[what]();
    j.again();
    await finish();
    expect(done()).toEqual({ branch: pushed, prs: 1, merges: 0 });
    if (what === "close") {
      expect(j.state).toMatchObject({ state: "needs_attention", delivery_stopped: { pushed: true } });
      expect(j.state.attention_reason).toContain("BRT had pushed the commit with the new base to the run branch a moment before");
    } else expect(j.state).toMatchObject({ state: "delivered", merge: { merged_by: "forge", delivered_commit: pushed } });
  });
});
