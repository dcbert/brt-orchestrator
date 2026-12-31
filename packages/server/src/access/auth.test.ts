import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { FEED_PATH, HUB_PATH, type Run, type SessionInfo } from "@brt/protocol";
import { Auth, BLOCK_MS, LOGIN_MS, MAX_FAILURES, parseTrustedProxies, rotateUiToken } from "./auth.ts";
import { FEED_LOGIN_ENDED, createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, connectRunner, login } from "../testing/test-support.ts";

const CACHE = join(tmpdir(), "brt-tests", "auth");
const RUNNER_TOKEN = "runner-token";
const UI_TOKEN = "ui-token-for-tests";

const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(over: Partial<ServerOptions> = {}): Promise<RunningServer> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:", ...over });
  servers.push(server);
  return server;
}

const tempDb = (): string => {
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, "auth-"));
  dirs.push(dir);
  return join(dir, "orchestrator.sqlite");
};

const postLogin = (url: string, token: string, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${url}/api/login`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ token }) });

function upgradeStatus(url: string, path: string, headers: Record<string, string> = {}): Promise<number | "open"> {
  const ws = new WebSocket(url.replace(/^http/, "ws") + path, { headers });
  ws.on("error", () => {});
  return new Promise((resolve) => {
    ws.on("unexpected-response", (req, res) => {
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    ws.on("open", () => {
      resolve("open");
      ws.close();
    });
  });
}

const tokenLine = (spy: { mock: { calls: unknown[][] } }): string[] =>
  spy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("login token for the web UI"));

describe("login token", () => {
  it("is made at the first start, printed once, and stored only as a hash", async () => {
    const dbPath = tempDb();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const first = await createServer({ auth: { mode: "on" }, dbPath });
    servers.push(first);
    const lines = tokenLine(log);
    expect(lines).toHaveLength(1);
    const token = /: (brt_ui_[\w-]+)$/.exec(lines[0] ?? "")?.[1];
    expect(token).toBeDefined();

    const cookie = await login(first.url, token ?? "");
    await first.close();
    servers.splice(0);
    for (const file of [dbPath, `${dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file).toString("latin1");
      expect(bytes).not.toContain(token);
      expect(bytes).not.toContain(cookie.split("=")[1]);
    }

    log.mockClear();
    const second = await start({ auth: { mode: "on" }, dbPath });
    expect(tokenLine(log)).toEqual([]);
    expect((await api(second.url, "GET", "/api/runs", undefined, cookie)).status).toBe(200);
    expect((await postLogin(second.url, token ?? "")).status).toBe(204);
  });

  it("answers 401 to a wrong token and 429 with Retry-After after too many", async () => {
    const { url } = await start();
    for (let i = 0; i < MAX_FAILURES; i++) {
      const res = await postLogin(url, "wrong");
      expect([res.status, await res.json()]).toEqual([401, { error: "wrong token" }]);
    }
    const blocked = await postLogin(url, UI_TOKEN);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(590);
    expect(Number(blocked.headers.get("retry-after"))).toBeLessThanOrEqual(600);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + BLOCK_MS + 1);
    expect((await postLogin(url, UI_TOKEN)).status).toBe(204);
  });

  it("uses X-Forwarded-For for the limit only when the proxy is trusted", async () => {
    const plain = await start();
    for (let i = 0; i < MAX_FAILURES; i++) await postLogin(plain.url, "wrong", { "x-forwarded-for": `10.0.0.${i}` });
    expect((await postLogin(plain.url, UI_TOKEN, { "x-forwarded-for": "10.0.0.99" })).status).toBe(429);

    const proxied = await start({ auth: { mode: "on", uiToken: UI_TOKEN, trustProxy: true } });
    for (let i = 0; i < MAX_FAILURES; i++) await postLogin(proxied.url, "wrong", { "x-forwarded-for": "1.2.3.4, 10.0.0.1" });
    expect((await postLogin(proxied.url, UI_TOKEN, { "x-forwarded-for": "1.2.3.4, 10.0.0.1" })).status).toBe(429);
    expect((await postLogin(proxied.url, UI_TOKEN, { "x-forwarded-for": "10.0.0.2" })).status).toBe(204);
  });

  it("trusts the proxy headers only from the named proxy addresses", async () => {
    const hdr = { "x-forwarded-for": "1.2.3.4", "x-forwarded-proto": "https" };
    const named = await start({ auth: { mode: "on", uiToken: UI_TOKEN, trustProxy: true, trustedProxies: ["127.0.0.1"] } });
    for (let i = 0; i < MAX_FAILURES; i++) await postLogin(named.url, "wrong", hdr);
    expect((await postLogin(named.url, UI_TOKEN, { ...hdr, "x-forwarded-for": "5.6.7.8" })).status).toBe(204);
    expect((await postLogin(named.url, UI_TOKEN, hdr)).status).toBe(429);

    const other = await start({ auth: { mode: "on", uiToken: UI_TOKEN, trustProxy: true, trustedProxies: ["10.9.9.9"] } });
    for (let i = 0; i < MAX_FAILURES; i++) await postLogin(other.url, "wrong", { "x-forwarded-for": `10.0.0.${i}` });
    expect((await postLogin(other.url, UI_TOKEN, { "x-forwarded-for": "10.0.0.99" })).status).toBe(429);

    const fresh = await start({ auth: { mode: "on", uiToken: UI_TOKEN, trustProxy: true, trustedProxies: ["10.9.9.9"] } });
    expect((await postLogin(fresh.url, UI_TOKEN, { "x-forwarded-proto": "https" })).headers.get("set-cookie")).not.toMatch(/; Secure$/);
  });

  it("matches the proxy address against single addresses and ranges", () => {
    const store = new Store(":memory:");
    const req = (peer: string) =>
      ({ headers: { "x-forwarded-for": "9.9.9.9" }, socket: { remoteAddress: peer } }) as unknown as IncomingMessage;
    const auth = new Auth(store, { mode: "on", trustProxy: true, trustedProxies: ["127.0.0.1", "172.18.0.0/16", "::1", "fd00::/8"] });
    expect(auth.clientAddress(req("::FFFF:127.0.0.1"))).toBe("9.9.9.9");
    expect(auth.clientAddress(req("172.18.4.5"))).toBe("9.9.9.9");
    expect(auth.clientAddress(req("::1"))).toBe("9.9.9.9");
    expect(auth.clientAddress(req("0:0:0:0:0:0:0:1"))).toBe("9.9.9.9");
    expect(auth.clientAddress(req("fd12::7"))).toBe("9.9.9.9");
    expect(auth.clientAddress(req("172.19.0.1"))).toBe("172.19.0.1");
    expect(auth.clientAddress(req("8.8.8.8"))).toBe("8.8.8.8");
  });

  it("parses BRT_TRUST_PROXY_FROM and refuses a bad entry", () => {
    expect(parseTrustedProxies(" 127.0.0.1 , ,172.18.0.0/16,::1,")).toEqual(["127.0.0.1", "172.18.0.0/16", "::1"]);
    expect(parseTrustedProxies("")).toEqual([]);
    for (const bad of ["caddy", "localhost", "172.18.0.0/33", "::1/129", "10.0.0.0/x", "fe80::1%eth0", "1.2.3.4/8/9"]) {
      expect(() => parseTrustedProxies(bad)).toThrow(/BRT_TRUST_PROXY_FROM/);
    }
  });

  it("keeps the map of attempts bounded", () => {
    const store = new Store(":memory:");
    const auth = new Auth(store, { mode: "on", uiToken: UI_TOKEN, trustProxy: true });
    for (let i = 0; i < 10_050; i++) {
      auth.login({ headers: { "x-forwarded-for": `addr-${i}` }, socket: {} } as unknown as IncomingMessage, "wrong");
    }
    expect(auth.trackedAddresses).toBeLessThanOrEqual(10_000);
    expect(auth.failures).toBe(10_050);
    store.close();
  });

  it("sets the cookie attributes, Secure only behind a trusted https proxy", async () => {
    const plain = await start();
    const res = await postLogin(plain.url, UI_TOKEN, { "x-forwarded-proto": "https" });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^brt_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/);

    const proxied = await start({ auth: { mode: "on", uiToken: UI_TOKEN, trustProxy: true } });
    expect((await postLogin(proxied.url, UI_TOKEN)).headers.get("set-cookie")).not.toContain("Secure");
    expect((await postLogin(proxied.url, UI_TOKEN, { "x-forwarded-proto": "https" })).headers.get("set-cookie")).toMatch(/; Secure$/);
  });

  it("reports the session, logs out, and ends logins after 30 days", async () => {
    const { url } = await start();
    expect((await api<SessionInfo>(url, "GET", "/api/session")).body).toEqual({ required: true, authenticated: false });
    const cookie = await login(url, UI_TOKEN);
    expect((await api<SessionInfo>(url, "GET", "/api/session", undefined, cookie)).body).toEqual({ required: true, authenticated: true });

    const out = await fetch(`${url}/api/logout`, { method: "POST", headers: { cookie } });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toBe("brt_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    expect((await api(url, "GET", "/api/runs", undefined, cookie)).status).toBe(401);

    const second = await login(url, UI_TOKEN);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + LOGIN_MS - 1000);
    expect((await api(url, "GET", "/api/runs", undefined, second)).status).toBe(200);
    vi.spyOn(Date, "now").mockReturnValue(now + LOGIN_MS + 1000);
    expect((await api(url, "GET", "/api/runs", undefined, second)).status).toBe(401);
  });

  it("closes an open feed when its login ends", async () => {
    const { url } = await start({ feedCheckMs: 20 });
    const cookie = await login(url, UI_TOKEN);
    const feed = await connectFeed(url, cookie);
    sockets.push(feed.ws);
    const closed = new Promise<number>((resolve) => feed.ws.on("close", (code) => resolve(code)));
    await fetch(`${url}/api/logout`, { method: "POST", headers: { cookie } });
    expect(await closed).toBe(FEED_LOGIN_ENDED);
  });

  it("a new token from ui-token ends every login, also with the server running", async () => {
    const dbPath = tempDb();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const server = await start({ auth: { mode: "on" }, dbPath });
    const old = rotateUiToken(server.orchestrator.store);
    const cookie = await login(server.url, old);

    const main = fileURLToPath(new URL("../main.ts", import.meta.url));
    const out = execFileSync(process.execPath, [main, "ui-token"], { env: { ...process.env, BRT_DB: dbPath, BRT_UI_TOKEN: "" }, encoding: "utf8" });
    const token = /: (brt_ui_[\w-]+)$/m.exec(out)?.[1];
    expect(token).toBeDefined();

    expect((await api(server.url, "GET", "/api/runs", undefined, cookie)).status).toBe(401);
    expect((await postLogin(server.url, old)).status).toBe(401);
    expect((await postLogin(server.url, token ?? "")).status).toBe(204);
  });

  it("with BRT_UI_TOKEN accepts only that token and stores nothing", async () => {
    const dbPath = tempDb();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const first = await start({ auth: { mode: "on" }, dbPath });
    const stored = rotateUiToken(first.orchestrator.store);
    await first.close();
    servers.splice(0);

    const second = await start({ auth: { mode: "on", uiToken: "from-the-env" }, dbPath });
    expect((await postLogin(second.url, stored)).status).toBe(401);
    expect((await postLogin(second.url, "from-the-env")).status).toBe(204);

    log.mockClear();
    const fresh = await start({ auth: { mode: "on", uiToken: "from-the-env" } });
    expect(tokenLine(log)).toEqual([]);
    expect(fresh.orchestrator.store.getUiTokenHash()).toBeUndefined();
  });

  it("ends every login when the server starts with another token", async () => {
    const dbPath = tempDb();
    const first = await start({ auth: { mode: "on", uiToken: "first-token-from-env" }, dbPath });
    const cookie = await login(first.url, "first-token-from-env");
    await first.close();
    servers.splice(0);

    const same = await start({ auth: { mode: "on", uiToken: "first-token-from-env" }, dbPath });
    expect((await api(same.url, "GET", "/api/runs", undefined, cookie)).status).toBe(200);
    await same.close();
    servers.splice(0);

    const changed = await start({ auth: { mode: "on", uiToken: "second-token-from-env" }, dbPath });
    expect((await api(changed.url, "GET", "/api/runs", undefined, cookie)).status).toBe(401);
  });

  it("keeps a login made after a rotation across the next start", async () => {
    const dbPath = tempDb();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const first = await start({ auth: { mode: "on" }, dbPath });
    const token = rotateUiToken(first.orchestrator.store);
    const cookie = await login(first.url, token);
    await first.close();
    servers.splice(0);
    const second = await start({ auth: { mode: "on" }, dbPath });
    expect((await api(second.url, "GET", "/api/runs", undefined, cookie)).status).toBe(200);
    log.mockRestore();
  });

  it("with login off everything is open and login gives no cookie", async () => {
    const { url } = await start({ auth: { mode: "off" } });
    expect((await api<SessionInfo>(url, "GET", "/api/session")).body).toEqual({ required: false, authenticated: true });
    expect((await api(url, "GET", "/api/runs")).status).toBe(200);
    expect((await fetch(`${url}/metrics`)).status).toBe(200);
    const res = await postLogin(url, "anything");
    expect([res.status, res.headers.get("set-cookie")]).toEqual([204, null]);
    expect(await upgradeStatus(url, FEED_PATH)).toBe("open");
  });
});

