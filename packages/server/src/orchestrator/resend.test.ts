import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Command, Event, ServerFrame } from "@brt/protocol";
import { IMPL, Harness, dirs, toDecision, toEvaluate } from "../testing/test-support-delivery.ts";

// The server process or the connection ends right before a command: the step is stored, and the runner has nothing.

type Frame = Extract<ServerFrame, { type: "command" }>;
type Case = { act?: (h: Harness, id: string) => void; keyed?: boolean };

const CAPABLE = ["ticket", "ticket_comment", "merge", "change_request_check"];
const KEYED = [...CAPABLE, "ticket_key"];
const OPTIONS = { loginRequired: true };
const TREE = "tree1";

function onDisk(capable = CAPABLE): { h: Harness; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-resend-"));
  dirs.push(dir);
  return { h: new Harness(join(dir, "db.sqlite"), OPTIONS, capable), path: join(dir, "db.sqlite") };
}

const framesOf = (h: Harness, type: Command["type"]): Frame[] => h.sent.flatMap((f) => (f.type === "command" && f.command.type === type ? [f] : []));

// The database at the moment of the next command of this type: what is left when the process is killed there.
function killedAt(h: Harness, path: string, type: Command["type"]): () => { frame: Frame; path: string } {
  let left: { frame: Frame; path: string } | undefined;
  const send = h.conn.send.bind(h.conn);
  h.conn.send = (frame) => {
    if (left === undefined && frame.type === "command" && frame.command.type === type) {
      left = { frame, path: `${path}.${type}` };
      const db = new DatabaseSync(path);
      db.prepare("VACUUM INTO ?").run(left.path);
      db.close();
    }
    return send(frame);
  };
  return () => {
    if (left === undefined) throw new Error(`no ${type} was sent`);
    return left;
  };
}

const say = (h: Harness, id: string): void => h.orchestrator.sendMessage(id, "Why did you stop?");
const approve = (h: Harness, id: string): void => void h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: TREE });

