import { rmSync } from "node:fs";
import type * as Fs from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BRANCH, writeSteps } from "../testing/test-support-person-on-forge.ts";

// The runner ends in a first delivery.

// The runner reads its environment once, when its modules load, so the ssh of github.com is named before.
const ssh = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).personSsh());
afterAll(() => rmSync(ssh, { recursive: true, force: true }));

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

describe("the runner ends after any of its writes, and its next process gets the command again", { timeout: 180_000 }, () => {
  const { everyWrite, to } = writeSteps(ssh);

  it("a first delivery: delivered once, or a person reads that the branch is not there", async () => {
    let stopped = 0;
    const writes = await everyWrite("delivery.finished", (j) => to(j, "run.deliver"), (j) => {
      // The mark of the push is saved, and the push was not made.
      if (j.state.state === "needs_attention") {
        stopped += 1;
        expect(j.state.attention_reason).toContain("which BRT pushed or began to push, is not on the remote");
        expect(j.forge.ref(BRANCH)).toBeNull();
        return expect(j.forge.prs()).toEqual([]);
      }
      expect(j.state).toMatchObject({ state: "delivered", delivered_by: "auto" });
      expect(j.forge.prs()).toMatchObject([{ number: 7, state: "MERGED" }]);
      expect(j.forge.calls("pr create")).toHaveLength(1);
      expect(j.forge.calls("pr merge")).toHaveLength(1);
    });
    expect(writes).toBeGreaterThan(5);
    expect(stopped).toBe(1);
  });
});
