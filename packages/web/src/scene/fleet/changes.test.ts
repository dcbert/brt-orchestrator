import type { Event, Run, StoredEvent } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { createFeedStore } from "../../feed/store.ts";
import { fakeNetwork, machine, run, stored } from "../../testing/fixtures.ts";
import { changeOf, MAX_CHANGES, runChange } from "./changes.ts";
import { createCollector } from "./recent.ts";
import { buildReplayIndex, changesUpTo } from "./replay.ts";

const T0 = Date.parse("2026-12-13T10:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const machines = { m1: machine(), m2: machine({ id: "m2", hostname: "vega" }) };
const queued = (id: string, over: Partial<Run> = {}) => run({ id, state: "queued", machine_id: null, ...over });
const between = (before: Run[], after: Run[]) =>
  after.flatMap((r) => {
    const c = runChange(before.find((b) => b.id === r.id), r, machines);
    return c ? [[c.runId, c.what, c.machine]] : [];
  });

describe("changes between two fleet states", () => {
  it("lists each change once, with the last state of a run that moved twice", () => {
    const a = queued("a");
    expect(between([a], [run({ id: "a" })])).toEqual([["a", "placed", "atlas"]]);
    expect(between([a], [run({ id: "a", state: "to_evaluate" })])).toEqual([["a", "to_evaluate", "atlas"]]);
    expect(between([run({ id: "a", state: "to_evaluate" })], [run({ id: "a", state: "delivered" })])).toEqual([["a", "delivered", "atlas"]]);
  });

  it.each(["needs_attention", "needs_input", "to_evaluate", "delivered", "failed", "discarded"] as const)("lists a run that goes to %s", (state) => {
    expect(between([run()], [run({ state })])).toEqual([["r1", state, "atlas"]]);
    expect(between([run({ state })], [run({ state, priority: 3 })])).toEqual([]);
  });

  it("lists nothing for steps between, for a machine that can still refuse, and for a terminal session", () => {
    expect(between([run({ state: "preparing" })], [run()])).toEqual([]);
    expect(between([run({ state: "to_evaluate" })], [run({ state: "delivering" })])).toEqual([]);
    expect(between([run({ state: "needs_attention" })], [run()])).toEqual([]);
    expect(between([queued("a")], [queued("a", { machine_id: "m1" })])).toEqual([]);
    expect(between([], [run({ kind: "terminal" })])).toEqual([]);
    expect(changeOf({ state: "running", machineId: "m1" }, { kind: "terminal", state: "failed", machineId: "m1" })).toBeNull();
  });

  it("lists a new run once it works, and a run that went back to the queue and got another machine", () => {
    expect(between([], [queued("a")])).toEqual([]);
    expect(between([], [run({ id: "a" })])).toEqual([["a", "placed", "atlas"]]);
    expect(between([queued("a", { machine_id: "m1" })], [run({ id: "a", machine_id: "m2" })])).toEqual([["a", "placed", "vega"]]);
  });

  it("lists a new wait in the same state, when both sides know since when", () => {
    const waits = (since?: string) => run({ state: "to_evaluate", ...(since ? { waits_since: since } : {}) });
    expect(between([waits(iso(1))], [waits(iso(40))])).toEqual([["r1", "to_evaluate", "atlas"]]);
    expect(between([waits(iso(1))], [waits(iso(1))])).toEqual([]);
    expect(between([waits()], [waits(iso(1))])).toEqual([]);
  });

  it("takes the time of the change itself, not of the last report of the run", () => {
    const at = (before: Run, after: Run) => runChange(before, after, machines)?.at;
    const late = { updated_at: iso(900) };
    expect(at(queued("a"), run({ id: "a", started_at: iso(5), works_since: iso(8), ...late }))).toBe(T0 + 5000);
    // Back in the queue and started again: started_at stays the first start.
    expect(at(queued("a", { started_at: iso(5) }), run({ id: "a", started_at: iso(5), works_since: iso(300), ...late }))).toBe(T0 + 300_000);
    expect(at(run(), run({ state: "to_evaluate", waits_since: iso(10), ...late }))).toBe(T0 + 10_000);
    expect(at(queued("a"), run({ id: "a", ...late }))).toBe(T0 + 900_000);
  });
});

describe("the live list", () => {
  function start(runs: Run[]) {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x", ...net, scheduleNotify: (flush) => flush() });
    let clock = T0;
    store.start();
    const connect = (list: Run[]) => {
      const socket = net.sockets.at(-1);
      if (!socket) throw new Error("no socket");
      socket.open();
      socket.receive({ type: "machine", machine: machine() });
      for (const r of list) socket.receive({ type: "run", run: r });
      socket.receive({ type: "ready" });
      return socket;
    };
    const collector = createCollector(store, () => (clock += 1000));
    const said = () => collector.get().lines.map((l) => ("reconnectedAt" in l ? "reconnected" : `${l.runId} ${l.what}`));
    return { net, store, collector, said, connect, socket: connect(runs) };
  }

  it("lists nothing for the first snapshot, then each change, newest first", () => {
    const { socket, said, collector } = start([run({ id: "a" }), run({ id: "b", state: "delivered" })]);
    expect(said()).toEqual([]);
    expect(collector.get().since).toBe(T0 + 1000);
    socket.receive({ type: "run", run: run({ id: "a", state: "to_evaluate" }) });
    socket.receive({ type: "run", run: run({ id: "a", state: "to_evaluate", priority: 2 }) });
    socket.receive({ type: "run", run: run({ id: "a", state: "delivered" }) });
    expect(said()).toEqual(["a delivered", "a to_evaluate"]);
  });

  it("says that it reconnected and not what it cannot order", () => {
    const { net, socket, said, connect } = start([run({ id: "a" }), queued("b")]);
    socket.receive({ type: "run", run: run({ id: "a", state: "failed" }) });
    for (let i = 0; i < 2; i++) {
      net.sockets.at(-1)?.drop();
      net.runTimers();
      connect([run({ id: "a", state: "failed" }), run({ id: "b", state: "delivered" }), run({ id: "c", state: "to_evaluate" })]);
      expect(said()).toEqual(["reconnected", "a failed"]);
    }
    net.sockets.at(-1)?.receive({ type: "run", run: run({ id: "c", state: "discarded" }) });
    expect(said()).toEqual(["c discarded", "reconnected", "a failed"]);
  });

  it("keeps the newest lines only, and forgets them all when the store is reset", () => {
    const { socket, said, store, collector } = start([]);
    for (let i = 0; i < MAX_CHANGES + 5; i++) socket.receive({ type: "run", run: run({ id: `r${i}` }) });
    expect(said()).toHaveLength(MAX_CHANGES);
    expect(collector.get().cut).toBe(true);
    expect(said()[0]).toBe(`r${MAX_CHANGES + 4} placed`);
    store.stop();
    store.reset();
    expect(said()).toEqual([]);
  });
});

// A hidden tab gets the frames of the feed, but the store tells nobody before the next animation frame.
describe("the live list in a tab that was hidden", () => {
  function hidden(runs: Run[]) {
    const net = fakeNetwork();
    const held: (() => void)[] = [];
    let clock = T0;
    const store = createFeedStore({ url: "ws://x", ...net, now: () => clock, scheduleNotify: (flush) => void held.push(flush) });
    const connect = (list: Run[]) => {
      const socket = net.sockets.at(-1);
      socket?.open();
      socket?.receive({ type: "machine", machine: machine() });
      for (const r of list) socket?.receive({ type: "run", run: r });
      socket?.receive({ type: "ready" });
    };
    const look = () => {
      for (const flush of held.splice(0)) flush();
      return collector.get().lines.map((l) => ("reconnectedAt" in l ? `reconnected ${(l.reconnectedAt - T0) / 60_000}` : `${l.runId} ${l.what} ${(l.at - T0) / 60_000}`));
    };
    store.start();
    const collector = createCollector(store, () => clock);
    connect(runs);
    look();
    return {
      connect,
      look,
      collector,
      at: (minute: number) => {
        clock = T0 + minute * 60_000;
      },
      drop: () => {
        net.sockets.at(-1)?.drop();
        net.runTimers();
      },
      get: (over: Partial<Run>) => net.sockets.at(-1)?.receive({ type: "run", run: run(over) }),
    };
  }
  const min = (m: number) => iso(m * 60);

  it("keeps each change and its time over a reconnect", () => {
    const t = hidden([run({ id: "a" }), run({ id: "b" })]);
    t.at(1);
    t.get({ id: "b", state: "failed", updated_at: min(1) });
    t.at(2);
    t.drop();
    t.connect([run({ id: "a" }), run({ id: "b", state: "failed" })]);
    t.at(30);
    t.get({ id: "a", state: "delivered", updated_at: min(30) });
    t.at(45);
    t.get({ id: "a", state: "delivered", updated_at: min(45) });
    t.at(60);
    expect(t.collector.get().lines).toEqual([]);
    expect(t.look()).toEqual(["a delivered 30", "reconnected 2", "b failed 1"]);
    expect(t.collector.get().since).toBe(T0);
  });

  it("lists a change that arrives in the same animation frame as the snapshot", () => {
    const t = hidden([run({ id: "a" })]);
    t.drop();
    t.connect([run({ id: "a" })]);
    t.get({ id: "a", state: "failed", updated_at: min(0) });
    expect(t.look()).toEqual(["a failed 0", "reconnected 0"]);
  });

  it("says when a run started, and lists each wait", () => {
    const t = hidden([queued("a")]);
    t.get({ id: "a", started_at: min(5), updated_at: min(5) });
    t.get({ id: "a", started_at: min(5), updated_at: min(9) });
    t.get({ id: "a", state: "to_evaluate", waits_since: min(10), updated_at: min(10) });
    t.get({ id: "a", updated_at: min(20) });
    t.get({ id: "a", state: "to_evaluate", waits_since: min(40), updated_at: min(40) });
    t.at(60);
    expect(t.look()).toEqual(["a to_evaluate 40", "a to_evaluate 10", "a placed 5"]);
  });
});

describe("the list in a replay", () => {
  let cursor = 0;
  const at = (sec: number, id: string, event: Event, onMachine: string | null = "m1"): StoredEvent => {
    const e = stored(++cursor, event, { run_id: id });
    return { ...e, envelope: { ...e.envelope, machine_id: onMachine, ts: iso(sec) } };
  };
  const state = (s: Run["state"]): Event => ({ type: "run.state_changed", state: s });
  const index = buildReplayIndex([
    at(0, "a", state("queued"), null),
    at(1, "old", { type: "message.user", text: "Seen in the middle", source: "human" }),
    at(2, "old", state("running")),
    at(5, "a", state("preparing")),
    at(6, "a", state("running")),
    at(7, "a", { type: "message.user", text: "Fix the parser\nand test it", source: "human" }),
    at(20, "a", state("to_evaluate")),
    at(21, "a", state("to_evaluate")),
    at(30, "old", state("failed")),
  ]);
  const shown = (from: number, to: number) => changesUpTo(index, T0 + from * 1000, T0 + to * 1000, [{ id: "m1", name: "atlas" }]);

  it("shows the changes up to the moment, newest first, with the title a later event gave", () => {
    expect(shown(0, 4)).toEqual([]);
    expect(shown(0, 10).map((c) => [c.title, c.what, c.machine, c.at])).toEqual([["Fix the parser", "placed", "atlas", T0 + 5000]]);
    expect(shown(0, 60).map((c) => `${c.runId} ${c.what}`)).toEqual(["old failed", "a to_evaluate", "a placed"]);
  });

  it("leaves out what is before the chosen range", () => {
    expect(shown(10, 60).map((c) => `${c.runId} ${c.what}`)).toEqual(["old failed", "a to_evaluate"]);
  });
});
