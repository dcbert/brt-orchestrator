import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns";
import { Agent as HttpAgent, request as httpRequest, type ClientRequest, type RequestOptions } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";
import { real, within, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import type { AgentLogin, LoginAnswer } from "./agent-login.ts";
import type { Prices } from "./chat-completions.ts";

// What the owner of the worker sets for opencode: one model of one service that speaks the chat completions of OpenAI.

export interface OpencodeSettings {
  url: URL;
  // Without a slash at its end. "" when the address has no path.
  base: string;
  model: string;
  key_file?: string;
  prices: Prices;
}

const DOC = "See docs/guides/coding-agents.md";
const MODEL = /^[A-Za-z0-9][\w.:/@-]{0,189}$/;
const MAX_PRICE = 100_000;
const MAX_KEY_BYTES = 16 * 1024;

const missing = (names: string[]): string => `opencode needs to know its model: set ${names.join(", ")} for the worker. ${DOC}`;

function readPrices(text: string): Prices | null {
  if (text === "free") return "free";
  const parts = text.split(",").map((part) => part.trim());
  if (parts.length !== 3 || !parts.every((part) => /^\d+(\.\d+)?$/.test(part) && Number(part) <= MAX_PRICE)) return null;
  const [input, cached, output] = parts.map(Number) as [number, number, number];
  return input + cached + output === 0 ? "free" : { input, cached, output };
}

// Where a key file can be. Sandboxes show `tools` of the home folder, and nothing of the state folder but its runs.
export interface KeyPlace {
  home: string;
  state: string;
  tools: readonly string[];
}

export function keyPlace(home: string, stateDir: string, sandbox: ResolvedSandbox | null): KeyPlace {
  const tools = [...(sandbox?.context.home_read ?? []), ...(sandbox?.context.home_cache ?? [])];
  return { home: real(home), state: real(stateDir), tools: tools.map((rel) => real(join(home, rel))) };
}

// A file that only its own mount hides is readable again when another one takes its name, as an editor does.
function keyFileHidden(file: string, { home, state, tools }: KeyPlace): boolean {
  return [join(real(dirname(file)), basename(file)), real(file)].every((path) => (within(state, path) ? !within(join(state, "runs"), path) : within(home, path) && !tools.some((dir) => within(dir, path))));
}

export function opencodeSettings(env: NodeJS.ProcessEnv, place: KeyPlace): OpencodeSettings | { problem: string } {
  const { BRT_OPENCODE_URL: address, BRT_OPENCODE_MODEL: model, BRT_OPENCODE_PRICES: price, BRT_OPENCODE_KEY_FILE: file } = env;
  if (!address || !model || !price) return { problem: missing([...(address ? [] : ["BRT_OPENCODE_URL"]), ...(model ? [] : ["BRT_OPENCODE_MODEL"]), ...(price ? [] : ['BRT_OPENCODE_PRICES ("free", or USD per million tokens as input,cached,output)'])]) };
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url === null || !["http:", "https:"].includes(url.protocol) || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || !/^[\w/.~-]*$/.test(url.pathname)) {
    return { problem: `BRT_OPENCODE_URL must be an http or https address such as http://127.0.0.1:8080/v1, without a login or a query. ${DOC}` };
  }
  if (!MODEL.test(model)) return { problem: `BRT_OPENCODE_MODEL is not a valid name of a model. ${DOC}` };
  const prices = readPrices(price.trim());
  if (prices === null) return { problem: `BRT_OPENCODE_PRICES must be "free", or three numbers in USD per million tokens: input,cached,output. ${DOC}` };
  if (file && !isAbsolute(file)) return { problem: "BRT_OPENCODE_KEY_FILE must be a full path" };
  if (file && !keyFileHidden(file, place)) return { problem: `BRT_OPENCODE_KEY_FILE must be below the home folder of the worker, such as ~/.config/brt/opencode.key, or below its state folder, and not in a folder that a run can read, such as ~/.cache. ${DOC}` };
  const { host, tls } = opencodeTarget({ url });
  if (!tls && isIP(host) !== 0 && !isLocal(host)) return { problem: publicHttp(url.host) };
  return { url, base: url.pathname.replace(/\/+$/, ""), model, prices, ...(file ? { key_file: file } : {}) };
}

