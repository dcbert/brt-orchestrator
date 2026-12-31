import type { IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { redactTokens, type McpTokenList } from "@brt/protocol";
import { newTokenOfUser } from "./users.ts";
import { Auth, MAX_FAILURES } from "./auth.ts";
import { mcpTransportProblem } from "./mcp-tokens.ts";
import { Store } from "../store/store.ts";
import { SHARED, makeToken, mcpServer, ping, rpc, userLogin } from "../testing/test-support-mcp.ts";
import { api, login } from "../testing/test-support.ts";
import { createServer } from "../http/server.ts";

const list = (url: string, cookie: string) => api<McpTokenList>(url, "GET", "/api/mcp-tokens", undefined, cookie);

describe("an MCP token", () => {
  const store = new Store(":memory:");

  it("is shown once, stored as a hash, and never written to a log", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(" "))));
    try {
      const { server, url, cookie, dir } = await mcpServer();
      const { token, record } = await makeToken(url, cookie);
      expect(token).toMatch(/^brt_mcp_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
      expect((await rpc(url, token, ping)).body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
      await rpc(url, `${token.slice(0, -2)}AA`, ping);
      await rpc(url, token, "not json");
      await api(url, "GET", "/api/runs", undefined, `brt_session=${token}`);

      expect((await list(url, cookie)).body).toEqual({ available: true, tokens: [{ id: record.id, name: "laptop", created_at: record.created_at }] });
      const db = new DatabaseSync(join(dir, "db.sqlite"), { readOnly: true });
      const everything = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${String(t.name)}"`).all())).join("\n");
      db.close();
      const secret = token.slice(-43);
      expect(everything).not.toContain(secret);
      expect(everything).toContain("mcp-token.add");
      expect(JSON.stringify(server.orchestrator.store.accessLog())).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(secret);
      expect(redactTokens(`the token is ${token}.`)).toBe("the token is [redacted].");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("stops at once when it is ended, its user is disabled, or the user gets a new login token", async () => {
    const { server, url, cookie } = await mcpServer();
    const ben = await userLogin(server, "ben", "Ben");
    const mine = await makeToken(url, cookie);
    const second = await makeToken(url, cookie, { name: "desktop" });
    const his = await makeToken(url, ben);
    const status = async (token: string) => (await rpc(url, token, ping)).status;

    // Nobody ends the token of another person, or sees it.
    expect((await api(url, "DELETE", `/api/mcp-tokens/${mine.record.id}`, undefined, ben)).status).toBe(404);
    expect((await list(url, ben)).body.tokens.map((t) => t.id)).toEqual([his.record.id]);

    expect((await api(url, "DELETE", `/api/mcp-tokens/${mine.record.id}`, undefined, cookie)).status).toBe(204);
    expect((await api(url, "DELETE", `/api/mcp-tokens/${mine.record.id}`, undefined, cookie)).status).toBe(404);
    expect([await status(mine.token), await status(second.token), await status(his.token)]).toEqual([401, 200, 200]);

    server.orchestrator.store.disableUser("ben");
    expect(await status(his.token)).toBe(401);
    newTokenOfUser(server.orchestrator.store, "ana");
    expect(await status(second.token)).toBe(401);
  });

  it("does not come back with a restored copy, or for a new login token that an older server made", async () => {
    const { server, url, cookie, dir } = await mcpServer();
    const first = await makeToken(url, cookie);
    server.orchestrator.store.afterRestore();
    expect((await rpc(url, first.token, ping)).status).toBe(401);

    const second = await makeToken(url, await userLogin(server, "ben", "Ben"));
    const db = new DatabaseSync(join(dir, "db.sqlite"));
    db.prepare("UPDATE users SET token_hash = ? WHERE id = 'ben'").run("0".repeat(64));
    db.close();
    expect((await rpc(url, second.token, ping)).status).toBe(401);
  });

  it("belongs to a user: none for the shared login, for a request with a token, or without login", async () => {
    const { url, cookie } = await mcpServer();
    const shared = await login(url, SHARED);
    expect((await list(url, shared)).body).toMatchObject({ available: false, tokens: [], reason: expect.stringContaining("shared token") });
    expect((await api(url, "POST", "/api/mcp-tokens", { name: "x" }, shared)).status).toBe(403);
    const res = await fetch(`${url}/api/mcp-tokens`, { method: "POST", headers: { cookie, authorization: "Bearer something-else", "content-type": "application/json", connection: "close" }, body: '{"name":"x"}' });
    expect(res.status).toBe(401);
    expect((await api(url, "POST", "/api/mcp-tokens", { name: "  " }, cookie)).status).toBe(400);
    expect((await api(url, "POST", "/api/mcp-tokens", { name: "x", user: "ben" }, cookie)).status).toBe(400);

    const off = await createServer({ auth: { mode: "off" } });
    try {
      expect((await list(off.url, "")).body).toMatchObject({ available: false, reason: expect.stringContaining("BRT_AUTH=off") });
      expect((await api(off.url, "POST", "/api/mcp-tokens", { name: "x" })).status).toBe(403);
      expect((await rpc(off.url, null, ping)).status).toBe(401);
    } finally {
      await off.close();
    }
  });

  it("is one of at most ten", async () => {
    const { url, cookie } = await mcpServer();
    for (let i = 0; i < 10; i++) await makeToken(url, cookie, { name: `t${i}` });
    expect((await api(url, "POST", "/api/mcp-tokens", { name: "eleven" }, cookie)).status).toBe(409);
  });

  it("limits wrong tokens from one address, apart from the logins", async () => {
    const { url, cookie } = await mcpServer();
    const { token } = await makeToken(url, cookie);
    const wrong = `brt_mcp_0123abcd_${"a".repeat(43)}`;
    expect((await rpc(url, null, ping)).status).toBe(401);
    for (let i = 0; i < MAX_FAILURES; i++) expect((await rpc(url, wrong, ping)).status).toBe(401);
    // Another session there with a valid token is not locked out.
    expect((await rpc(url, token, ping)).status).toBe(200);
    const blocked = await rpc(url, wrong, ping);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    await expect(login(url, SHARED)).resolves.toContain("brt_session=");
  });

  it("goes only over TLS or loopback, also behind a trusted proxy and also with BRT_ALLOW_INSECURE_WS", async () => {
    const { url, cookie } = await mcpServer({ auth: { mode: "on", uiToken: SHARED, trustProxy: true }, allowInsecureWs: true });
    const { token } = await makeToken(url, cookie);
    const remote = { "x-forwarded-for": "10.1.2.3" };
    const plain = await rpc(url, token, ping, { ...remote, "x-forwarded-proto": "http" });
    expect(plain.status).toBe(403);
    expect(plain.body.error).toContain("TLS");
    expect((await rpc(url, token, ping, { ...remote, "x-forwarded-proto": "https" })).status).toBe(200);
    // Over plain HTTP from another machine, a token is not made either.
    const made = await fetch(`${url}/api/mcp-tokens`, { method: "POST", headers: { cookie, ...remote, "content-type": "application/json", connection: "close" }, body: '{"name":"x"}' });
    expect(made.status).toBe(403);
  });

  it("takes a request to the machine itself from a private peer, and nothing that looks passed on", async () => {
    const problem = (peer: string, host: string, headers: Record<string, string> = {}, options: object = {}) =>
      mcpTransportProblem(new Auth(store, { mode: "on", ...options }), { socket: { remoteAddress: peer }, headers: { host, ...headers } } as unknown as IncomingMessage);
    // A port that Docker publishes on 127.0.0.1.
    for (const host of ["localhost:7400", "127.0.0.1:7400", "[::1]:7400"]) {
      for (const peer of ["172.18.0.1", "::ffff:192.168.65.1", "10.0.2.2", "fd00::1"]) expect(problem(peer, host), `${peer} ${host}`).toBeNull();
    }
    // Another name, or a peer with a public address.
    for (const [peer, host] of [["192.168.1.20", "192.168.1.5:7400"], ["192.168.1.20", "brt.lan"], ["172.18.0.1", "localhost.evil.example"], ["172.18.0.1", "127.0.0.1.nip.io"], ["203.0.113.9", "localhost:7400"]] as const) {
      expect(problem(peer, host), `${peer} ${host}`).toContain("TLS");
    }
    // A proxy that rewrites Host and says that it passes a request on, trusted or not, from loopback or not.
    for (const header of ["forwarded", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip", "x-client-ip", "x-original-forwarded-for", "cf-connecting-ip", "true-client-ip", "via"]) {
      for (const peer of ["172.18.0.1", "127.0.0.1"]) expect(problem(peer, "localhost", { [header]: "203.0.113.9" }), `${peer} ${header}`).toContain("TLS");
    }
    expect(problem("127.0.0.1", "brt.example", { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" }, { trustProxy: true, trustedProxies: ["10.0.0.1"] })).toContain("TLS");
    expect(problem("127.0.0.1", "brt.example", { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" }, { trustProxy: true })).toBeNull();
    // What it does not see: a forwarder that rewrites Host and adds no header.
    expect(problem("192.168.1.20", "localhost")).toBeNull();
    // On loopback itself the name does not matter.
    expect(problem("127.0.0.1", "brt.lan")).toBeNull();
  });

  it("says before the form that no token can be made on this connection, and still lists and ends them", async () => {
    const { url, cookie } = await mcpServer({ auth: { mode: "on", uiToken: SHARED, trustProxy: true } });
    const { record } = await makeToken(url, cookie);
    const headers = { cookie, "x-forwarded-for": "10.1.2.3", "x-forwarded-proto": "http", connection: "close" };
    const listed = (await (await fetch(`${url}/api/mcp-tokens`, { headers })).json()) as McpTokenList;
    expect(listed).toMatchObject({ available: false, tokens: [{ id: record.id }] });
    expect(listed.reason).toContain("TLS");
    expect((await fetch(`${url}/api/mcp-tokens/${record.id}`, { method: "DELETE", headers })).status).toBe(204);
  });

  it("takes the Bearer scheme in any case", async () => {
    const { url, cookie } = await mcpServer();
    const { token } = await makeToken(url, cookie);
    expect((await rpc(url, null, ping, { authorization: `bearer ${token}` })).status).toBe(200);
  });

  it("follows the Host and Origin checks", async () => {
    const { url, cookie } = await mcpServer();
    const { token } = await makeToken(url, cookie);
    expect((await rpc(url, token, ping, { origin: "http://evil.example" })).status).toBe(403);
    expect((await rpc(url, token, ping, { origin: url })).status).toBe(200);
  });
});
