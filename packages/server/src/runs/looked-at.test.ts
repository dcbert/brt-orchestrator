import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AUTO_DELIVERY_LIMITS, Run, StoredEvent, isAutomaticDecision, type AutomaticDeliveries, type EventEnvelope, type EvidencePack } from "@brt/protocol";
import { repoRoot } from "@brt/testkit/sources";
import { measuredSize } from "./evidence.ts";
import { deriveFacts } from "./facts.ts";
import { projectRun } from "../pipeline/pipeline.ts";
import { createServer, type RunningServer, type ServerOptions } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, login } from "../testing/test-support.ts";

const UI_TOKEN = "ui-token-for-looked-at-tests";
const RUNNER_TOKEN = "runner-token-for-looked-at-tests";
const fixture = (name: string): string => readFileSync(join(repoRoot, "packages/testkit/fixtures", name), "utf8");
// A real automatic delivery, stored before the mark existed.
const REAL_RUN = Run.parse(JSON.parse(fixture("automatic-delivery.run.json")));
const REAL_EVENTS = fixture("automatic-delivery.events.jsonl")
  .trim()
  .split("\n")
  .map((line) => StoredEvent.parse(JSON.parse(line)));

const servers: RunningServer[] = [];
const dirs: string[] = [];
const sockets: { close(): void }[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const minute = (n: number): string => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
const auto = (id: string, n: number, over: Partial<Run> = {}): Run => ({ ...REAL_RUN, id, created_at: minute(n), updated_at: minute(n), merge: { ...REAL_RUN.merge, at: minute(n) } as Run["merge"], ...over });

function seed(store: Store, run: Run = REAL_RUN): void {
  store.insertRun(run);
  for (const { envelope } of REAL_EVENTS) store.appendEvent({ ...envelope, run_id: run.id });
}

async function start(options: Partial<ServerOptions> = {}) {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: RUNNER_TOKEN, dbPath: ":memory:", ...options });
  servers.push(server);
  const cookie = options.auth?.mode === "off" ? undefined : await login(server.url, UI_TOKEN);
  const mark = (id: string, body: unknown = {}, as = cookie) => api<Run & { error?: string }>(server.url, "POST", `/api/runs/${id}/looked-at`, body, as);
  const list = async (repo = "hello") => (await api<AutomaticDeliveries>(server.url, "GET", `/api/auto-delivery/repos/${repo}/deliveries`, undefined, cookie)).body;
  return { server, url: server.url, store: server.orchestrator.store, cookie, mark, list };
}

describe("a real automatic delivery, stored before the mark existed", () => {
  it("is known as automatic by delivered_by, and its events give the same answer", () => {
    expect(REAL_RUN).toMatchObject({ state: "delivered", delivered_by: "auto", merge: { state: "merged" } });
    expect(REAL_RUN).not.toHaveProperty("automatic_delivery");
    const { delivered_by, merge, ...rest } = REAL_RUN;
    void merge;
    expect(projectRun(rest as Run, deriveFacts(REAL_EVENTS.map((e) => e.envelope)))).toMatchObject({ delivered_by, merge: { state: "merged", commit: REAL_RUN.merge?.commit } });
  });

  it("the evidence carries the decision, its time, the merge and the mark", async () => {
    const { url, store, cookie, mark } = await start();
    seed(store);
    const read = async () => (await api<EvidencePack>(url, "GET", `/api/runs/${REAL_RUN.id}/evidence`, undefined, cookie)).body;
    const before = await read();
    expect(before).toMatchObject({ delivered_by: "auto", merge: REAL_RUN.merge, delivery_decided_at: "2026-12-21T23:25:31.252Z" });
    expect(before.delivery_decision !== undefined && isAutomaticDecision(before.delivery_decision)).toBe(true);
    expect(before.looked_at).toBeUndefined();
    await mark(REAL_RUN.id);
    expect((await read()).looked_at).toMatchObject({ actor: { login: expect.stringMatching(/^[0-9a-f]{8}$/) } });
  });
});

