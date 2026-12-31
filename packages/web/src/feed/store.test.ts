import { rememberTitle, withKnownTitle } from "../ticket-title.ts";
import { describe, expect, it, vi } from "vitest";
import { fakeNetwork, machine, run, stored } from "../testing/fixtures.ts";
import { backoffMs, createFeedStore } from "./store.ts";

const log = (message: string) => ({ type: "log", level: "info", message }) as const;

function setup() {
  const net = fakeNetwork();
  const store = createFeedStore({ url: "ws://x/api/feed", ...net });
  store.start();
  const socket = () => {
    const s = net.sockets.at(-1);
    if (!s) throw new Error("no socket");
    return s;
  };
  return { net, store, socket };
}

describe("feed store", () => {
  it("builds runs, machines and events from frames", () => {
    const { store, socket } = setup();
    expect(store.getState().status).toBe("connecting");
    socket().open();
    socket().receive({ type: "run", run: run() });
    socket().receive({ type: "machine", machine: machine() });
    socket().receive({ type: "ready" });
    socket().receive({ type: "event", event: stored(3, log("a")) });

    const state = store.getState();
    expect(state.status).toBe("live");
    expect(state.ready).toBe(true);
    expect(state.runs.r1?.repo).toBe("solar");
    expect(state.machines.m1?.hostname).toBe("atlas");
    expect(state.events.r1?.map((e) => e.cursor)).toEqual([3]);

    socket().receive({ type: "run", run: run({ state: "to_evaluate" }) });
    expect(store.getState().runs.r1?.state).toBe("to_evaluate");
  });

  it("keeps the preflight it has when a machine frame says the preflight did not change", () => {
    const { store, socket } = setup();
    socket().open();
    const preflight = { finished_at: "2026-12-15T10:00:00.000Z", duration_ms: 5, checks: [{ id: "git_identity", status: "ok" as const, message: "ok" }] };
    socket().receive({ type: "machine", machine: machine({ preflight }) });
    socket().receive({ type: "ready" });
    socket().receive({ type: "machine", machine: machine({ active_runs: ["r1"] }), preflight_unchanged: true });
    expect(store.getState().machines.m1).toMatchObject({ active_runs: ["r1"], preflight });
    socket().receive({ type: "machine", machine: machine() });
    expect(store.getState().machines.m1?.preflight).toBeUndefined();
  });

  it("stores a machine it has never seen from a frame that says the preflight did not change", () => {
    const { store, socket } = setup();
    socket().open();
    socket().receive({ type: "ready" });
    socket().receive({ type: "machine", machine: machine({ id: "m9" }), preflight_unchanged: true });
    expect(store.getState().machines.m9).toMatchObject({ id: "m9" });
    expect(store.getState().machines.m9?.preflight).toBeUndefined();
    expect(store.getState().errors).toEqual([]);
  });

  it("drops a machine on a machine_removed frame", () => {
    const { store, socket } = setup();
    socket().open();
    socket().receive({ type: "machine", machine: machine() });
    socket().receive({ type: "machine", machine: machine({ id: "m2" }) });
    socket().receive({ type: "ready" });
    socket().receive({ type: "machine_removed", id: "m1" });
    expect(Object.keys(store.getState().machines)).toEqual(["m2"]);
    expect(store.getState().errors).toEqual([]);
  });

  it("ignores a frame of an unknown type and reports a known type with a bad shape", () => {
    const { store, socket } = setup();
    socket().open();
    socket().receive({ type: "something_new", id: "x" });
    expect(store.getState().errors).toEqual([]);
    socket().receive({ type: "machine_removed" });
    expect(store.getState().errors.map((e) => e.message)).toEqual(['The server sent an invalid "machine_removed" frame. It was ignored.']);
  });

  it("notifies listeners on change", () => {
    const { store, socket } = setup();
    let calls = 0;
    store.subscribe(() => calls++);
    socket().open();
    socket().receive({ type: "ready" });
    expect(calls).toBe(2);
  });

  it("batches notifications without losing events and never changes an array a reader has seen", () => {
    const net = fakeNetwork();
    const flushes: (() => void)[] = [];
    const store = createFeedStore({ url: "ws://x", ...net, scheduleNotify: (f) => flushes.push(f) });
    store.start();
    let calls = 0;
    store.subscribe(() => calls++);
    const socket = net.sockets[0];
    if (!socket) throw new Error("no socket");
    socket.open();
    for (let c = 1; c <= 500; c++) socket.receive({ type: "event", event: stored(c, log(`e${c}`)) });
    expect(flushes).toHaveLength(1);
    expect(calls).toBe(0);

    const seen = store.getState().events.r1;
    expect(seen?.map((e) => e.cursor)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    for (let c = 501; c <= 600; c++) socket.receive({ type: "event", event: stored(c, log(`e${c}`)) });
    expect(seen).toHaveLength(500);
    const later = store.getState().events.r1;
    expect(later).not.toBe(seen);
    expect(later).toHaveLength(600);

    flushes.shift()?.();
    expect(calls).toBe(1);
    socket.receive({ type: "ready" });
    expect(flushes).toHaveLength(1);
  });

  it("drops duplicate and older cursors", () => {
    const { store, socket } = setup();
    socket().open();
    for (const cursor of [2, 5, 5, 4, 7, 2]) socket().receive({ type: "event", event: stored(cursor, log(`c${cursor}`)) });
    expect(store.getState().events.r1?.map((e) => e.cursor)).toEqual([2, 5, 7]);
    expect(store.lastCursor("r1")).toBe(7);
  });

  it("tracks cursors per run", () => {
    const { store, socket } = setup();
    socket().open();
    socket().receive({ type: "event", event: stored(10, log("a"), { run_id: "r1" }) });
    socket().receive({ type: "event", event: stored(4, log("b"), { run_id: "r2" }) });
    expect(store.getState().events.r2?.map((e) => e.cursor)).toEqual([4]);
  });

  it("subscribes watched runs on open and again after a reconnect with the last cursor", () => {
    const { net, store, socket } = setup();
    store.watchRun("r1");
    expect(socket().sent).toEqual([]);
    socket().open();
    expect(socket().sent).toEqual([{ type: "subscribe", run_id: "r1", after: 0 }]);

    socket().receive({ type: "event", event: stored(8, log("a")) });
    socket().receive({ type: "event", event: stored(9, log("b")) });
    socket().receive({ type: "ready" });
    socket().drop();

    const state = store.getState();
    expect(state.status).toBe("reconnecting");
    expect(state.ready).toBe(false);
    expect(net.timers.map((t) => t.ms)).toEqual([backoffMs(0)]);

    net.runTimers();
    expect(net.sockets).toHaveLength(2);
    socket().open();
    expect(socket().sent).toEqual([{ type: "subscribe", run_id: "r1", after: 9 }]);

    socket().receive({ type: "event", event: stored(9, log("b")) });
    socket().receive({ type: "event", event: stored(10, log("c")) });
    expect(store.getState().events.r1?.map((e) => e.cursor)).toEqual([8, 9, 10]);
    expect(store.getState().status).toBe("live");
  });

  it("backs off longer after each failed attempt and resets after success", () => {
    const { net, socket } = setup();
    socket().drop();
    net.runTimers();
    socket().drop();
    net.runTimers();
    socket().drop();
    expect(net.timers.map((t) => t.ms)).toEqual([backoffMs(2)]);
    expect(backoffMs(0)).toBeLessThan(backoffMs(1));
    expect(backoffMs(30)).toBe(10_000);
    net.runTimers();
    socket().open();
    socket().drop();
    expect(net.timers.map((t) => t.ms)).toEqual([backoffMs(0)]);
  });

  it("sends unsubscribe and stops resubscribing an unwatched run", () => {
    const { net, store, socket } = setup();
    socket().open();
    store.watchRun("r1");
    store.unwatchRun("r1");
    expect(socket().sent).toEqual([
      { type: "subscribe", run_id: "r1", after: 0 },
      { type: "unsubscribe", run_id: "r1" },
    ]);
    socket().drop();
    net.runTimers();
    socket().open();
    expect(socket().sent).toEqual([]);
  });

  it("reports an invalid frame and keeps working", () => {
    const { store, socket } = setup();
    socket().open();
    socket().receiveRaw("{not json");
    socket().receive({ type: "run", run: { id: "r1" } });
    socket().receive({ type: "event", event: stored(1, { type: "tool.started" } as never) });
    socket().receive({ type: "event", event: stored(2, log("still fine")) });

    const state = store.getState();
    expect(state.errors.map((e) => e.message)).toEqual([
      "The server sent a frame that is not valid JSON.",
      'The server sent an invalid "run" frame. It was ignored.',
      'The server sent an invalid "event" frame. It was ignored.',
    ]);
    expect(state.runs).toEqual({});
    expect(state.events.r1?.map((e) => e.cursor)).toEqual([2]);

    const first = state.errors[0];
    if (first) store.dismissError(first.id);
    expect(store.getState().errors).toHaveLength(2);
  });

  it("keeps an event of an unknown future type with its cursor", () => {
    const { store, socket } = setup();
    socket().open();
    socket().receive({ type: "event", event: stored(4, { type: "verify.finished", check: "app starts" } as never) });
    const event = store.getState().events.r1?.[0];
    expect(event).toMatchObject({ cursor: 4, unknownType: "verify.finished" });
    expect(store.getState().errors).toEqual([]);
  });

  it("reports server error frames", () => {
    const { store, socket } = setup();
    socket().open();
    socket().receive({ type: "error", error: "unknown run r9" });
    expect(store.getState().errors.map((e) => e.message)).toEqual(["Server: unknown run r9"]);
  });

  it("stop closes the socket and does not reconnect", () => {
    const { net, store, socket } = setup();
    socket().open();
    store.stop();
    expect(socket().closed).toBe(true);
    expect(net.timers).toEqual([]);
  });

  it("asks beforeReconnect after a close and stays down when the login is gone", async () => {
    const net = fakeNetwork();
    let allowed = true;
    let asked = 0;
    const store = createFeedStore({
      url: "ws://x/api/feed",
      ...net,
      beforeReconnect: async () => {
        asked += 1;
        return allowed;
      },
    });
    store.start();
    net.sockets[0]?.drop();
    await Promise.resolve();
    expect(asked).toBe(1);
    expect(net.timers).toHaveLength(1);
    net.runTimers();
    expect(net.sockets).toHaveLength(2);
    allowed = false;
    net.sockets[1]?.drop();
    await Promise.resolve();
    expect(net.timers).toEqual([]);
    store.start();
    expect(net.sockets).toHaveLength(3);
  });

  it("reset forgets runs, machines, events and watched runs", () => {
    const { store, socket } = setup();
    socket().open();
    store.watchRun("r1");
    socket().receive({ type: "run", run: run() });
    socket().receive({ type: "machine", machine: machine() });
    socket().receive({ type: "event", event: stored(3, log("x")) });
    store.stop();
    store.reset();
    const state = store.getState();
    expect(state.runs).toEqual({});
    expect(state.machines).toEqual({});
    expect(state.events).toEqual({});
    expect(state.everConnected).toBe(false);
    expect(store.lastCursor("r1")).toBe(0);
    store.start();
    const next = socket();
    next.open();
    expect(next.sent).toEqual([]);
  });
});

describe("a ticket title known only to this browser", () => {
  it("stands in until the server has its own", () => {
    const stored = new Map([["brt.ticketTitles", JSON.stringify([["r1", "Fix the parser"]])]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
    const bare = run({ id: "r1", kind: "ticket", ticket: { number: 77 } });
    expect(withKnownTitle(bare).ticket_title).toBe("Fix the parser");
    expect(withKnownTitle({ ...bare, ticket_title: "From the server" }).ticket_title).toBe("From the server");
    expect(withKnownTitle(run({ id: "r2", kind: "ticket" })).ticket_title).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("is in every list also when the run went on before the answer to its start", () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x/api/feed", ...net });
    store.start();
    const socket = net.sockets[0];
    socket?.open();
    socket?.receive({ type: "ready" });
    const bare = run({ id: "r1", kind: "ticket", prompt: undefined, ticket: { number: 77 }, state: "queued", updated_at: "2026-12-26T10:00:00.000Z" });
    socket?.receive({ type: "run", run: { ...bare, state: "preparing", updated_at: "2026-12-26T10:00:01.000Z" } });
    rememberTitle("r1", "Fix the parser");
    store.upsertRun(bare);
    expect(store.getState().runs.r1).toMatchObject({ state: "preparing", ticket_title: "Fix the parser" });
    vi.unstubAllGlobals();
  });
});
