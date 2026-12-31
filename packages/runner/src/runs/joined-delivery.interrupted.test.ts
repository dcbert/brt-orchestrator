import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AutoDeliveryState, Run } from "@brt/protocol";
import { FORGE_ACTS } from "../testing/local-forge-test-support.ts";
import { RUN_RECORD } from "./run-record.ts";
import { disk } from "../testing/test-support-disk.ts";
import { gitT, waitFor } from "../testing/test-support.ts";
import { useJoined, start, events, settled, REPOS, type Joined } from "../testing/test-support-joined-delivery.ts";

// The connection drops, the record cannot be saved, the runner ends in a push, or a person acts meanwhile.

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("automatic delivery, server and runner together", { timeout: 90_000 }, () => {
  const { setUp } = useJoined(top);

  it.each([[{}], [{ workspace: "shop" }]] as const)("the connection drops during the delivery and automatic delivery is stopped (%j): the result comes late, and the pull request that a person closed stays closed", async (target) => {
    const joined = await setUp();
    const { forge, call, server, wire } = joined;
    const repos = "workspace" in target ? REPOS : ["api"];
    const run = () => server.orchestrator.store.getRun(id) as Run;
    forge.hold("pr create");
    const id = await start(joined, target);
    await waitFor(() => forge.held(), 60_000);
    const { auto_delivery } = await call<AutoDeliveryState>("POST", "/api/auto-delivery/stop", { name: "Ada" });
    wire.cut();
    await waitFor(() => server.orchestrator.listMachines().every((machine) => !machine.online), 10_000);
    wire.mend();
    await waitFor(() => run().state === "needs_attention", 30_000);
    expect(events(joined, id).filter((e) => e.type === "delivery.finished")).toEqual([]);
    forge.release();
    await waitFor(() => run().late_delivery !== undefined, 60_000);
    expect(run()).toMatchObject({ state: "needs_attention", late_delivery: { ok: true } });
    expect(run().late_delivery?.links).toHaveLength(repos.length);
    await call("POST", "/api/auto-delivery/release", { confirm: "start", name: "Ada", if_stopped_at: auto_delivery.stopped?.at });
    const project = `o/${repos.at(-1)}`;
    forge.person(project, "close");
    await call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
    await waitFor(() => events(joined, id).filter((e) => e.type === "delivery.decided").length === 2, 60_000);
    const next = await settled(joined, id);
    // A person sent the run on, so no delivery follows by itself.
    expect(next.state).toBe("to_evaluate");
    for (const repo of repos) expect(forge.prs(`o/${repo}`)).toHaveLength(1);
    expect(forge.prs(project)).toMatchObject([{ state: "CLOSED" }]);
    expect(forge.merges()).toEqual([]);
  });

  it("the runner checks no gates while it merges a workspace run or makes the revert of one repo", async () => {
    const joined = await setUp(true);
    const { forge, logs, call, ws } = joined;
    const checks = () => logs.filter((line) => /^doctor \w+: running/.test(line)).length;
    const quietWhileHeld = async (gate: string): Promise<void> => {
      await waitFor(() => forge.held(), 60_000);
      const before = checks();
      writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ docs: { gates: [{ id: "test", cmd: gate }] } }));
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(checks()).toBe(before);
      forge.release();
      await waitFor(() => checks() > before, 60_000);
    };
    forge.hold("pr merge");
    const id = await start(joined, { workspace: "shop" });
    await quietWhileHeld("true");
    expect((await settled(joined, id)).state).toBe("delivered");
    forge.hold("pr create");
    await call("POST", `/api/runs/${id}/revert`, { repo: "web", name: "Ada" });
    await quietWhileHeld("test -d .");
  });

  // Seeded, so a failure comes again: at any call of the forge a person acts on the change request of one repo.
  it.each(FORGE_ACTS.map((act, seed) => ({ act, seed })))("a person acts on one change request at any moment ($act, seed $seed): no later push, change request or merge without an approval", async ({ act, seed }) => {
    let state = 326 + seed * 7919;
    const random = (n: number): number => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >>> 8) % n;
    };
    const joined = await setUp();
    const { forge, call, server, clones } = joined;
    const project = `o/${REPOS[random(REPOS.length)]}`;
    const [at, after] = [1 + random(55), random(2) === 0];
    forge.personAt(at, project, act, after);
    const id = await start(joined, { workspace: "shop" });
    const first = await settled(joined, id);
    const note = `${project} call ${at} after ${after}: ${first.state} ${first.attention_reason ?? ""}`;
    expect(forge.acted(), note).toBe(true);
    // Only the push, pull request or merge that was starting already.
    const started = forge.startedAfterAct();
    expect(started.length, `${note}: ${started.join(", ")}`).toBeLessThanOrEqual(1);
    const opened = () => REPOS.map((repo) => forge.prs(`o/${repo}`).length);
    const refs = () => clones.map(({ origin }) => gitT(origin, "for-each-ref", "--format=%(refname) %(objectname)"));
    for (const repo of REPOS) expect(forge.prs(`o/${repo}`).length, note).toBeLessThanOrEqual(act === "replace" && project === `o/${repo}` ? 2 : 1);
    if (act !== "merge") {
      expect(first.state, note).toBe("needs_attention");
      expect(forge.merges(), note).not.toContain(project);
    }
    if (first.state === "delivered") {
      expect(first, note).not.toHaveProperty("delivered_by");
      return;
    }
    const before = { refs: refs(), writes: forge.writes(), opened: opened() };
    for (const again of [random(2), random(2)]) {
      const seen = events(joined, id).length;
      if (again === 0) await call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
      else await call("POST", `/api/runs/${id}/messages`, { text: "Rename it." });
      await waitFor(() => events(joined, id).slice(seen).some((e) => e.type === "delivery.decided"), 60_000);
      const next = await settled(joined, id);
      expect(next.state, note).toBe("to_evaluate");
      expect({ refs: refs(), writes: forge.writes(), opened: opened() }, note).toEqual(before);
    }
    expect(forge.startedAfterAct(), note).toEqual(started);
    const merges = forge.merges();
    const { trees } = await call<{ trees: { repo: string; tree: string }[] }>("GET", `/api/runs/${id}/evidence`);
    await call("POST", `/api/runs/${id}/evaluate`, { decision: "approve", override: false, trees });
    await waitFor(() => !["to_evaluate", "delivering"].includes((server.orchestrator.store.getRun(id) as Run).state), 60_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(forge.merges(), note).toEqual(merges);
  });

  const pushed = ({ clones }: Joined): string[] => REPOS.filter((_repo, i) => gitT((clones[i] as { origin: string }).origin, "for-each-ref", "refs/heads/feature/GH-12") !== "");

  it.each([1, 2, 3, 4, 5, 6])("the run record cannot be saved after write %i of a workspace delivery: no push without its mark on disk", async (n) => {
    const joined = await setUp();
    const { server, forge, stateDir } = joined;
    const dir = () => join(stateDir, "runs", id);
    let left = n;
    let id = "";
    disk.written = (path) => {
      if (id === "" || path !== join(dir(), RUN_RECORD) || server.orchestrator.store.getRun(id)?.state !== "delivering" || --left !== 0) return;
      mkdirSync(join(dir(), `${RUN_RECORD}.tmp`));
    };
    try {
      id = await start(joined, { workspace: "shop" });
      const run = await settled(joined, id);
      expect(run).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the run record could not be saved") });
      expect(left).toBe(0);
    } finally {
      disk.written = undefined;
    }
    const record = JSON.parse(readFileSync(join(dir(), RUN_RECORD), "utf8")) as { repos: { repo: string; delivery?: { branch_pushed?: boolean } }[] };
    const marked = record.repos.filter((r) => r.delivery?.branch_pushed === true).map((r) => r.repo);
    expect(marked).toEqual(expect.arrayContaining(pushed(joined)));
    expect(forge.merges()).toEqual([]);
  });

  it("the runner ends right after the push of one of three repos, and a person deletes the branch: no push, change request or merge follows", async () => {
    const joined = await setUp();
    const { clones, forge } = joined;
    const ends = joined.endsInPush(1);
    const id = await start(joined, { workspace: "shop" });
    await ends;
    expect(pushed(joined)).toEqual(["api", "web"]);
    gitT((clones[1] as { origin: string }).origin, "update-ref", "-d", "refs/heads/feature/GH-12");
    expect((await settled(joined, id)).state).toBe("needs_attention");
    expect(pushed(joined)).toEqual(["api"]);
    expect(forge.writes()).toEqual([]);
    expect(forge.merges()).toEqual([]);
  });
});