describe("routes that need a login", () => {
  const ROUTES: [string, string, unknown?][] = [
    ["GET", "/api/runs"],
    ["POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p" }],
    ["GET", "/api/runs/RUN"],
    ["GET", "/api/runs/does-not-exist"],
    ["PATCH", "/api/runs/RUN", { priority: 1 }],
    ["GET", "/api/runs/RUN/events"],
    ["GET", "/api/runs/RUN/evidence"],
    ["POST", "/api/runs/RUN/messages", { text: "hi" }],
    ["POST", "/api/runs/RUN/interrupt"],
    ["POST", "/api/runs/RUN/stop"],
    ["POST", "/api/runs/RUN/evaluate", { decision: "approve" }],
    ["POST", "/api/runs/RUN/answers", { report: 1, answers: [{ entry: 0, decision: "d", answer: "accept" }] }],
    ["GET", "/api/events"],
    ["GET", "/api/settings"],
    ["PUT", "/api/settings", {}],
    ["GET", "/api/machines"],
    ["POST", "/api/machines", { id: "w9" }],
    ["PATCH", "/api/machines/m1", { draining: true }],
    ["DELETE", "/api/machines/m1"],
    ["POST", "/api/machines/m1/token"],
    ["GET", "/api/nothing"],
    ["GET", "/api"],
    ["GET", "/metrics"],
  ];

  it("answer 401 without a cookie, the same for a run that exists and one that does not", async () => {
    const { url } = await start();
    const cookie = await login(url, UI_TOKEN);
    const run = (await api<Run>(url, "POST", "/api/runs", { kind: "prompt", repo: "solar", prompt: "p" }, cookie)).body;
    for (const [method, path, body] of ROUTES) {
      const res = await api(url, method, path.replace("RUN", run.id), body);
      expect([method, path, res.status, res.body]).toEqual([method, path, 401, { error: "login required" }]);
    }
    for (const [method, path, body] of ROUTES) {
      const res = await api(url, method, path.replace("RUN", run.id), body, "brt_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
      expect([method, path, res.status]).toEqual([method, path, 401]);
    }
    expect(await upgradeStatus(url, FEED_PATH)).toBe(401);
    expect(await upgradeStatus(url, FEED_PATH, { cookie })).toBe("open");
  });

  it("keeps the Host and Origin rules first", async () => {
    const { url } = await start();
    expect((await fetch(`${url}/api/runs`, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await postLogin(url, UI_TOKEN, { origin: "https://evil.example" })).status).toBe(403);
    expect(await upgradeStatus(url, FEED_PATH, { origin: "https://evil.example" })).toBe(403);
    const cookie = await login(url, UI_TOKEN);
    expect((await fetch(`${url}/api/runs`, { headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(`${url}/metrics`, { headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
  });

  it("leave session, login, logout, health and the web files open", async () => {
    mkdirSync(CACHE, { recursive: true });
    const dir = mkdtempSync(join(CACHE, "web-"));
    dirs.push(dir);
    writeFileSync(join(dir, "index.html"), "<h1>brt</h1>");
    const { url } = await start({ webDist: dir });
    expect((await fetch(`${url}/api/session`)).status).toBe(200);
    expect((await fetch(`${url}/api/health`)).status).toBe(200);
    expect((await fetch(`${url}/api/logout`, { method: "POST" })).status).toBe(204);
    expect(await (await fetch(`${url}/`)).text()).toBe("<h1>brt</h1>");
    expect(await (await fetch(`${url}/runs/abc`)).text()).toBe("<h1>brt</h1>");
  });

  it("the runner hub needs its machine token and no cookie", async () => {
    const { url } = await start();
    const cookie = await login(url, UI_TOKEN);
    const enrolled = await api<{ token: string }>(url, "POST", "/api/machines", { id: "w1" }, cookie);
    const r = await connectRunner(url, enrolled.body.token, { machine_id: "w1" });
    sockets.push(r.ws);
    expect(r.frames.seen[0]).toMatchObject({ type: "welcome" });
    expect(await upgradeStatus(url, HUB_PATH, { cookie })).toBe(401);
  });
});

// The schema of the store before login existed.
const SCHEMA_BEFORE_LOGIN = `
CREATE TABLE runs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, origin TEXT NOT NULL, seq INTEGER NOT NULL,
  envelope TEXT NOT NULL, UNIQUE (run_id, origin, seq)
);
CREATE TABLE run_requests (run_id TEXT PRIMARY KEY, request TEXT NOT NULL);
CREATE TABLE machines (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL, labels TEXT NOT NULL, enabled INTEGER NOT NULL, draining INTEGER NOT NULL,
  token_hash TEXT, slot_limit INTEGER
);
CREATE TABLE rejected_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, error TEXT NOT NULL, PRIMARY KEY (run_id, seq));
CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
`;

describe("a database from before login", () => {
  it("opens, gets a token, and keeps its runs", async () => {
    const dbPath = tempDb();
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA_BEFORE_LOGIN);
    const at = "2026-12-01T10:00:00.000Z";
    const old = { id: "old-run", kind: "prompt", repo: "solar", prompt: "p", machine_id: null, session_id: null, state: "discarded", labels: [], limits: {}, priority: 0, created_at: at, updated_at: at };
    db.prepare("INSERT INTO runs (id, created_at, data) VALUES (?, ?, ?)").run(old.id, at, JSON.stringify(old));
    db.close();

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const server = await start({ auth: { mode: "on" }, dbPath });
    const token = /: (brt_ui_[\w-]+)$/.exec(tokenLine(log)[0] ?? "")?.[1] ?? "";
    const cookie = await login(server.url, token);
    expect((await api<Run[]>(server.url, "GET", "/api/runs", undefined, cookie)).body).toEqual([old]);
  });
});
