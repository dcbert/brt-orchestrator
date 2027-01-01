import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import type { AccountIds, AgentLogin, StoredLogin } from "./agent-login.ts";

/**
 * The login proxy of one session. The program in the sandbox has a login that BRT made up; the proxy takes only requests
 * with exactly that token and puts the worker's key in its place. It runs in the runner's process, outside the sandbox.
 */
export interface ModelProxyOptions {
  // Where it listens. In a folder that only the runner's user can open.
  socket: string;
  // The made-up token of this session, and the made-up ids of the account.
  token: string;
  ids: AccountIds;
  host: string;
  // "GET /v1/models": nothing else is passed on.
  allow: readonly string[];
  login: AgentLogin;
  log?: (message: string) => void;
  max_open?: number;
  max_body_bytes?: number;
  // A request upstream with no data for this long is closed.
  idle_ms?: number;
  // Tests only: a fake host without TLS.
  plain_target?: { host: string; port: number };
}

export interface ModelProxy {
  // Set while the host refuses the login: a text for the person.
  problem(): string | null;
  close(): Promise<void>;
}

const MAX_OPEN = 16;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_HEADER_BYTES = 32 * 1024;
const IDLE_MS = 600_000;
const REQUEST_MS = 120_000;
const MAX_TOLD = 20;

// Not the global agent: with NODE_USE_ENV_PROXY that one sends the request, with the key, to a proxy.
const DIRECT = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 30_000 });

const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const DROP_REQUEST = new Set([...HOP, "authorization", "cookie", "host", "content-length", "expect", "x-api-key", "forwarded", "via"]);
const DROP_RESPONSE = new Set([...HOP, "set-cookie", "set-cookie2", "www-authenticate", "authorization", "location", "alt-svc", "clear-site-data"]);

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
const named = (headers: IncomingHttpHeaders): Set<string> => new Set((headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim()));

function requestHeaders(req: IncomingMessage, options: ModelProxyOptions, login: StoredLogin, length: number): OutgoingHttpHeaders {
  const skip = named(req.headers);
  const swap = (value: string): string => {
    let out = value;
    for (const which of ["user", "team"] as const) if (login.ids[which] !== undefined) out = out.replaceAll(options.ids[which], login.ids[which]);
    return out;
  };
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || DROP_REQUEST.has(name) || skip.has(name) || name.startsWith("x-forwarded-")) continue;
    headers[name] = Array.isArray(value) ? value.map(swap) : swap(value);
  }
  headers.host = options.host;
  headers.authorization = `Bearer ${login.key}`;
  if (length > 0 || req.method !== "GET") headers["content-length"] = length;
  return headers;
}

function responseHeaders(answer: IncomingMessage, key: string): OutgoingHttpHeaders {
  const skip = named(answer.headers);
  return Object.fromEntries(Object.entries(answer.headers).filter(([name, value]) => value !== undefined && !DROP_RESPONSE.has(name) && !skip.has(name) && !String(value).includes(key)));
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too_large"> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > limit) return resolve("too_large");
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        resolve("too_large");
      } else chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
    req.once("close", () => reject(new Error("the client went away")));
  });
}

