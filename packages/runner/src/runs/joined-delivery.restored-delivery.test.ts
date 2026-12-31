import { describe, expect, it, vi } from "vitest";
import type * as Fs from "node:fs";
import { waitFor } from "../testing/test-support.ts";
import { useJoined, restored } from "../testing/test-support-joined-delivery.ts";

// A restored server sends a delivery command under an older number: after new work, without it, and during a delivery.

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("automatic delivery, server and runner together", { timeout: 90_000 }, () => {
  const { setUp } = useJoined(top);

  describe("a server restored from a backup counts its delivery commands from an older number", () => {
    const { story, TARGETS, now } = restored(setUp);

    it.each(TARGETS.flatMap(([target]) => [[target, 2, "a later delivery command of this run (number 4, and this one is number 2)"], [target, 0, "this delivery command of the run (number 2) for another change"]] as const))("%j, %i more failed tries, and new work: the first approval is refused at once, and one more delivers the new change", async (target, tries, words) => {
      const s = await story(target, tries);
      // Events are lost, so the server does not deliver the new work by itself.
      expect((await s.work()).state).toBe("to_evaluate");
      const refused = await s.approve();
      expect(refused).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining(`not delivered: the runner has already seen ${words}, so it did nothing. The server may have been restored from a backup`) });
      expect(now(s)).toEqual(s.before);
      expect(await s.approved()).not.toEqual(s.onForge());
      expect((await s.work()).state).toBe("to_evaluate");
      expect(now(s)).toEqual(s.before);
      expect((await s.approve()).state).toBe("delivered");
      expect(s.commands()).toEqual([1, 2, tries + 3]);
      expect(s.onForge()).toEqual(await s.approved());
      for (const repo of s.repos) expect(s.joined.forge.prs(`o/${repo}`)).toHaveLength(1);
      expect(s.joined.forge.merges()).toEqual([]);
    });

    it.each(TARGETS)("%j, without new work: the second approval says delivered, and the approved change is on the forge", async (target) => {
      const s = await story(target, 2);
      expect((await s.approve()).attention_reason).toContain("a later delivery command of this run (number 4, and this one is number 2)");
      expect((await s.approve()).state).toBe("delivered");
      expect(s.commands()).toEqual([1, 2, 5]);
      expect(now(s).writes).toEqual(s.before.writes);
      expect(s.onForge()).toEqual(await s.approved());
    });

    it.each(TARGETS)("%j, a copy made during the delivery: the command comes again and is refused", async (target) => {
      const s = await story(target, 1, true);
      await waitFor(() => s.run().state === "needs_attention", 30_000);
      expect(s.run().attention_reason).toContain("a later delivery command of this run (number 3, and this one is number 1)");
      expect(now(s)).toEqual(s.before);
      expect((await s.work()).state).toBe("to_evaluate");
      expect((await s.approve()).state).toBe("delivered");
      expect(s.onForge()).toEqual(await s.approved());
    });
  });
});
