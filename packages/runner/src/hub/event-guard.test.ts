import type { EventEnvelope } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { MAX_LOG_MESSAGE, MAX_MESSAGE_TEXT, MAX_TOOL_INPUT_JSON, batchEvents, capEvent, guardEvent } from "./event-guard.ts";

const envelope = (seq: number, size = 10): EventEnvelope => ({
  v: 1,
  origin: "runner",
  machine_id: "m1",
  run_id: "r1",
  session_id: null,
  agent_id: null,
  seq,
  ts: "2026-12-13T10:00:00.000Z",
  event: { type: "message.assistant", text: "x".repeat(size) },
});

describe("event caps", () => {
  it("leaves small events alone", () => {
    const event = { type: "message.user", text: "hi", source: "human" } as const;
    expect(capEvent(event)).toBe(event);
  });

  it("cuts user and assistant text with a marker", () => {
    const user = capEvent({ type: "message.user", text: "u".repeat(MAX_MESSAGE_TEXT + 1), source: "human" });
    expect(user).toMatchObject({ source: "human", text: expect.stringMatching(/^u{100000}\n\[brt runner: truncated, 1 of 100001 characters dropped\]$/) });
  });

  it("replaces a huge tool input with a JSON preview string", () => {
    const input = { file_path: "/w/a", content: "c".repeat(MAX_TOOL_INPUT_JSON) };
    const capped = capEvent({ type: "tool.started", tool_use_id: "t1", name: "Write", input });
    expect(typeof (capped as { input: unknown }).input).toBe("string");
    const preview = (capped as { input: string }).input;
    expect(preview.startsWith('{"file_path":"/w/a","content":"ccc')).toBe(true);
    expect(preview).toMatch(/\[brt runner: truncated, \d+ of \d+ characters dropped\]$/);
    const small = { type: "tool.started", tool_use_id: "t2", name: "Read", input: { file_path: "/w/a" } } as const;
    expect(capEvent(small)).toBe(small);
  });

  it("cuts the reason of a round that was not captured and drops its control characters", () => {
    const small = { type: "gates.finished" as const, round: 1, configured: true, capture_error: "a\tb\nc" };
    expect(capEvent(small)).toBe(small);
    expect(capEvent({ ...small, capture_error: "x\u001b[31my\u0000z\r\u009b" })).toMatchObject({ capture_error: "x[31myz" });
    const long = capEvent({ ...small, capture_error: "p".repeat(MAX_LOG_MESSAGE + 500) });
    expect(long.type === "gates.finished" && long.capture_error).toBe(`${"p".repeat(MAX_LOG_MESSAGE)}\n[brt runner: truncated, 500 of ${MAX_LOG_MESSAGE + 500} characters dropped]`);
  });

  it("turns an invalid event into a log error that names the type and the reason", () => {
    const guarded = guardEvent({ type: "agent.started", agent_type: 3 } as never);
    expect(guarded).toMatchObject({ type: "log", level: "error", message: expect.stringContaining("dropped a agent.started event") });
    expect((guarded as { message: string }).message).toContain("agent_type");
  });

  it("turns an event only the orchestrator writes into a log error, so it never reaches the spool", () => {
    expect(guardEvent({ type: "gates.verdict", round: 1, passed: true, verdicts: [] })).toEqual({
      type: "log",
      level: "error",
      message: "brt runner dropped a gates.verdict event: only the orchestrator writes it",
    });
    expect(guardEvent({ type: "log", level: "info", message: "kept" })).toEqual({ type: "log", level: "info", message: "kept" });
  });
});

describe("events frames", () => {
  it("cuts at 200 events", () => {
    const batches = batchEvents(Array.from({ length: 450 }, (_, i) => envelope(i)));
    expect(batches.map((b) => b.length)).toEqual([200, 200, 50]);
  });

  it("cuts at about 1 MB and sends a bigger event alone", () => {
    const events = [envelope(0, 400_000), envelope(1, 400_000), envelope(2, 400_000), envelope(3, 2_000_000), envelope(4, 10)];
    const batches = batchEvents(events);
    expect(batches.map((b) => b.map((e) => e.seq))).toEqual([[0, 1], [2], [3], [4]]);
    for (const batch of batches) {
      if (batch.length > 1) expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(1_000_000);
    }
  });

  it("keeps the order and loses nothing", () => {
    const events = Array.from({ length: 30 }, (_, i) => envelope(i, (i * 7919) % 90_000));
    expect(batchEvents(events, 4, 200_000).flat()).toEqual(events);
  });
});
