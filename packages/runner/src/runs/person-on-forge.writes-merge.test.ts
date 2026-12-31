import { rmSync } from "node:fs";
import type * as Fs from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { writeSteps } from "../testing/test-support-person-on-forge.ts";

// The runner ends in a merge or a base merge.

// The runner reads its environment once, when its modules load, so the ssh of github.com is named before.
const ssh = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).personSsh());
afterAll(() => rmSync(ssh, { recursive: true, force: true }));

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

describe("the runner ends after any of its writes, and its next process gets the command again", { timeout: 180_000 }, () => {
  const { everyWrite, to } = writeSteps(ssh);

  it("a merge: merged once, or the person reads that it is not known", async () => {
    await everyWrite("merge.finished", (j) => to(j, "change_request.merge"), (j) => {
      if (j.state.state === "delivered") return expect(j.forge.calls("pr merge")).toHaveLength(1);
      // The mark of the merge call is saved, and the call was not sent.
      expect(j.state).toMatchObject({ state: "needs_attention", merge: { state: "unknown" } });
      expect(j.forge.calls("pr merge")).toEqual([]);
    });
  });

  it("a base merge: merged into the run branch once", async () => {
    await everyWrite("base.merged", async (j) => {
      await j.toBaseMoved();
      await to(j, "run.merge_base");
    }, (j) => {
      expect(j.state).toMatchObject({ state: "delivered", delivered_by: "auto", base_merge: { count: 1 } });
      expect(j.forge.prs()).toMatchObject([{ number: 7, state: "MERGED" }]);
    });
  });
});
