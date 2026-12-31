import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RESUMED, RESUME_FAILED, type DriverMessage, type StartSessionOptions } from "@brt/testkit";
import { createSdkDriver } from "./sdk-driver.ts";

type Query = { resume: string | undefined; fork: boolean | undefined; texts: string[]; closed: boolean };

// Stands in for Claude Code. A query answers each text it reads. `conversation` is what a resumed query finds.
const claude = vi.hoisted(() => ({ queries: [] as Query[], conversation: "ok" as "ok" | "gone" | "broken" | "slow", carried: 1.5 as unknown }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: string } }>; options: { resume?: string; forkSession?: boolean } }) => {
    const query: Query = { resume: options.resume, fork: options.forkSession, texts: [], closed: false };
    claude.queries.push(query);
    const state = options.resume === undefined ? "ok" : claude.conversation;
    let close = () => {};
    const closed = new Promise<null>((resolve) => (close = () => resolve(null)));
    const stream = (async function* () {
      if (state === "gone") {
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found"] };
        return;
      }
      const input = prompt[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([input.next(), closed]);
        if (next === null || next.done) return;
        query.texts.push(next.value.message.content);
        yield { type: "system", subtype: "init", session_id: `s${claude.queries.length}` };
        if (state === "broken") {
          yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["the history cannot be read"] };
          return;
        }
        yield { type: "assistant" };
        yield { type: "result", subtype: "success" };
      }
    })();
    return Object.assign(stream, {
      interrupt: async () => {},
      close: () => {
        query.closed = true;
        close();
      },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        if (state === "gone") throw new Error("Query closed before response received");
        if (state === "slow") await closed;
        return { session: { total_cost_usd: claude.carried, model_usage: { m: { inputTokens: 7 } } } };
      },
    });
  },
}));

describe("a resumed session of the driver", () => {
  let root: string;
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-driver-resume-")));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  beforeEach(() => {
    claude.queries = [];
    claude.conversation = "ok";
    claude.carried = 1.5;
  });

  const options = (): StartSessionOptions => ({ cwd: root, limits: {}, prompt: "full", env: { HOME: root }, resume: { session_id: "earlier", prompt: "short" } });

  // The messages up to and including the first result, then the session stops.
  async function run(before: (send: (text: string) => void) => void = () => {}): Promise<DriverMessage[]> {
    const session = createSdkDriver().start(options());
    before((text) => session.send(text));
    const seen: DriverMessage[] = [];
    for await (const message of session.messages) {
      seen.push(message);
      if (message.type === "result") await session.stop();
    }
    return seen;
  }
  const kinds = (seen: DriverMessage[]) => seen.map((m) => m.type);

  it("says what the conversation carries over before anything else, and then sends the short text", async () => {
    const seen = await run((send) => send("and this"));
    expect(kinds(seen).slice(0, 4)).toEqual([RESUMED, "system", "assistant", "result"]);
    expect(seen[0]).toMatchObject({ total_cost_usd: 1.5, modelUsage: { m: { inputTokens: 7 } } });
    expect(claude.queries).toMatchObject([{ resume: "earlier", fork: true, texts: ["short", "and this"] }]);
  });

  it("starts without a conversation that is gone, with the full text", async () => {
    claude.conversation = "gone";
    const seen = await run((send) => send("and this"));
    expect(kinds(seen).slice(0, 4)).toEqual([RESUME_FAILED, "system", "assistant", "result"]);
    expect(seen[0]?.reason).toContain("No conversation found");
    expect(claude.queries[1]).toMatchObject({ resume: undefined, texts: ["full", "and this"] });
  });

  it("starts again when the model never answered, and passes on nothing of the failed try", async () => {
    claude.conversation = "broken";
    const seen = await run();
    expect(kinds(seen)).toEqual([RESUMED, RESUME_FAILED, "system", "assistant", "result"]);
    expect(seen.find((m) => m.type === "system")?.session_id).toBe("s2");
  });

  it.each([undefined, null, "2", Number.NaN, -1])("starts without the conversation when the cost so far is %s", async (carried) => {
    claude.carried = carried;
    const seen = await run();
    expect(kinds(seen).slice(0, 2)).toEqual([RESUME_FAILED, "system"]);
    expect(claude.queries[1]).toMatchObject({ resume: undefined, texts: ["full"] });
  });

  it("starts without the conversation when Claude Code does not say in time what it cost", async () => {
    claude.conversation = "slow";
    vi.useFakeTimers();
    try {
      const done = run();
      await vi.advanceTimersByTimeAsync(30_000);
      const seen = await done;
      expect(seen[0]).toMatchObject({ type: RESUME_FAILED, reason: expect.stringContaining("did not answer in time") });
      expect(claude.queries[1]).toMatchObject({ resume: undefined, texts: ["full"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts nothing new after a stop while the conversation loads", async () => {
    claude.conversation = "slow";
    const session = createSdkDriver().start(options());
    await session.stop();
    const seen: DriverMessage[] = [];
    for await (const message of session.messages) seen.push(message);
    expect(kinds(seen)).not.toContain(RESUME_FAILED);
    expect(claude.queries).toHaveLength(1);
  });
});