// The text of an error of the file system names the file and not what is in it, but nothing of it is passed on.
function readKey(file: string): { key: string } | { problem: string } {
  const bad = (why: string) => ({ problem: `The key file of opencode (BRT_OPENCODE_KEY_FILE) ${why}` });
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return bad("is missing, or the runner's user cannot read it");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_KEY_BYTES) return bad("is not a small file with one key");
    if ((info.mode & 0o077) !== 0) return bad("can be read by other users: set its mode to 600");
    const key = readFileSync(fd, "utf8").trim();
    return /^[\x21-\x7e]+$/.test(key) ? { key } : bad("does not hold one key on one line");
  } catch {
    return bad("cannot be read");
  } finally {
    closeSync(fd);
  }
}

export const opencodeKeyRefused = (settings: OpencodeSettings): string =>
  settings.key_file === undefined ? "The model service of opencode wants a key: set BRT_OPENCODE_KEY_FILE for the worker." : "The model service of opencode did not accept the key of the worker (BRT_OPENCODE_KEY_FILE).";

/** The key is read at each request, so a new one works without a restart. */
export function opencodeLogin(settings: OpencodeSettings): AgentLogin {
  const current = (): LoginAnswer => {
    if (settings.key_file === undefined) return { login: { key: "", ids: {}, renewable: false } };
    const read = readKey(settings.key_file);
    return "problem" in read ? read : { login: { key: read.key, ids: {}, renewable: false } };
  };
  return {
    current: async () => current(),
    async refused(key) {
      const now = current();
      return "login" in now && now.login.key === key ? { problem: opencodeKeyRefused(settings) } : now;
    },
  };
}

/** Where the login proxy connects to. */
export interface ModelTarget {
  host: string;
  port: number;
  tls: boolean;
}

export function opencodeTarget({ url }: Pick<OpencodeSettings, "url">): ModelTarget {
  const tls = url.protocol === "https:";
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port === "" ? (tls ? 443 : 80) : Number(url.port), tls };
}

// The addresses that plain http may go to.
const LOCAL = new BlockList();
for (const [net, bits] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16], ["100.64.0.0", 10]] as const) LOCAL.addSubnet(net, bits, "ipv4");
LOCAL.addAddress("::1", "ipv6");
for (const [net, bits] of [["fc00::", 7], ["fe80::", 10]] as const) LOCAL.addSubnet(net, bits, "ipv6");
// BlockList compares an IPv4 address inside an IPv6 one (::ffff:10.0.0.1) with the rules for IPv4.
const isLocal = (address: string): boolean => LOCAL.check(address.replace(/%.*$/, ""), isIP(address) === 6 ? "ipv6" : "ipv4");

const publicHttp = (host: string): string => `The address in BRT_OPENCODE_URL (${host}) is a public one with http, so your code and the key could be read on the way: use https. ${DOC}`;
export class PublicHttpError extends Error {}

// The name is resolved here and the connection takes one of these addresses, so no other one can come in between.
export const localLookup =
  (resolve: typeof dnsLookup = dnsLookup): LookupFunction =>
  (host, options, done) =>
    resolve(host, { ...options, all: true }, (err, found) => {
      if (err) return done(err, "", 0);
      const local = found.filter(({ address }) => isLocal(address));
      const [one] = local;
      if (one === undefined) return done(new PublicHttpError(publicHttp(host)), "", 0);
      if (options.all) done(null, local);
      else done(null, one.address, one.family);
    });
const LOOKUP = localLookup();

// Not the global agents: with NODE_USE_ENV_PROXY those send the request, with the key, to a proxy.
const HTTPS = new HttpsAgent({ keepAlive: true, scheduling: "lifo", timeout: 30_000 });
// Without TLS a new connection costs nothing, and none is used that the other side closes in this moment.
const HTTP = new HttpAgent({ keepAlive: false });

export function requestTo(target: ModelTarget, options: RequestOptions): ClientRequest {
  const { host, port } = target;
  if (!target.tls) return httpRequest({ ...options, host, port, agent: HTTP, lookup: LOOKUP });
  return httpsRequest({ ...options, host, port, agent: HTTPS, ...(isIP(host) === 0 ? { servername: host } : {}) });
}

const ASK_MS = 5_000;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

export type ModelFacts = { context?: number } | { problem: string };

