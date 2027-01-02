import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentLogin, StoredLogin } from "./agent-login.ts";
import type { ModelUse } from "./agent-process.ts";
import { MAX_CHAT_BYTES, chatBody, chatReader, type ChatRules } from "./chat-completions.ts";
import { PublicHttpError, requestTo, type ModelTarget } from "./opencode.ts";

/**
 * The login proxy of one session. The program in the sandbox has a login that BRT made up; the proxy takes only requests
 * with exactly that token and puts the worker's key in its place. It runs in the runner's process, outside the sandbox.
 */
export interface ModelProxyOptions {
  // Where it listens. In a folder that only the runner's user can open.
  socket: string;
  // The made-up token of this session.
  token: string;
  // The value of the Host header, and the host itself when there is no target.
  host: string;
  // Default: port 443 of the host, with TLS.
  target?: ModelTarget;
  // "GET /v1/models": nothing else is passed on.
  allow: readonly string[];
  headers: ModelHeaders;
  // Which of `allow` asks the model, and how many of them one launch of the agent gets.
  model: { request: string; max: number };
  // A path to GET that shows whether the host accepts a login, and costs nothing. Absent: each 401 counts as the end of it.
  probe?: string;
  // The model is asked with the chat completions of OpenAI, and the cost is computed here. Absent: as Grok Build asks it.
  chat?: ChatRules;
  login: AgentLogin;
  // Once the answers of the host cost this much, no more requests to the model are passed on.
  max_cost_usd?: number;
  log?: (message: string) => void;
  max_open?: number;
  max_body_bytes?: number;
  // Of all open requests together.
  max_held_bytes?: number;
  // A request upstream with no data for this long is closed.
  idle_ms?: number;
  // Tests only: a fake host without TLS.
  plain_target?: { host: string; port: number };
}

/** The headers of a request that go to the host. Every other one is left out. */
export interface ModelHeaders {
  pass: readonly string[];
  // What belongs to the login, as the program itself sends it. Always set here, never taken from the request.
  fixed: Readonly<Record<string, string>>;
  // The id of the account, put in where the request has the header.
  user: readonly string[];
  // Left out without a note in the log.
  known?: readonly string[];
}

export interface ModelProxy {
  use(): ModelUse;
  over(): "spent" | "unknown" | null;
  limitCost(usd: number): void;
  endTurn(): void;
  // Set while the host refuses the login: a text for the person.
  problem(): string | null;
  close(): Promise<void>;
  // Resolves after close(), when no answer of the model is open any more.
  answered: Promise<void>;
}

const MAX_OPEN = 16;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
// In the memory of the runner, which all its sessions share.
const MAX_HELD_BYTES = 64 * 1024 * 1024;
// One event of an answer. The one that tells the usage repeats the whole answer.
const MAX_EVENT_CHARS = 8 * 1024 * 1024;
// After the end: how long close() waits for the answers that are still coming, and how long they may come after that.
const LAST_ANSWERS_MS = 3_000;
const LATE_ANSWERS_MS = 600_000;
const MAX_UNTOLD = 3;
const ENCODINGS = ["zstd", "gzip", "br", "deflate"];
// Headers that say nothing to the host, or that the proxy sets itself.
const KNOWN = new Set(["connection", "keep-alive", "host", "authorization", "content-length", "transfer-encoding", "accept-encoding", "cookie"]);
const PROBE_MS = 15_000;
const PROBE_KEPT_MS = 30_000;
const MAX_HEADER_BYTES = 32 * 1024;
const IDLE_MS = 600_000;
const REQUEST_MS = 120_000;
const MAX_TOLD = 20;
const MAX_ERROR_BYTES = 64 * 1024;
const ERROR_MS = 10_000;
// opencode asks a host that is down again and again, without an end.
const MAX_FAILED = 5;

const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const DROP_RESPONSE = new Set([...HOP, "set-cookie", "set-cookie2", "www-authenticate", "authorization", "location", "alt-svc", "clear-site-data"]);

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
const named = (headers: IncomingHttpHeaders): Set<string> => new Set((headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim()));

