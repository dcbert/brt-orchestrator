import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ORCHESTRATOR_EVENT_TYPES, runStats, type Event } from "@brt/protocol";
import { sourceFile, sourceFiles } from "@brt/testkit/sources";
import { loadEvents } from "../scene/fleet/replay.ts";
import { fakeNetwork, stored } from "../testing/fixtures.ts";
import { readableEvent } from "./feed-event.ts";
import { createFeedStore } from "./store.ts";

const here = dirname(fileURLToPath(import.meta.url));
const webSrc = join(here, "..");

// Comments may name a route or a type without reading it.
const codeOf = (path: string): string => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

function sources(root: string): { path: string; code: string }[] {
  const out: { path: string; code: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        out.push({ path: relative(root, path), code: codeOf(path) });
      }
    }
  };
  walk(root);
  return out;
}

// A file reads the network; it names an event or an events route; it turns untyped data into an event.
const NETWORK = /fetch\(|\.json\(\)|JSON\.parse\(|new WebSocket\(|EventSource|XMLHttpRequest/;
// The protocol's Event counts only when the file imports it: the DOM has an Event type of its own.
const EVENT_SHAPE = /\b(StoredEvent|FeedEvent|EventEnvelope)\b|["'`/]events\b|import\s[^;]*\{[^}]*\bEvent\b[^}]*\}\s*from\s*["']@brt\/protocol["']|import\s+(?:type\s+)?\*\s+as\s+\w+\s+from\s*["']@brt\/protocol["']/;
const FORGED = /\bas\s+(?:readonly\s+)?(?:Promise<)?(StoredEvent|FeedEvent|EventEnvelope)\b|\b(StoredEvent|FeedEvent|EventEnvelope|Event)\.(safe)?[pP]arse(Async)?\(|decodeFeedEvent\(/;

const verdict: Event = { type: "gates.verdict", round: 1, passed: true, verdicts: [] };
const stage: Event = { type: "stage.started", stage: "deliver" };

describe("readers of events see only rows their origin may write", () => {
  it("every place that brings events from the server into the web goes through readableEvent", () => {
    // A new way in (a fetch of events, another socket, another frame decoder) must call the gate too.
    const ways = /\/api\/events|\/api\/runs\/[^"'`]*\/events|new WebSocket\(|case "event":|decodeFeedEvent\(|EventEnvelope\.(safe)?[pP]arse|StoredEvent\.(safe)?[pP]arse/;
    const entries = sources(webSrc).filter((f) => ways.test(f.code) && f.path !== "feed/feed-event.ts");
    expect(entries.map((f) => f.path).sort()).toEqual(["feed/store.ts", "scene/fleet/replay.ts"]);
    for (const f of entries) expect(f.code, f.path).toMatch(/readableEvent\(/);
  });

  it("only the gate modules read events from the network or make an event out of unchecked data", () => {
    const gates = ["feed/feed-event.ts", "feed/store.ts", "scene/fleet/replay.ts"];
    const others = sources(webSrc).filter((f) => !gates.includes(f.path) && !f.path.startsWith("testing/"));
    // A file that reads the network may not name an event or an events route, however the URL is built.
    expect(others.filter((f) => NETWORK.test(f.code) && EVENT_SHAPE.test(f.code)).map((f) => f.path)).toEqual([]);
    // Nor may any other file turn untyped data into one: a cast, a parse or a decoder of its own.
    expect(others.filter((f) => FORGED.test(f.code)).map((f) => f.path)).toEqual([]);
  });

  it("the guard finds a reader that skips the gate", () => {
    const rest = 'export const runEvents = async (id: string): Promise<unknown> => (await fetch("/api/runs/" + id + "/events")).json();';
    expect(NETWORK.test(rest) && EVENT_SHAPE.test(rest)).toBe(true);
    expect(FORGED.test("const rows = (await runEvents(id)) as StoredEvent[];")).toBe(true);
    expect(FORGED.test("const row = StoredEvent.parse(raw);")).toBe(true);
    expect(EVENT_SHAPE.test('import { type Event, webUrl } from "@brt/protocol";')).toBe(true);
    expect(EVENT_SHAPE.test('import type { Event as ProtocolEvent } from "@brt/protocol";')).toBe(true);
    expect(EVENT_SHAPE.test('import * as P from "@brt/protocol"; const rows: P.Event[] = [];')).toBe(true);
    expect(EVENT_SHAPE.test('import type * as P from "@brt/protocol";')).toBe(true);
  });

  it("the guard does not take the DOM's Event for an event of the protocol", () => {
    const dom = 'const r = await fetch("/api/settings"); window.dispatchEvent(new Event("changed")); const on = (e: Event) => e.preventDefault();';
    expect(NETWORK.test(dom) && EVENT_SHAPE.test(dom)).toBe(false);
  });

  it("a web file that reads an orchestrator-only type gets its events through the gate", () => {
    const literal = new RegExp(`"(${ORCHESTRATOR_EVENT_TYPES.map((t) => t.replace(".", "\\.")).join("|")})"`);
    const readers = sources(webSrc).filter((f) => literal.test(f.code));
    expect(readers.length).toBeGreaterThan(5);
    for (const f of readers) {
      if (/fetch\(|new WebSocket\(|JSON\.parse\(/.test(f.code)) expect(f.code, f.path).toMatch(/readableEvent\(/);
    }
  });

  it("every protocol reader of envelopes that names an orchestrator-only type checks the origin", () => {
    const literal = new RegExp(`"(${ORCHESTRATOR_EVENT_TYPES.map((t) => t.replace(".", "\\.")).join("|")})"`);
    const events = sourceFile("protocol", "events.ts");
    const readers = sourceFiles("protocol")
      .filter((path) => path !== events)
      .map((path) => ({ path, code: codeOf(path) }))
      .filter((f) => literal.test(f.code) && /EventEnvelope/.test(f.code));
    expect(readers.map((f) => f.path)).toContain(sourceFile("protocol", "stats.ts"));
    for (const f of readers) expect(f.code, f.path).toMatch(/originMayWrite\(/);
  });

  it("the feed store drops a runner's row of an orchestrator-only type and moves its cursor on", () => {
    const net = fakeNetwork();
    const store = createFeedStore({ url: "ws://x/api/feed", ...net });
    store.start();
    const socket = net.sockets.at(-1);
    if (socket === undefined) throw new Error("no socket");
    socket.open();
    socket.receive({ type: "event", event: stored(1, verdict) });
    socket.receive({ type: "event", event: stored(2, verdict, { origin: "orchestrator" }) });
    socket.receive({ type: "event", event: stored(3, stage) });
    socket.receive({ type: "event", event: stored(4, { type: "log", level: "warn", message: "from the runner" }) });
    socket.receive({ type: "event", event: { cursor: 5, envelope: { ...stored(5, verdict).envelope, event: { type: "future.thing" } } } });
    expect(store.getState().events.r1?.map((e) => e.cursor)).toEqual([2, 4, 5]);
    expect(store.lastCursor("r1")).toBe(5);
  });

  it("the history of the replay drops them too", async () => {
    const all = [stored(1, verdict), stored(2, stage, { origin: "orchestrator" }), stored(3, stage)];
    const out = await loadEvents(0, () => undefined, new AbortController().signal, async (after) => all.filter((e) => e.cursor > after));
    expect(out.map((e) => e.cursor)).toEqual([2]);
  });

  it("run statistics ignore them", () => {
    const at = (s: number) => `2026-12-13T10:00:${String(s).padStart(2, "0")}.000Z`;
    const env = (origin: "runner" | "orchestrator", ts: string, event: Event) => ({ ...stored(0, event, { origin }).envelope, ts });
    const honest = [env("orchestrator", at(0), { type: "stage.started", stage: "implement" }), env("orchestrator", at(10), { type: "stage.ended", stage: "implement", outcome: "passed" })];
    const forged = [env("runner", at(20), { type: "stage.started", stage: "review" }), env("runner", at(50), { type: "stage.ended", stage: "review", outcome: "passed" })];
    expect(runStats([...honest, ...forged])).toEqual(runStats(honest));
  });

  it("readableEvent keeps unknown types and the types of both writers", () => {
    expect(readableEvent(stored(1, { type: "log", level: "info", message: "x" }))).toBe(true);
    expect(readableEvent(stored(1, verdict))).toBe(false);
    expect(readableEvent({ cursor: 1, unknownType: "future.thing", envelope: stored(1, verdict).envelope })).toBe(true);
  });
});
