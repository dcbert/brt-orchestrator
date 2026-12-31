import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FIXTURES, loadFixture } from "@brt/testkit";
import { createSdkDriver } from "./sdk-driver.ts";

// Stands in for Claude Code: it replays a recorded stream, and waits before the first message until the test says so.
const replay = vi.hoisted(() => ({ messages: [] as unknown[], options: undefined as unknown, release: () => {} }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ options }: { options: unknown }) => {
    replay.options = options;
    const gate = new Promise<void>((resolve) => {
      replay.release = resolve;
    });
    const stream = (async function* () {
      await gate;
      yield* replay.messages;
    })();
    return Object.assign(stream, { interrupt: async () => {}, close: () => {} });
  },
}));

describe("the tools of a session, read by the driver from its stream", () => {
  let root: string;
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-driver-tools-")));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("names Read and neither Grep nor Glob in a denial once the recorded init message came", async () => {
    replay.messages = loadFixture(FIXTURES.denied);
    const session = createSdkDriver().start({ cwd: root, limits: {}, prompt: "x", env: { HOME: root } });
    const hook = (replay.options as Options).hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
    const reason = async (): Promise<string> => {
      const answer = (await hook(
        { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "cat a.ts" }, tool_use_id: "t1", session_id: "s1", transcript_path: "/x", cwd: root } as never,
        "t1",
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
      return answer.hookSpecificOutput?.permissionDecisionReason ?? "";
    };
    expect(await reason()).toContain("; use one of these. Allowed:");

    replay.release();
    let seen = 0;
    for await (const message of session.messages) if (message) seen += 1;
    expect(seen).toBeGreaterThanOrEqual(replay.messages.length);
    const after = await reason();
    expect(after).toContain("; use one of these or the Read tool. Allowed:");
    expect(after).not.toContain("Grep");
    expect(after).not.toContain("Glob");
    await session.stop();
  });
});
