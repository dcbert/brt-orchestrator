import { existsSync, rmSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Run } from "@brt/protocol";
import { gitT, waitFor } from "../testing/test-support.ts";
import { useJoined, start, events, settled, delivered, expectMerged, REPOS } from "../testing/test-support-joined-delivery.ts";

// A run goes from the ticket to the merge, and what stops it on the way.

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("automatic delivery, server and runner together", { timeout: 90_000 }, () => {
  const { setUp } = useJoined(top);

  it("a workspace run goes from the ticket to every repo merged, and each repo can be reverted", async () => {
    const joined = await setUp();
    const run = await delivered(joined, { workspace: "shop" });
    expectMerged(joined, REPOS);
    for (const repo of REPOS) expect(await joined.call("GET", `/api/runs/${run.id}/revert?repo=${repo}`), repo).toMatchObject({ allowed: true });
  });

  it.each([[["bug"], "fix", "fix/GH-12"], [["Bug"], "fix", "fix/GH-12"], [["BUG"], "fix", "fix/GH-12"], [[], "feat", "feature/GH-12"]] as const)("a run on a ticket with the labels %j continues on the branch of the remote that the person chose", async (labels, type, branch) => {
    const joined = await setUp();
    const { forge, call, clones } = joined;
    forge.label(...labels);
    const { origin, base_sha } = clones[0] as (typeof clones)[number];
    const earlier = gitT(origin, "commit-tree", "-p", base_sha, "-m", "earlier", `${base_sha}^{tree}`);
    // No run asks about the other name, so a runner that looks for it starts from the default branch.
    gitT(origin, "update-ref", `refs/heads/${branch}`, earlier);
    const id = await start(joined, {});
    expect(await settled(joined, id)).toMatchObject({ state: "needs_attention", remote_branch_found: true, change_type: type, attention_reason: expect.stringContaining(`the branch ${branch} already exists`) });
    await call("POST", `/api/runs/${id}/evaluate`, { decision: "use_remote_branch", override: false });
    await waitFor(() => events(joined, id).some((e) => e.type === "workspace.prepared"), 30_000);
    expect(events(joined, id).find((e) => e.type === "workspace.prepared")).toMatchObject({ branch, base_sha: earlier, remote_branch: { continued: true } });
  });

  it("a run in one repo goes from the ticket to the merge, and can be reverted", async () => {
    const joined = await setUp();
    const run = await delivered(joined, {});
    expectMerged(joined, ["api"]);
    expect(await joined.call("GET", `/api/runs/${run.id}/revert`)).toMatchObject({ allowed: true });
  });

  it.each([
    ["a ticket run in its first turn", {}, false],
    ["a workspace run in its first turn", { workspace: "shop" }, false],
    ["a prompt run in its first turn", { kind: "prompt", prompt: "Look.", ticket_number: undefined }, false],
    ["a ticket run that waits for a person", {}, true],
  ] as const)("the runner cannot read the event numbers of %s: the person reads why the run failed, and its workspace stays", async (_what, target, waits) => {
    const joined = await setUp();
    const { forge, call, server, wire, stateDir, logs } = joined;
    const run = () => server.orchestrator.store.getRun(id) as Run;
    const release = waits ? () => {} : joined.holdTurns();
    if (waits) forge.fail("create_before", "o/api");
    const id = await start(joined, target);
    if (waits) expect((await settled(joined, id)).state).toBe("needs_attention");
    else await waitFor(() => run().state === "running", 60_000);
    wire.cut();
    await joined.restartRunner(() => {
      writeFileSync(join(stateDir, "spool", `${id}.ack.json`), "");
      rmSync(join(stateDir, "spool", `${id}.jsonl`), { force: true });
      wire.mend();
    });
    release();
    await waitFor(() => run().state === "failed", 15_000);
    expect(events(joined, id).at(-1)).toMatchObject({ type: "run.state_changed", state: "failed", reason: expect.stringContaining("machine m1 cannot go on with this run: it cannot read the event numbers") });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(existsSync(join(stateDir, "runs", id))).toBe(true);
    expect(logs.filter((line) => line.includes(`${id}.ack.json`))).toHaveLength(1);
    await call("POST", "/api/runs", { kind: "ticket", repo: "web", ticket_number: 13, limits: {} });
  });

  it.each([
    ["Stop all", {}, "needs_attention"],
    ["a person's Stop", {}, "discarded"],
    ["Stop all", { workspace: "shop" }, "needs_attention"],
  ] as const)("after %s during the merge call (%j) the run is %s, the merge is known, and its revert can be made", async (stop, target, state) => {
    const joined = await setUp();
    const { forge, call, server } = joined;
    forge.hold("pr merge");
    const id = await start(joined, target);
    await waitFor(() => forge.held(), 60_000);
    const run = () => server.orchestrator.store.getRun(id) as Run;
    if (stop === "Stop all") await call("POST", "/api/auto-delivery/stop", { name: "Ada" });
    else await call("POST", `/api/runs/${id}/stop`);
    await waitFor(() => run().state === "needs_attention", 10_000);
    forge.release();
    await waitFor(() => run().state === state && events(joined, id).some((e) => e.type === "merge.finished"), 30_000);
    const merged = forge.merges();
    expect(merged.length).toBeGreaterThan(0);
    expect(run()).not.toHaveProperty("delivered_by");
    const repos = "workspace" in target ? merged.map((project) => project.replace("o/", "")) : [undefined];
    const now = JSON.stringify([run(), events(joined, id).slice(-5)]);
    for (const repo of repos) expect(await call("GET", `/api/runs/${id}/revert${repo === undefined ? "" : `?repo=${repo}`}`), now).toMatchObject({ allowed: true });
    const [repo] = repos;
    await call("POST", `/api/runs/${id}/revert`, { ...(repo === undefined ? {} : { repo }), name: "Ada" });
    await waitFor(() => events(joined, id).some((e) => e.type === "revert.finished"), 30_000);
    expect(events(joined, id).find((e) => e.type === "revert.finished")).toMatchObject({ ok: true });
    expect(run().state).toBe(state);
  });
});
