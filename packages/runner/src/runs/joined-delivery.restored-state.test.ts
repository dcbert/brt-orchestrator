import { cpSync, readdirSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Run } from "@brt/protocol";
import { waitFor } from "../testing/test-support.ts";
import { useJoined, start, events, settled, delivered, expectMerged, spooled, REPOS, type Joined } from "../testing/test-support-joined-delivery.ts";

// A restored server misses events or asks for what is done.

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("automatic delivery, server and runner together", { timeout: 90_000 }, () => {
  const { setUp } = useJoined(top);

  describe("a server restored from a backup misses events of a run", () => {
    const TARGETS = [[{}], [{ workspace: "shop" }]] as const;
    const lost = (joined: Joined, id: string) => events(joined, id).flatMap((e) => (e.type === "log" && e.lost !== undefined ? [e.lost] : []));
    const approve = async (joined: Joined, id: string): Promise<Run> => {
      const { tree, trees } = await joined.call<{ tree?: string; trees?: object[] }>("GET", `/api/runs/${id}/evidence`);
      const seen = events(joined, id).length;
      await joined.call("POST", `/api/runs/${id}/evaluate`, { decision: "approve", override: false, ...(trees === undefined ? { tree } : { trees }) });
      await waitFor(() => events(joined, id).slice(seen).some((e) => e.type === "stage.ended" && e.stage === "deliver"), 60_000);
      return settled(joined, id);
    };

    it.each(TARGETS)("a copy made during a session, %j: the page says it, one request for changes starts new work, and the spool is empty after the end", async (target) => {
      const joined = await setUp();
      const { forge, call } = joined;
      const last = "workspace" in target ? "o/web" : "o/api";
      forge.fail("create_before", last);
      const release = joined.holdTurns();
      const id = await start(joined, target);
      await waitFor(() => events(joined, id).some((e) => e.type === "message.user"), 60_000);
      const copy = joined.backup();
      release();
      expect((await settled(joined, id)).state).toBe("needs_attention");
      forge.fail("create_before", last, false);
      const writes = forge.writes();
      await joined.restartRunner();
      await waitFor(() => events(joined, id).some((e) => e.type === "session.ended" && e.reason === "runner shut down"), 10_000);

      await joined.restore(copy);
      expect(await settled(joined, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the server lost the end of the turn of the implement session") });
      expect(lost(joined, id)).toHaveLength(1);
      expect(await call("GET", `/api/runs/${id}/evidence`)).toMatchObject({ lost_events: lost(joined, id)[0]?.count });

      const seen = events(joined, id).length;
      await call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
      await waitFor(() => events(joined, id).slice(seen).some((e) => e.type === "session.started"), 30_000);
      expect(events(joined, id).slice(seen).filter((e) => e.type === "log" && e.level === "error")).toEqual([]);
      await waitFor(() => events(joined, id).slice(seen).some((e) => e.type === "stage.ended" && e.stage === "implement" && e.outcome === "passed"), 60_000);
      // The review of the first round ran after the copy, and no session runs twice without a person.
      expect(await settled(joined, id)).toMatchObject({ state: "needs_attention", stage: "review", attention_reason: expect.stringContaining("the runner has already seen this command for a session") });
      await call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
      await waitFor(() => events(joined, id).some((e) => e.type === "delivery.decided"), 60_000);
      expect((await settled(joined, id)).state).toBe("to_evaluate");
      expect(forge.writes()).toEqual(writes);
      // The number of the first delivery is used, as after every restore.
      expect((await approve(joined, id)).state).toBe("needs_attention");
      expect((await approve(joined, id)).state).toBe("delivered");
      expect(forge.merges()).toEqual([]);
      expect(lost(joined, id)).toHaveLength(1);
      await waitFor(() => spooled(joined.stateDir) === 0, 10_000);
      expect(readdirSync(join(joined.stateDir, "spool")).filter((file) => !file.endsWith(".ack.json"))).toEqual([]);
    });

    it.each(TARGETS)("a second restore from the same copy, %j: a delivery command that was answered once is answered again", async (target) => {
      const joined = await setUp();
      const last = "workspace" in target ? "o/web" : "o/api";
      joined.forge.fail("create_before", last);
      const id = await start(joined, target);
      expect((await settled(joined, id)).state).toBe("needs_attention");
      const copy = joined.backup();
      cpSync(copy, `${copy}-2`);
      for (let n = 0; n < 2; n++) expect((await approve(joined, id)).state).toBe("needs_attention");
      for (const from of [copy, `${copy}-2`]) {
        await joined.restore(from);
        expect(await approve(joined, id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("a later delivery command of this run (number 3, and this one is number 2)") });
        expect(lost(joined, id)).toHaveLength(1);
      }
    });

    it("a connection that drops again and again loses nothing", async () => {
      const joined = await setUp();
      const id = await start(joined, {});
      const { wire, server } = joined;
      const over = () => ["delivered", "needs_attention", "to_evaluate", "failed"].includes(server.orchestrator.store.getRun(id)?.state ?? "");
      for (let n = 0; n < 40 && !over(); n++) {
        wire.cut();
        await new Promise((done) => setTimeout(done, 5));
        wire.mend();
        await new Promise((done) => setTimeout(done, 40 + 7 * (n % 9)));
      }
      await settled(joined, id);
      await waitFor(() => spooled(joined.stateDir) === 0, 10_000);
      expect(lost(joined, id)).toEqual([]);
      const seqs = server.orchestrator.store.eventsAfter(id, 0).flatMap(({ envelope }) => (envelope.origin === "runner" ? [envelope.seq] : []));
      expect(seqs.sort((a, b) => a - b)).toEqual(seqs.map((_, i) => i));
    });
  });

  describe("a server restored from a backup asks for a merge or a revert that is done", () => {
    const TARGETS = [["one repo", {}, ["api"]], ["three repos", { workspace: "shop" }, REPOS]] as const;
    const forgeNow = ({ forge }: Joined) => ({ merges: forge.merges(), writes: forge.writes(), prs: REPOS.map((repo) => forge.prs(`o/${repo}`)) });
    // The copy is made when the server has sent the command and has no answer.
    const copyWhile = async ({ forge, backup }: Joined): Promise<string> => {
      await waitFor(() => forge.held(), 60_000);
      const copy = backup();
      forge.release();
      return copy;
    };

    it.each(TARGETS)("the merge, %s: the run is delivered, and nothing is merged twice", async (_name, target, repos) => {
      const joined = await setUp();
      joined.forge.hold("pr merge");
      const id = await start(joined, target);
      const copy = await copyWhile(joined);
      expect(await settled(joined, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
      const before = forgeNow(joined);
      await joined.restore(copy);
      expect(await settled(joined, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
      expect(forgeNow(joined)).toEqual(before);
      expectMerged(joined, [...repos]);
    });

    it.each(TARGETS)("a merge that the forge refused, and a person delivered new work since, %s: a person reads why, and the forge is as before", async (_name, target, repos) => {
      const joined = await setUp();
      const { forge, call } = joined;
      forge.hold("pr merge");
      const id = await start(joined, target);
      await waitFor(() => forge.held(), 60_000);
      const copy = joined.backup();
      for (const repo of repos) forge.person(`o/${repo}`, "close");
      forge.release();
      expect((await settled(joined, id)).state).toBe("needs_attention");
      await call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
      await waitFor(() => events(joined, id).filter((e) => e.type === "delivery.decided").length === 2, 60_000);
      expect((await settled(joined, id)).state).toBe("to_evaluate");
      const pack = await call<{ tree?: string; trees?: object[] }>("GET", `/api/runs/${id}/evidence`);
      await call("POST", `/api/runs/${id}/evaluate`, { decision: "approve", override: false, ...("workspace" in target ? { trees: pack.trees } : { tree: pack.tree }) });
      await waitFor(() => joined.server.orchestrator.store.getRun(id)?.state === "delivered", 60_000);
      expect((await settled(joined, id)).state).toBe("delivered");
      const before = forgeNow(joined);
      await joined.restore(copy);
      expect((await settled(joined, id)).state).toBe("needs_attention");
      expect(events(joined, id).findLast((e) => e.type === "merge.finished")).toMatchObject({ state: "refused" });
      expect(forgeNow(joined)).toEqual(before);
      expect(forge.merges()).toEqual([]);
    });

    it.each(TARGETS.flatMap(([name, target]) => [[name, target, "the revert", "pr create"], [name, target, "the merge of the revert", "pr merge"]] as const))("%s, %j, %s: the revert is merged once", async (_name, target, _what, held) => {
      const joined = await setUp();
      const { forge, call } = joined;
      const run = await delivered(joined, target);
      const repo = "workspace" in target ? "web" : undefined;
      const revert = () => {
        const now = joined.server.orchestrator.store.getRun(run.id) as Run;
        return repo === undefined ? now.revert : now.change_requests?.find((r) => r.repo === repo)?.revert;
      };
      forge.hold(held);
      await call("POST", `/api/runs/${run.id}/revert`, { ...(repo === undefined ? {} : { repo }), name: "Ada" });
      const copy = await copyWhile(joined);
      await waitFor(() => revert()?.state === "merged", 60_000);
      const before = forgeNow(joined);
      expect(before.merges.at(-1)).toBe(`o/${repo ?? "api"}`);
      let restored: Run["revert"];
      await joined.restore(copy, () => (restored = revert()));
      expect(restored).toBeDefined();
      expect(restored?.state).not.toBe("merged");
      await waitFor(() => revert()?.state === "merged", 30_000);
      expect(forgeNow(joined)).toEqual(before);
    });

    it("the merge of a new base into the run branch: the checks run again, and the run goes to a person, who reads why", async () => {
      const joined = await setUp();
      const { forge } = joined;
      forge.personAfter("pr create o/api", "o/api", "push_base");
      const id = await start(joined, {});
      await waitFor(() => events(joined, id).some((e) => e.type === "base_merge.requested"), 60_000);
      const copy = joined.backup();
      expect(events(joined, id).some((e) => e.type === "base.merged")).toBe(false);
      expect(await settled(joined, id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
      const before = forgeNow(joined);
      await joined.restore(copy);
      const run = await settled(joined, id);
      expect(run).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the runner has already seen this command for a session") });
      expect(events(joined, id).filter((e) => e.type === "base.merged")).toMatchObject([{ ok: true }]);
      expect(events(joined, id).filter((e) => e.type === "gates.finished").map((e) => e.round)).toEqual([0, 1, 0, 2]);
      expect(forgeNow(joined)).toEqual(before);
    });
  });
});