function requestHeaders(req: IncomingMessage, options: ModelProxyOptions, login: StoredLogin, length: number): OutgoingHttpHeaders {
  const skip = named(req.headers);
  const headers: OutgoingHttpHeaders = {};
  for (const name of options.headers.pass) {
    const value = req.headers[name];
    if (typeof value !== "string" || skip.has(name) || !/^[\x20-\x7e]{0,512}$/.test(value) || (name === "content-encoding" && !ENCODINGS.includes(value))) continue;
    headers[name] = value;
  }
  for (const name of options.headers.user) if (req.headers[name] !== undefined && login.ids.user !== undefined) headers[name] = login.ids.user;
  Object.assign(headers, loginHeaders(options, login));
  if (length > 0 || req.method !== "GET") headers["content-length"] = length;
  return headers;
}

// identity: the usage is read from the answer.
const loginHeaders = (options: ModelProxyOptions, login: StoredLogin): OutgoingHttpHeaders => ({ ...options.headers.fixed, "accept-encoding": "identity", host: options.host, ...(login.key === "" ? {} : { authorization: `Bearer ${login.key}` }) });

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const fields = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
// The unit of xAI: 10^10 of them are 1 USD.
const TICKS_PER_USD = 1e10;

// Adds the usage that an answer of the model tells: in its last event, or in the one object of an answer without events.
// Counted only with its cost.
function countUsage(answer: IncomingMessage, use: ModelUse, told: (usd: number) => void, chat?: ChatRules): void {
  const decoder = new StringDecoder("utf8");
  let line = "";
  let skipping = false;
  let done = false;
  const reader =
    chat &&
    chatReader(chat.prices, ({ input, cached, output, usd }) => {
      told(usd);
      if (chat.prices !== "free") use.counted += 1;
      use.input_tokens += input;
      use.cached_tokens = (use.cached_tokens ?? 0) + cached;
      use.output_tokens += output;
      use.cost_usd += usd;
    });
  const look = (text: string) => {
    const json = text.startsWith("data:") ? text.slice(5) : text;
    if (reader) return reader.event(json);
    if (done || !json.includes('"usage"')) return;
    try {
      const event = fields(JSON.parse(json));
      const response = event.type === undefined || event.object === "response" ? event : /^response\.(completed|incomplete|failed)$/.test(String(event.type)) ? fields(event.response) : {};
      if (typeof response.usage !== "object" || response.usage === null) return;
      const usage = fields(response.usage);
      const ticks = usage.cost_in_usd_ticks;
      if (typeof ticks !== "number" || !Number.isFinite(ticks) || ticks <= 0) return;
      done = true;
      told(ticks / TICKS_PER_USD);
      use.counted += 1;
      use.input_tokens += count(usage.input_tokens);
      use.output_tokens += count(usage.output_tokens);
      use.cost_usd += ticks / TICKS_PER_USD;
    } catch {
      // Not a whole event: stays uncounted, which `requests` shows.
    }
  };
  answer.on("data", (chunk: Buffer) => {
    const parts = decoder.write(chunk).split("\n");
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        if (!skipping) look(line);
        line = "";
        skipping = false;
      }
      if (skipping) continue;
      if (line.length + part.length > MAX_EVENT_CHARS) {
        line = "";
        skipping = true;
      } else line += part;
    }
  });
  answer.once("end", () => {
    look(line);
    reader?.end();
  });
}

function responseHeaders(answer: IncomingMessage, key: string): OutgoingHttpHeaders {
  const skip = named(answer.headers);
  return Object.fromEntries(Object.entries(answer.headers).filter(([name, value]) => value !== undefined && !DROP_RESPONSE.has(name) && !skip.has(name) && (key === "" || !String(value).includes(key))));
}

// An answer that is an error, whole or its first part, without the key: a host can repeat the headers of a request in it.
function errorText(answer: IncomingMessage, key: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (cut: boolean) => {
      clearTimeout(timer);
      if ((answer.headers["content-encoding"] ?? "identity") !== "identity") return resolve(Buffer.alloc(0));
      let text = Buffer.concat(chunks).toString("latin1");
      if (key !== "") {
        for (const form of new Set([key, JSON.stringify(key).slice(1, -1)])) text = text.replaceAll(form, "[the key]");
        // The first half of the key can be at the cut.
        if (cut) text = text.slice(0, Math.max(0, text.length - 2 * key.length));
      }
      resolve(Buffer.from(text, "latin1"));
    };
    const timer = setTimeout(() => answer.destroy(), ERROR_MS);
    answer.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if ((size += chunk.length) > MAX_ERROR_BYTES) answer.destroy();
    });
    answer.once("end", () => done(false));
    answer.once("close", () => done(true));
    // An answer of the model is paused.
    answer.resume();
  });
}

