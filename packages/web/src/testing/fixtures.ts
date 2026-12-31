import { PROTOCOL_VERSION, type Event, type Machine, type Run, type StoredEvent } from "@brt/protocol";
import type { CreateSocket, SocketHandlers } from "../feed/store.ts";

export const run = (over: Partial<Run> = {}): Run => ({
  id: "r1",
  kind: "prompt",
  repo: "solar",
  prompt: "list the test files\nand count them",
  machine_id: "m1",
  session_id: "s1",
  state: "running",
  labels: [],
  priority: 0,
  created_at: "2026-12-13T10:00:00.000Z",
  updated_at: "2026-12-13T10:00:05.000Z",
  ...over,
});

export const machine = (over: Partial<Machine> = {}): Machine => ({
  id: "m1",
  hostname: "atlas",
  labels: [],
  repos: ["solar"],
  capacity: 2,
  online: true,
  enabled: true,
  draining: false,
  last_seen: "2026-12-13T10:00:00.000Z",
  runner_version: "0.0.0",
  capabilities: ["ticket"],
  active_runs: [],
  ...over,
});

export const stored = (
  cursor: number,
  event: Event,
  over: { agent_id?: string | null; run_id?: string; session_id?: string | null; origin?: "runner" | "orchestrator" } = {},
): StoredEvent => ({
  cursor,
  envelope: {
    v: PROTOCOL_VERSION,
    origin: over.origin ?? "runner",
    machine_id: "m1",
    run_id: over.run_id ?? "r1",
    session_id: over.session_id === undefined ? "s1" : over.session_id,
    agent_id: over.agent_id ?? null,
    seq: cursor,
    ts: "2026-12-13T10:00:01.000Z",
    event,
  },
});

export interface FakeSocket {
  url: string;
  handlers: SocketHandlers;
  sent: unknown[];
  closed: boolean;
  open: () => void;
  receive: (frame: unknown) => void;
  receiveRaw: (raw: string) => void;
  drop: () => void;
}

export function fakeNetwork() {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const createSocket: CreateSocket = (url, handlers) => {
    const socket: FakeSocket = {
      url,
      handlers,
      sent: [],
      closed: false,
      open: () => handlers.onOpen(),
      receive: (frame) => handlers.onMessage(JSON.stringify(frame)),
      receiveRaw: (raw) => handlers.onMessage(raw),
      drop: () => handlers.onClose(),
    };
    sockets.push(socket);
    return {
      send: (data) => socket.sent.push(JSON.parse(data)),
      close: () => {
        socket.closed = true;
      },
    };
  };
  const setTimer = (fn: () => void, ms: number) => {
    timers.push({ fn, ms });
    return timers.length;
  };
  const runTimers = () => {
    for (const t of timers.splice(0)) t.fn();
  };
  const scheduleNotify = (flush: () => void) => flush();
  return { sockets, timers, createSocket, setTimer, clearTimer: () => undefined, runTimers, scheduleNotify };
}
