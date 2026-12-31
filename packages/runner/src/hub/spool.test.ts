import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Event } from "@brt/protocol";
import { MAX_MESSAGE_TEXT } from "./event-guard.ts";
import { Spool, type SpoolInput } from "./spool.ts";

const input = (run_id: string, message: string): SpoolInput => ({
  machine_id: "m1",
  run_id,
  session_id: "s1",
  agent_id: null,
  event: { type: "log", level: "info", message },
});

describe("spool", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "brt-spool-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("counts seq from 0 per run and fills the envelope", () => {
    const spool = new Spool(dir);
    const a0 = spool.append(input("a", "1"));
    spool.append(input("a", "2"));
    const b0 = spool.append(input("b", "1"));
    expect(a0).toMatchObject({ v: 1, origin: "runner", machine_id: "m1", run_id: "a", session_id: "s1", agent_id: null, seq: 0 });
    expect(b0.seq).toBe(0);
    expect(spool.pending().map((e) => [e.run_id, e.seq])).toEqual([
      ["a", 0],
      ["a", 1],
      ["b", 0],
    ]);
  });

  it("drops acked events and keeps the rest", () => {
    const spool = new Spool(dir);
    for (const n of ["1", "2", "3"]) spool.append(input("a", n));
    spool.ack("a", 1);
    expect(spool.pending().map((e) => e.seq)).toEqual([2]);
    spool.ack("a", 0);
    expect(spool.pending().map((e) => e.seq)).toEqual([2]);
  });

  it("keeps seq and the unacked events across a restart", () => {
    const first = new Spool(dir);
    for (const n of ["1", "2", "3"]) first.append(input("a", n));
    first.ack("a", 0);

    const second = new Spool(dir);
    expect(second.pending().map((e) => e.seq)).toEqual([1, 2]);
    expect(second.append(input("a", "4")).seq).toBe(3);
  });

  it("does not reuse a seq after everything was acked and the runner restarted", () => {
    const first = new Spool(dir);
    first.append(input("a", "1"));
    first.append(input("a", "2"));
    first.ack("a", 1);

    const second = new Spool(dir);
    expect(second.pending()).toEqual([]);
    expect(second.append(input("a", "3")).seq).toBe(2);
  });

  it("says per run the first seq that it can still send, also after a restart, and keeps no file of events that all have an ack", () => {
    const first = new Spool(dir);
    expect(first.firstSeqs()).toEqual([]);
    for (const n of ["1", "2", "3"]) first.append(input("a", n));
    first.append(input("b", "1"));
    const said = (spool: Spool, quiet?: number) => Object.fromEntries(spool.firstSeqs(quiet).map((s) => [s.run_id, s.first_seq]));
    expect(said(first)).toEqual({ a: 0, b: 0 });
    first.ack("a", 1);
    first.ack("b", 0);
    for (const spool of [first, new Spool(dir)]) {
      expect(said(spool)).toEqual({ a: 2, b: 1 });
      expect(said(spool, 0)).toEqual({ a: 2 });
    }
    expect(readdirSync(dir).sort()).toEqual(["a.ack.json", "a.jsonl", "b.ack.json"]);
    expect(new Spool(dir).append(input("b", "2")).seq).toBe(1);
  });

  it("validates before spooling and keeps the seq with a log error in place of a bad event", () => {
    const spool = new Spool(dir);
    spool.append(input("a", "1"));
    const bad = spool.append({ ...input("a", "x"), event: { type: "tool.finished", tool_use_id: "", is_error: "no" } as unknown as Event });
    spool.append(input("a", "3"));
    expect(bad.seq).toBe(1);
    expect(bad.event).toMatchObject({ type: "log", level: "error", message: expect.stringContaining("dropped a tool.finished event") });
    expect(new Spool(dir).pending().map((e) => [e.seq, e.event.type])).toEqual([
      [0, "log"],
      [1, "log"],
      [2, "log"],
    ]);
  });

  it("caps big text before spooling", () => {
    const spool = new Spool(dir);
    const big = spool.append({ ...input("a", ""), event: { type: "message.assistant", text: "y".repeat(MAX_MESSAGE_TEXT + 5) } });
    expect(big.event).toMatchObject({ type: "message.assistant" });
    const text = (big.event as { text: string }).text;
    expect(text.startsWith("y".repeat(MAX_MESSAGE_TEXT))).toBe(true);
    expect(text).toContain("truncated, 5 of 100005 characters dropped");
  });

  it("keeps seq contiguous after a crash that left a partial last line, and never reuses that seq", () => {
    const first = new Spool(dir, "m1");
    first.append(input("a", "1"));
    first.append(input("a", "2"));
    const file = join(dir, "a.jsonl");
    appendFileSync(file, '{"v":1,"origin":"runner","machine_id":"m1","run_id":"a","se');

    const second = new Spool(dir, "m1");
    expect(second.pending().map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(second.pending()[2]).toMatchObject({ machine_id: "m1", run_id: "a", event: { type: "log", level: "error" } });
    expect(second.append(input("a", "3")).seq).toBe(3);

    const third = new Spool(dir, "m1");
    expect(third.pending().map((e) => [e.seq, e.event.type === "log" ? (e.event as { message: string }).message : ""])).toEqual([
      [0, "1"],
      [1, "2"],
      [2, expect.stringContaining("seq 2 was cut by a crash")],
      [3, "3"],
    ]);
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
  });

  it("puts a placeholder where a line in the middle cannot be read", () => {
    const first = new Spool(dir);
    for (const n of ["1", "2", "3"]) first.append(input("a", n));
    const file = join(dir, "a.jsonl");
    const lines = readFileSync(file, "utf8").split("\n");
    lines[1] = JSON.stringify({ ...JSON.parse(lines[1] ?? ""), event: { type: "session.exploded" } });
    writeFileSync(file, lines.join("\n"));

    const second = new Spool(dir);
    expect(second.pending().map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(second.pending()[1]?.event).toMatchObject({ type: "log", message: expect.stringContaining("seq 1 does not match the protocol") });
    expect(second.append(input("a", "4")).seq).toBe(3);
  });
});
