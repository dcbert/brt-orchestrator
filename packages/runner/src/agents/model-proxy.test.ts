import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type RequestListener, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentLogin, LoginAnswer } from "./agent-login.ts";
import { startModelProxy, type ModelProxy, type ModelProxyOptions } from "./model-proxy.ts";

const TOKEN = "made-up-token";
const KEY = `real-${"k".repeat(40)}`;
const good = (key = KEY): LoginAnswer => ({ login: { key, ids: { user: "real-user", team: "real-team" }, renewable: true } });

describe("the login proxy", () => {
  let dir: string;
  let socket: string;
  let upstream: Server;
  let onRequest: RequestListener;
  let seen: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string }[];
  let proxy: ModelProxy;
  let logs: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "brt-key-"));
    socket = join(dir, "s.sock");
    seen = [];
    logs = [];
    onRequest = (_req, res) => void res.end("ok");
    upstream = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString())).on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        onRequest(req, res);
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  });
  afterEach(async () => {
    await proxy.close();
    upstream.close();
    upstream.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  const start = async (over: Partial<ModelProxyOptions> = {}, login: Partial<AgentLogin> = {}) => {
    proxy = await startModelProxy({
      socket,
      token: TOKEN,
      ids: { user: "fake-user", team: "fake-team" },
      host: "model.example",
      allow: ["GET /v1/models", "POST /v1/responses"],
      login: { current: async () => good(), refused: async () => ({ problem: "log in again" }), ...login },
      log: (message) => logs.push(message),
      plain_target: { host: "127.0.0.1", port: (upstream.address() as { port: number }).port },
      ...over,
    });
  };
  const send = (method: string, path: string, headers: OutgoingHttpHeaders = {}, body?: string | Buffer): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; text: string }> =>
    new Promise((resolve, reject) => {
      const req = request({ socketPath: socket, method, path, headers: { authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => (text += chunk.toString())).on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const raw = (text: string): Promise<string> =>
    new Promise((resolve) => {
      let out = "";
      const client = connect(socket, () => client.write(text));
      client.on("data", (chunk) => (out += chunk.toString())).on("close", () => resolve(out)).on("error", () => resolve(out));
    });

  it("puts the key and the ids of the account in place of the made-up ones, and drops cookies and hop headers", async () => {
    await start();
    onRequest = (_req, res) => void res.writeHead(200, { "set-cookie": "a=b", "x-echo": `Bearer ${KEY}`, "alt-svc": "h3", "x-ok": "1" }).end("answer");
    const answer = await send("POST", "/v1/responses?a=1", { cookie: "c=d", "x-userid": "fake-user", "x-team": "fake-team", "x-drop": "1", connection: "x-drop", "proxy-authorization": "x", "x-forwarded-for": "1", "x-api-key": "x" }, "hello");
    expect(answer).toMatchObject({ status: 200, text: "answer", headers: { "x-ok": "1" } });
    for (const name of ["set-cookie", "x-echo", "alt-svc"]) expect(answer.headers).not.toHaveProperty(name);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/v1/responses?a=1", body: "hello", headers: { authorization: `Bearer ${KEY}`, host: "model.example", "x-userid": "real-user", "x-team": "real-team", "content-length": "5" } });
    for (const name of ["cookie", "x-drop", "proxy-authorization", "x-forwarded-for", "x-api-key"]) expect(seen[0]?.headers).not.toHaveProperty(name);
    expect(statSync(socket).mode & 0o777).toBe(0o600);
  });

  it("refuses every other token, path and method, and says which path once", async () => {
    await start();
    for (const authorization of [`Bearer ${TOKEN}x`, TOKEN, "", `Bearer ${KEY}`]) expect((await send("GET", "/v1/models", { authorization })).status).toBe(403);
    for (const [method, path] of [["GET", "/v1/user"], ["DELETE", "/v1/models"], ["GET", "/v1/models/"], ["GET", "//v1/models"], ["GET", "/v1/../v1/models"], ["GET", "/v1/%6dodels"], ["GET", "http://other.example/v1/models"], ["GET", "/v1/models?a=1?b"], ["GET", "/v1/models?a=<"], ["GET", "/v1/user"]] as const) {
      expect((await send(method, path)).status, `${method} ${path}`).toBe(404);
    }
    expect(seen).toEqual([]);
    expect(logs.filter((line) => line.includes("GET /v1/user"))).toHaveLength(1);
  });

  it("refuses CONNECT, an upgrade, two logins and a header that is too long", async () => {
    await start();
    const auth = `Authorization: Bearer ${TOKEN}\r\n`;
    expect(await raw(`CONNECT model.example:443 HTTP/1.1\r\nHost: x\r\n${auth}\r\n`)).toMatch(/^HTTP\/1.1 403 /);
    expect(await raw(`GET /v1/models HTTP/1.1\r\nHost: x\r\n${auth}Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)).toMatch(/^HTTP\/1.1 403 /);
    expect(await raw(`GET /v1/models HTTP/1.1\r\nHost: x\r\n${auth}${auth}Connection: close\r\n\r\n`)).toMatch(/^HTTP\/1.1 403 /);
    expect(await raw(`GET /v1/models HTTP/1.1\r\nHost: x\r\n${auth}X-Long: ${"a".repeat(40_000)}\r\n\r\n`)).not.toContain("200");
    expect(seen).toEqual([]);
  });

  it("limits the size of a request and how many are open", async () => {
    await start({ max_body_bytes: 10, max_open: 1 });
    expect((await send("POST", "/v1/responses", {}, "x".repeat(11))).status).toBe(413);
    expect((await send("POST", "/v1/responses", { "transfer-encoding": "chunked" }, "x".repeat(11))).status).toBe(413);
    let release = () => {};
    onRequest = (_req, res) => void (release = () => res.end("late"));
    const first = send("GET", "/v1/models");
    await expect.poll(() => seen.length).toBe(1);
    expect((await send("GET", "/v1/models")).status).toBe(503);
    release();
    expect((await first).text).toBe("late");
    onRequest = (_req, res) => void res.end("ok");
    await expect.poll(async () => (await send("GET", "/v1/models")).status).toBe(200);
  });

  it("passes a stream on as it comes, and ends the request upstream when the client goes away", async () => {
    await start();
    let gone = false;
    onRequest = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
      res.once("close", () => (gone = true));
    };
    const answer = await new Promise<IncomingMessage>((resolve) => request({ socketPath: socket, method: "POST", path: "/v1/responses", headers: { authorization: `Bearer ${TOKEN}` } }, resolve).end("x"));
    expect(String(await new Promise((resolve) => answer.once("data", resolve)))).toBe("data: 1\n\n");
    answer.destroy();
    await expect.poll(() => gone).toBe(true);
  });

  it("does not follow or pass on a redirect", async () => {
    await start();
    onRequest = (_req, res) => void res.writeHead(307, { location: "https://other.example/" }).end();
    const answer = await send("GET", "/v1/models");
    expect(answer.status).toBe(502);
    expect(answer.headers).not.toHaveProperty("location");
    expect(seen).toHaveLength(1);
  });

  it("tries a refused request once more with a renewed key, and else keeps the text for the person until one works", async () => {
    const asked: string[] = [];
    let next: LoginAnswer = good("renewed-key-0123456789");
    await start({}, { refused: async (key) => (asked.push(key), next) });
    onRequest = (req, res) => void (req.headers.authorization === `Bearer ${KEY}` ? res.writeHead(401, { "www-authenticate": KEY }).end(`bad ${KEY}`) : res.end("ok"));
    expect(await send("POST", "/v1/responses", {}, "hello")).toMatchObject({ status: 200, text: "ok" });
    expect(seen.map((one) => one.body)).toEqual(["hello", "hello"]);
    expect(proxy.problem()).toBeNull();
    next = { problem: "log in again" };
    const refused = await send("GET", "/v1/models");
    expect(refused.status).toBe(401);
    expect(refused.text).toContain("log in again");
    expect(JSON.stringify(refused)).not.toContain(KEY);
    expect(proxy.problem()).toBe("log in again");
    expect(asked).toEqual([KEY, KEY]);
    next = good("renewed-key-0123456789");
    await send("GET", "/v1/models");
    expect(proxy.problem()).toBeNull();
  });

  it("answers with the text for the person when there is no login, and asks the host nothing", async () => {
    await start({}, { current: async () => ({ problem: "no login here" }) });
    const answer = await send("GET", "/v1/models");
    expect(answer.status).toBe(401);
    expect(answer.text).toContain("no login here");
    expect(seen).toEqual([]);
  });

  it("says nothing of the cause when the host cannot be reached", async () => {
    await start({ plain_target: { host: "127.0.0.1", port: 1 } });
    expect(await send("GET", "/v1/models")).toMatchObject({ status: 502, text: expect.stringContaining("no connection to the host of the model") });
  });
});