describe("the server is killed right before it sends a command", () => {
  const CASES: [string, Command["type"], Case][] = [
    ["the start of a run", "run.start", {}],
    ["a gate round", "gates.run", {}],
    ["a new session", "session.start", {}],
    ["a message of a person", "session.send", { act: say }],
    ["a request for changes", "session.send", { act: (h, id) => void h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Say it better." }) }],
    ["the end of the review session", "session.end", {}],
    ["a delivery", "run.deliver", { act: approve }],
    ["the comment on the ticket", "ticket.comment", {
      keyed: true,
      act: (h, id) => {
        approve(h, id);
        h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/PROJ-12", commit_sha: "c".repeat(40), pr_url: "https://github.com/acme/solar/pull/7" });
      },
    }],
  ];
  it.each(CASES)("%s: the next process sends the same command with the same id, once", (_name, type, { act, keyed }) => {
    const capable = keyed === true ? KEYED : CAPABLE;
    const { h, path } = onDisk(capable);
    h.keyed = keyed === true;
    const left = act === undefined ? killedAt(h, path, type) : undefined;
    const id = toEvaluate(h);
    const cut = left ?? killedAt(h, path, type);
    act?.(h, id);
    const { frame, path: copy } = cut();

    const next = new Harness(copy, OPTIONS, capable);
    const again = framesOf(next, type);
    expect(again).toEqual([frame]);
    next.result(again[0] as Frame);
    next.connect(capable);
    // A comment goes out at each reconnect until its result is stored; the runner knows the id.
    expect(framesOf(next, type)).toEqual(type === "ticket.comment" ? [frame, frame] : [frame]);
  });

  it("a stop: the next process discards the run", () => {
    const { h, path } = onDisk();
    const id = toEvaluate(h);
    say(h, id);
    const cut = killedAt(h, path, "run.stop");
    h.orchestrator.stop(id);
    const next = new Harness(cut().path, OPTIONS, CAPABLE);
    expect(next.store.getRun(id)?.state).toBe("discarded");
    expect(framesOf(next, "session.send")).toEqual([]);
  });
});

const usage = (cost: number): Event => ({ type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost } });

describe("an answer that comes after the time limit", () => {
  it("a late refusal of a session still reaches the run, which would else wait for ever", () => {
    vi.useFakeTimers();
    try {
      const { h } = onDisk();
      let id = "";
      let start: Frame | undefined;
      const result = h.result.bind(h);
      // The runner does not answer the first session.start in time.
      h.result = (frame, ...rest) => {
        if (start === undefined && frame.command.type === "session.start") {
          start = frame;
          id = frame.command.run_id;
          throw new Error("no answer");
        }
        return result(frame, ...rest);
      };
      expect(() => toEvaluate(h)).toThrow("no answer");
      vi.advanceTimersByTime(31_000);
      expect(h.store.getRun(id)?.state).not.toBe("needs_attention");
      h.orchestrator.runnerCommandResult({ type: "command.result", command_id: (start as Frame).command_id, ok: false, error: "the disk is full" }, "m1");
      expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the runner refused session.start: the disk is full") });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the interrupt at the cost limit", () => {
  const drop = (h: Harness): void => {
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(CAPABLE);
  };
  const interrupts = (h: Harness): Frame[] => framesOf(h, "session.interrupt");
  // A turn that a message started is open. max: the limit when the implement session started.
  const working = (h: Harness, max = 1): string => {
    h.limits = { max_cost_usd: max };
    const id = toEvaluate(h);
    say(h, id);
    h.result(framesOf(h, "session.send")[0] as Frame);
    h.emit(id, { type: "message.user", text: "Why did you stop?", source: "orchestrator" }, IMPL);
    return id;
  };
  const ended = (h: Harness, id: string): void => h.emit(id, { type: "turn.ended", outcome: "interrupted" }, IMPL);

  it("the server is killed right before it: the next process sends it with the same id, once", () => {
    const { h, path } = onDisk();
    const id = working(h);
    const cut = killedAt(h, path, "session.interrupt");
    h.emit(id, usage(1.2), IMPL);
    const { frame, path: copy } = cut();
    const next = new Harness(copy, OPTIONS, CAPABLE);
    expect(interrupts(next)).toEqual([frame]);
    next.result(frame);
    next.connect(CAPABLE);
    expect(interrupts(next)).toHaveLength(1);
    expect(next.store.getRun(id)).toMatchObject({ state: "needs_attention", cost_limit_reached: true });
  });

  it("the connection drops right before it: it goes out again until the turn has ended", () => {
    const h = new Harness(":memory:", OPTIONS, CAPABLE);
    const id = working(h);
    h.emit(id, usage(1.2), IMPL);
    const [first] = interrupts(h);
    drop(h);
    expect(interrupts(h)).toEqual([first, first]);
    // A second hello on the same connection.
    h.hello(h.conn, CAPABLE);
    expect(interrupts(h)).toHaveLength(2);
    ended(h, id);
    drop(h);
    expect(interrupts(h)).toHaveLength(2);
  });

  it("the machine is away when the limit is reached: it goes out when the cost is known", () => {
    const h = new Harness(":memory:", OPTIONS, CAPABLE);
    const id = working(h);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(CAPABLE);
    expect(interrupts(h)).toEqual([]);
    h.emit(id, usage(1.2), IMPL);
    expect(interrupts(h)).toHaveLength(1);
  });

  it("does not stop a newer turn of the same session after a person raised the limit", () => {
    const h = new Harness(":memory:", OPTIONS, CAPABLE);
    const id = working(h, 10);
    // The session started with a higher limit, so it goes on after the raise.
    ended(h, id);
    h.orchestrator.updateCostLimit(id, 1);
    say(h, id);
    h.emit(id, { type: "message.user", text: "Why did you stop?", source: "orchestrator" }, IMPL);
    h.emit(id, usage(1.2), IMPL);
    const [first] = interrupts(h);
    expect(() => h.orchestrator.updateCostLimit(id, 3)).toThrow("still working");
    expect(() => say(h, id)).toThrow("The cost limit of $1.00 is reached");
    ended(h, id);
    // Back to what the session started with: it goes on.
    h.orchestrator.updateCostLimit(id, 10);
    expect(framesOf(h, "session.send").at(-1)?.command).toMatchObject({ session_id: IMPL, text: expect.stringContaining("raised the limit") });
    h.emit(id, { type: "message.user", text: "go on", source: "orchestrator" }, IMPL);
    drop(h);
    expect(interrupts(h)).toEqual([first]);
    // The next stop has an id of its own: the runner does not take it for the first one.
    h.emit(id, usage(10.5), IMPL);
    expect(interrupts(h)).toHaveLength(2);
    expect(interrupts(h)[1]?.command_id).not.toBe(first?.command_id);
    drop(h);
    expect(interrupts(h)[2]).toEqual(interrupts(h)[1]);
  });

  it("the end of the session that had the old limit goes out again too", () => {
    const { h, path } = onDisk();
    const id = working(h);
    h.emit(id, usage(1.2), IMPL);
    ended(h, id);
    const cut = killedAt(h, path, "session.end");
    h.orchestrator.updateCostLimit(id, 3);
    const { frame, path: copy } = cut();
    expect(frame.command).toMatchObject({ session_id: IMPL });
    expect(framesOf(new Harness(copy, OPTIONS, CAPABLE), "session.end")).toEqual([frame]);
  });
});

it("a review at work is not ended by a reconnect", () => {
  const { h } = onDisk();
  const take = h.orchestrator.runnerEvents.bind(h.orchestrator);
  let once = false;
  h.orchestrator.runnerEvents = (conn, machine, events) => {
    take(conn, machine, events);
    if (once || !events.some((e) => "envelope" in e && e.envelope.event.type === "session.started" && e.envelope.event.stage === "review")) return;
    once = true;
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(CAPABLE);
    expect(framesOf(h, "session.end")).toEqual([]);
  };
  toEvaluate(h);
  expect(once).toBe(true);
});

it("a run with nothing open gets no command from the next process", () => {
  const { h } = onDisk();
  toEvaluate(h);
  h.restart();
  h.connect(CAPABLE);
  expect(h.sent.filter((f) => f.type === "command")).toEqual([]);
});

describe("a message of a person that did not reach the runner", () => {
  it("goes out again with the same id when only the connection dropped", () => {
    const h = new Harness(":memory:", OPTIONS, CAPABLE);
    const id = toEvaluate(h);
    say(h, id);
    const [first] = framesOf(h, "session.send");
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(CAPABLE);
    expect(framesOf(h, "session.send")).toEqual([first, first]);
    expect(first?.command).toMatchObject({ session_id: IMPL, text: expect.stringContaining("Why did you stop?") });
  });

  it("does not go out after a person stopped the run meanwhile", () => {
    const h = new Harness(":memory:", OPTIONS, CAPABLE);
    const id = toEvaluate(h);
    say(h, id);
    h.orchestrator.stop(id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.connect(CAPABLE);
    expect(framesOf(h, "session.send")).toHaveLength(1);
    expect(h.store.getRun(id)?.state).toBe("discarded");
  });

  it("goes to a new session when the implement session ended meanwhile", () => {
    const { h, path } = onDisk();
    const id = toDecision(h);
    h.emit(id, { type: "session.ended", outcome: "closed" }, IMPL);
    const cut = killedAt(h, path, "session.start");
    say(h, id);
    const { frame, path: copy } = cut();
    expect(framesOf(new Harness(copy, OPTIONS, CAPABLE), "session.start")).toEqual([frame]);
    expect(frame.command).toMatchObject({ stage: "implement", prompt: expect.stringContaining("Why did you stop?") });
  });
});

describe("a delivery that the connected runner does not work on", () => {
  afterEach(() => void vi.useRealTimers());
  const GRACE = 60_000;
  const LOST = "the machine is connected, but it does not work on the delivery any more and sent no result. The branch may already be pushed and a pull request may be open";
  let now = Date.parse("2026-12-22T10:00:00Z");
  const later = (ms: number): void => void vi.setSystemTime((now += ms));
  const beat = (h: Harness, id: string, delivering: string[] | undefined): void =>
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [id], ...(delivering === undefined ? {} : { delivering }) });
  const delivering = (): { h: Harness; id: string } => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    const h = new Harness(":memory:", OPTIONS, CAPABLE);
    const id = toEvaluate(h);
    approve(h, id);
    h.result(framesOf(h, "run.deliver")[0] as Frame);
    expect(h.store.getRun(id)?.state).toBe("delivering");
    return { h, id };
  };

  it("goes to a person after a short time, who can approve again", () => {
    const { h, id } = delivering();
    beat(h, id, []);
    later(GRACE - 1);
    beat(h, id, []);
    expect(h.store.getRun(id)?.state).toBe("delivering");
    later(1);
    beat(h, id, []);
    expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", attention_reason: LOST });
    // The time with the person does not count.
    beat(h, id, []);
    later(GRACE);
    approve(h, id);
    expect(h.store.getRun(id)?.state).toBe("delivering");
    // Its own time starts now.
    beat(h, id, []);
    expect(h.store.getRun(id)?.state).toBe("delivering");
    expect(framesOf(h, "run.deliver").map((f) => f.command_id)).toEqual([`${id}:deliver:1`, `${id}:deliver:2`]);
  });

  it("the time starts again when the runner works on it in between, or when the command goes out again", () => {
    const { h, id } = delivering();
    beat(h, id, []);
    later(GRACE - 1);
    beat(h, id, [id]);
    later(1);
    beat(h, id, []);
    later(GRACE - 1);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.instance = "p2";
    h.connect(CAPABLE);
    expect(framesOf(h, "run.deliver")).toHaveLength(2);
    later(1);
    beat(h, id, []);
    expect(h.store.getRun(id)?.state).toBe("delivering");
  });

  it.each([["works on it", (id: string) => [id]], ["is older and does not say it", () => undefined]] as const)("waits as long as the runner %s", (_name, says) => {
    const { h, id } = delivering();
    for (let i = 0; i < 3; i++) {
      beat(h, id, says(id));
      later(GRACE);
    }
    expect(h.store.getRun(id)?.state).toBe("delivering");
  });

  it("the late result of an earlier command does not end the delivery that a person approved after it", () => {
    const { h, id } = delivering();
    const failed = (n: number): Event => ({ type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "push", error: `try ${n}`, command_id: `${id}:deliver:${n}` });
    h.emit(id, failed(1));
    expect(h.store.getRun(id)?.state).toBe("needs_attention");
    approve(h, id);
    h.emit(id, failed(1));
    expect(h.store.getRun(id)?.state).toBe("delivering");
    h.emit(id, failed(2));
    expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", attention_reason: "delivery failed at the step push: try 2" });
  });
});