describe("the mark looked at", () => {
  it("is stored once, with actor, time and note, and changes nothing else on the run", async () => {
    const { url, store, cookie, mark } = await start();
    seed(store);
    const feed = await connectFeed(url, cookie);
    sockets.push(feed.ws);
    const events = store.eventsAfter(REAL_RUN.id, 0).length;
    const first = await mark(REAL_RUN.id, { name: " Dana ", note: "  Read the diff. " });
    expect(first.status).toBe(200);
    const { looked_at, ...rest } = first.body;
    expect(looked_at).toEqual({ at: expect.any(String), actor: { login: expect.stringMatching(/^[0-9a-f]{8}$/), name: "Dana" }, note: "Read the diff." });
    expect(rest).toEqual(REAL_RUN);
    await feed.frames.take((f) => f.type === "run" && f.run.looked_at !== undefined);
    const second = await mark(REAL_RUN.id, { name: "Bo" });
    expect(second.status).toBe(409);
    expect(second.body.error).toContain("already");
    expect(store.getRun(REAL_RUN.id)?.looked_at).toEqual(looked_at);
    const added = store.eventsAfter(REAL_RUN.id, 0).slice(events);
    expect(added.map((e) => e.envelope)).toMatchObject([{ origin: "orchestrator", ts: looked_at?.at, event: { type: "delivery.reviewed", actor: looked_at?.actor, note: "Read the diff." } }]);
    // A later step of the server on the run keeps the mark.
    expect(projectRun(first.body, deriveFacts(store.eventsAfter(REAL_RUN.id, 0).map((e) => e.envelope))).looked_at).toEqual(looked_at);
    // It is not an action of a person on the run: no approval and no evaluation.
    expect(deriveFacts(store.eventsAfter(REAL_RUN.id, 0).map((e) => e.envelope))).toMatchObject({ person_acted: false, evaluations: [] });
  });

  it("stores no credential of the note or the name, and checks the length of what is stored", async () => {
    const { store, mark } = await start();
    seed(store);
    const events = store.eventsAfter(REAL_RUN.id, 0).length;
    const secret = `ghp_${"a".repeat(36)}`;
    const grows = " a://b:c@";
    const long = await mark(REAL_RUN.id, { note: `${"x".repeat(AUTO_DELIVERY_LIMITS.lookNote - grows.length)}${grows}` });
    expect(long).toMatchObject({ status: 400, body: { error: "after credentials were replaced by [redacted], the note is longer than 300 characters" } });
    expect(store.eventsAfter(REAL_RUN.id, 0)).toHaveLength(events);
    const { status, body } = await mark(REAL_RUN.id, { name: `Dana ${secret}`, note: `Read it with ${secret}\nand postgres://me:hunter2@db/x` });
    expect(status).toBe(200);
    expect(body.looked_at).toMatchObject({ actor: { name: "Dana [redacted]" }, note: "Read it with [redacted]\nand postgres://[redacted]@db/x" });
    const kept = JSON.stringify([store.getRun(REAL_RUN.id), store.eventsAfter(REAL_RUN.id, 0)]);
    expect(kept).toContain("Dana [redacted]");
    expect(kept).not.toMatch(/ghp_|hunter2/);
  });

  it("cuts a name that got too long because a password in it was replaced", async () => {
    const { store, mark } = await start();
    seed(store);
    const { status, body } = await mark(REAL_RUN.id, { name: `${"x".repeat(AUTO_DELIVERY_LIMITS.name - 10)} a://b:c@` });
    expect(status).toBe(200);
    expect(body.looked_at?.actor.name).toBe(`${"x".repeat(AUTO_DELIVERY_LIMITS.name - 10)} a://[reda`);
  });

  it("sends the event to a page that shows the run", async () => {
    const { url, store, cookie, mark } = await start();
    seed(store);
    const feed = await connectFeed(url, cookie);
    sockets.push(feed.ws);
    feed.send({ type: "subscribe", run_id: REAL_RUN.id });
    await feed.frames.take((f) => f.type === "event" && f.event.cursor === store.eventsAfter(REAL_RUN.id, 0).at(-1)?.cursor);
    await mark(REAL_RUN.id, { note: "ok" });
    expect(await feed.frames.take((f) => f.type === "event" && f.event.envelope.event.type === "delivery.reviewed")).toMatchObject({ event: { envelope: { run_id: REAL_RUN.id, event: { note: "ok" } } } });
  });

  it("needs the login of a person: no request without it, and no token of a runner, a machine or a script", async () => {
    const { url, store, cookie, mark } = await start();
    seed(store);
    expect((await mark(REAL_RUN.id, {}, "")).status).toBe(401);
    for (const token of [RUNNER_TOKEN, UI_TOKEN]) {
      for (const headers of [{ authorization: `Bearer ${token}` }, { authorization: `Bearer ${token}`, cookie: cookie as string }]) {
        const res = await fetch(`${url}/api/runs/${REAL_RUN.id}/looked-at`, { method: "POST", headers });
        expect(res.status).toBe(401);
      }
    }
    expect(store.getRun(REAL_RUN.id)?.looked_at).toBeUndefined();
  });

  it("is refused below the route too, for anything but the person of a request, and leaves no event", async () => {
    const { server, store } = await start();
    seed(store);
    const events = store.eventsAfter(REAL_RUN.id, 0).length;
    const forged = { person: { kind: "person" }, actor: { login: "0123abcd" } } as unknown as Parameters<typeof server.orchestrator.markLookedAt>[1];
    expect(() => server.orchestrator.markLookedAt(REAL_RUN.id, forged, undefined)).toThrow("only a logged-in person");
    expect(store.getRun(REAL_RUN.id)).toEqual(REAL_RUN);
    expect(store.eventsAfter(REAL_RUN.id, 0)).toHaveLength(events);
  });

  it("without login a token is still refused, and the mark says that there was no login", async () => {
    const { url, store, mark } = await start({ auth: { mode: "off" } });
    seed(store);
    expect((await fetch(`${url}/api/runs/${REAL_RUN.id}/looked-at`, { method: "POST", headers: { authorization: `Bearer ${RUNNER_TOKEN}` } })).status).toBe(401);
    expect((await mark(REAL_RUN.id)).body.looked_at?.actor).toEqual({ login: "no-login" });
  });

  it("is refused for a run that a person approved, for an unknown run and for a bad note", async () => {
    const { store, mark } = await start();
    const { delivered_by, ...approved } = REAL_RUN;
    void delivered_by;
    store.insertRun({ ...approved, id: "approved", merge: { ...REAL_RUN.merge, state: "refused", code: "conflict" } as Run["merge"] });
    expect((await mark("approved")).status).toBe(409);
    expect((await mark("nothing")).status).toBe(404);
    seed(store);
    expect((await mark(REAL_RUN.id, { note: "x".repeat(AUTO_DELIVERY_LIMITS.lookNote + 1) })).status).toBe(400);
    expect((await mark(REAL_RUN.id, { note: "a\u0007b" })).status).toBe(400);
    expect((await mark(REAL_RUN.id, { approve: true })).status).toBe(400);
    expect(store.getRun(REAL_RUN.id)?.looked_at).toBeUndefined();
  });
});