type Refused = { status: 413 | 503; message: string };
const TOO_LARGE: Refused = { status: 413, message: "BRT: the request is too large" };
const NO_ROOM: Refused = { status: 503, message: "BRT: the open requests to the model are too large together" };

// take: false when the bytes do not fit beside the other open requests.
function readBody(req: IncomingMessage, limit: number, take: (bytes: number) => boolean): Promise<Buffer[] | Refused> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > limit) return resolve(TOO_LARGE);
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    const refuse = (why: Refused) => {
      refused = true;
      chunks.length = 0;
      resolve(why);
    };
    req.on("data", (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > limit) refuse(TOO_LARGE);
      else if (!take(chunk.length)) refuse(NO_ROOM);
      else chunks.push(chunk);
    });
    req.once("end", () => resolve(chunks));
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
  const use: ModelUse = { requests: 0, counted: 0, open: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, dearest_usd: 0, ...(options.chat ? { computed: true as const } : {}) };
  const free = options.chat?.prices === "free";
  const target = options.plain_target ? { ...options.plain_target, tls: false } : (options.target ?? { host: options.host, port: 443, tls: true });
  // One after the other, without a good answer between them.
  let failed = 0;
  const maxHeld = options.max_held_bytes ?? MAX_HELD_BYTES;
  let held = 0;
  let open = 0;
  let problem: string | null = null;
  // Passed on to the model, whatever the host answered.
  let passed = 0;
  let full = false;
  let over: "spent" | "unknown" | null = null;
  let turnEnded = false;
  let closed = false;
  let allAnswered = () => {};
  const answered = new Promise<void>((resolve) => (allAnswered = resolve));
  // Requests to the model whose answer has not ended.
  const coming = new Set<ClientRequest>();
  // The answers that ended and did not tell their cost.
  let untold = 0;
  let maxCost = options.max_cost_usd;

  const say = (res: ServerResponse, status: number, message: string) => {
    if (res.headersSent || res.destroyed) return void res.destroy();
    // The rest of a request that is refused is not read.
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error: { message, type: "brt_login_proxy" } }));
  };

  const dropped = (req: IncomingMessage) => {
    for (const name of Object.keys(req.headers)) {
      if (KNOWN.has(name) || options.headers.pass.includes(name) || options.headers.user.includes(name) || options.headers.fixed[name] !== undefined || options.headers.known?.includes(name)) continue;
      tellHeader(name);
    }
    const encoding = req.headers["content-encoding"];
    if (encoding !== undefined && !ENCODINGS.includes(encoding)) tellHeader("content-encoding");
  };
  const tellHeader = (name: string) => {
    if (told.has(name) || told.size >= MAX_TOLD || !/^[a-z0-9-]{1,60}$/.test(name)) return;
    told.add(name);
    options.log?.(`the login proxy left out the header ${name}, which it does not know`);
  };

  const budget = (): "spent" | "unknown" | null => {
    if (maxCost === undefined) return null;
    // A line that breaks once is no reason to end a turn: such an answer counts as the dearest one so far.
    if (untold > MAX_UNTOLD) return "unknown";
    return use.cost_usd + untold * use.dearest_usd >= maxCost ? "spent" : null;
  };

  const tell = (what: string) => {
    if (told.has(what) || told.size >= MAX_TOLD || !/^[A-Z]{1,10} [\w/.-]{1,100}$/.test(what)) return;
    told.add(what);
    options.log?.(`the login proxy refused ${what}, which is not on its list`);
  };

  const connect = (method: string | undefined, path: string, headers: OutgoingHttpHeaders): ClientRequest => requestTo(target, { method, path, headers, setHost: false });

  // The host works on a request to the model, and takes money for it, also when the client is gone. So its answer is read
  // to the end. A model that costs nothing is a local one, which is free again when its request ends.
  const ask = (req: IncomingMessage, res: ServerResponse, path: string, body: readonly Buffer[], login: StoredLogin, model: boolean): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      if (res.destroyed) return reject(new Error("the client went away"));
      const upstream = connect(req.method, path, requestHeaders(req, options, login, body.reduce((sum, chunk) => sum + chunk.length, 0)));
      const gone = () => upstream.destroy();
      let status: number | null = null;
      if (model) {
        coming.add(upstream);
        use.requests += 1;
        if (free) use.counted += 1;
      }
      if (!model || free) res.once("close", gone);
      upstream.once("close", () => {
        res.off("close", gone);
        reject(new Error("closed without an answer"));
        if (!model) return;
        coming.delete(upstream);
        const refused = status === null ? !upstream.writableFinished : status >= 300;
        if (refused) {
          use.requests -= 1;
          if (free) use.counted -= 1;
        } else if (!free && !costTold.has(upstream)) untold += 1;
        if (closed && coming.size === 0) allAnswered();
      });
      upstream.setTimeout(idleMs, () => upstream.destroy(new Error("timed out")));
      upstream.once("response", (answer) => {
        status = answer.statusCode ?? 502;
        // Held until it goes on to the client: the first listener would start it before that.
        if (model) answer.pause();
        if (model && status >= 200 && status < 300) countUsage(answer, use, (usd) => {
          costTold.add(upstream);
          use.dearest_usd = Math.max(use.dearest_usd, usd);
        }, options.chat);
        resolve(answer);
      });
      upstream.on("error", reject);
      upstream.on("upgrade", (_answer, socket: Socket) => {
        socket.destroy();
        reject(new Error("the host wanted another protocol"));
      });
      for (const chunk of body) upstream.write(chunk);
      upstream.end();
    });
  const costTold = new WeakSet<ClientRequest>();

  // Whether the host refuses the login itself, asked with a request that nothing in the sandbox had a part in. Anything
  // but a 401 speaks for the login, and no answer for nothing.
  const probes = new Map<string, { at: number; refused: Promise<boolean | null> }>();
  const loginRefused = (login: StoredLogin): Promise<boolean | null> => {
    const { probe } = options;
    if (probe === undefined) return Promise.resolve(true);
    const id = digest(login.key).toString("hex");
    const last = probes.get(id);
    if (last && performance.now() - last.at < PROBE_KEPT_MS) return last.refused;
    const refused = new Promise<boolean | null>((resolve) => {
      const upstream = connect("GET", probe, { accept: "*/*", ...loginHeaders(options, login) });
      upstream.setTimeout(PROBE_MS, () => upstream.destroy());
      upstream.once("response", (answer) => {
        answer.destroy();
        resolve(answer.statusCode === 401);
      });
      upstream.on("error", () => resolve(null));
      upstream.once("close", () => resolve(null));
      upstream.end();
    });
    probes.set(id, { at: performance.now(), refused });
    return refused;
  };

  const pass = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const given = req.headersDistinct.authorization ?? [];
    if (given.length !== 1 || !timingSafeEqual(digest(given[0] as string), expected)) return say(res, 403, "BRT: this request has not the login of this session");
    const path = req.url ?? "";
    const what = `${req.method} ${path}`;
    if (!allow.has(what)) {
      tell(what.split("?")[0] as string);
      return say(res, 404, "BRT: the login proxy does not pass this request on");
    }
    if (Math.max(open, coming.size) >= maxOpen) return say(res, 503, "BRT: too many requests to the model at the same time");
    const model = what === options.model.request;
    if (model && turnEnded) return say(res, 400, "BRT: the turn has ended, so the model is not asked any more");
    const spent = model ? budget() : null;
    if (spent !== null) {
      over ??= spent;
      return say(res, 400, "BRT: the cost limit of this session is reached, so the model is not asked any more");
    }
    if (model && passed >= options.model.max) {
      if (!full) options.log?.(`the login proxy passes on no more requests to the model in this turn: it had ${options.model.max}`);
      full = true;
      return say(res, 400, `BRT: this turn had its ${options.model.max} requests to the model, and gets no more`);
    }
    if (model) passed += 1;
    dropped(req);
    open += 1;
    res.once("close", () => (open -= 1));
    let mine = 0;
    try {
      const body = await readBody(req, options.max_body_bytes ?? (options.chat ? MAX_CHAT_BYTES : MAX_BODY_BYTES), (bytes) => {
        if (held + bytes > maxHeld) return false;
        held += bytes;
        mine += bytes;
        return true;
      });
      if (!Array.isArray(body)) return say(res, body.status, body.message);
      const sent = model && options.chat ? chatBody(body, options.chat) : body;
      if (typeof sent === "string") return say(res, 400, sent);
      await forward(req, res, path, Buffer.isBuffer(sent) ? [sent] : sent, model);
    } finally {
      held -= mine;
    }
  };

  const forward = async (req: IncomingMessage, res: ServerResponse, path: string, body: readonly Buffer[], model: boolean): Promise<void> => {
    let now = await options.login.current();
    for (let round = 0; "login" in now; round += 1) {
      const { login } = now;
      const answer = await ask(req, res, path, body, login, model).catch((err: unknown) => {
        if (err instanceof PublicHttpError) return err.message;
        if (options.chat && !res.destroyed && ++failed >= MAX_FAILED) return null;
        throw err;
      });
      if (answer === null) return say(res, 400, `BRT: no connection to the host of the model, ${failed} times in a row`);
      if (typeof answer === "string") return say(res, 400, `BRT: ${answer}`);
      const status = answer.statusCode ?? 502;
      if (status < 500) failed = 0;
      else if (options.chat && ++failed >= MAX_FAILED) {
        answer.destroy();
        return say(res, 400, `BRT: the host of the model answered with an error ${failed} times in a row, the last one is ${status}`);
      }
      if (status === 401) {
        answer.destroy();
        const refused = await loginRefused(login);
        if (refused !== true) {
          // Not a 401: the program would take its login for ended.
          if (refused === false) problem = null;
          return refused === false
            ? say(res, 400, "BRT: the host refused this request, and not because of the login of the worker")
            : say(res, 502, "BRT: the host refused this request, and did not answer whether the login of the worker is good");
        }
        now = await options.login.refused(login.key);
        // A second new key in one request would be a loop.
        if (round > 0 && "login" in now) return say(res, 502, "BRT: the host refused the login, which was renewed just now");
        continue;
      }
      if (status < 200 || (status >= 300 && status < 400) || status > 599) {
        answer.destroy();
        return say(res, 502, `BRT: the host answered ${status}, which the login proxy does not pass on`);
      }
      if (status < 300) problem = null;
      if (status >= 400) {
        answer.on("error", () => undefined);
        const text = await errorText(answer, login.key);
        const headers = { ...responseHeaders(answer, login.key), "content-length": text.length };
        delete headers["content-encoding"];
        if (res.destroyed) return;
        res.writeHead(status, headers);
        return void res.end(text);
      }
      answer.on("error", () => res.destroy());
      if (model) {
        res.once("close", () => {
          answer.unpipe(res);
          answer.resume();
        });
        if (res.destroyed) return void answer.resume();
      }
      res.writeHead(status, responseHeaders(answer, login.key));
      res.flushHeaders();
      answer.pipe(res);
      return;
    }
    problem = now.problem;
    say(res, 401, problem);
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
        use: () => ({ ...use, open: [...coming].filter((one) => !costTold.has(one)).length }),
        limitCost: (usd) => void (maxCost = usd),
        over: () => over,
        answered,
        endTurn: () => void (turnEnded = true),
        async close() {
          turnEnded = true;
          await new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
            rmSync(options.socket, { force: true });
          });
          closed = true;
          if (coming.size === 0) allAnswered();
          const until = performance.now() + LAST_ANSWERS_MS;
          while (coming.size > 0 && performance.now() < until) await sleep(20);
          if (coming.size === 0) return;
          for (const upstream of coming) {
            if (upstream.socket) upstream.socket.unref();
            else upstream.once("socket", (late) => late.unref());
          }
          setTimeout(() => {
            for (const upstream of coming) upstream.destroy();
          }, LATE_ANSWERS_MS).unref();
        },
      });
    });
  });
}
