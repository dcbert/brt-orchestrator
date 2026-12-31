import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { QUICK_PRESET, RunDigest, StoredEvent, type Event, type FetchFailures, type Run } from "@brt/protocol";
import { repoRoot } from "@brt/testkit/sources";
import { digestRun } from "./run-digest.ts";
import { createServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, login } from "../testing/test-support.ts";

const TOKEN = "ui-token-for-digest-tests";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const run = (over: Partial<Run> = {}): Run => ({ id: "r1", kind: "ticket", repo: "solar", ticket: { number: 12 }, machine_id: "m1", session_id: null, state: "delivered", labels: [], priority: 0, created_at: ago(1), started_at: ago(1), updated_at: ago(1), limits: {}, ...over });

let seq = 0;
const put = (store: Store, run_id: string, event: Event, over: { origin?: "runner" | "orchestrator"; ts?: string; machine_id?: string } = {}) =>
  store.appendEvent({ v: 1, origin: "orchestrator", machine_id: "m1", run_id, session_id: null, agent_id: null, seq: seq++, ts: ago(1), event, ...over });
const digest = (r: Run, events: Event[], denied: { tool: string; count: number }[] = []) =>
  digestRun(r, events.map((event, i) => ({ cursor: i, envelope: { v: 1 as const, origin: "orchestrator" as const, machine_id: "m1", run_id: r.id, session_id: null, agent_id: null, seq: i, ts: ago(1), event } })), denied);

const stop: Event = { type: "run.state_changed", state: "needs_attention", cause: "cost_limit" };
const raise = (from: number, to: number): Event => ({ type: "cost_limit.changed", from, to, spent: from });

describe("digestRun", () => {
  it("counts the stops of the cost limit and those that no raise followed", () => {
    const r = run({ limits: { max_cost_usd: 12 }, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 9.5 } });
    expect(digest(r, [stop, raise(5, 8), stop, raise(8, 12)])).toMatchObject({ cost_usd: 9.5, cost_complete: true, cost_limit: { first: 5, last: 12, stops: 2, not_raised: 0 } });
    expect(digest(r, [raise(5, 8), stop]).cost_limit).toEqual({ first: 5, last: 12, stops: 1, not_raised: 1 });
    expect(digest(r, []).cost_limit).toEqual({ first: 12, last: 12, stops: 0, not_raised: 0 });
    expect(digest(run(), [{ type: "cost_limit.changed", to: 8, spent: 1 }]).cost_limit.first).toBeUndefined();
    expect(digest(r, [{ type: "run.state_changed", state: "needs_attention", reason: "the cost limit of $5.00 is reached" }]).cost_limit.stops).toBe(1);
  });

  it("keeps the last gate round, and no name or text that a tool or an agent could have made up", () => {
    const verdict = (gate_id: string, verdict: "passed" | "baseline_broken") => ({ gate_id, required: true, verdict, new_failures: ["SECRET test"], fixed: ["SECRET"] });
    const round = (n: number, ...verdicts: ReturnType<typeof verdict>[]): Event => ({ type: "gates.verdict", round: n, passed: true, verdicts });
    const d = digest(run(), [round(1, verdict("test", "passed")), round(2, verdict("test", "baseline_broken"), verdict("brt:empty-diff", "passed"), verdict("do SECRET things", "passed"))], [{ tool: "Bash", count: 3 }, { tool: "run SECRET", count: 9 }]);
    expect(d.gates).toEqual([{ gate_id: "test", verdict: "baseline_broken" }]);
    expect(d.denials).toEqual([{ tool: "Bash", count: 3 }]);
    expect(JSON.stringify(d)).not.toContain("SECRET");
  });

  it("says who ended the run only when the events do", () => {
    const decided = (decision: "approve" | "discard" | "request_changes"): Event => ({ type: "evaluation.recorded", decision, override: false, text: "SECRET" });
    const by = (state: Run["state"], events: Event[], over: Partial<Run> = {}) => digest(run({ state, ...over }), events).ended_by;
    expect(by("delivered", [decided("approve")])).toBe("person");
    expect(by("delivered", [], { delivered_by: "auto" })).toBe("server");
    expect(by("delivered", [])).toBeUndefined();
    expect(by("discarded", [decided("request_changes"), decided("discard")])).toBe("person");
    expect(by("discarded", [{ type: "run.stop_requested" }])).toBe("person");
    expect(by("discarded", [{ type: "run.state_changed", state: "discarded", reason: "stopped by the user before it started" }])).toBe("person");
    expect(by("discarded", [{ type: "run.state_changed", state: "discarded", reason: "the machine was removed" }])).toBeUndefined();
    expect(by("failed", [{ type: "run.stop_requested" }])).toBeUndefined();
  });

  it("says whether the run had a review and was a follow-up run", () => {
    const sort = (over: Partial<Run>) => { const { review, follow_up } = digest(run(over), []); return { review, follow_up }; };
    expect(sort({})).toEqual({ review: true, follow_up: false });
    expect(sort({ preset: QUICK_PRESET, follow_up_of: "r0" })).toEqual({ review: false, follow_up: true });
  });

  it("reads the recorded runs from the store, without the texts in their events", () => {
    const read = (name: string) => readFileSync(join(repoRoot, "packages/testkit/fixtures", name), "utf8");
    const results = ["ticket-run", "automatic-delivery"].map((name) => {
      const store = new Store(":memory:");
      cleanup.push(() => store.close());
      const events = read(`${name}.events.jsonl`).trim().split("\n").map((line) => StoredEvent.parse(JSON.parse(line)));
      for (const { envelope } of events) store.appendEvent(envelope);
      const id = events[0]?.envelope.run_id ?? "";
      const r = name === "ticket-run" ? run({ id, state: "delivered" }) : ({ ...(JSON.parse(read(`${name}.run.json`)) as Run), id });
      const d = digestRun(r, store.digestEvents(id), store.deniedTools(id));
      expect(RunDigest.strict().safeParse(d).success).toBe(true);
      return { state: d.state, gates: d.gates, denials: d.denials, ended_by: d.ended_by, stops: d.cost_limit.stops };
    });
    expect(results).toMatchInlineSnapshot(`
      [
        {
          "denials": [
            {
              "count": 1,
              "tool": "Bash",
            },
          ],
          "ended_by": undefined,
          "gates": [],
          "state": "delivered",
          "stops": 0,
        },
        {
          "denials": [],
          "ended_by": "server",
          "gates": [
            {
              "gate_id": "check",
              "verdict": "passed",
            },
          ],
          "state": "delivered",
          "stops": 0,
        },
      ]
    `);
  });
});

