import WebSocket from "ws";
import {
  FEED_PATH,
  FeedServerFrame,
  HUB_PATH,
  PROTOCOL_VERSION,
  decodeServerFrame,
  type Event,
  type EventEnvelope,
  type RunnerFrame,
  type ServerFrame,
} from "@brt/protocol";

export class FrameQueue<T> {
  readonly seen: T[] = [];
  #next = 0;
  #waiter: (() => void) | null = null;

  push(frame: T): void {
    this.seen.push(frame);
    this.#waiter?.();
  }

  // Returns the next unread frame that matches, skipping the ones before it.
  async take<U extends T = T>(match: (frame: T) => boolean = () => true, timeoutMs = 2000): Promise<U> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (this.#next < this.seen.length) {
        const frame = this.seen[this.#next++] as T;
        if (match(frame)) return frame as U;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no matching frame within ${timeoutMs} ms; seen ${JSON.stringify(this.seen)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.#waiter = null;
    }
  }
}

const wsUrl = (httpUrl: string, path: string): string => httpUrl.replace(/^http/, "ws") + path;

export type FakeRunner = {
  ws: WebSocket;
  frames: FrameQueue<ServerFrame>;
  send(frame: RunnerFrame | Record<string, unknown>): void;
  command(type?: string): Promise<Extract<ServerFrame, { type: "command" }>>;
  closed: Promise<{ code: number; reason: string }>;
};

export function openRunnerSocket(url: string, token: string | null): WebSocket {
  const headers: Record<string, string> = token === null ? {} : { authorization: `Bearer ${token}` };
  return new WebSocket(wsUrl(url, HUB_PATH), { headers });
}

export async function connectRunner(
  url: string,
  token: string,
  hello: Partial<Extract<RunnerFrame, { type: "hello" }>> = {},
): Promise<FakeRunner> {
  const ws = openRunnerSocket(url, token);
  const frames = new FrameQueue<ServerFrame>();
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  ws.on("message", (data) => {
    const decoded = decodeServerFrame(data.toString());
    if (!decoded.ok) throw new Error(decoded.error);
    frames.push(decoded.frame);
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const runner: FakeRunner = {
    ws,
    frames,
    closed,
    send: (frame) => ws.send(JSON.stringify(frame)),
    command: (type) =>
      frames.take((frame) => frame.type === "command" && (type === undefined || frame.command.type === type)),
  };
  runner.send({
    type: "hello",
    protocol: PROTOCOL_VERSION,
    machine_id: "m1",
    hostname: "worker-1",
    runner_version: "0.0.0",
    labels: [],
    repos: ["solar"],
    capacity: 2,
    capabilities: ["ticket"],
    ...hello,
  });
  await frames.take((frame) => frame.type === "welcome");
  return runner;
}

export type FakeFeed = { ws: WebSocket; frames: FrameQueue<FeedServerFrame>; send(frame: unknown): void };

export async function connectFeed(url: string, cookie?: string, headers: Record<string, string> = {}): Promise<FakeFeed> {
  const ws = new WebSocket(wsUrl(url, FEED_PATH), { headers: { ...headers, ...(cookie === undefined ? {} : { cookie }) } });
  const frames = new FrameQueue<FeedServerFrame>();
  ws.on("message", (data) => frames.push(FeedServerFrame.parse(JSON.parse(data.toString()))));
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  await frames.take((frame) => frame.type === "ready");
  return { ws, frames, send: (frame) => ws.send(JSON.stringify(frame)) };
}

export function runnerEvent(runId: string, seq: number, event: Event, over: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    v: PROTOCOL_VERSION,
    origin: "runner",
    machine_id: "m1",
    run_id: runId,
    session_id: runId.startsWith("term-") ? runId.slice("term-".length) : "s1",
    agent_id: null,
    seq,
    ts: new Date().toISOString(),
    event,
    ...over,
  };
}

// cookie: the login, as returned by login().
export async function api<T = unknown>(
  url: string,
  method: string,
  path: string,
  body?: unknown,
  cookie?: string,
): Promise<{ status: number; body: T }> {
  // A test that blocks for some seconds would use an idle connection again that the server closed.
  const headers: Record<string, string> = { connection: "close", ...(cookie === undefined ? {} : { cookie }) };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(url + path, init);
  const text = await res.text();
  return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
}

// Logs in with the UI token and returns the cookie to send ("brt_session=...").
export async function login(url: string, token: string): Promise<string> {
  const res = await fetch(`${url}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (res.status !== 204) throw new Error(`login failed with ${res.status}`);
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (cookie === undefined) throw new Error("login sent no cookie");
  return cookie;
}
