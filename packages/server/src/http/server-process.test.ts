import { request, type OutgoingHttpHeaders } from "node:http";
import { connect } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { FEED_PATH, HUB_PATH } from "@brt/protocol";
import { hashToken } from "../access/machines.ts";
import { RUNNER_TOKEN, openDb, startProcess, tokenOf, uiToken, undo, undoAll, type ServerProcess } from "../testing/process-test-support.ts";
import { FEED_LOGIN_ENDED, createServer, type RunningServer } from "./server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, connectRunner, login, openRunnerSocket } from "../testing/test-support.ts";

const UI_TOKEN = "ui-token-for-tests";
const EXPIRED = "x".repeat(43);

afterEach(async () => {
  await undoAll();
  vi.restoreAllMocks();
});

// Sends the bytes as they are and gives back what the server wrote; `reset`: the client is gone at once.
function raw(port: number, text: string, reset = false): Promise<string> {
  return new Promise((resolve) => {
    let answer = "";
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(text, () => reset && setTimeout(() => socket.resetAndDestroy(), 5));
    });
    socket.on("data", (data) => (answer += data.toString()));
    socket.on("error", () => {});
    socket.on("close", () => resolve(answer));
  });
}

const UPGRADE = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
const get = (target: string, headers = ""): string => `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${headers}\r\n`;
const upgrade = (target: string, headers = ""): string => `GET ${target} HTTP/1.1\r\nHost: localhost\r\n${UPGRADE}${headers}\r\n`;
const statusOf = (answer: string): number => Number(/^HTTP\/1\.1 (\d+)/.exec(answer)?.[1]);

async function expectAlive(server: ServerProcess): Promise<void> {
  // A fault of a socket comes after the answer.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(server.child.exitCode, server.output()).toBeNull();
  expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
}

