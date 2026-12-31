import { rmSync } from "node:fs";
import type * as Fs from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Joined, actSteps } from "../testing/test-support-person-on-forge.ts";

// A person closes or merges the pull request before each command of the new base.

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

  const { done, acts } = actSteps(() => j);

  // Every command of the server from the first merge command to the last one: the person acts right before the runner
  // gets it.
  describe.each(["closes", "merges"] as const)("%s it at any moment", (what) => {
    it.each([1, 2, 3, 4, 5, 6, 7, 8])("before command %i: no push, no other pull request and no merge follows, and brt never claims it", async (n) => {
      let seen = 0;
      const before = await acts(() => ++seen === n, () => (what === "closes" ? j.forge.close() : j.forge.merge()));
      expect(done()).toEqual(before);
      expect(before).toMatchObject({ prs: 1, merges: 0 });
      expect(j.state).toMatchObject(what === "closes" ? { state: "needs_attention", pr_state: "closed" } : { state: "delivered", pr_state: "merged", merge: { merged_by: "forge" } });
      expect(j.state).not.toHaveProperty("delivered_by");
    });
  });
});