describe("the routes", () => {
  async function start() {
    const server = await createServer({ auth: { mode: "on", uiToken: TOKEN }, runnerToken: "runner-token-for-digest-tests", dbPath: ":memory:" });
    cleanup.push(() => server.close());
    const cookie = await login(server.url, TOKEN);
    const get = async <T,>(path: string) => api<T>(server.url, "GET", path, undefined, cookie);
    const ids = async (query: string) => (await get<{ runs: RunDigest[] }>(`/api/advice/runs?${query}`)).body.runs.map((r) => r.run_id);
    return { server, store: server.orchestrator.store, get, ids, cookie };
  }

  it("give the last 10 finished runs of a repo or a workspace, newest first, and those of a ticket", async () => {
    const { store, ids } = await start();
    for (let i = 0; i < 12; i++) store.insertRun(run({ id: `s${i}`, created_at: ago(2 + i) }));
    const others: Record<string, Partial<Run>> = {
      working: { state: "running" },
      verify: { mode: "verify" },
      old: { created_at: ago(31) },
      web: { repo: "web" },
      prompt: { kind: "prompt", ticket: undefined },
      space: { workspace: "work", ticket: { number: 13 } },
      key: { repo: "work", workspace: "work", ticket: { key: "PROJ-1" }, state: "discarded" },
    };
    for (const [id, over] of Object.entries(others)) store.insertRun(run({ id, ...over }));
    expect(await ids("repo=solar")).toEqual(Array.from({ length: 10 }, (_, i) => `s${i}`));
    expect(await ids("repo=solar&kind=prompt")).toEqual(["prompt"]);
    expect((await ids("workspace=work")).sort()).toEqual(["key", "space"]);
    expect(await ids("repo=solar&ticket=13")).toEqual(["space"]);
    expect(await ids("ticket=PROJ-1")).toEqual(["key"]);
  });

  it("give the last 10 runs of one sort, however many of another sort are newer", async () => {
    const { store, ids } = await start();
    for (let i = 0; i < 12; i++) store.insertRun(run({ id: `quick${i}`, preset: QUICK_PRESET, created_at: ago(1 + i) }));
    for (let i = 0; i < 3; i++) store.insertRun(run({ id: `full${i}`, created_at: ago(14 + i) }));
    store.insertRun(run({ id: "follow", follow_up_of: "full0", created_at: ago(20) }));
    // It cannot be read, so it counts as a run with a review, as in the pipeline.
    store.insertRun(run({ id: "broken", preset: { ...QUICK_PRESET, fix_rounds: 99 }, created_at: ago(21) }));
    expect(await ids("repo=solar")).toHaveLength(10);
    expect(await ids("repo=solar&review=true&follow_up=false")).toEqual(["full0", "full1", "full2", "broken"]);
    expect(await ids("repo=solar&review=false&follow_up=false")).toEqual(Array.from({ length: 10 }, (_, i) => `quick${i}`));
    expect(await ids("repo=solar&follow_up=true")).toEqual(["follow"]);
  });

  it("refuse an unclear question, a missing login and a change", async () => {
    const { server, get, cookie } = await start();
    for (const query of ["", "repo=a&workspace=b", "ticket=12", "repo=a&ticket=PROJ-1", "repo=a&ticket=0", "repo=a&kind=terminal", "repo=a&limit=500", "repo=a&review=1"]) expect((await get(`/api/advice/runs?${query}`)).status, query).toBe(400);
    for (const path of ["/api/advice/runs?repo=a", "/api/advice/fetch-failures"]) {
      expect((await api(server.url, "GET", path)).status).toBe(401);
      expect((await api(server.url, "POST", path, {}, cookie)).status).toBe(405);
    }
  });

  it("count the runs per machine that stopped at a fetch in the last 7 days, each once", async () => {
    const { store, get } = await start();
    const failed: Event = { type: "run.state_changed", state: "needs_attention", cause: "base_not_fetched", reason: "SECRET" };
    const last = ago(1);
    for (const [id, over] of Object.entries({ a: {}, b: {}, c: { updated_at: ago(8) }, d: {}, e: {}, old: { created_at: ago(31) } })) store.insertRun(run({ id, ...over }));
    put(store, "a", failed, { ts: ago(2) });
    put(store, "a", failed, { ts: ago(3) });
    put(store, "b", failed, { ts: last });
    put(store, "old", failed);
    put(store, "c", failed, { ts: ago(8) });
    put(store, "d", failed, { machine_id: "m2", ts: ago(9) });
    put(store, "e", { type: "run.state_changed", state: "needs_attention", cause: "cost_limit" });
    const { body } = await get<FetchFailures>("/api/advice/fetch-failures");
    expect(body).toEqual({ machines: [{ machine_id: "m1", runs: 2, last_at: last }] });
  });
});