describe("a server process stays up", () => {
  it("after a request or an upgrade with an odd target", async () => {
    const server = await startProcess();
    const long = `/${"a".repeat(12_000)}`;
    for (const [target, request, upgraded] of [
      ["//", 400, 400],
      ["http://", 400, 400],
      ["http://[", 400, 400],
      ["//[/api/runs", 400, 400],
      ["//other.example/api/runs", 401, 404],
      ["/api/%zz", 401, 404],
      ["/api/health/%zz", 401, 404],
      [`/api${long}`, 401, 404],
      ["/%00", undefined, 404],
      [long, undefined, 404],
      [`/${"a".repeat(20_000)}`, 431, 431],
    ] as const) {
      const answer = await raw(server.port, get(target));
      if (request === undefined) expect([200, 404], target).toContain(statusOf(answer));
      else expect(statusOf(answer), target).toBe(request);
      expect(answer, target).not.toMatch(/ERR_|Invalid URL|node:|\.ts/);
      expect(statusOf(await raw(server.port, upgrade(target))), target).toBe(upgraded);
      await expectAlive(server);
    }
    const cookie = await login(server.url, tokenOf(server.output()));
    const answer = await raw(server.port, get("/api/runs/%zz", `Cookie: ${cookie}\r\n`));
    expect(statusOf(answer)).toBe(400);
    expect(answer).toContain("invalid percent code");
  });

  it("after odd Host, Origin and Cookie headers", async () => {
    const server = await startProcess();
    for (const [headers, status] of [
      ["Host: \r\n", 403],
      ["Host: [::\r\n", 403],
      ["Host: //\r\n", 403],
      ["Host: localhost\r\nOrigin: null\r\n", 403],
      ["Host: localhost\r\nOrigin: http://[\r\n", 403],
      ["Host: localhost\r\nCookie: brt_session=%zz; =; ;;\r\n", 401],
      [`Host: localhost\r\nCookie: brt_session=${"a".repeat(8_000)}\r\n`, 401],
    ] as const) {
      expect(statusOf(await raw(server.port, `GET /api/runs HTTP/1.1\r\nConnection: close\r\n${headers}\r\n`)), headers).toBe(status);
      expect(statusOf(await raw(server.port, `GET ${FEED_PATH} HTTP/1.1\r\n${UPGRADE}${headers}\r\n`)), headers).toBe(status);
      await expectAlive(server);
    }
  });

  it("after a client that is gone before its answer", async () => {
    const server = await startProcess();
    const cookie = await login(server.url, tokenOf(server.output()));
    const half = `POST /api/runs HTTP/1.1\r\nHost: localhost\r\nCookie: ${cookie}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"kind"`;
    for (let i = 0; i < 10; i += 1) {
      await raw(server.port, half, true);
      for (const target of ["//", "/nothing", HUB_PATH, FEED_PATH]) await raw(server.port, upgrade(target), true);
      await raw(server.port, upgrade(FEED_PATH, `Cookie: ${cookie}\r\n`), true);
      await raw(server.port, upgrade(HUB_PATH, `Authorization: Bearer ${RUNNER_TOKEN}\r\n`), true);
    }
    await expectAlive(server);
    expect(server.output()).not.toMatch(/ERROR/i);
  });

  it("after an expired login while the database is locked, and answers it with 401", async () => {
    const server = await startProcess();
    const db = openDb(server);
    db.prepare("INSERT INTO logins (hash, expires_ms) VALUES (?, 1)").run(hashToken(EXPIRED));
    db.exec("BEGIN IMMEDIATE");
    const cookie = `Cookie: brt_session=${EXPIRED}\r\n`;
    expect(statusOf(await raw(server.port, get("/api/runs", cookie)))).toBe(401);
    expect(statusOf(await raw(server.port, get("/metrics", cookie)))).toBe(401);
    expect(statusOf(await raw(server.port, upgrade(FEED_PATH, cookie)))).toBe(401);
    db.exec("ROLLBACK");
    await expectAlive(server);
    await login(server.url, tokenOf(server.output()));
    expect(db.prepare("SELECT COUNT(*) AS n FROM logins WHERE expires_ms = 1").get()).toEqual({ n: 0 });
  });

  it("when the login or the machines cannot be read, and tells no internal text", async () => {
    const server = await startProcess();
    const cookie = `Cookie: ${await login(server.url, tokenOf(server.output()))}\r\n`;
    const db = openDb(server);
    db.exec("ALTER TABLE logins RENAME TO logins_away; ALTER TABLE machines RENAME TO machines_away;");
    for (const target of ["/api/runs", "/api/session", "/metrics"]) {
      const answer = await raw(server.port, get(target, cookie));
      expect(statusOf(answer), target).toBe(503);
      expect(answer).not.toMatch(/logins|table|sqlite/i);
    }
    expect(statusOf(await raw(server.port, upgrade(FEED_PATH, cookie)))).toBe(503);
    expect(statusOf(await raw(server.port, upgrade(HUB_PATH, "Authorization: Bearer some-token\r\n")))).toBe(500);
    await expectAlive(server);
    db.exec("ALTER TABLE logins_away RENAME TO logins; ALTER TABLE machines_away RENAME TO machines;");
    expect(statusOf(await raw(server.port, get("/api/runs", cookie)))).toBe(200);
  });

  it("when a feed cannot read the database at its start or for a subscription", async () => {
    const server = await startProcess();
    const cookie = await login(server.url, tokenOf(server.output()));
    const feed = await connectFeed(server.url, cookie);
    const closed = new Promise((resolve) => feed.ws.once("close", resolve));
    const db = openDb(server);
    db.exec("ALTER TABLE runs RENAME TO runs_away;");
    feed.send({ type: "subscribe", run_id: "r1", after: 0 });
    expect(await closed).toBe(1011);
    const second = new WebSocket(server.url.replace(/^http/, "ws") + FEED_PATH, { headers: { cookie } });
    expect(await new Promise((resolve) => second.once("close", resolve))).toBe(1011);
    db.exec("ALTER TABLE runs_away RENAME TO runs;");
    await expectAlive(server);
    (await connectFeed(server.url, cookie)).ws.close();
  });

  it("after odd first frames of a runner", async () => {
    const server = await startProcess();
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    for (const frame of ["", "null", "1", "[]", "{", '{"type":"events","events":[null]}', '{"type":"hello"}', deep, `{"type":"events","events":${deep}}`, Buffer.from([0xff, 0xfe])]) {
      const ws = openRunnerSocket(server.url, RUNNER_TOKEN);
      ws.on("error", () => {});
      ws.once("open", () => ws.send(frame));
      await new Promise((resolve) => ws.once("close", resolve));
    }
    await expectAlive(server);
  });
});

type Slow = { finish(): void; answer: Promise<{ status: number; text: string }> };

// The first part of the body is sent at once and the rest at finish().
function slowRequest(url: string, method: string, path: string, body: unknown, cookie?: string): Slow {
  const text = JSON.stringify(body);
  const headers: OutgoingHttpHeaders = { "content-type": "application/json", "content-length": Buffer.byteLength(text) };
  if (cookie !== undefined) headers.cookie = cookie;
  const req = request(`${url}${path}`, { method, headers });
  const answer = new Promise<{ status: number; text: string }>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      let got = "";
      res.on("data", (data: Buffer) => (got += data.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: got }));
    });
  });
  req.write(text.slice(0, 1));
  return { finish: () => void req.end(text.slice(1)), answer };
}

