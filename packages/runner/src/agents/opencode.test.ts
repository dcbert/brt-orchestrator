import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatBody, chatReader, chatUsage, type ChatUsage } from "./chat-completions.ts";
import { PublicHttpError, askModels, keyPlace, localLookup, opencodeConfig, opencodeLogin, opencodeSettings, opencodeTarget, type OpencodeSettings } from "./opencode.ts";

const good = { BRT_OPENCODE_URL: "http://127.0.0.1:8080/v1/", BRT_OPENCODE_MODEL: "org/m-1:q4", BRT_OPENCODE_PRICES: "free" };
const place = keyPlace(tmpdir(), "/nowhere", null);
const settingsOf = (env: NodeJS.ProcessEnv): OpencodeSettings => {
  const found = opencodeSettings(env, place);
  if ("problem" in found) throw new Error(found.problem);
  return found;
};
const problemOf = (env: NodeJS.ProcessEnv): string => {
  const found = opencodeSettings(env, place);
  return "problem" in found ? found.problem : "none";
};

describe("the settings of opencode", () => {
  it("names every variable that is missing, and only those", () => {
    expect(problemOf({})).toContain("set BRT_OPENCODE_URL, BRT_OPENCODE_MODEL, BRT_OPENCODE_PRICES");
    const one = problemOf({ ...good, BRT_OPENCODE_PRICES: "" });
    expect(one).toContain('set BRT_OPENCODE_PRICES ("free"');
    expect(one).not.toContain("BRT_OPENCODE_URL");
  });

  it("takes a local and a public address, and gives the proxy the host, the port and the path", () => {
    expect(settingsOf(good)).toMatchObject({ base: "/v1", model: "org/m-1:q4", prices: "free" });
    expect(opencodeTarget(settingsOf(good))).toEqual({ host: "127.0.0.1", port: 8080, tls: false });
    expect(opencodeTarget(settingsOf({ ...good, BRT_OPENCODE_URL: "https://api.example.com/openai/v1" }))).toEqual({ host: "api.example.com", port: 443, tls: true });
    expect(opencodeTarget(settingsOf({ ...good, BRT_OPENCODE_URL: "http://[::1]" }))).toEqual({ host: "::1", port: 80, tls: false });
  });

  it("refuses an address, a model, a price or a key file that it cannot read, and does not repeat a login", () => {
    for (const url of ["ftp://x/v1", "x", "http://u:SECRET@x/v1", "http://x/v1?key=SECRET", "http://x/a%20b"]) {
      expect(problemOf({ ...good, BRT_OPENCODE_URL: url }), url).toContain("BRT_OPENCODE_URL must be");
      expect(problemOf({ ...good, BRT_OPENCODE_URL: url })).not.toContain("SECRET");
    }
    expect(problemOf({ ...good, BRT_OPENCODE_MODEL: "a b" })).toContain("BRT_OPENCODE_MODEL");
    for (const price of ["1,2", "1,2,-3", "a,b,c", "1,2,3,4", "1e9,1,1", "gratis"]) expect(problemOf({ ...good, BRT_OPENCODE_PRICES: price }), price).toContain("BRT_OPENCODE_PRICES must be");
    expect(problemOf({ ...good, BRT_OPENCODE_KEY_FILE: "key" })).toContain("full path");
    expect(settingsOf({ ...good, BRT_OPENCODE_PRICES: "2.5, 0.25, 10" }).prices).toEqual({ input: 2.5, cached: 0.25, output: 10 });
    expect(settingsOf({ ...good, BRT_OPENCODE_PRICES: "0,0,0" }).prices).toBe("free");
  });

  it("takes plain http only to an address that is not public", () => {
    const said = (host: string) => problemOf({ ...good, BRT_OPENCODE_URL: `http://${host}:80/v1` });
    for (const host of ["127.9.9.9", "10.0.0.1", "172.31.0.1", "192.168.1.1", "169.254.1.1", "100.127.0.1", "[::1]", "[fd00::1]", "[fe80::1]", "[::ffff:10.0.0.1]", "a-name"]) expect(said(host), host).toBe("none");
    for (const host of ["8.8.8.8", "134744072", "172.32.0.1", "100.128.0.1", "0.0.0.0", "[::]", "[2001:4860:4860::8888]", "[::ffff:8.8.8.8]"]) expect(said(host), host).toContain("public one with http");
    expect(problemOf({ ...good, BRT_OPENCODE_URL: "https://8.8.8.8/v1" })).toBe("none");
  });

  it("gives a connection with http only the addresses of a name that are not public", () => {
    const look = (...addresses: string[]) => {
      const resolve = (_host: string, _options: object, done: (err: null, found: object[]) => void) => done(null, addresses.map((address) => ({ address, family: 4 })));
      let got: unknown[] = [];
      localLookup(resolve as never)("name", { all: true }, (...all) => (got = all));
      return got;
    };
    expect(look("8.8.8.8", "10.0.0.1")).toEqual([null, [{ address: "10.0.0.1", family: 4 }]]);
    expect(look("8.8.8.8")[0]).toBeInstanceOf(PublicHttpError);
  });

  it("takes a key file only where a sandbox hides the whole folder", () => {
    const home = mkdtempSync(join(tmpdir(), "brt-home-"));
    for (const dir of ["cfg/tools/state/runs", "out"]) mkdirSync(join(home, dir), { recursive: true });
    const where = { home: join(home, "cfg"), state: join(home, "cfg/tools/state"), tools: [join(home, "cfg/tools")] };
    const said = (file: string) => {
      const found = opencodeSettings({ ...good, BRT_OPENCODE_KEY_FILE: join(home, file) }, where);
      return "problem" in found ? found.problem : "none";
    };
    writeFileSync(join(home, "out", "key"), "k");
    symlinkSync(join(home, "out", "key"), join(home, "cfg", "link"));
    symlinkSync(join(home, "out"), join(home, "cfg", "dir"));
    for (const file of ["cfg/key", "cfg/tools/state/key"]) expect(said(file), file).toBe("none");
    for (const file of ["out/key", "cfg/link", "cfg/dir/new", "cfg/../out/key", "cfg/tools/key", "cfg/tools/state/runs/r1/key"]) expect(said(file), file).toContain("must be below the home folder");
    rmSync(home, { recursive: true, force: true });
  });

  it("switches off in its configuration what would load code, connect or ask a person", () => {
    const config = opencodeConfig({ settings: settingsOf(good), url: "http://127.0.0.1:1", token: "made-up", context: 40_000, instructions: ["/clone/AGENTS.md"] }) as Record<string, never> & { policies: { action: string; resource: string; effect: string }[]; permissions: { action: string; effect: string }[] };
    expect(config).toMatchObject({
      model: "worker/org/m-1:q4",
      instructions: ["/clone/AGENTS.md"],
      update: "disable",
      share: "disabled",
      mcp: { servers: {} },
      providers: { worker: { settings: { baseURL: "http://127.0.0.1:1/v1", apiKey: "made-up" }, models: { "org/m-1:q4": { limit: { context: 40_000, output: 10_000 } } } } },
    });
    const last = (action: string, resource = "*") => config.policies.findLast((rule) => rule.action === action && [resource, "*"].includes(rule.resource))?.effect;
    for (const action of ["plugin.use", "mcp.use", "skill.use", "websearch.use", "provider.use", "integration.use"]) expect(last(action), action).toBe("deny");
    expect(last("provider.use", "worker")).toBe("allow");
    expect(config.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    for (const action of ["question", "subagent", "webfetch", "execute", "skill"]) expect(config.permissions.some((rule) => rule.action === action)).toBe(false);
  });
});

describe("the model service of opencode", () => {
  let dir: string;
  let server: Server;
  let answer: RequestListener;
  let seen: IncomingMessage[];
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "brt-oc-"));
    seen = [];
    server = createServer((req, res) => {
      seen.push(req);
      answer(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    env = { ...good, BRT_OPENCODE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, BRT_OPENCODE_MODEL: "m1" };
  });
  afterEach(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const list = (...models: object[]): void => void (answer = (_req, res) => void res.end(JSON.stringify({ data: models })));
  const ask = (over: NodeJS.ProcessEnv = {}) => askModels(settingsOf({ ...env, ...over }), 300);
  const keyFile = (text: string, mode = 0o600): string => {
    const file = join(dir, "key");
    writeFileSync(file, text);
    chmodSync(file, mode);
    return file;
  };

  it("is asked for its models only, with the key, and tells the size of the context when it says so", async () => {
    list({ id: "other" }, { id: "m1", context_length: 32_768 });
    expect(await ask({ BRT_OPENCODE_KEY_FILE: keyFile("the-key\n") })).toEqual({ context: 32_768 });
    expect(seen.map(({ method, url, headers }) => [method, url, headers.authorization])).toEqual([["GET", "/v1/models", "Bearer the-key"]]);
    list({ id: "m1:latest" });
    expect(await ask()).toEqual({});
    expect(seen[1]?.headers.authorization).toBeUndefined();
    answer = (_req, res) => void res.writeHead(404).end("no list");
    expect(await ask()).toEqual({});
  });

  it("says what is wrong", async () => {
    list({ id: "a" }, { id: "b" });
    expect(await ask()).toEqual({ problem: 'The model service of opencode has no model "m1" (BRT_OPENCODE_MODEL). It has: a, b' });
    answer = (_req, res) => void res.writeHead(401).end();
    expect(await ask()).toEqual({ problem: expect.stringContaining("wants a key") });
    expect(await ask({ BRT_OPENCODE_KEY_FILE: keyFile("the-key") })).toEqual({ problem: expect.stringContaining("did not accept the key") });
    answer = (_req, res) => void res.writeHead(503).end();
    expect(await ask()).toEqual({ problem: expect.stringContaining("answered 503") });
    answer = () => undefined;
    expect(await ask()).toEqual({ problem: expect.stringContaining("does not answer") });
    expect(await ask({ BRT_OPENCODE_URL: "http://127.0.0.1:1/v1" })).toEqual({ problem: expect.stringContaining("does not answer") });
  });

  it("takes only a private file with one key, reads it again each time, and never shows it", async () => {
    const problem = async (file: string) => JSON.stringify(await opencodeLogin(settingsOf({ ...env, BRT_OPENCODE_KEY_FILE: file })).current());
    expect(await problem(keyFile("SECRET", 0o644))).toContain("set its mode to 600");
    for (const text of ["", "SECRET two", "SECRET\nSECRET"]) {
      const said = await problem(keyFile(text));
      expect(said).toContain("does not hold one key");
      expect(said).not.toContain("SECRET");
    }
    expect(await problem(join(dir, "none"))).toContain("is missing");
    expect(await problem(dir)).toContain("is not a small file");
    const login = opencodeLogin(settingsOf({ ...env, BRT_OPENCODE_KEY_FILE: keyFile("one") }));
    expect(await login.refused("one")).toHaveProperty("problem");
    keyFile("two");
    expect(await login.refused("one")).toMatchObject({ login: { key: "two" } });
  });
});

it("does not connect to a public address with http", async () => {
  const req = request({ host: "name", port: 1, lookup: localLookup(((_host: string, _options: object, done: (err: null, found: object[]) => void) => done(null, [{ address: "192.0.2.1", family: 4 }])) as never) });
  expect(await new Promise((resolve) => req.once("error", resolve))).toBeInstanceOf(PublicHttpError);
});

describe("chat completions", () => {
  const rules = { model: "m1", prices: "free" as const };
  const body = (value: unknown) => chatBody([Buffer.from(typeof value === "string" ? value : JSON.stringify(value))], rules);

  it("asks only the model of the worker, leaves out what can change the price, and always asks for the usage of a stream", () => {
    const sent = body({ model: "m1", messages: [{ role: "user", content: "é" }], stream: true, stream_options: { include_usage: false }, service_tier: "priority", models: ["dear"], tools: [{ type: "function", function: { name: "a" } }, { type: "web_search" }] });
    expect(JSON.parse(String(sent))).toEqual({ model: "m1", messages: [{ role: "user", content: "é" }], stream: true, stream_options: { include_usage: true }, tools: [{ type: "function", function: { name: "a" } }] });
    expect(body({ model: "dear", messages: [] })).toContain("only the model m1");
    // Another reader could take the first of two equal names.
    expect(String(body('{"model":"dear","model":"m1","messages":[]}'))).toBe('{"model":"m1","messages":[]}');
    for (const text of ["", "[]", "null", "{"]) expect(body(text)).toContain("not a JSON object");
  });

  it("sends on only text and images that are in the request, since the service would fetch another address itself", () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0=" } };
    const say = (...content: unknown[]) => body({ model: "m1", messages: [{ role: "user", content }] });
    expect(JSON.parse(say({ type: "text", text: "a" }, { ...image, file: "/etc/passwd" }).toString())).toEqual({ model: "m1", messages: [{ role: "user", content: [{ type: "text", text: "a" }, image] }] });
    const url = (address: string, type = "image_url") => ({ type, [type]: { url: address } });
    for (const part of [url("http://192.168.1.1/"), url("file:///etc/passwd"), url("data:image/png,http://x"), url("data:image/png;base64,AA==", "video_url"), { type: "file", file: { file_data: "x" } }, { type: "image_url", image_url: "http://x" }, "text", null]) expect(say(part), JSON.stringify(part)).toContain("BRT: a message has content");
    for (const messages of [undefined, {}, "x"]) expect(body({ model: "m1", messages })).toContain("no list of messages");
    expect(body({ model: "m1", messages: [{ role: "user", content: { url: "http://x" } }] })).toContain("BRT: a message has content");
  });

  it("does not parse what is too deep or has too many values, and takes a conversation that fills a large context", () => {
    for (const messages of [`${"[".repeat(1e5)}${"]".repeat(1e5)}`, `[${"{},".repeat(1e6)}{}]`, `[{"a":"\\\\"${",1".repeat(1e6)}}]`]) expect(body(`{"model":"m1","messages":${messages}}`)).toContain("too many values");
    const turn = [{ role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: '{"path":"a,[{"}' } }] }, { role: "tool", tool_call_id: "c", content: '[{",'.repeat(40) }];
    const messages = Array.from({ length: 6000 }, () => turn).flat();
    expect(JSON.parse(body({ model: "m1", messages }).toString())).toEqual({ model: "m1", messages });
  });

  it("computes the cost from the tokens, and does not believe a usage that cannot be true", () => {
    const usage = { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 400_000 } };
    const prices = { input: 2, cached: 0.5, output: 10 };
    expect(chatUsage({ usage }, prices)).toEqual({ input: 1_000_000, cached: 400_000, output: 100_000, usd: 1.2 + 0.2 + 1 });
    expect(chatUsage({ usage }, "free")?.usd).toBe(0);
    for (const bad of [null, {}, { prompt_tokens: 0, completion_tokens: 0 }, { prompt_tokens: -1, completion_tokens: 5 }, { prompt_tokens: "9", completion_tokens: 5 }]) expect(chatUsage({ usage: bad }, prices)).toBeNull();
  });

  it("counts an answer once, with the last usage that it tells", () => {
    const told: ChatUsage[] = [];
    const reader = chatReader("free", (usage) => told.push(usage));
    for (const output of [1, 2, 3]) reader.event(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: output } }));
    reader.event('{"usage":null}');
    expect(told).toEqual([]);
    reader.event(" [DONE]");
    reader.end();
    expect(told).toEqual([{ input: 10, cached: 0, output: 3, usd: 0 }]);
  });
});
