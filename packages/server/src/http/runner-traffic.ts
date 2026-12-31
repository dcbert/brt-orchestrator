import type { MachineTraffic } from "@brt/protocol";
import { serverLog } from "../log.ts";

export type TrafficLimits = {
  // The server works at most this long on frames of one machine in one go. One event is never split.
  sliceMs: number;
  // After a slice the server leaves the frames for as long as the slice took, at most this, while a request is open.
  maxRestMs: number;
  windowMs: number;
  // A window is busy when frames of the machine were left after its turns for `busyShare` of it, or when it sent more
  // than one of these on average.
  busyShare: number;
  busyEventsPerSecond: number;
  busyBytesPerSecond: number;
  // A busy machine is slowed when it waited for the turns of other machines for this share of the window.
  slowedShare: number;
  // A slowed machine is disconnected once the server took more than this from it since it was slowed.
  disconnectEvents: number;
  disconnectBytes: number;
  // Taken in busy windows without a calm one between them: disconnected also when nobody else needs the server.
  maxEvents: number;
  maxBytes: number;
  // How long it is kept away: doubled each time, back to the start after `forgetMs` without a disconnect.
  holdMs: number;
  maxHoldMs: number;
  forgetMs: number;
};

const MB = 1024 * 1024;

export const TRAFFIC_LIMITS: TrafficLimits = {
  sliceMs: 10,
  maxRestMs: 20,
  windowMs: 10_000,
  busyShare: 0.9,
  busyEventsPerSecond: 500,
  busyBytesPerSecond: 4 * MB,
  slowedShare: 0.25,
  disconnectEvents: 100_000,
  disconnectBytes: 512 * MB,
  maxEvents: 500_000,
  maxBytes: 2048 * MB,
  holdMs: 60_000,
  maxHoldMs: 10 * 60_000,
  forgetMs: 60 * 60_000,
};

// Outside 4000 to 4099, which a runner reads as "my token is refused": it reconnects as after a lost connection.
export const FLOOD_CLOSE = 4100;

export type TrafficClock = {
  now(): number;
  // Returns the function that cancels it.
  defer(ms: number, run: () => void): () => void;
};

