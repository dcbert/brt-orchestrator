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
      host: "model.example",
      allow: ["GET /v1/models", "POST /v1/responses"],
      headers: { pass: ["accept", "content-type", "content-encoding", "x-model"], fixed: { "x-kind": "cli" }, user: ["x-userid"] },
      model: { request: "POST /v1/responses", max: 100 },
      probe: "/v1/probe",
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

  it("puts in the key and the headers of the login, and passes on only the headers on its list", async () => {
    await start();
    onRequest = (_req, res) => void res.writeHead(200, { "set-cookie": "a=b", "x-echo": `Bearer ${KEY}`, "alt-svc": "h3", "x-ok": "1" }).end("answer");
    const answer = await send("POST", "/v1/responses", { cookie: "c=d", "x-userid": "fake-user", "x-kind": "wrong", "x-model": "m1", "x-unknown": "1", accept: "x", connection: "accept", "accept-encoding": "gzip", "proxy-authorization": "x", "x-forwarded-for": "1", "x-api-key": "x" }, "hello");
    expect(answer).toMatchObject({ status: 200, text: "answer", headers: { "x-ok": "1" } });
    for (const name of ["set-cookie", "x-echo", "alt-svc"]) expect(answer.headers).not.toHaveProperty(name);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/v1/responses", body: "hello" });
    expect({ ...seen[0]?.headers, connection: "" }).toEqual({ connection: "", authorization: `Bearer ${KEY}`, host: "model.example", "x-userid": "real-user", "x-kind": "cli", "x-model": "m1", "accept-encoding": "identity", "content-length": "5" });
    expect(statSync(socket).mode & 0o777).toBe(0o600);
  });

  it("refuses every other token, path and method, and says which path once", async () => {
    await start();
    for (const authorization of [`Bearer ${TOKEN}x`, TOKEN, "", `Bearer ${KEY}`]) expect((await send("GET", "/v1/models", { authorization })).status).toBe(403);
    for (const [method, path] of [["GET", "/v1/user"], ["DELETE", "/v1/models"], ["GET", "/v1/models/"], ["GET", "//v1/models"], ["GET", "/v1/../v1/models"], ["GET", "/v1/%6dodels"], ["GET", "http://other.example/v1/models"], ["GET", "/v1/models?a=1"], ["GET", "/v1/user"]] as const) {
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

  it("holds no more than its limit for all open requests together", async () => {
    await start({ max_held_bytes: 10 });
    const waiting: (() => void)[] = [];
    onRequest = (_req, res) => void waiting.push(() => res.end("ok"));
    const first = send("POST", "/v1/responses", {}, "x".repeat(8));
    await expect.poll(() => seen.length).toBe(1);
    expect((await send("POST", "/v1/responses", {}, "x".repeat(3))).status).toBe(503);
    waiting[0]?.();
    expect((await first).status).toBe(200);
    onRequest = (_req, res) => void res.end("ok");
    expect((await send("POST", "/v1/responses", {}, "x".repeat(8))).status).toBe(200);
  });

  it("passes on how a body is compressed, and notes a header that it leaves out once and without its value", async () => {
    await start();
    for (const encoding of ["zstd", "gzip", "br", "deflate"]) await send("POST", "/v1/responses", { "content-encoding": encoding, "x-new": "the-value" }, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
    expect(seen.map((one) => one.headers["content-encoding"])).toEqual(["zstd", "gzip", "br", "deflate"]);
    expect(logs).toEqual(["the login proxy left out the header x-new, which it does not know"]);
    await send("POST", "/v1/responses", { "content-encoding": "other" }, "x");
    expect(seen.at(-1)?.headers).not.toHaveProperty("content-encoding");
    expect(logs.at(-1)).toContain("content-encoding");
  });

  const answerOf = (usd: number | null) => `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, ...(usd === null ? {} : { cost_in_usd_ticks: usd * 1e10 }) } } })}\n\n`;

  it("asks the model no more once its answers cost the limit, and says so", async () => {
    await start({ max_cost_usd: 0.5 });
    onRequest = (_req, res) => void res.end(answerOf(0.3));
    const all = [];
    for (let i = 0; i < 4; i += 1) all.push((await send("POST", "/v1/responses", {}, "x")).status);
    expect(all).toEqual([200, 200, 400, 400]);
    expect(proxy.over()).toBe("spent");
    expect(proxy.use()).toMatchObject({ requests: 2, counted: 2, cost_usd: 0.6 });
    expect((await send("GET", "/v1/models")).status).toBe(200);
  });

  it("takes another limit while it runs", async () => {
    await start({ max_cost_usd: 0.5 });
    onRequest = (_req, res) => void res.end(answerOf(0.3));
    proxy.limitCost(0.2);
    expect((await send("POST", "/v1/responses", {}, "x")).status).toBe(200);
    proxy.limitCost(0.4);
    expect((await send("POST", "/v1/responses", {}, "x")).status).toBe(200);
    expect((await send("POST", "/v1/responses", {}, "x")).status).toBe(400);
  });

  it("keeps the limit when answers do not tell their cost", async () => {
    await start({ max_cost_usd: 1 });
    onRequest = (_req, res) => void res.end(answerOf(null));
    for (let i = 0; i < 4; i += 1) expect((await send("POST", "/v1/responses", {}, "x")).status).toBe(200);
    expect((await send("POST", "/v1/responses", {}, "x")).status).toBe(400);
    expect(proxy.over()).toBe("unknown");
    await proxy.close();
    await start({ max_cost_usd: 1 });
    onRequest = (_req, res) => void res.end(answerOf(seen.at(-1)?.body === "dear" ? 0.6 : null));
    await send("POST", "/v1/responses", {}, "dear");
    await send("POST", "/v1/responses", {}, "x");
    expect((await send("POST", "/v1/responses", {}, "x")).status).toBe(400);
    expect(proxy.over()).toBe("spent");
  });

  it("counts no request that the host refused, and one that broke off", async () => {
    await start();
    for (const status of [503, 400, 302]) {
      onRequest = (_req, res) => void res.writeHead(status).end("no");
      await send("POST", "/v1/responses", {}, "x");
    }
    expect(proxy.use()).toMatchObject({ requests: 0, counted: 0 });
    onRequest = (req, res) => {
      res.writeHead(200).write("data: ");
      setTimeout(() => req.socket.destroy(), 20);
    };
    request({ socketPath: socket, method: "POST", path: "/v1/responses", headers: { authorization: `Bearer ${TOKEN}` } }, (res) => res.on("error", () => undefined).resume()).on("error", () => undefined).end("x");
    await expect.poll(() => seen.length).toBe(4);
    await expect.poll(() => proxy.use()).toMatchObject({ requests: 1, counted: 0 });
  });

  it("reads an answer of the model to its end when the client is gone, also after the end of the turn", async () => {
    await start({ max_open: 1 });
    let finish = () => {};
    onRequest = (_req, res) => {
      res.writeHead(200).write("data: {}\n\n");
      finish = () => res.end(answerOf(0.2));
    };
    const left = request({ socketPath: socket, method: "POST", path: "/v1/responses", headers: { authorization: `Bearer ${TOKEN}` } }, (res) => res.destroy());
    left.on("error", () => undefined).end("x");
    await expect.poll(() => seen.length).toBe(1);
    await expect.poll(() => left.closed).toBe(true);
    expect((await send("GET", "/v1/models")).status).toBe(503);
    proxy.endTurn();
    let answered = false;
    void proxy.answered.then(() => (answered = true));
    const closed = proxy.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(answered).toBe(false);
    expect(proxy.use()).toMatchObject({ requests: 1, counted: 0, open: 1 });
    finish();
    await closed;
    expect(answered).toBe(true);
    expect(proxy.use()).toMatchObject({ requests: 1, counted: 1, cost_usd: 0.2 });
  });

  it("asks the model nothing after the end of the turn", async () => {
    await start();
    proxy.endTurn();
    expect((await send("POST", "/v1/responses", {}, "x")).status).toBe(400);
    expect(proxy.use().requests).toBe(0);
    expect(proxy.over()).toBeNull();
    expect((await send("GET", "/v1/models")).status).toBe(200);
  });

  it("passes on only so many requests to the model", async () => {
    await start({ model: { request: "POST /v1/responses", max: 2 } });
    const all = [];
    for (let i = 0; i < 4; i += 1) all.push((await send("POST", "/v1/responses", {}, "x")).status);
    expect(all).toEqual([200, 200, 400, 400]);
    expect((await send("GET", "/v1/models")).status).toBe(200);
    expect(proxy.use().requests).toBe(2);
    expect(logs).toEqual([expect.stringContaining("no more requests to the model")]);
  });

  it("counts the usage that the answers of the host tell, in a stream cut anywhere and in one object", async () => {
    await start();
    const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 5 }, output_tokens: 7, cost_in_usd_ticks: 5e9 };
    const stream = `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { usage: null } })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { output: "é \"usage\"", usage } })}\n\n`;
    onRequest = async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const byte of Buffer.from(stream)) res.write(Buffer.from([byte]));
      res.end();
    };
    expect((await send("POST", "/v1/responses", {}, "x")).text).toBe(stream);
    expect(proxy.use()).toEqual({ requests: 1, counted: 1, open: 0, input_tokens: 100, output_tokens: 7, cost_usd: 0.5, dearest_usd: 0.5 });
    onRequest = (_req, res) => void res.end(JSON.stringify({ object: "response", usage: { input_tokens: 1, output_tokens: 1, cost_in_usd_ticks: 1e9 } }));
    await send("POST", "/v1/responses", {}, "x");
    onRequest = (_req, res) => void res.end('data: {"type":"response.completed","usage"');
    await send("POST", "/v1/responses", {}, "x");
    expect(proxy.use()).toEqual({ requests: 3, counted: 2, open: 0, input_tokens: 101, output_tokens: 8, cost_usd: 0.6, dearest_usd: 0.5 });
  });

  describe("with chat completions", () => {
    const PATH = "/v1/chat/completions";
    const usage = { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400 } };
    const chat = (over: Partial<ModelProxyOptions> = {}, login: Partial<AgentLogin> = {}) =>
      start({ allow: [`POST ${PATH}`], model: { request: `POST ${PATH}`, max: 100 }, probe: undefined as never, chat: { model: "m1", prices: { input: 100, cached: 10, output: 1000 } }, ...over }, login);
    const ask = (body: object = {}) => send("POST", PATH, {}, JSON.stringify({ model: "m1", stream: true, messages: [], ...body }));
    const stream = (...events: object[]): RequestListener => (_req, res) => void res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
    // 600 new, 400 cached and 100 written tokens at these prices.
    const USD = 0.06 + 0.004 + 0.1;

    it("sends only the model of the worker on, and computes the cost of each answer until the limit", async () => {
      await chat({ max_cost_usd: 0.3 });
      onRequest = stream({ choices: [], usage: null }, { choices: [], usage });
      expect((await ask({ model: "dear" })).status).toBe(400);
      expect(seen).toHaveLength(0);
      expect((await ask({ service_tier: "priority" })).text).toContain("[DONE]");
      expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ model: "m1", stream: true, messages: [], stream_options: { include_usage: true } });
      expect((await ask()).status).toBe(200);
      expect((await ask()).status).toBe(400);
      expect(proxy.over()).toBe("spent");
      const use = proxy.use();
      expect(use).toMatchObject({ requests: 2, counted: 2, input_tokens: 2000, cached_tokens: 800, output_tokens: 200, computed: true });
      expect(use.cost_usd).toBeCloseTo(2 * USD, 10);
    });

    it("counts an answer without a usage as one whose cost is not known, but not when the model is free", async () => {
      await chat({ max_cost_usd: 1 });
      onRequest = stream({ choices: [] });
      for (let i = 0; i < 4; i += 1) await ask();
      expect((await ask()).status).toBe(400);
      expect(proxy.over()).toBe("unknown");
      expect(proxy.use()).toMatchObject({ requests: 4, counted: 0 });
      await proxy.close();
      await chat({ max_cost_usd: 1, chat: { model: "m1", prices: "free" } });
      for (let i = 0; i < 6; i += 1) expect((await ask()).status).toBe(200);
      expect(proxy.use()).toMatchObject({ requests: 6, counted: 6, cost_usd: 0 });
      onRequest = stream({ usage });
      await ask();
      expect(proxy.use()).toMatchObject({ requests: 7, counted: 7, input_tokens: 1000, cost_usd: 0 });
    });

    it("ends the request to a free model when the client is gone, and reads the answer of one that costs money to its end", async () => {
      for (const free of [true, false]) {
        await proxy?.close();
        await chat(free ? { chat: { model: "m1", prices: "free" } } : {});
        let gone = false;
        let finish = () => {};
        onRequest = (_req, res) => {
          res.once("close", () => (gone = !res.writableFinished));
          res.write("data: {}\n\n");
          finish = () => void res.end(`data: ${JSON.stringify({ usage })}\n\n`);
        };
        await new Promise<void>((resolve) => {
          const req = request({ socketPath: socket, method: "POST", path: PATH, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
            res.on("error", () => undefined).once("data", () => resolve(void req.destroy()));
          });
          req.on("error", () => undefined).end(JSON.stringify({ model: "m1", messages: [] }));
        });
        if (free) await expect.poll(() => gone).toBe(true);
        else {
          finish();
          await expect.poll(() => proxy.use().counted).toBe(1);
        }
        expect(proxy.use()).toMatchObject({ requests: 1, counted: 1, open: free ? expect.any(Number) : 0 });
      }
    });

    it("sends no login when the service has none, takes each 401 for a login that is refused, and is silent about known headers", async () => {
      await chat({ headers: { pass: ["accept"], fixed: {}, user: [], known: ["x-known"] } }, { current: async () => good(""), refused: async () => ({ problem: "set a key" }) });
      onRequest = (_req, res) => void res.writeHead(401).end();
      const answer = await send("POST", PATH, { "x-known": "1", "x-other": "1" }, JSON.stringify({ model: "m1", messages: [] }));
      expect(answer.status).toBe(401);
      expect(answer.text).toContain("set a key");
      expect(proxy.problem()).toBe("set a key");
      expect(seen[0]?.headers).not.toHaveProperty("authorization");
      expect(logs).toEqual([expect.stringContaining("x-other")]);
    });

    it("gives up after five failures in a row, since opencode would ask without an end", async () => {
      await chat();
      onRequest = (_req, res) => void res.writeHead(503).end("busy");
      const all = [];
      for (let i = 0; i < 4; i += 1) all.push((await ask()).status);
      onRequest = stream({ usage });
      all.push((await ask()).status);
      onRequest = (req) => void req.socket.destroy();
      for (let i = 0; i < 5; i += 1) all.push((await ask()).status);
      expect(all).toEqual([503, 503, 503, 503, 200, 502, 502, 502, 502, 400]);
    });
  });

  it("does not take a 401 for the end of the login when the host accepts the login in a request of its own", async () => {
    const asked: string[] = [];
    await start({}, { refused: async (key) => (asked.push(key), { problem: "log in again" }) });
    onRequest = (req, res) => void res.writeHead(req.url === "/v1/probe" ? 200 : 401).end("no");
    for (let i = 0; i < 3; i += 1) {
      const answer = await send("POST", "/v1/responses", { "x-model": "wrong" }, "x");
      expect(answer.status).toBe(400);
      expect(answer.text).not.toContain("log in");
    }
    expect(asked).toEqual([]);
    expect(proxy.problem()).toBeNull();
    const probes = seen.filter((one) => one.url === "/v1/probe");
    expect(probes).toHaveLength(1);
    expect(probes[0]?.headers).not.toHaveProperty("x-model");
  });

  it("renews nothing when it cannot tell whether the login is good", async () => {
    const asked: string[] = [];
    await start({}, { refused: async (key) => (asked.push(key), { problem: "log in again" }) });
    onRequest = (req, res) => void (req.url === "/v1/probe" ? req.socket.destroy() : res.writeHead(401).end());
    expect((await send("GET", "/v1/models")).status).toBe(502);
    expect(asked).toEqual([]);
    expect(proxy.problem()).toBeNull();
  });

  it("passes a stream on as it comes, and ends a request that costs nothing when the client goes away", async () => {
    await start();
    let gone = false;
    onRequest = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
      res.once("close", () => (gone = true));
    };
    const answer = await new Promise<IncomingMessage>((resolve) => request({ socketPath: socket, method: "GET", path: "/v1/models", headers: { authorization: `Bearer ${TOKEN}` } }, resolve).end());
    expect(String(await new Promise((resolve) => answer.once("data", resolve)))).toBe("data: 1\n\n");
    answer.destroy();
    await expect.poll(() => gone).toBe(true);
  });

  it("takes the key out of an error text of the host, also when it is long", async () => {
    await start();
    onRequest = (_req, res) => void res.writeHead(400, { "x-note": KEY, "content-type": "text/plain" }).end(`no: Bearer ${KEY}, ü`);
    const answer = await send("POST", "/v1/responses", {}, "x");
    expect(answer).toMatchObject({ status: 400, text: "no: Bearer [the key], ü", headers: { "content-type": "text/plain" } });
    expect(answer.headers).not.toHaveProperty("x-note");
    onRequest = (_req, res) => void res.writeHead(500).end(`${"x".repeat(64 * 1024 - 20)}${KEY}${"y".repeat(1e6)}`);
    const long = await send("POST", "/v1/responses", {}, "x");
    expect(long.status).toBe(500);
    expect(long.text).not.toContain("real-");
    expect(long.text.length).toBeGreaterThan(60_000);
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
    expect(seen.map((one) => [one.url, one.body])).toEqual([["/v1/responses", "hello"], ["/v1/probe", ""], ["/v1/responses", "hello"]]);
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
