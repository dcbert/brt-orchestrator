import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUN_RECORD } from "./run-record.ts";
import { must } from "../testing/test-support.ts";
import { removeTree } from "../workspace/workspace.ts";
import { Joined, LINK, BRANCH } from "../testing/test-support-person-on-forge.ts";

// A person acts on the pull request at other moments than while brt takes in a new base.

// The runner reads its environment once, when its modules load, so the ssh of github.com is named before.
const ssh = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).personSsh());
afterAll(() => rmSync(ssh, { recursive: true, force: true }));

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

describe("a person closes the first pull request before brt knows it", { timeout: 60_000 }, () => {
  let j: Joined;
  beforeEach(async () => {
    j = new Joined(ssh);
    await j.run();
    expect(await j.until((c) => c.type === "run.deliver")).toBe(true);
  });
  afterEach(() => j.close());
  const finish = async (): Promise<void> => {
    await j.until();
    for (let i = 0; i < 3; i++) {
      j.time();
      await j.until();
    }
  };
  const one = (): void => {
    expect(j.forge.prs()).toHaveLength(1);
    expect(j.forge.calls("pr merge")).toEqual([]);
    expect(j.state).not.toHaveProperty("delivered_by");
  };
  const approved = async (): Promise<void> => {
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await finish();
    expect(j.state).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/8" });
    expect(j.forge.calls("pr merge")).toEqual([]);
  };
  const approved7 = async (): Promise<void> => {
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await finish();
    expect(j.state).toMatchObject({ state: "delivered", pr_url: LINK });
  };
  const fails = () => j.forge.patch("  end(url(number));", '  if (number === 7) end("HTTP 502", 1); else end(url(number));');

  it.each(["close", "merge"] as const)("the runner ends inside gh pr create, and a person does: %s", async (what) => {
    const at = join(j.root, "at");
    const go = join(j.root, "go");
    j.forge.patch("  end(url(number));", `  end(url(number)); writeFileSync(${JSON.stringify(at)}, ""); while (!require("node:fs").existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);`);
    await j.crash(at, go);
    j.forge[what]();
    j.again();
    await finish();
    one();
    if (what === "merge") expect(j.state).toMatchObject({ state: "delivered", pr_url: LINK, merge: { merged_by: "forge" } });
    else {
      expect(j.state).toMatchObject({ state: "needs_attention", pr_url: LINK, pr_state: "closed" });
      expect(j.state.attention_reason).toContain("was closed on the forge without a merge");
      j.frozen = true;
      j.h.orchestrator.sendMessage(j.id, "Why did you stop?");
      await finish();
      await approved();
    }
  });

  it("the runner ends while it edits a pull request that it has no record of, and a person closes it: no second one", async () => {
    const at = join(j.root, "at");
    const go = join(j.root, "go");
    j.forge.openAnother();
    j.forge.patch('else if (call === "pr edit") end(', `else if (call === "pr edit" && (() => { writeFileSync(${JSON.stringify(at)}, ""); while (!require("node:fs").existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); return true; })()) end(`);
    await j.crash(at, go);
    j.forge.close();
    j.again();
    await finish();
    one();
    expect(j.state).toMatchObject({ state: "needs_attention", pr_url: LINK, pr_state: "closed" });
  });

  it("the runner ends right after its push, and a person deletes the branch: it is not pushed again", async () => {
    const at = join(j.root, "at");
    const go = join(j.root, "go");
    const hook = join(j.bare, "hooks", "post-receive");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\ntouch '${at}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
    // The old process goes on after its push, and must open nothing.
    const [creates, refuses] = ['else if (call === "pr create") {', 'else if (call === "pr create") end("HTTP 502", 1);\nelse if (call === "never") {'] as const;
    j.forge.patch(creates, refuses);
    await j.crash(at, go);
    j.forge.patch(refuses, creates);
    rmSync(hook);
    expect(j.forge.ref(BRANCH)).not.toBeNull();
    j.forge.deleteBranch();
    j.again();
    await finish();
    expect(j.forge.ref(BRANCH)).toBeNull();
    expect(j.forge.prs()).toEqual([]);
    expect(j.state).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("which BRT pushed or began to push, is not on the remote") });
    await approved7();
  });

  it("the run record cannot be saved: nothing is pushed, also not after a restart", async () => {
    const tmp = join(j.root, "state", "runs", j.id, `${RUN_RECORD}.tmp`);
    mkdirSync(tmp);
    await finish();
    expect(j.forge.ref(BRANCH)).toBeNull();
    expect(j.state).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the run record could not be saved, so nothing was pushed") });
    removeTree(tmp);
    await j.runner.stop();
    j.start();
    j.again();
    await finish();
    expect(j.forge.ref(BRANCH)).toBeNull();
    expect(j.forge.prs()).toEqual([]);
    await approved7();
  });

  it("gh pr create fails after it made it, and the person closes it and requests changes: no other one without an approval", async () => {
    fails();
    await finish();
    expect(j.state.state).toBe("needs_attention");
    j.forge.close();
    const branch = j.forge.ref(BRANCH);
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Again." });
    await finish();
    one();
    expect(j.forge.ref(BRANCH)).toBe(branch);
    expect(j.state.state).toBe("to_evaluate");
    await approved();
  });

  it("gh pr create fails after it made it, and it stays open: the approval after new work takes it", async () => {
    fails();
    await finish();
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Again." });
    await finish();
    expect(j.state.state).toBe("to_evaluate");
    await approved7();
    expect(j.forge.prs()).toHaveLength(1);
  });

  it("the forge cannot be read at the approval after such a failure: the approval fails", async () => {
    fails();
    await finish();
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Again." });
    await finish();
    j.forge.unreadable(true);
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await finish();
    one();
    expect(j.state).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("gh pr list failed") });
  });
});