describe("the automatic deliveries of a repo", () => {
  it("are the last 10, newest merge first, without the runs a person approved and those of other repos", async () => {
    const { store, mark, list } = await start();
    const total = AUTO_DELIVERY_LIMITS.deliveries + 2;
    // Stored in another order than merged.
    for (let n = total; n > 0; n--) seed(store, auto(`a${n}`, n));
    const { delivered_by, ...approved } = auto("approved", 50);
    void delivered_by;
    store.insertRun({ ...approved, merge: { ...approved.merge, state: "refused" } as Run["merge"] });
    store.insertRun(auto("other", 51, { repo: "web" }));
    await mark("a12", { note: "ok" });
    const answer = await list();
    expect(answer.deliveries.map((d) => d.run_id)).toEqual(Array.from({ length: 10 }, (_, i) => `a${total - i}`));
    expect(answer.not_looked_at).toBe(total - 1);
    expect(answer.deliveries[0]).toMatchObject({ ticket: { number: 10 }, ticket_title: "Add a file hello.txt", pr_url: REAL_RUN.pr_url, merged_at: minute(12), changed_lines: 1, files: 1, looked_at: { note: "ok" } });
    expect(answer.deliveries[1]).not.toHaveProperty("looked_at");
    expect(await list("web")).toMatchObject({ deliveries: [{ run_id: "other" }], not_looked_at: 1 });
    expect(await list("nothing")).toEqual({ deliveries: [], not_looked_at: 0 });
  });

  it("are in the order of their merges, not of their start or their end", async () => {
    const { store, list } = await start();
    for (const [id, started, merged] of [["b", 3, 20], ["c", 1, 30], ["a", 2, 10]] as const) seed(store, auto(id, started, { merge: { ...REAL_RUN.merge, at: minute(merged) } as Run["merge"] }));
    expect((await list()).deliveries.map((d) => d.run_id)).toEqual(["c", "b", "a"]);
  });

  it("are only read here", async () => {
    const { url, store, cookie } = await start();
    seed(store);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await api(url, method, "/api/auto-delivery/repos/hello/deliveries", {}, cookie)).status).toBe(405);
  });

  it("have the size of the server's last decision, and none for a run on several repos", () => {
    const decided = (origin: "orchestrator" | "runner", lines: number[]) => ({ origin, ts: minute(1), event: { type: "delivery.decided", policy: { limits: lines.map((changed_lines) => ({ changed_lines, files: 1 })) } } }) as unknown as EventEnvelope;
    expect(measuredSize([decided("orchestrator", [7]), decided("runner", [1])])).toEqual({ changed_lines: 7, files: 1 });
    expect(measuredSize([decided("orchestrator", [7, 8])])).toEqual({});
  });

  it("have the runs without delivered_by of which brt merged a change, each once, by the time of the merge", async () => {
    const { store, mark, list } = await start();
    seed(store, auto("usual", 2));
    const late = (id: string, n: number, over: Partial<Run>) => {
      const { delivered_by, ...rest } = auto(id, n, over);
      void delivered_by;
      seed(store, rest);
    };
    const merge = REAL_RUN.merge as NonNullable<Run["merge"]>;
    late("stopped", 3, { state: "discarded" });
    late("elsewhere", 4, { state: "needs_attention", merge: { ...merge, at: minute(4), code: "merged_other_base", other_base: "next" } });
    late("earlier", 1, { merge: undefined, earlier_merge: { ...merge, at: minute(1), pr_url: "https://github.com/acmeco/hello/pull/3" }, pr_url: "https://github.com/acmeco/hello/pull/4" });
    // Newer work has a larger decision after that merge.
    const decided = REAL_EVENTS.find((e) => e.envelope.event.type === "delivery.decided")?.envelope as EventEnvelope;
    const larger = structuredClone(decided) as EventEnvelope & { event: { policy: { limits: { changed_lines: number }[] } } };
    for (const limit of larger.event.policy.limits) limit.changed_lines = 99;
    store.appendEvent({ ...larger, run_id: "earlier", seq: 9_000, ts: "2027-01-01T00:00:00.000Z" });
    late("unknown", 5, { merge: { ...merge, state: "unknown" } });
    late("other-repo", 6, { repo: "web" });
    const { deliveries, not_looked_at } = await list();
    expect(deliveries.map((d) => d.run_id)).toEqual(["elsewhere", "stopped", "usual", "earlier"]);
    expect(not_looked_at).toBe(4);
    const [elsewhere, stopped, usual, earlier] = deliveries;
    expect(elsewhere).toMatchObject({ state: "needs_attention", on_default: "unknown", other_base: "next" });
    expect(stopped).toMatchObject({ state: "discarded", pr_url: REAL_RUN.pr_url, merged_at: minute(3) });
    for (const key of ["state", "earlier", "on_default"]) expect(usual).not.toHaveProperty(key);
    expect(earlier).toMatchObject({ earlier: true, pr_url: "https://github.com/acmeco/hello/pull/3", changed_lines: usual?.changed_lines });
    expect((await mark("stopped", { name: "Dana" })).body).toMatchObject({ state: "discarded", looked_at: { actor: { name: "Dana" } } });
    expect((await mark("unknown")).status).toBe(409);
    expect((await list()).not_looked_at).toBe(3);
  });

  it("are found in a database that is opened again", () => {
    const cache = join(tmpdir(), "brt-tests", "looked-at");
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(join(cache, "db-"));
    dirs.push(dir);
    const path = join(dir, "db.sqlite");
    let store = new Store(path);
    store.insertRun(REAL_RUN);
    store.close();
    store = new Store(path);
    expect(store.automaticDeliveries("hello", 10)).toMatchObject({ runs: [{ id: REAL_RUN.id }], not_looked_at: 1 });
    store.close();
  });
});
