import type * as Fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { useJoined, everyPushWrite } from "../testing/test-support-joined-delivery.ts";

vi.mock("node:fs", async (importOriginal) => (await import("../testing/test-support-disk.ts")).watched(await importOriginal<typeof Fs>()));

// workspace.ts reads the git environment when it is loaded, so the ssh of the local forge must be named before.
const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("the runner ends right after one of its writes for a push of one repo", { timeout: 300_000 }, () => {
  const joined = useJoined(top);

  it.each([["the first push", false], ["a push of a newer version", true]] as const)("%s", async (_what, second) => {
    expect(await everyPushWrite(joined, {}, second, 1)).toBeGreaterThan(5);
  });
});