describe("a person merges between the last read of the runner and its merge call", { timeout: 60_000 }, () => {
  it.each([
    ["another login", "some-person", "forge", "It was merged on the forge, not by BRT."],
    ["the login of the runner", "brt-runner", "not_known", "It is not known whether BRT or a person merged it."],
  ] as const)("%s: never shown as merged by BRT", async (_name, login, merged_by, words) => {
    const j = new Joined(ssh);
    try {
      // The merge of the fake forge is then the person's, and the call of brt fails.
      j.forge.patch('pr.merged_by = "brt-runner";', `pr.merged_by = "${login}";`);
      j.forge.patch('end("merged");', 'end("HTTP 502", 1);');
      await j.run();
      await j.until();
      for (let i = 0; i < 3; i++) {
        j.time();
        await j.until();
      }
      expect(j.state).toMatchObject({ state: "delivered", pr_state: "merged", merge: { state: "refused", code: "not_open", merged_by } });
      expect(j.state).not.toHaveProperty("delivered_by");
      const reason = j.h.events(j.id).flatMap((e) => (e.type === "run.state_changed" ? [e.reason] : [])).at(-1);
      expect(reason).toBe(`the pull request ${LINK} is merged at the delivered commit. ${words}`);
      expect(j.forge.calls("pr merge")).toHaveLength(1);
      expect(JSON.stringify([j.state, j.h.events(j.id)])).not.toMatch(/some-person|brt-runner/i);
    } finally {
      await j.close();
    }
  });
});

