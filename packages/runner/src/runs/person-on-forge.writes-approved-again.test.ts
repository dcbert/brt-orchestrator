import { rmSync } from "node:fs";
import type * as Fs from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { LINK, writeSteps } from "../testing/test-support-person-on-forge.ts";

// The runner ends in a delivery that a person approved again.

// The runner reads its environment once, when its modules load, so the ssh of github.com is named before.
const ssh = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).personSsh());
afterAll(() => rmSync(ssh, { recursive: true, force: true }));

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

describe("the runner ends after any of its writes, and its next process gets the command again", { timeout: 180_000 }, () => {
  const { everyWrite, commits, REFUSES, CREATES, approvedAgain, older } = writeSteps(ssh);

  it.each([["", undefined], [", with the state folder of an older runner", older]] as const)("a delivery that a person approved again%s: delivered once", async (_name, edit) => {
    const writes = await everyWrite("delivery.finished", async (j) => {
      await approvedAgain(j);
      j.forge.patch(REFUSES, CREATES);
    }, (j) => {
      expect(j.state).toMatchObject({ state: "delivered", pr_url: LINK });
      expect(j.forge.prs()).toMatchObject([{ number: 7, state: "OPEN" }]);
      expect(j.forge.calls("pr create")).toHaveLength(2);
      expect(commits(j)).toBe(1);
    }, edit);
    expect(writes).toBeGreaterThan(5);
  });

  it("a delivery that a person approved again and that fails again: the run is the person's", async () => {
    await everyWrite("delivery.finished", approvedAgain, (j) => {
      expect(j.state).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("delivery failed at the step pr") });
      expect(j.forge.prs()).toEqual([]);
      expect(commits(j)).toBe(1);
    });
  });
});