/** Asks the service for its list of models, which costs nothing: does it answer, take the key and have the model? */
export async function askModels(settings: OpencodeSettings, timeoutMs = ASK_MS): Promise<ModelFacts> {
  const now = await opencodeLogin(settings).current();
  if ("problem" in now) return now;
  const { key } = now.login;
  const answer = await new Promise<{ status: number; text: string } | { refused: string } | null>((resolve) => {
    const req = requestTo(opencodeTarget(settings), { method: "GET", path: `${settings.base}/models`, headers: { accept: "application/json", "accept-encoding": "identity", ...(key === "" ? {} : { authorization: `Bearer ${key}` }) } });
    const timer = setTimeout(() => req.destroy(), timeoutMs);
    req.once("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > MAX_LIST_BYTES) req.destroy();
        else chunks.push(chunk);
      });
      res.once("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.once("error", () => resolve(null));
    });
    req.on("error", (err) => resolve(err instanceof PublicHttpError ? { refused: err.message } : null));
    req.once("close", () => {
      clearTimeout(timer);
      resolve(null);
    });
    req.end();
  });
  if (answer === null) return { problem: `The model service of opencode at ${settings.url.host} does not answer (BRT_OPENCODE_URL)` };
  if ("refused" in answer) return { problem: answer.refused };
  if (answer.status === 401 || answer.status === 403) return { problem: opencodeKeyRefused(settings) };
  if (answer.status >= 500) return { problem: `The model service of opencode at ${settings.url.host} is not ready: it answered ${answer.status}` };
  // Some services have no such list. Then the first run shows whether the model is there.
  if (answer.status !== 200) return {};
  let listed: Record<string, unknown>[];
  try {
    const { data } = object(JSON.parse(answer.text));
    if (!Array.isArray(data)) return {};
    listed = data.map(object);
  } catch {
    return {};
  }
  const model = listed.find(({ id }) => id === settings.model || id === `${settings.model}:latest`);
  if (model === undefined && listed.length > 0) {
    const names = listed.flatMap(({ id }) => (typeof id === "string" && MODEL.test(id) ? [id] : []));
    return { problem: `The model service of opencode has no model "${settings.model}" (BRT_OPENCODE_MODEL). It has: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}` };
  }
  const context = [model?.context_length, model?.max_model_len, object(model?.limit).context].find((size): size is number => typeof size === "number" && Number.isSafeInteger(size) && size >= 1_000);
  return context === undefined ? {} : { context };
}

// The name of the service in the configuration of opencode, so a model is "worker/<name>" there.
export const OPENCODE_PROVIDER = "worker";
// The folder with the conversations, below ~/.local/share/opencode.
export const OPENCODE_DATA = "brt";

const MAX_ANSWER_TOKENS = 32_000;
const allow = (action: string, resource = "*") => ({ action, resource, effect: "allow" });
const deny = (action: string, resource = "*") => ({ action, resource, effect: "deny" });

/**
 * The whole configuration of opencode in a session, tried with version 2.7.0. Of two rules for the same thing the last
 * one counts. instructions: the files that it loads at its start.
 */
export function opencodeConfig(options: { settings: OpencodeSettings; url: string; token: string; context?: number; instructions: readonly string[] }): Record<string, unknown> {
  const { settings, context } = options;
  const limit = context === undefined ? {} : { limit: { context, output: Math.min(MAX_ANSWER_TOKENS, Math.floor(context / 4)) } };
  return {
    model: `${OPENCODE_PROVIDER}/${settings.model}`,
    providers: {
      [OPENCODE_PROVIDER]: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${options.url}${settings.base}`, apiKey: options.token },
        models: { [settings.model]: limit },
      },
    },
    instructions: options.instructions,
    update: "disable",
    share: "disabled",
    automations: false,
    snapshots: false,
    formatter: false,
    lsp: false,
    websearch: false,
    warming: false,
    mcp: { servers: {} },
    skills: [],
    // Parts of opencode itself: tools that make worktrees and sessions, the plan mode, and work that goes on by itself.
    plugins: ["-opencode.tools", "-opencode.plan", "-opencode.goal"],
    // The sandbox is the limit, so it asks for nothing. Out are the question to a person and what does not show in the
    // messages of the session: subagents, web tools and the code tool, which reaches every other tool.
    permissions: [deny("*"), ...["read", "edit", "glob", "grep", "shell", "external_directory"].map((action) => allow(action))],
    policies: [
      deny("provider.use"),
      allow("provider.use", OPENCODE_PROVIDER),
      deny("integration.use"),
      allow("integration.use", OPENCODE_PROVIDER),
      ...["plugin.use", "mcp.use", "skill.use", "websearch.use", "integration.connect", "experimental.server.pair", "experimental.permission.save"].map((action) => deny(action)),
    ],
    agents: Object.fromEntries(["title", "plan", "general", "explore"].map((name) => [name, { disabled: true }])),
  };
}

// Nothing of a project's own configuration, whose plugins are code, and no connection of its own.
export const OPENCODE_QUIET_ENV = {
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_FREE_MODELS: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_FILEWATCHER: "1",
} as const;