const CHANGES: readonly (readonly [string, string, string, unknown])[] = [
  ["enrol a machine", "POST", "/api/machines", { id: "ghost" }],
  ["make a machine token", "POST", "/api/machines/m1/token", {}],
  ["enable a machine", "PATCH", "/api/machines/m1", { enabled: true }],
  ["save the settings", "PUT", "/api/settings", { repo_limits: { solar: 7 } }],
  ["start a run", "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "hello" }],
  ["stop automatic delivery", "POST", "/api/auto-delivery/stop", {}],
];

const stateOf = (db: DatabaseSync): unknown => ({
  machines: db.prepare("SELECT id, enabled, token_hash FROM machines ORDER BY id").all(),
  settings: db.prepare("SELECT * FROM settings").all(),
  runs: db.prepare("SELECT id FROM runs").all(),
  log: db.prepare("SELECT seq FROM settings_log").all(),
});

// One machine that is disabled, so that enabling it is a change.
async function withMachine(server: ServerProcess, cookie?: string): Promise<DatabaseSync> {
  expect((await api(server.url, "POST", "/api/machines", { id: "m1" }, cookie)).status).toBe(201);
  expect((await api(server.url, "PATCH", "/api/machines/m1", { enabled: false }, cookie)).status).toBe(200);
  return openDb(server);
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150));

describe("a login that ends while a request is open", () => {
  it.each([
    ["ui-token", async (server: ServerProcess) => void (await uiToken(server))],
    ["a logout", async (server: ServerProcess, cookie: string) => void (await api(server.url, "POST", "/api/logout", undefined, cookie))],
  ] as const)("changes nothing any more after %s", async (_name, end) => {
    const server = await startProcess();
    const cookie = await login(server.url, tokenOf(server.output()));
    const db = await withMachine(server, cookie);
    const before = stateOf(db);
    const open = CHANGES.map(([, method, path, body]) => slowRequest(server.url, method, path, body, cookie));
    await settle();
    await end(server, cookie);
    for (const slow of open) slow.finish();
    for (const [i, slow] of open.entries()) {
      const { status, text } = await slow.answer;
      expect(status, CHANGES[i]?.[0]).toBe(401);
      expect(text).toBe('{"error":"login required"}');
    }
    expect(stateOf(db)).toEqual(before);
  });

  it.each(CHANGES.slice(0, 4))("does not %s when the login ends while the change waits for the database", async (_name, method, path, body) => {
    const server = await startProcess();
    const cookie = await login(server.url, tokenOf(server.output()));
    const db = await withMachine(server, cookie);
    const before = stateOf(db);
    db.exec("BEGIN IMMEDIATE");
    db.exec("DELETE FROM logins");
    const answer = api(server.url, method, path, body, cookie);
    await settle();
    db.exec("COMMIT");
    expect((await answer).status).toBe(401);
    expect(stateOf(db)).toEqual(before);
  });

  it("a slow request of a login that goes on is taken, also with BRT_AUTH=off", async () => {
    for (const over of [{}, { BRT_AUTH: "off" }]) {
      const server = await startProcess(over);
      const cookie = "BRT_AUTH" in over ? undefined : await login(server.url, tokenOf(server.output()));
      await withMachine(server, cookie);
      for (const [name, method, path, body] of CHANGES) {
        const slow = slowRequest(server.url, method, path, body, cookie);
        await settle();
        slow.finish();
        const { status, text } = await slow.answer;
        expect(status, `${name}: ${text}`).toBeLessThan(300);
      }
    }
  });
});

describe("timers of the server", () => {
  async function start(): Promise<RunningServer> {
    const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:", heartbeatCheckMs: 20, feedCheckMs: 500, preflightRunTimeoutMs: 50 });
    undo.push(() => server.close());
    return server;
  }

  it("check the login of every feed, also when the heartbeat check or another feed fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await start();
    const cookies = [await login(server.url, UI_TOKEN), await login(server.url, UI_TOKEN)];
    const feeds = [await connectFeed(server.url, cookies[0]), await connectFeed(server.url, cookies[1])];
    const closed = new Promise((resolve) => feeds[1]?.ws.once("close", resolve));
    vi.spyOn(server.orchestrator, "checkHeartbeats").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const broken = hashToken(cookies[0]?.split("=")[1] ?? "");
    const loginOf = Store.prototype.loginOf;
    vi.spyOn(Store.prototype, "loginOf").mockImplementation(function (this: Store, hash, nowMs, envHash) {
      if (hash === broken) throw new Error("database is locked");
      return loginOf.call(this, hash, nowMs, envHash);
    });
    await api(server.url, "POST", "/api/logout", undefined, cookies[1]);
    expect(await closed).toBe(FEED_LOGIN_ENDED);
    expect(feeds[0]?.ws.readyState).toBe(WebSocket.OPEN);
    for (const feed of feeds) feed.ws.close();
  });

  it("log the end of a preflight that cannot be read from the database", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await start();
    const runner = await connectRunner(server.url, RUNNER_TOKEN, { capabilities: ["ticket", "preflight_run"] });
    const cookie = await login(server.url, UI_TOKEN);
    expect((await api(server.url, "POST", "/api/machines/m1/preflight", undefined, cookie)).status).toBe(202);
    vi.spyOn(Store.prototype, "getMachine").mockImplementation(() => {
      throw new Error("database is locked");
    });
    await vi.waitFor(() => expect(errors.mock.calls.flat().join("\n")).toContain("the time limit of the preflight of machine m1 failed"));
    vi.mocked(Store.prototype.getMachine).mockRestore();
    runner.ws.close();
  });
});