const systemClock: TrafficClock = {
  now: () => performance.now(),
  defer: (ms, run) => {
    if (ms <= 0) {
      const immediate = setImmediate(run);
      return () => clearImmediate(immediate);
    }
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export type LanePort = {
  // The work of one frame in small steps; each step yields how many events it took.
  work(raw: string): Generator<number, void>;
  pause(): void;
  resume(): void;
  // The lane takes no more frames: what it holds back goes out now, and the rest of its frames is dropped. The events
  // among them have no ack, so they are still in the runner's spool.
  dropped(): void;
  close(code: number, reason: string): void;
};

type Totals = { events: number; bytes: number };

type Window = Totals & { start: number; leftMs: number; waitedMs: number };

type MachineState = {
  id: string;
  lane: RunnerLane | null;
  window: Window;
  // Since when frames wait for a turn; `left`: they were left over after a turn of this machine.
  waitingSince: number | null;
  left: boolean;
  busy: boolean;
  slowed: boolean;
  // Taken in busy windows in a row, and what of it before the machine was slowed.
  taken: Totals;
  beforeSlowed: Totals;
  strikes: number;
  heldUntil: number | null;
  lastHoldEnd: number;
  shown: MachineTraffic | undefined;
};

export class RunnerLane {
  readonly port: LanePort;
  readonly machine: MachineState;
  readonly #traffic: RunnerTraffic;
  readonly queue: string[] = [];
  current: Generator<number, void> | null = null;
  paused = false;
  open = true;
  onEmpty: (() => void) | null = null;

  constructor(traffic: RunnerTraffic, machine: MachineState, port: LanePort) {
    this.#traffic = traffic;
    this.machine = machine;
    this.port = port;
  }

  get hasWork(): boolean {
    return this.current !== null || this.queue.length > 0;
  }

  push(raw: string): void {
    this.#traffic.push(this, raw);
  }

  // The socket closed. Frames that arrived before it still count, so `done` comes after them.
  finish(done: () => void): void {
    if (this.open && this.hasWork) this.onEmpty = done;
    else {
      this.#traffic.leave(this);
      done();
    }
  }

  // The server closes the connection: nothing more is taken from it.
  stop(): void {
    this.#traffic.drop(this);
  }

  // The server is behind this machine: an answer of its runner may wait among the unread frames.
  get behind(): boolean {
    return this.#traffic.behind(this.machine);
  }
}

// Takes the frames of all runner connections in turns, so one machine that sends a lot delays neither the others nor a
// request; alone, it is taken as fast as the server can. What the server does not take yet stays on the runner's side: the socket is paused.
export class RunnerTraffic {
  readonly #limits: TrafficLimits;
  readonly #clock: TrafficClock;
  readonly #requestOpen: () => boolean;
  readonly #show: (machineId: string, traffic: MachineTraffic) => void;
  readonly #machines = new Map<string, MachineState>();
  // In the order of their next turn.
  #lanes: RunnerLane[] = [];
  #turning = false;
  #resting = false;
  #cancel: (() => void) | null = null;
  #closed = false;

  // `requestOpen`: somebody waits for an answer of the server.
  constructor(show: (machineId: string, traffic: MachineTraffic) => void, limits: Partial<TrafficLimits> = {}, clock: TrafficClock = systemClock, requestOpen: () => boolean = () => false) {
    this.#show = show;
    this.#limits = { ...TRAFFIC_LIMITS, ...limits };
    this.#clock = clock;
    this.#requestOpen = requestOpen;
  }

  // Milliseconds until the machine may connect again; 0: now.
  heldMs(machineId: string): number {
    const until = this.#machines.get(machineId)?.heldUntil ?? null;
    return until === null ? 0 : Math.max(0, until - this.#clock.now());
  }

  connect(machineId: string, port: LanePort): RunnerLane {
    const machine = this.#machine(machineId);
    if (machine.lane !== null) this.drop(machine.lane);
    const lane = new RunnerLane(this, machine, port);
    machine.lane = lane;
    this.#lanes.push(lane);
    return lane;
  }

  push(lane: RunnerLane, raw: string): void {
    if (!lane.open || this.#closed) return;
    lane.queue.push(raw);
    lane.machine.waitingSince ??= this.#clock.now();
    if (!this.#resting) this.#turn();
    if (lane.open && lane.hasWork && !lane.paused) {
      lane.paused = true;
      lane.port.pause();
    }
  }

  behind(machine: MachineState): boolean {
    const now = this.#clock.now();
    return machine.busy || (now - machine.window.start >= 1_000 && this.#isBusy(machine, now));
  }

  leave(lane: RunnerLane): void {
    lane.open = false;
    lane.current = null;
    lane.queue.length = 0;
    lane.onEmpty = null;
    this.#lanes = this.#lanes.filter((other) => other !== lane);
    if (lane.machine.lane !== lane) return;
    lane.machine.lane = null;
    this.#countLeft(lane.machine);
    lane.machine.waitingSince = null;
  }

  // Called about once a second.
  check(): void {
    const now = this.#clock.now();
    for (const machine of [...this.#machines.values()]) {
      if (machine.heldUntil !== null && now >= machine.heldUntil) {
        machine.lastHoldEnd = machine.heldUntil;
        machine.heldUntil = null;
        this.#ended(machine);
      }
      if (now - machine.window.start >= this.#limits.windowMs) this.#endWindow(machine, now);
      const { events, bytes } = machine.taken;
      const { disconnectEvents, disconnectBytes, maxEvents, maxBytes } = this.#limits;
      const whileSlowed = machine.slowed && (events - machine.beforeSlowed.events > disconnectEvents || bytes - machine.beforeSlowed.bytes > disconnectBytes);
      if (whileSlowed || (machine.busy && (events > maxEvents || bytes > maxBytes))) this.#disconnect(machine, now);
      const forgotten = machine.strikes === 0 || now - machine.lastHoldEnd > this.#limits.forgetMs;
      if (machine.lane === null && machine.heldUntil === null && !machine.busy && forgotten) this.#machines.delete(machine.id);
    }
  }

  close(): void {
    this.#closed = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  #machine(id: string): MachineState {
    let machine = this.#machines.get(id);
    if (machine === undefined) {
      const now = this.#clock.now();
      machine = {
        id,
        lane: null,
        window: { start: now, leftMs: 0, waitedMs: 0, events: 0, bytes: 0 },
        waitingSince: null,
        left: false,
        busy: false,
        slowed: false,
        taken: { events: 0, bytes: 0 },
        beforeSlowed: { events: 0, bytes: 0 },
        strikes: 0,
        heldUntil: null,
        lastHoldEnd: now,
        shown: undefined,
      };
      this.#machines.set(id, machine);
    }
    return machine;
  }

  // The time a machine waits for its first turn is the work of others, so it does not make the machine busy.
  #isBusy(machine: MachineState, now: number): boolean {
    const { start, leftMs, events, bytes } = machine.window;
    const ms = Math.max(1, now - start);
    const left = leftMs + (machine.left && machine.waitingSince !== null ? now - machine.waitingSince : 0);
    return left / ms >= this.#limits.busyShare || events > (this.#limits.busyEventsPerSecond * ms) / 1000 || bytes > (this.#limits.busyBytesPerSecond * ms) / 1000;
  }

  #countLeft(machine: MachineState): void {
    if (machine.waitingSince === null) return;
    const now = this.#clock.now();
    if (machine.left) machine.window.leftMs += now - machine.waitingSince;
    machine.waitingSince = now;
  }

  #charge(machine: MachineState, events: number, bytes: number): void {
    machine.window.events += events;
    machine.window.bytes += bytes;
    machine.taken.events += events;
    machine.taken.bytes += bytes;
  }

  #turn(): void {
    if (this.#turning || this.#closed) return;
    this.#cancel?.();
    this.#cancel = null;
    this.#resting = false;
    const lane = this.#lanes.find((other) => other.hasWork);
    if (lane === undefined) return;
    this.#lanes = [...this.#lanes.filter((other) => other !== lane), lane];
    this.#countLeft(lane.machine);
    const start = this.#clock.now();
    this.#turning = true;
    try {
      while (lane.open && lane.hasWork && this.#clock.now() - start < this.#limits.sliceMs) this.#step(lane);
    } finally {
      this.#turning = false;
      const took = this.#clock.now() - start;
      for (const other of this.#lanes) if (other !== lane && other.hasWork) other.machine.window.waitedMs += took;
      if (lane.open) {
        // Its own turn counts as time with frames left when some are left after it.
        lane.machine.left = lane.hasWork;
        this.#countLeft(lane.machine);
        if (!lane.hasWork) lane.machine.waitingSince = null;
      }
      if (!this.#closed) {
        this.#resting = true;
        const rest = this.#requestOpen() ? Math.min(this.#limits.maxRestMs, Math.ceil(took)) : 0;
        this.#cancel = this.#clock.defer(rest, () => this.#turn());
      }
    }
    if (lane.open && !lane.hasWork) this.#emptied(lane);
  }

  #step(lane: RunnerLane): void {
    if (lane.current === null) {
      const raw = lane.queue.shift() as string;
      this.#charge(lane.machine, 0, raw.length);
      lane.current = lane.port.work(raw);
    }
    const step = lane.current.next();
    if (step.done === true) lane.current = null;
    else this.#charge(lane.machine, step.value, 0);
  }

  #emptied(lane: RunnerLane): void {
    const done = lane.onEmpty;
    if (done !== null) {
      this.leave(lane);
      done();
      return;
    }
    if (!lane.paused) return;
    lane.paused = false;
    lane.port.resume();
  }

  drop(lane: RunnerLane): void {
    if (!lane.open) return;
    const done = lane.onEmpty;
    const paused = lane.paused;
    this.leave(lane);
    lane.port.dropped();
    // A paused socket would not read the answer to its close.
    if (paused) lane.port.resume();
    done?.();
  }

  #endWindow(machine: MachineState, now: number): void {
    const busy = this.#isBusy(machine, now);
    this.#countLeft(machine);
    const { start, waitedMs, events, bytes } = machine.window;
    const ms = Math.max(1, now - start);
    machine.window = { start: now, leftMs: 0, waitedMs: 0, events: 0, bytes: 0 };
    machine.busy = busy;
    if (!busy) machine.taken = { events: 0, bytes: 0 };
    const slowed = busy && waitedMs / ms >= this.#limits.slowedShare;
    if (slowed === machine.slowed) return;
    machine.slowed = slowed;
    if (!slowed) {
      serverLog("info", `machine ${machine.id} is no longer slowed`);
      this.#ended(machine);
      return;
    }
    machine.beforeSlowed = { ...machine.taken };
    const reason = `It sends more events than the server can take while others need the server too (${amount(events, bytes)} taken in the last ${Math.round(ms / 1000)} s). The rest waits on the machine and is not lost.`;
    serverLog("warn", `machine ${machine.id} is slowed: ${reason}`);
    this.#publish(machine, { state: "slowed", since: new Date().toISOString(), reason });
  }

  #disconnect(machine: MachineState, now: number): void {
    if (now - machine.lastHoldEnd > this.#limits.forgetMs) machine.strikes = 0;
    const hold = Math.min(this.#limits.holdMs * 2 ** machine.strikes, this.#limits.maxHoldMs);
    machine.strikes += 1;
    machine.heldUntil = now + hold;
    machine.slowed = false;
    machine.busy = false;
    const reason = `It sent ${amount(machine.taken.events, machine.taken.bytes)} without a pause. It may connect again after ${Math.round(hold / 1000)} s and then goes on where it stopped.`;
    machine.taken = { events: 0, bytes: 0 };
    serverLog("warn", `machine ${machine.id} is disconnected: ${reason}`);
    this.#publish(machine, { state: "disconnected", since: new Date().toISOString(), until: new Date(Date.now() + hold).toISOString(), reason });
    const lane = machine.lane;
    if (lane === null) return;
    this.drop(lane);
    lane.port.close(FLOOD_CLOSE, heldReason(hold));
  }

  #ended(machine: MachineState): void {
    if (machine.shown !== undefined) this.#publish(machine, { ...machine.shown, ended_at: new Date().toISOString() });
  }

  #publish(machine: MachineState, traffic: MachineTraffic): void {
    machine.shown = traffic;
    this.#show(machine.id, traffic);
  }
}

export const heldReason = (ms: number): string => `too many events without a pause; this machine may connect again in ${Math.ceil(ms / 1000)} s`;

const amount = (events: number, bytes: number): string => `${events} events, ${(bytes / MB).toFixed(1)} MB`;