describe("a person requests changes on an automatic delivery that is still open", { timeout: 60_000 }, () => {
  let j: Joined;
  beforeEach(() => {
    j = new Joined(ssh);
  });
  afterEach(() => j.close());
  // The merge step refused a conflict, which is nobody's act; the person sends the run on. The new work waits for the
  // person, who approves it after the act on the forge.
  const sentOn = async (act: () => void, again: () => Promise<void> = async () => {}): Promise<void> => {
    await j.run();
    await j.until();
    j.forge.change({ conflict: true });
    j.time();
    await j.until();
    expect(j.state).toMatchObject({ state: "needs_attention", merge: { code: "conflict" } });
    j.forge.change({ conflict: false });
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Say it better." });
    await again();
    expect(await j.until((c) => c.type === "run.deliver")).toBe(false);
    expect(j.state.state).toBe("to_evaluate");
    act();
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await j.until();
    j.time();
    await j.until();
  };

  it("the approved new work goes to the same pull request, and brt does not merge it", async () => {
    await sentOn(() => {});
    expect(j.state).toMatchObject({ state: "delivered", pr_url: LINK });
    expect(j.forge.prs()).toMatchObject([{ number: 7, state: "OPEN" }]);
  });

  it("closed before the approval: the approval opens another one, and brt does not merge it", async () => {
    await sentOn(() => j.forge.close());
    expect(j.forge.prs()).toMatchObject([{ number: 7, state: "CLOSED" }, { number: 8, state: "OPEN" }]);
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it("merged before the approval: brt does not call the merge", async () => {
    await sentOn(() => j.forge.merge());
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it("closed after a fix session worked on a failed gate: the approval opens another one", async () => {
    writeFileSync(join(j.root, "ws", "agent-docs", "gates.json"), JSON.stringify({ solar: { gates: [{ id: "test", cmd: "! grep -q 'ok 2' ok.txt" }] } }));
    await sentOn(() => j.forge.close());
    expect(j.h.events(j.id).flatMap((e) => (e.type === "stage.started" ? [e.stage] : []))).toContain("fix");
    expect(j.forge.prs()).toMatchObject([{ number: 7, state: "CLOSED" }, { number: 8, state: "OPEN" }]);
    expect(j.forge.calls("pr merge")).toHaveLength(0);
  });

  it("closed after a review blocker went to a fix session: only an approval that confirms the blocker opens another one", async () => {
    await j.run();
    await j.until();
    j.forge.change({ conflict: true });
    j.time();
    await j.until();
    j.forge.change({ conflict: false });
    j.blockers = 1;
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Say it better." });
    expect(await j.until((c) => c.type === "run.deliver")).toBe(false);
    expect(j.state.state).toBe("to_evaluate");
    j.forge.close();
    const approve = { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) } as const;
    expect(() => j.h.orchestrator.evaluate(j.id, approve)).toThrow("Blockers of an earlier review may still be open");
    j.h.orchestrator.evaluate(j.id, { ...approve, confirmed_disputes: [1] });
    await j.until();
    j.time();
    await j.until();
    expect(j.state).toMatchObject({ state: "delivered", earlier_merge: { pr_url: LINK } });
    expect(j.forge.prs()).toMatchObject([{ number: 7, state: "CLOSED" }, { number: 8, state: "OPEN" }]);
    expect(j.forge.calls("pr merge")).toHaveLength(0);
  });

  it("set back to draft and open again: a person decides about the new work", async () => {
    await j.run();
    await j.until();
    j.forge.change({ draft: true });
    j.time();
    await j.until();
    j.forge.change({ draft: false });
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Say it better." });
    await j.until();
    expect(j.state.state).toBe("to_evaluate");
    expect(j.h.commandTypes().filter((type) => type === "run.deliver")).toHaveLength(1);
  });

  it("merged after a merge call of brt without a clear end: nobody knows by whom", async () => {
    j.forge.patch('else if (call === "pr merge") {', 'else if (call === "pr merge") end("HTTP 502", 1);\nelse if (call === "never") {');
    await j.run();
    await j.until();
    j.time();
    await j.until();
    expect(j.state).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Say it better." });
    expect(await j.until((c) => c.type === "run.deliver")).toBe(false);
    expect(j.state).toMatchObject({ state: "to_evaluate", earlier_merge: { state: "unknown" } });
    expect(j.forge.calls("pr merge")).toHaveLength(1);
  });
});

describe("the result of an automatic delivery comes after the server stopped to wait for it, or never", { timeout: 60_000 }, () => {
  let j: Joined;
  beforeEach(() => {
    j = new Joined(ssh);
  });
  afterEach(() => j.close());
  const DANA = { login: "0123abcd", name: "Dana" };
  const finish = async (): Promise<void> => {
    await j.until();
    for (let i = 0; i < 3; i++) {
      j.time();
      await j.until();
    }
  };
  const requestChanges = async (): Promise<void> => {
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Say it better." });
    await finish();
  };
  const approve = async (): Promise<void> => {
    j.h.orchestrator.evaluate(j.id, { decision: "approve", override: false, tree: must(j.h.orchestrator.evidence(j.id).tree) });
    await finish();
  };
  // Stop all, a restart of the server while the runner delivers, and automatic delivery on again.
  const stoppedAtWork = async (work: () => Promise<unknown> = () => j.unheard("delivery.finished")): Promise<void> => {
    await j.run(undefined, join(j.root, "server.sqlite"));
    await stopWhile(work);
  };
  const stopWhile = async (work: () => Promise<unknown>): Promise<void> => {
    expect(await j.until((c) => c.type === "run.deliver")).toBe(true);
    await work();
    j.h.store.stopAutoDelivery(j.h.person(), DANA);
    j.serverRestarts();
    expect(j.state).toMatchObject({ state: "needs_attention" });
    j.h.store.releaseAutoDelivery(j.h.person(), DANA, () => undefined);
    j.h.orchestrator.reloadSettings();
  };

  const UNKNOWN = "not delivered automatically: the result of an earlier delivery of this run is not known, and BRT may not know its change request, so a person decides";
  const reason = () => j.h.events(j.id).flatMap((e) => (e.type === "run.state_changed" ? [e.reason] : [])).at(-1);
  const delivers = () => j.h.sent.flatMap((f) => (f.type === "command" && f.command.type === "run.deliver" ? [f.command] : []));

  it("late: the page has the link and the commit, and the run does not move", async () => {
    await stoppedAtWork();
    expect(j.state).not.toHaveProperty("pr_url");
    const sent = j.h.sent.length;
    j.hear();
    await j.until();
    const commit = j.forge.ref(BRANCH) as string;
    expect(j.state).toMatchObject({ state: "needs_attention", pr_url: LINK, late_delivery: { ok: true, links: [{ url: LINK }] } });
    expect(j.state.attention_reason).toContain(`The runner answered later: it had delivered the change (commit ${commit.slice(0, 12)}). BRT did not go on with it and merged nothing of it. Look at ${LINK}`);
    j.time();
    expect(j.h.sent.slice(sent).filter((f) => f.type === "command")).toEqual([]);
    expect(j.h.orchestrator.evidence(j.id).delivery).toMatchObject({ ok: true, commit_sha: commit, pr_url: LINK });
  });

  it.each(["close", "merge"] as const)("late, and a person does: %s. The new work waits, and brt merges nothing that the approval opens", async (what) => {
    await stoppedAtWork();
    j.hear();
    j.forge[what]();
    const branch = j.forge.ref(BRANCH);
    await requestChanges();
    expect(j.state.state).toBe("to_evaluate");
    expect(delivers()).toEqual([]);
    expect(j.forge.prs()).toHaveLength(1);
    expect(j.forge.ref(BRANCH)).toBe(branch);
    await approve();
    expect(j.state).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/8" });
    expect(j.state).not.toHaveProperty("delivered_by");
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it("late, and the runner had stopped at a closed pull request: the page has the link, and no later delivery is automatic", async () => {
    await j.run(undefined, join(j.root, "server.sqlite"));
    await j.toBaseMoved();
    await stopWhile(async () => {
      j.forge.close();
      await j.unheard("delivery.finished");
    });
    expect(j.state).not.toHaveProperty("delivery_stopped");
    j.hear();
    await j.until();
    expect(j.state).toMatchObject({ state: "needs_attention", late_delivery: { ok: false }, delivery_stopped: { commit: expect.any(String) } });
    await requestChanges();
    expect(j.state.state).toBe("to_evaluate");
    expect(j.forge.prs()).toMatchObject([{ number: 7, state: "CLOSED" }]);
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it("late, and nobody touched the pull request: the approved new work goes to the same one", async () => {
    await stoppedAtWork();
    j.hear();
    await requestChanges();
    expect(j.state.state).toBe("to_evaluate");
    await approve();
    expect(j.state).toMatchObject({ state: "delivered", pr_url: LINK });
    expect(j.forge.prs()).toHaveLength(1);
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it.each(["close", "merge", "nothing"] as const)("never, and a person does: %s. No later delivery is automatic, and brt does not merge what the approval opens", async (what) => {
    await stoppedAtWork();
    j.neverHears();
    if (what !== "nothing") j.forge[what]();
    for (let i = 0; i < 2; i++) {
      await requestChanges();
      expect(j.state.state).toBe("to_evaluate");
      expect(reason()).toBe(UNKNOWN);
      expect(j.h.orchestrator.evidence(j.id).delivery_decision?.checks.find((c) => !c.ok)).toMatchObject({ id: "run", reasons: expect.arrayContaining([expect.objectContaining({ code: "delivery_unknown" })]) });
    }
    expect(delivers()).toEqual([]);
    expect(j.forge.prs()).toHaveLength(1);
    await approve();
    expect(j.state.state).toBe("delivered");
    expect(j.state).not.toHaveProperty("delivered_by");
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it("the runner ends during the delivery and the command does not come again: the same as never", async () => {
    await stoppedAtWork(async () => {
      expect(await j.endsAfterWrite(6, "delivery.finished")).toBe(true);
    });
    await requestChanges();
    expect(j.state.state).toBe("to_evaluate");
    expect(reason()).toBe(UNKNOWN);
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it("the runner restarts between its work and the late result: the result still counts", async () => {
    await stoppedAtWork();
    await j.runner.stop();
    j.start();
    j.hear();
    j.forge.close();
    await requestChanges();
    expect(j.state.state).toBe("to_evaluate");
    expect(reason()).not.toBe(UNKNOWN);
    expect(j.forge.prs()).toMatchObject([{ number: 7, state: "CLOSED" }]);
    expect(j.forge.calls("pr merge")).toEqual([]);
  });

  it("late, while the new work runs: the page shows the link, and the new work waits for a person", async () => {
    await stoppedAtWork();
    j.h.orchestrator.evaluate(j.id, { decision: "request_changes", override: false, text: "Say it better." });
    j.hear();
    expect(j.state).toMatchObject({ state: "running", late_delivery: { ok: true, links: [{ url: LINK }] } });
    expect(j.state).not.toHaveProperty("pr_url");
    await finish();
    expect(j.state.state).toBe("to_evaluate");
    expect(delivers()).toEqual([]);
    expect(j.forge.calls("pr merge")).toEqual([]);
  });
});
