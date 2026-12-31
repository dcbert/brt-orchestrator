import { describe, expect, it, vi } from "vitest";
import type * as Fs from "node:fs";
import type { ForgeAct } from "../testing/local-forge-test-support.ts";
import { gitT } from "../testing/test-support.ts";
import { useJoined, restored, events, REPOS } from "../testing/test-support-joined-delivery.ts";

// The same after a person acted on the delivered change request.

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("automatic delivery, server and runner together", { timeout: 90_000 }, () => {
  const { setUp } = useJoined(top);

  describe("a server restored from a backup counts its delivery commands from an older number", () => {
    const { story, TARGETS } = restored(setUp);

    // The copy knows one failed delivery, and the runner has delivered the change since. The number of the first approval is used.
    const actsAfter = async (target: { workspace?: "shop" }, act?: ForgeAct) => {
      const s = await story(target, 2);
      expect((await s.approve()).state).toBe("needs_attention");
      const project = target.workspace === undefined ? "o/api" : "o/web";
      if (act !== undefined) s.joined.forge.person(project, act);
      const before = s.joined.forge.writes();
      const run = await s.approve();
      return { ...s, project, run, written: s.joined.forge.writes().slice(before.length) };
    };

    it.each(TARGETS.flatMap(([target]) => (["close", "delete_branch"] as const).map((act) => [target, act] as const)))("%j, a person did this to the delivered change request: %s. The approval of the same tree opens a new one", async (target, act) => {
      const { joined, project, run, written, onForge, approved, repos, id } = await actsAfter(target, act);
      expect(run.state, run.attention_reason).toBe("delivered");
      expect(joined.forge.prs(project)).toMatchObject([{ state: "CLOSED" }, { state: "OPEN", draft: false }]);
      expect(written.filter((line) => line.startsWith("pr create"))).toEqual([`pr create ${project}`]);
      expect(run.pr_url ?? run.change_requests?.find((r) => `o/${r.repo}` === project)?.url).toBe(joined.forge.prs(project)[1]?.url);
      for (const repo of repos) if (`o/${repo}` !== project) expect(joined.forge.prs(`o/${repo}`)).toMatchObject([{ state: "OPEN" }]);
      expect(onForge()).toEqual(await approved());
      expect(events(joined, id).filter((e) => e.type === "log" && e.message.includes("this change was delivered before, and now"))).toHaveLength(1);
      expect(joined.forge.merges()).toEqual([]);
    });

    // One delivery since the copy: the approval has its number and its content.
    const sameCommand = async (target: { workspace?: "shop" }, act?: ForgeAct) => {
      const s = await story(target, 0);
      const project = target.workspace === undefined ? "o/api" : "o/web";
      if (act !== undefined) s.joined.forge.person(project, act);
      const before = s.joined.forge.writes();
      const run = await s.approve();
      expect(s.commands()).toEqual([1, 2]);
      return { ...s, project, run, written: s.joined.forge.writes().slice(before.length) };
    };

    it.each(TARGETS.flatMap(([target]) => (["close", "delete_branch"] as const).map((act) => [target, act] as const)))("%j, one delivery since the copy, and a person did this: %s. The same command opens a new change request", async (target, act) => {
      const { joined, project, run, written, onForge, approved } = await sameCommand(target, act);
      expect(run.state, run.attention_reason).toBe("delivered");
      expect(joined.forge.prs(project)).toMatchObject([{ state: "CLOSED" }, { state: "OPEN", draft: false }]);
      expect(written.filter((line) => line.startsWith("pr create"))).toEqual([`pr create ${project}`]);
      expect(onForge()).toEqual(await approved());
    });

    it.each(TARGETS.flatMap(([target]) => ([undefined, "merge"] as const).map((act) => [target, act] as const)))("%j, one delivery since the copy, and a person did this: %s. The same command says delivered and writes nothing", async (target, act) => {
      const { run, written } = await sameCommand(target, act);
      expect(run.state).toBe("delivered");
      expect(written).toEqual([]);
    });

    it.each(TARGETS)("%j, one delivery since the copy, and a person pushed a commit: the same command fails with the reason", async (target) => {
      const { run, written } = await sameCommand(target, "commit");
      expect(run).toMatchObject({ state: "needs_attention", attention_reason: expect.stringMatching(/has commits that this delivery does not have|\[rejected\]/) });
      expect(written).toEqual([]);
    });

    it.each(TARGETS)("%j, a person merged it: the approval of the same tree says delivered and writes nothing", async (target) => {
      const { run, written } = await actsAfter(target, "merge");
      expect(run.state).toBe("delivered");
      expect(written).toEqual([]);
    });

    it.each(TARGETS)("%j, a person pushed a commit to its branch: the approval of the same tree fails with the reason, and the commit stays", async (target) => {
      const { joined, project, run, written } = await actsAfter(target, "commit");
      expect(run).toMatchObject({ state: "needs_attention", attention_reason: expect.stringMatching(/has commits that this delivery does not have|\[rejected\]/) });
      expect(written).toEqual([]);
      expect(joined.forge.prs(project)).toMatchObject([{ state: "OPEN" }]);
      expect(gitT((joined.clones[REPOS.indexOf(project.slice(2))] as { origin: string }).origin, "log", "-1", "--format=%s", "feature/GH-12")).toBe("By hand");
    });

    it.each(TARGETS)("%j, the forge does not answer: the approval of the same tree fails, and the next one looks again", async (target: { workspace?: "shop" }) => {
      const s = await story(target, 2);
      await s.approve();
      const project = target.workspace === undefined ? "o/api" : "o/web";
      s.joined.forge.person(project, "close");
      s.joined.forge.fail("list", project);
      const writes = s.joined.forge.writes();
      expect(await s.approve()).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("could not be read") });
      expect(s.joined.forge.writes()).toEqual(writes);
      s.joined.forge.fail("list", project, false);
      expect((await s.approve()).state).toBe("delivered");
      expect(s.joined.forge.prs(project)).toMatchObject([{ state: "CLOSED" }, { state: "OPEN" }]);
    });
  });
});