export function startModelProxy(options: ModelProxyOptions): Promise<ModelProxy> {
  const expected = digest(`Bearer ${options.token}`);
  const allow = new Set(options.allow);
  const maxOpen = options.max_open ?? MAX_OPEN;
  const idleMs = options.idle_ms ?? IDLE_MS;
  const told = new Set<string>();
  let open = 0;
  let problem: string | null = null;

  const say = (res: ServerResponse, status: number, message: string) => {
    if (res.headersSent || res.destroyed) return void res.destroy();
    // The rest of a request that is refused is not read.
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error: { message, type: "brt_login_proxy" } }));
  };

  const tell = (what: string) => {
    if (told.has(what) || told.size >= MAX_TOLD || !/^[A-Z]{1,10} [\w/.-]{1,100}$/.test(what)) return;
    told.add(what);
    options.log?.(`the login proxy refused ${what}, which is not on its list`);
  };

  const ask = (req: IncomingMessage, res: ServerResponse, path: string, body: Buffer, login: StoredLogin): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      if (res.destroyed) return reject(new Error("the client went away"));
      const target = options.plain_target;
      const common = { method: req.method, path, headers: requestHeaders(req, options, login, body.length), setHost: false };
      const upstream = target ? httpRequest({ ...common, host: target.host, port: target.port }) : httpsRequest({ ...common, agent: DIRECT, host: options.host, port: 443, servername: options.host });
      const gone = () => upstream.destroy();
      res.once("close", gone);
      upstream.once("close", () => {
        res.off("close", gone);
        reject(new Error("closed without an answer"));
      });
      upstream.setTimeout(idleMs, () => upstream.destroy(new Error("timed out")));
      upstream.once("response", resolve);
      upstream.on("error", reject);
      upstream.on("upgrade", (_answer, socket: Socket) => {
        socket.destroy();
        reject(new Error("the host wanted another protocol"));
      });
      upstream.end(body);
    });

  const pass = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const given = req.headersDistinct.authorization ?? [];
    if (given.length !== 1 || !timingSafeEqual(digest(given[0] as string), expected)) return say(res, 403, "BRT: this request has not the login of this session");
    const url = req.url ?? "";
    const [path = "", ...query] = url.split("?");
    const what = `${req.method} ${path}`;
    if (!allow.has(what) || query.length > 1 || !/^[\w\-.~%&=+,:]{0,2048}$/.test(query[0] ?? "")) {
      tell(what);
      return say(res, 404, "BRT: the login proxy does not pass this request on");
    }
    if (open >= maxOpen) return say(res, 503, "BRT: too many requests to the model at the same time");
    open += 1;
    res.once("close", () => (open -= 1));
    const body = await readBody(req, options.max_body_bytes ?? MAX_BODY_BYTES);
    if (body === "too_large") return say(res, 413, "BRT: the request is too large");
    let now = await options.login.current();
    let answer: IncomingMessage | null = null;
    if ("login" in now) {
      answer = await ask(req, res, url, body, now.login);
      if (answer.statusCode === 401) {
        answer.destroy();
        answer = null;
        now = await options.login.refused(now.login.key);
        if ("login" in now) answer = await ask(req, res, url, body, now.login);
      }
    }
    if ("problem" in now || answer === null) {
      problem = "problem" in now ? now.problem : null;
      return say(res, 401, problem ?? "BRT: the login was not accepted");
    }
    const status = answer.statusCode ?? 502;
    if (status === 401) {
      answer.destroy();
      const after = await options.login.refused(now.login.key);
      problem = "problem" in after ? after.problem : null;
      return say(res, 401, problem ?? "BRT: the login was not accepted");
    }
    if (status < 200 || (status >= 300 && status < 400) || status > 599) {
      answer.destroy();
      return say(res, 502, `BRT: the host answered ${status}, which the login proxy does not pass on`);
    }
    if (status < 300) problem = null;
    answer.on("error", () => res.destroy());
    res.writeHead(status, responseHeaders(answer, now.login.key));
    res.flushHeaders();
    answer.pipe(res);
  };

  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES, headersTimeout: 30_000, requestTimeout: REQUEST_MS, keepAliveTimeout: 5_000 }, (req, res) => {
    req.on("error", () => undefined);
    res.on("error", () => undefined);
    // No error text of the request goes out: only what is known to hold no key.
    pass(req, res).catch(() => say(res, 502, "BRT: no connection to the host of the model"));
  });
  // Each holds a socket of the runner, also one that asks nothing.
  server.maxConnections = 4 * maxOpen;
  for (const event of ["upgrade", "connect"] as const) server.on(event, (_req: IncomingMessage, socket: Socket) => socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n"));
  server.on("clientError", (_err, socket) => socket.destroy());

  return new Promise((done, fail) => {
    rmSync(options.socket, { force: true });
    server.once("error", fail);
    server.listen(options.socket, () => {
      server.off("error", fail);
      server.on("error", () => undefined);
      chmodSync(options.socket, 0o600);
      server.unref();
      done({
        problem: () => problem,
        close: () =>
          new Promise<void>((closed) => {
            server.close(() => closed());
            server.closeAllConnections();
            rmSync(options.socket, { force: true });
          }),
      });
    });
  });
}
