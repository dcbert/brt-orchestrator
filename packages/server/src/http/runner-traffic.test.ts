import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineTraffic } from "@brt/protocol";
import { FLOOD_CLOSE, RunnerTraffic, TRAFFIC_LIMITS, type LanePort, type RunnerLane, type TrafficClock, type TrafficLimits } from "./runner-traffic.ts";

class FakeClock implements TrafficClock {
  time = 0;
  #timers: { at: number; run: () => void }[] = [];
  now = (): number => this.time;
  defer = (ms: number, run: () => void): (() => void) => {
    const timer = { at: this.time + ms, run };
    this.#timers.push(timer);
    return () => void (this.#timers = this.#timers.filter((other) => other !== timer));
  };
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const next = this.#timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      this.#timers = this.#timers.filter((timer) => timer !== next);
      this.time = Math.max(this.time, next.at);
      next.run();
    }
    this.time = Math.max(this.time, end);
  }
}

type Runner = { lane: RunnerLane; log: string[]; taken: () => number };

let clock: FakeClock;
let shown: Map<string, MachineTraffic>;
beforeEach(() => {
  clock = new FakeClock();
  shown = new Map();
  requestOpen = false;
  for (const method of ["log", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => void vi.restoreAllMocks());

let requestOpen: boolean;
const make = (limits: Partial<TrafficLimits> = {}): RunnerTraffic => new RunnerTraffic((id, traffic) => void shown.set(id, traffic), limits, clock, () => requestOpen);

// A frame is "<name>:<events>"; each event takes `costMs` of the server's time.
function connect(traffic: RunnerTraffic, id: string, costMs = 0): Runner {
  const log: string[] = [];
  const port: LanePort = {
    *work(raw) {
      const [name, count] = raw.trim().split(":");
      for (let i = 0; i < Number(count); i++) {
        clock.time += costMs;
        log.push(`${name}${i}`);
        yield 1;
      }
    },
    pause: () => void log.push("pause"),
    resume: () => void log.push("resume"),
    dropped: () => void log.push("dropped"),
    close: (code) => void log.push(`close ${code}`),
  };
  const lane = traffic.connect(id, port);
  return { lane, log, taken: () => log.filter((line) => /\d$/.test(line) && !line.startsWith("close")).length };
}

// Keeps the lanes full, as a runner with a long spool or a flood does, and checks once a second.
function flood(traffic: RunnerTraffic, runners: Runner[], seconds: number, each: () => void = () => {}): void {
  for (let i = 0; i < seconds * 10; i++) {
    for (const { lane } of runners) while (lane.open && lane.queue.length < 5) lane.push("f:200");
    clock.advance(100);
    if (i % 2 === 0) each();
    if (i % 10 === 9) traffic.check();
  }
}

describe("turns", () => {
  it("cuts the work of a frame into slices, and leaves time after each one while a request is open, but not more than the limit", () => {
    const traffic = make({ sliceMs: 10, maxRestMs: 20 });
    requestOpen = true;
    const a = connect(traffic, "a", 4);
    a.lane.push("x:9");
    expect([clock.time, a.taken()]).toEqual([12, 3]);
    clock.advance(11);
    expect(a.taken()).toBe(3);
    clock.advance(1);
    expect(a.taken()).toBe(6);

    const slow = connect(traffic, "slow", 7_000);
    clock.advance(1_000);
    slow.lane.push("y:2");
    const wrote = clock.time;
    expect(slow.taken()).toBe(1);
    clock.advance(20);
    expect([slow.taken(), clock.time - wrote]).toEqual([2, 7_020]);
  });

  it("goes on at once when no request is open, however much one machine sends", () => {
    const traffic = make();
    const a = connect(traffic, "a", 1);
    a.lane.push("x:20000");
    clock.advance(19_980);
    expect([a.taken(), clock.time]).toEqual([20_000, 20_000]);
  });

  it("gives the next turn to another machine, however much the first one sent", () => {
    const traffic = make({ sliceMs: 10 });
    const a = connect(traffic, "a", 5);
    const b = connect(traffic, "b", 5);
    a.lane.push("x:1000");
    b.lane.push("y:1");
    expect([a.taken(), b.taken()]).toEqual([2, 0]);
    clock.advance(0);
    expect(b.taken()).toBe(1);
    expect(a.log.length).toBeLessThan(1_010);
  });

  it("stops reading the socket while frames wait and reads on when they are taken", () => {
    const traffic = make({ sliceMs: 10 });
    const a = connect(traffic, "a", 5);
    a.lane.push("x:1");
    expect(a.log).toEqual(["x0"]);
    clock.advance(10);
    a.lane.push("y:3");
    expect(a.log).toEqual(["x0", "y0", "y1", "pause"]);
    clock.advance(100);
    expect(a.log).toEqual(["x0", "y0", "y1", "pause", "y2", "resume"]);
  });
});

describe("a machine that sends more than the server takes", () => {
  it("is slowed when it takes turns from others, and that is over once it paused", () => {
    const traffic = make();
    const [a, b] = [connect(traffic, "a", 5), connect(traffic, "b", 5)];
    flood(traffic, [a, b], 1);
    expect(shown.size).toBe(0);
    flood(traffic, [a, b], 10);
    expect(shown.get("a")).toMatchObject({ state: "slowed" });
    expect(shown.get("a")?.ended_at).toBeUndefined();
    expect(a.lane.behind).toBe(true);
    clock.advance(60_000);
    traffic.check();
    clock.advance(10_000);
    traffic.check();
    expect(shown.get("a")).toMatchObject({ state: "slowed", ended_at: expect.any(String) });
    expect(a.lane.behind).toBe(false);
  });

  it("is never marked while nobody else needs the server, with requests open or not", () => {
    const traffic = make();
    const a = connect(traffic, "a", 5);
    flood(traffic, [a], 60, () => (requestOpen = !requestOpen));
    expect(a.taken()).toBeGreaterThan(5_000);
    expect(shown.size).toBe(0);
    expect(a.lane.behind).toBe(true);
  });

  it("does not make a calm machine look slowed, which only waits for its turn", () => {
    const traffic = make();
    const noisy = ["a", "b", "c", "d"].map((id) => connect(traffic, id, 40));
    const calm = connect(traffic, "calm", 40);
    flood(traffic, noisy, 60, () => calm.lane.push("c:1"));
    expect(calm.taken()).toBeGreaterThan(50);
    expect([...shown.keys()].sort()).toEqual(["a", "b", "c", "d"]);
    expect(calm.lane.behind).toBe(false);
  });

  it("is not one that sends many events all the time but leaves the server idle in between", () => {
    const traffic = make({ maxEvents: 20_000 });
    const a = connect(traffic, "a", 1);
    for (let second = 0; second < 3_000; second++) {
      for (let i = 0; i < 4; i++) {
        a.lane.push("x:12");
        clock.advance(250);
      }
      traffic.check();
      expect(a.lane.behind).toBe(false);
    }
    expect(a.taken()).toBeGreaterThan(TRAFFIC_LIMITS.disconnectEvents);
    expect(shown.size).toBe(0);
    expect(a.lane.open).toBe(true);
  });

  it("starts to count again after a calm window: long spools with a pause between them add up to nothing", () => {
    const traffic = make({ maxEvents: 15_000 });
    const a = connect(traffic, "a", 2);
    for (let i = 0; i < 5; i++) {
      flood(traffic, [a], 20);
      clock.advance(60_000);
      traffic.check();
      clock.advance(10_000);
      traffic.check();
    }
    expect(a.taken()).toBeGreaterThan(30_000);
    expect(a.lane.open).toBe(true);
    flood(traffic, [a], 60);
    expect(a.lane.open).toBe(false);
  });

  it("is behind before the first window ends, so its late answer to a command does not count against it", () => {
    const traffic = make();
    const a = connect(traffic, "a", 5);
    expect(a.lane.behind).toBe(false);
    flood(traffic, [a], 3);
    expect(a.lane.behind).toBe(true);
  });

  it("is found by the number or the size of its events too, when none is left after its turns", () => {
    for (const frame of ["x:20", `x:1${" ".repeat(400_000)}`]) {
      const traffic = make({ maxEvents: 3_000, maxBytes: 80_000_000 });
      const a = connect(traffic, "a");
      for (let i = 0; i < 1_000 && a.lane.open; i++) {
        a.lane.push(frame);
        clock.advance(25);
        if (i % 40 === 39) traffic.check();
      }
      expect(a.lane.open).toBe(false);
    }
  });

  it("counts from the moment it was slowed, not what it sent while it was alone", () => {
    const traffic = make({ disconnectEvents: 8_000 });
    const a = connect(traffic, "a", 2);
    flood(traffic, [a], 30);
    expect(a.taken()).toBeGreaterThan(8_000);
    const b = connect(traffic, "b", 2);
    flood(traffic, [a, b], 25);
    expect(shown.get("a")).toMatchObject({ state: "slowed" });
    expect(a.lane.open).toBe(true);
    flood(traffic, [a, b], 60);
    expect(a.lane.open).toBe(false);
  });

  it.each([
    ["events while others wait", { disconnectEvents: 2_000 }, true],
    ["bytes while others wait", { disconnectBytes: 30 }, true],
    ["events in all", { maxEvents: 2_000 }, false],
    ["bytes in all", { maxBytes: 30 }, false],
  ])("is disconnected past the limit of %s, for longer each time, and starts again after a while", (_name, limit, contended) => {
    const traffic = make({ ...limit, holdMs: 60_000, maxHoldMs: 200_000, forgetMs: 1_000_000 });
    const holds: number[] = [];
    const round = (a = connect(traffic, "a", 1)): void => {
      flood(traffic, contended ? [a, connect(traffic, "b", 1)] : [a], 40);
      expect(a.log.slice(-3).filter((line) => line !== "resume")).toEqual(["dropped", `close ${FLOOD_CLOSE}`]);
      expect(shown.get("a")).toMatchObject({ state: "disconnected", until: expect.any(String) });
      const start = clock.time;
      while (traffic.heldMs("a") > 0) {
        clock.advance(1_000);
        traffic.check();
      }
      holds.push(Math.round((clock.time - start) / 10_000));
      expect(shown.get("a")?.ended_at).toBeDefined();
    };
    for (let i = 0; i < 4; i++) round();
    // Connected and calm for longer than `forgetMs`.
    const calm = connect(traffic, "a", 1);
    clock.advance(1_100_000);
    traffic.check();
    clock.advance(10_000);
    traffic.check();
    round(calm);
    expect(holds.map((hold, i) => hold > (holds[i - 1] ?? 0))).toEqual([true, true, true, false, false]);
    expect(holds[4]).toBe(holds[0]);
  });
});

describe("the end of a connection", () => {
  it("comes after the frames that arrived before it", () => {
    const traffic = make({ sliceMs: 10 });
    const a = connect(traffic, "a", 5);
    a.lane.push("x:4");
    a.lane.finish(() => a.log.push("closed"));
    expect(a.log.at(-1)).toBe("pause");
    clock.advance(100);
    expect(a.log).toEqual(["x0", "x1", "pause", "x2", "x3", "closed"]);
  });

  it("comes at once when the machine connects again: the old connection takes no more", () => {
    const traffic = make({ sliceMs: 10 });
    const a = connect(traffic, "a", 5);
    a.lane.push("x:4");
    a.lane.finish(() => a.log.push("closed"));
    const again = connect(traffic, "a", 5);
    a.lane.push("z:1");
    again.lane.push("x:4");
    clock.advance(100);
    expect(a.log).toEqual(["x0", "x1", "pause", "dropped", "resume", "closed"]);
    expect(again.taken()).toBe(4);
  });
});
