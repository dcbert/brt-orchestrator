import type * as Fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Run } from "@brt/protocol";
import { gitT } from "../testing/test-support.ts";
import { useJoined, start, settled, REPOS, type Joined } from "../testing/test-support-joined-delivery.ts";

// The runner ends right after one of its writes for a workspace run.

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("automatic delivery, server and runner together", { timeout: 90_000 }, () => {
  const { setUp, cleanup } = useJoined(top);

  describe("the runner ends right after one of its writes for a workspace run", { timeout: 300_000 }, () => {
    const everyWrite = async (first: number, step: number, state: Run["state"], ready: (joined: Joined) => Promise<[id: string, act?: () => Promise<unknown>]>, check: (joined: Joined, run: Run) => void): Promise<number> => {
      for (let n = first; ; n += step) {
        const joined = await setUp();
        const [id, act] = await ready(joined);
        if (!(await joined.endsAfterWrite(id, state, n, act))) return n - 1;
        const run = await settled(joined, id);
        try {
          check(joined, run);
        } catch (err) {
          throw new Error(`write ${n}: ${run.state} ${run.attention_reason ?? ""}: ${String(err)}`, { cause: err });
        }
        for (const step of cleanup.splice(0).reverse()) await step();
      }
    };
    // Each repo writes the same few steps in turn, so every third write is another step of another repo.
    const commits = ({ clones }: Joined): number[] => clones.map(({ origin, base_sha }) => Number(gitT(origin, "rev-list", "--count", `${base_sha}..feature/GH-12`)));

    it("a delivery that a person approved again after it failed: every repo is delivered once", async () => {
      // Write 2: the command is accepted, and the result of the failed delivery is still there.
      const writes = await everyWrite(2, 3, "delivering", async (joined) => {
        const { forge, call } = joined;
        forge.fail("create_before", "o/web");
        const id = await start(joined, { workspace: "shop" });
        expect((await settled(joined, id)).state).toBe("needs_attention");
        forge.fail("create_before", "o/web", false);
        const { trees } = await call<{ trees: { repo: string; tree: string }[] }>("GET", `/api/runs/${id}/evidence`);
        return [id, () => call("POST", `/api/runs/${id}/evaluate`, { decision: "approve", override: false, trees })];
      }, (joined, run) => {
        expect(run.state).toBe("delivered");
        for (const repo of REPOS) expect(joined.forge.prs(`o/${repo}`)).toMatchObject([{ state: "OPEN", draft: false }]);
        expect(commits(joined)).toEqual([1, 1, 1]);
      });
      expect(writes).toBeGreaterThan(5);
    });

    it("a merge of several repos: each is merged once, or the person reads that it is not known", async () => {
      const writes = await everyWrite(1, 3, "merging", async (joined) => [await start(joined, { workspace: "shop" })], (joined, run) => {
        const merges = joined.forge.merges();
        if (run.state === "delivered") return expect(merges).toEqual(REPOS.map((repo) => `o/${repo}`));
        expect(run.state).toBe("needs_attention");
        expect(run.attention_reason).toContain("not known");
        expect(merges).toEqual(REPOS.map((repo) => `o/${repo}`).slice(0, merges.length));
      });
      expect(writes).toBeGreaterThan(5);
    });
  });
});
