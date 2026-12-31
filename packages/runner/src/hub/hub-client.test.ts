import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { HUB_PATH, PROTOCOL_VERSION } from "@brt/protocol";
import { HubClient, closeClass } from "./hub-client.ts";

describe("close classes", () => {
  it.each([
    [{ status: 401 }, "auth"],
    [{ status: 403 }, "auth"],
    [{ status: 502 }, "retry"],
    [{ code: 4001, reason: "protocol mismatch" }, "auth"],
    [{ code: 4004, reason: "this token belongs to machine a, not b" }, "auth"],
    [{ code: 4004, reason: "machine b has its own token; the shared token is not accepted for it" }, "auth"],
    [{ code: 4005, reason: "machine b is disabled" }, "auth"],
    [{ code: 4006, reason: "the token of machine b was replaced" }, "auth"],
    [{ code: 1008, reason: "bad frame: unknown event type x; upgrade the orchestrator" }, "retry"],
    [{ code: 4010, reason: "machine is disabled" }, "auth"],
    [{ code: 4099, reason: "" }, "auth"],
    [{ code: 4000, reason: "replaced by a newer connection" }, "retry"],
    [{ code: 4050, reason: "replaced by a newer connection" }, "retry"],
    [{ code: 4003, reason: "no heartbeat" }, "retry"],
    [{ code: 4100, reason: "too many events without a pause; this machine may connect again in 60 s" }, "retry"],
    [{ code: 1006, reason: "" }, "retry"],
    [{ code: 1001, reason: "server shutting down" }, "retry"],
  ])("%j is %s", (close, expected) => {
    expect(closeClass(close)).toBe(expected);
  });
});

describe("hub client refused by the hub", () => {
  let server: WebSocketServer | null = null;
  let client: HubClient | null = null;
  afterEach(async () => {
    await client?.stop();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  const connect = (logs: string[]) => {
    client = new HubClient({
      server_url: `ws://127.0.0.1:${(server?.address() as AddressInfo).port}`,
      token: "t",
      hello: () => ({ type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", labels: [], repos: [], capacity: 1, capabilities: [] }),
      heartbeat: () => ({ type: "heartbeat", ts: new Date().toISOString(), active_runs: [] }),
      onReady: () => {},
      onFrame: () => {},
      log: (level, message) => logs.push(`${level}: ${message}`),
      backoffMinMs: 5,
      backoffMaxMs: 10,
      authBackoffMinMs: 20,
      authBackoffMaxMs: 80,
    });
    client.start();
  };

  const waitFor = async (check: () => boolean) => {
    const until = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > until) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  it("backs off and logs a 401 on upgrade once", async () => {
    const attempts: number[] = [];
    server = new WebSocketServer({
      port: 0,
      path: HUB_PATH,
      verifyClient: (_info: unknown, done: (ok: boolean, code?: number) => void) => {
        attempts.push(Date.now());
        done(false, 401);
      },
    });
    const logs: string[] = [];
    connect(logs);
    await waitFor(() => attempts.length >= 5);
    const gaps = attempts.slice(1).map((t, i) => t - (attempts[i] ?? 0));
    expect(gaps[0]).toBeGreaterThanOrEqual(18);
    expect(gaps[2]).toBeGreaterThanOrEqual(70);
    expect(logs.filter((l) => l.startsWith("error:"))).toEqual([
      "error: the hub answered HTTP 401 to the connection. Check BRT_RUNNER_TOKEN and BRT_MACHINE_ID. Retrying with a backoff of up to 0 s",
    ]);
    expect(logs.some((l) => l.startsWith("warn:") || l.includes("reconnecting"))).toBe(false);
  });

  it("treats an auth close code the same way, and a replaced connection as a normal reconnect", async () => {
    const attempts: number[] = [];
    let code = 4002;
    server = new WebSocketServer({ port: 0, path: HUB_PATH });
    server.on("connection", (socket) => {
      attempts.push(Date.now());
      socket.close(code, code === 4000 ? "replaced by a newer connection" : "token belongs to another machine");
    });
    const logs: string[] = [];
    connect(logs);
    await waitFor(() => attempts.length >= 3);
    expect(logs.filter((l) => l.startsWith("error:"))).toEqual([
      "error: the hub closed the connection: 4002 token belongs to another machine. Check BRT_RUNNER_TOKEN and BRT_MACHINE_ID. Retrying with a backoff of up to 0 s",
    ]);
    code = 4000;
    const before = attempts.length;
    await waitFor(() => attempts.length >= before + 3);
    expect(logs.some((l) => l.includes("4000 replaced by a newer connection"))).toBe(true);
    expect(logs.some((l) => l.startsWith("info: reconnecting in"))).toBe(true);
  });
});
