import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MEMORY_LIMITS, MEMORY_SUGGESTION_LIMITS, Run, Settings, type Event, type Finding, type MemoryLogPage, type MemoryNodeAnswer, type MemoryNodeList, type MemoryScope, type MemoryStats, type MemorySuggestion, type MemorySuggestionList } from "@brt/protocol";
import { runSuggestions } from "./memory-suggestions.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import type { Store } from "../store/store.ts";
import { Harness, IMPL, fence, gatesRound, toEvaluate, turn } from "../testing/test-support-delivery.ts";
import { api, login } from "../testing/test-support.ts";

const TOKEN = "ui-token-for-memory-suggestion-tests";
const SOLAR = "repo=solar";
const GITHUB_TOKEN = `ghp_${"A1b2C3d4E5".repeat(3)}abcdef`;
const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

type Ctx = { url: string; cookie: string; server: RunningServer };
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const switches = (repos: string[], workspaces: string[] = []): Settings["memory"] => ({
  repos: Object.fromEntries(repos.map((name) => [name, { enabled: true }])),
  workspaces: Object.fromEntries(workspaces.map((name) => [name, { enabled: true }])),
});

async function start(memory: Settings["memory"] = switches(["solar"]), dbPath = ":memory:"): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: TOKEN }, runnerToken: "runner-token-for-memory-suggestion-tests", dbPath });
  servers.push(server);
  const cookie = await login(server.url, TOKEN);
  const { version } = server.orchestrator.settings;
  expect((await api(server.url, "PUT", "/api/settings", { ...Settings.parse({ repo_limits: {}, templates: [] }), memory, version }, cookie)).status).toBe(200);
  return { url: server.url, cookie, server };
}

type Origin = "orchestrator" | "runner";
type Step = Event | [Origin, Event];

// A run as stored, with its cursors in the order of `steps`. A tuple names the origin of an event.
function stored(store: Store, id: string, over: Partial<Run>, steps: Step[]): number[] {
  const at = over.updated_at ?? ago(1);
  store.insertRun(Run.parse({ id, created_at: at, updated_at: at, kind: "ticket", state: "delivered", machine_id: "m1", repo: "solar", session_id: null, labels: [], limits: {}, priority: 0, ticket: { number: 12, repo: "acme/solar" }, ...over }));
  const seq = { orchestrator: 0, runner: 0 };
  return steps.map((step) => {
    const [origin, event] = Array.isArray(step) ? step : (["orchestrator", step] as const);
    const done = store.appendEvent({ v: 1, origin, machine_id: "m1", run_id: id, session_id: null, agent_id: null, seq: seq[origin]++, ts: at, event });
    if (done === null) throw new Error("not stored");
    return done.cursor;
  });
}

const blocker = (title: string, over: Partial<Finding> = {}): Finding => ({ severity: "blocker", title, detail: "why it is wrong", ...over });
const reviewed = (...blockers: Finding[]): Event[] => [
  { type: "stage.started", stage: "review" },
  { type: "review.parsed", review: { summary: "", findings: blockers }, blockers },
  { type: "stage.ended", stage: "review", outcome: blockers.length > 0 ? "failed" : "passed" },
];
const fix: Event = { type: "stage.started", stage: "fix" };
const report = (...open_decisions: string[]): Event => ({ type: "report.parsed", report: { summary: "SUMMARY", open_decisions } });
const said = (decision: "approve" | "request_changes" | "discard", text?: string, override = false): Event => ({ type: "evaluation.recorded", decision, override, ...(text === undefined ? {} : { text }) });

const list = async (ctx: Ctx, scope = SOLAR): Promise<MemorySuggestionList> => {
  const answer = await api<MemorySuggestionList>(ctx.url, "GET", `/api/memory/suggestions?${scope}`, undefined, ctx.cookie);
  expect(answer.status).toBe(200);
  return answer.body;
};
const titles = async (ctx: Ctx, scope = SOLAR): Promise<string[]> => (await list(ctx, scope)).suggestions.map((s) => s.title);
const post = <T = { error: string }>(ctx: Ctx, action: "accept" | "dismiss", body: object, scope = SOLAR, cookie: string | undefined = ctx.cookie) => api<T>(ctx.url, "POST", `/api/memory/suggestions/${action}?${scope}`, body, cookie);
const form = ({ key, kind, title, body, anchors }: MemorySuggestion, over: object = {}) => ({ key, kind, title, body, anchors, ...over });
const only = async (ctx: Ctx, scope = SOLAR): Promise<MemorySuggestion> => {
  const { suggestions } = await list(ctx, scope);
  expect(suggestions).toHaveLength(1);
  return suggestions[0] as MemorySuggestion;
};
const remove = (ctx: Ctx, id: string, scope = SOLAR) => api(ctx.url, "DELETE", `/api/memory/nodes/${id}?${scope}`, undefined, ctx.cookie);

describe("what is suggested", () => {
  it("a run played through the orchestrator gives one suggestion per source, with its kind and the origin of its words", async () => {
    const h = new Harness(undefined, { loginRequired: true });
    const id = toEvaluate(h);
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "Use the parser of the CLI.\nNot a second one." });
    h.take("session.send");
    turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add it", open_decisions: ["Kept the old name of the flag."] }));
    gatesRound(h, id, 2);
    h.take("session.start");
    h.emit(id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev2");
    turn(h, id, "s-rev2", fence({ summary: "One problem.", findings: [{ severity: "blocker", title: "The flag is ignored", detail: "main() never reads it", file: "src/cli.ts", line: 3 }, { severity: "minor", title: "A typo" }] }));
    const ctx = await start();
    const store = ctx.server.orchestrator.store;
    // The rest of the fix round is not needed: the stage event is what counts.
    const events = h.store.eventsAfter(id, 0).map((e): [Origin, Event] => [e.envelope.origin, e.envelope.event]);
    expect(events.at(-1)?.[1]).toMatchObject({ type: "stage.started", stage: "fix" });
    stored(store, id, {}, [...events, said("approve", "The failing test is broken on main too.", true)]);
    const { suggestions, more } = await list(ctx);
    expect(more).toBe(false);
    expect(suggestions).toMatchObject([
      { from: "request_changes", kind: "change_request", title: "Use the parser of the CLI.", body: "Use the parser of the CLI.\nNot a second one.", text_origin: "person", anchors: [] },
      { from: "open_decision", kind: "decision", title: "Kept the old name of the flag.", text_origin: "agent" },
      { from: "review_blocker", kind: "finding", title: "The flag is ignored", body: "main() never reads it", anchors: [{ path: "src/cli.ts" }], text_origin: "agent" },
      { from: "override", kind: "decision", title: "The failing test is broken on main too.", text_origin: "person" },
    ]);
    for (const s of suggestions) {
      expect(s).toMatchObject({ run_id: id, ticket: "acme/solar#12" });
      expect(Object.keys(s).filter((key) => ["check", "supersedes", "review_after", "needs_review", "touched_since"].includes(key))).toEqual([]);
    }
  });

  it("leaves out what no person or fix round acted on", async () => {
    const ctx = await start();
    const { store } = ctx.server.orchestrator;
    stored(store, "r1", {}, [report("Of an earlier report"), said("request_changes"), ...reviewed(blocker("No fix followed")), said("approve", "approved, gates passed")]);
    stored(store, "r2", { state: "discarded" }, [report("Approved, then discarded"), said("approve"), said("discard", "Wrong approach")]);
    stored(store, "r3", {}, [report("Delivered by the server alone")]);
    stored(store, "r4", { state: "failed" }, [said("request_changes", "Of a failed run")]);
    stored(store, "r5", { mode: "verify" }, [said("request_changes", "Of a verify-only run")]);
    stored(store, "r6", { updated_at: ago(MEMORY_SUGGESTION_LIMITS.days + 1) }, [said("request_changes", "Of an old run")]);
    stored(store, "r7", { repo: "other" }, [said("request_changes", "Of another repo")]);
    // A runner cannot write these types; a row stored before the hub refused them does not count.
    stored(store, "r8", {}, [["runner", said("request_changes", "Of a runner")], ["runner", report("Of a runner")]]);
    expect(await titles(ctx)).toEqual(expect.arrayContaining(["Of an earlier report", "Wrong approach"]));
    expect(await titles(ctx)).toHaveLength(2);
  });

  it("takes no text from the output of a gate or a tool, or from a diff", async () => {
    const ctx = await start();
    const SECRET = "OUTPUT-OF-A-TOOL";
    stored(ctx.server.orchestrator.store, "r1", {}, [
      { type: "stage.started", stage: "implement" },
      ["runner", { type: "diff.captured", round: 1, base_sha: "ba5e1234", files: [{ path: SECRET, status: "added", added: 1, removed: 0, binary: false }], patch: SECRET, truncated: false, tree: "abc1234" }],
      ["runner", { type: "gate.finished", gate_id: "test", round: 1, required: true, status: "failed", exit_code: 1, duration_ms: 1, output_tail: SECRET }],
      ["runner", { type: "message.assistant", text: SECRET }],
      ["runner", { type: "tool.finished", tool_use_id: "t1", outcome: "ok", output: SECRET } as unknown as Event],
      ...reviewed(blocker("A finding")),
      fix,
      said("approve"),
    ]);
    const answer = await list(ctx);
    expect(answer.suggestions).toHaveLength(1);
    expect(JSON.stringify(answer)).not.toContain(SECRET);
  });

  it("holds only text that a node can keep: credentials, control characters, long text and odd paths", async () => {
    const ctx = await start();
    stored(ctx.server.orchestrator.store, "r1", {}, [
      ...reviewed(blocker("T".repeat(300), { file: "../../etc/passwd" }), blocker("Bad\u202Etitle\u0007", { detail: `token ${GITHUB_TOKEN}`, file: `src/${GITHUB_TOKEN}` }), blocker(" \u200B ")),
      fix,
      said("request_changes", "word ".repeat(600)),
    ]);
    const { suggestions } = await list(ctx);
    expect(suggestions).toHaveLength(3);
    const [long, bad, person] = suggestions as [MemorySuggestion, MemorySuggestion, MemorySuggestion];
    expect(long.title).toBe("T".repeat(MEMORY_LIMITS.title));
    expect(long.body).toBe(`${"T".repeat(300)}\n\nwhy it is wrong`);
    expect(bad).toMatchObject({ title: "Badtitle", body: "token [redacted]" });
    expect(person.cut).toBe(true);
    expect(person.body).toHaveLength(MEMORY_LIMITS.body);
    for (const s of suggestions) {
      expect(s.anchors).toEqual([]);
      expect((await post(ctx, "accept", form(s))).status).toBe(201);
    }
  });

  it("counts the same words twice in one run as one suggestion", async () => {
    const ctx = await start();
    stored(ctx.server.orchestrator.store, "r1", {}, [...reviewed(blocker("Again")), fix, ...reviewed(blocker("Again")), fix, ...reviewed()]);
    const s = await only(ctx);
    expect((await post(ctx, "dismiss", { key: s.key })).status).toBe(204);
    expect(await titles(ctx)).toEqual([]);
  });

  it("keeps equal words on different files apart", async () => {
    const ctx = await start();
    stored(ctx.server.orchestrator.store, "r1", {}, [...reviewed(blocker("Same", { file: "src/a.ts" }), blocker("Same", { file: "src/b.ts" })), fix]);
    const { suggestions } = await list(ctx);
    expect(suggestions.map((s) => s.anchors)).toEqual([[{ path: "src/a.ts" }], [{ path: "src/b.ts" }]]);
    expect((await post(ctx, "dismiss", { key: must(suggestions[0]).key })).status).toBe(204);
    expect((await only(ctx)).anchors).toEqual([{ path: "src/b.ts" }]);
  });

  it("takes the first 100 blockers and 100 open decisions of a run, says that it left some out, and stays quick", async () => {
    const ctx = await start();
    const { store } = ctx.server.orchestrator;
    const { perRun, suggestions: max } = MEMORY_SUGGESTION_LIMITS;
    const many = Array.from({ length: 10_000 }, (_, i) => blocker(`Blocker ${i}`));
    const cursors = stored(store, "r1", {}, [...reviewed(...many.slice(0, 60)), fix, ...reviewed(...many.slice(60)), fix, report(...many.map((_, i) => `Decision ${i}`)), said("approve")]);
    const run = must(store.getRun("r1"));
    const events = store.historyEvents(run);
    const before = performance.now();
    const { found, leftOut } = runSuggestions(run, events);
    // It was seconds with every pair compared.
    expect(performance.now() - before).toBeLessThan(500);
    expect(leftOut).toBe(true);
    expect(found.map((f) => f.suggestion.title)).toEqual([...many.slice(0, perRun).map((b) => b.title), ...Array.from({ length: perRun }, (_, i) => `Decision ${i}`)]);
    const first = await list(ctx);
    expect(first).toMatchObject({ more: true, entries_left_out: true });
    expect(first.suggestions).toHaveLength(max);
    // One past the limit is not a suggestion.
    expect((await post(ctx, "dismiss", { key: `r1:finding:${cursors[7]}.${perRun - 60}` })).status).toBe(404);
    for (const f of found) expect((await post(ctx, "dismiss", { key: f.suggestion.key })).status).toBe(204);
    expect(await list(ctx)).toEqual({ enabled: true, suggestions: [], more: false, entries_left_out: true });
  });

  it("does not say that it left some out at the limit itself", async () => {
    const ctx = await start();
    const { perRun } = MEMORY_SUGGESTION_LIMITS;
    stored(ctx.server.orchestrator.store, "r1", {}, [...reviewed(...Array.from({ length: perRun }, (_, i) => blocker(`Blocker ${i}`))), fix, report(...Array.from({ length: perRun }, (_, i) => `Decision ${i}`)), said("approve")]);
    expect(await list(ctx)).not.toHaveProperty("entries_left_out");
  });

  it("gives at most 50, newest run first, and says that there are more", async () => {
    const ctx = await start();
    for (let i = 0; i < 60; i++) stored(ctx.server.orchestrator.store, `r${i}`, { updated_at: ago(1 + i / 10) }, [said("request_changes", `Text ${i}`)]);
    const answer = await list(ctx);
    expect(answer.more).toBe(true);
    expect(answer).not.toHaveProperty("runs_left_out");
    expect(answer.suggestions.map((s) => s.title)).toEqual(Array.from({ length: 50 }, (_, i) => `Text ${i}`));
  });

  it("gives none with memory off, and refuses to accept or dismiss there", async () => {
    const ctx = await start(switches(["other"]));
    const [cursor] = stored(ctx.server.orchestrator.store, "r1", {}, [said("request_changes", "Hidden")]);
    expect(await list(ctx)).toEqual({ enabled: false, suggestions: [], more: false });
    const key = `r1:change_request:${cursor}`;
    expect(await post(ctx, "accept", { key, kind: "note", title: "x" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("memory is off") } });
    expect((await post(ctx, "dismiss", { key })).status).toBe(409);
  });
});

describe("accept", () => {
  it("stores what the person saved, with the origin and the source of the run, and one accepted line", async () => {
    const ctx = await start();
    const [, , , , fixed] = stored(ctx.server.orchestrator.store, "r1", {}, [
      ["runner", { type: "diff.captured", round: 1, base_sha: "ba5e1234", files: [], patch: "", truncated: false, tree: "abc1234" }],
      ...reviewed(blocker("The flag is ignored", { file: "src/cli.ts" })),
      fix,
    ]);
    const s = await only(ctx);
    expect(s.key).toBe(`r1:finding:${fixed}.0`);
    const answer = await post<MemoryNodeAnswer>(ctx, "accept", form(s, { title: "Read every flag", body: `my words ${GITHUB_TOKEN}`, concept: "flags" }));
    expect(answer.status).toBe(201);
    expect(answer.body.node).toMatchObject({ repo: "solar", kind: "finding", status: "active", title: "Read every flag", body: "my words [redacted]", concept: "flags", text_origin: "agent", anchors: [{ path: "src/cli.ts" }], source: { run_id: "r1", ticket: "acme/solar#12", base_sha: "ba5e1234", tree: "abc1234" } });
    expect(answer.body.notice).toMatch(/redacted/);
    expect(answer.body.log.map((l) => [l.action, l.detail])).toEqual([["accepted", { kind: "finding", way: "suggestion", key: s.key, changed: ["title", "body"] }]]);
    expect(await titles(ctx)).toEqual([]);
    expect(await post(ctx, "accept", form(s))).toMatchObject({ status: 409, body: { error: "this suggestion was already accepted or dismissed" } });
    const { body: stats } = await api<MemoryStats>(ctx.url, "GET", `/api/memory/stats?${SOLAR}`, undefined, ctx.cookie);
    expect(stats.numbers?.recorded).toMatchObject({ nodes: 1, by_kind: { finding: 1 }, by_way: { remember: 0, by_hand: 0, suggestion: 1, unknown: 0 } });
  });

  it("gives an open decision the commit of the last capture before the approval, not one after it", async () => {
    const ctx = await start();
    const capture = (round: number, tree: string): [Origin, Event] => ["runner", { type: "diff.captured", round, base_sha: "ba5e1234", files: [], patch: "", truncated: false, tree }];
    stored(ctx.server.orchestrator.store, "r1", {}, [capture(1, "aaa1111"), report("Kept the name"), capture(2, "bbb2222"), said("approve"), capture(3, "ccc3333")]);
    expect((await post<MemoryNodeAnswer>(ctx, "accept", form(await only(ctx)))).body.node.source).toMatchObject({ decision: "approve", base_sha: "ba5e1234", tree: "bbb2222" });
  });

  it("needs the login cookie of a person, and refuses every field that a suggestion cannot carry", async () => {
    const ctx = await start();
    stored(ctx.server.orchestrator.store, "r1", {}, [said("request_changes", "Text")]);
    const s = await only(ctx);
    const noCookie = await fetch(`${ctx.url}/api/memory/suggestions/accept?${SOLAR}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(form(s)) });
    expect(noCookie.status).toBe(401);
    for (const action of ["accept", "dismiss"]) {
      const token = await fetch(`${ctx.url}/api/memory/suggestions/${action}?${SOLAR}`, { method: "POST", headers: { "content-type": "application/json", cookie: ctx.cookie, authorization: "Bearer x" }, body: JSON.stringify(action === "accept" ? form(s) : { key: s.key }) });
      expect(token.status).toBe(401);
    }
    for (const extra of [{ text_origin: "person" }, { source: {} }, { supersedes: `mem_${"a".repeat(20)}` }, { check: { type: "protected_paths" } }, { repo: "other" }, { needs_review: {} }]) expect((await post(ctx, "accept", form(s, extra))).status, JSON.stringify(extra)).toBe(400);
    expect((await post(ctx, "accept", form(s, { title: "x".repeat(121) }))).status).toBe(400);
    expect((await post(ctx, "accept", form(s, { anchors: [{ path: "../x" }] }))).status).toBe(400);
    expect(await titles(ctx)).toEqual(["Text"]);
  });

  it("finds a key only in its own scope, and stores nothing for a key that no run gives", async () => {
    const ctx = await start(switches(["solar", "other"]));
    const { store } = ctx.server.orchestrator;
    stored(store, "r1", {}, [said("request_changes", "Text")]);
    const s = await only(ctx);
    for (const [key, scope] of [[s.key, "repo=other"], ["r1:change_request:999999", SOLAR], ["r9:change_request:1", SOLAR]] as const) {
      expect((await post(ctx, "accept", form(s, { key }), scope)).status).toBe(404);
      expect((await post(ctx, "dismiss", { key }, scope)).status).toBe(404);
    }
    expect((await post(ctx, "dismiss", { key: "some text of a person" })).status).toBe(400);
    expect(store.memorySuggestionsDone("r1")).toEqual([]);
    expect(await titles(ctx)).toEqual(["Text"]);
  });
});

describe("what does not come back", () => {
  it("a dismissed key, also after a restart; only the key is kept, and no log line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-suggestions-"));
    try {
      const path = join(dir, "db.sqlite");
      const ctx = await start(undefined, path);
      const [cursor] = stored(ctx.server.orchestrator.store, "r1", {}, [said("request_changes", "Text")]);
      const s = await only(ctx);
      expect((await post(ctx, "dismiss", { key: s.key })).status).toBe(204);
      expect((await post(ctx, "dismiss", { key: s.key })).status).toBe(204);
      expect(await post(ctx, "accept", form(s))).toMatchObject({ status: 409 });
      expect(ctx.server.orchestrator.store.memorySuggestionsDone("r1")).toEqual([`r1:change_request:${cursor}`]);
      const { body: log } = await api<MemoryLogPage>(ctx.url, "GET", `/api/memory/log?${SOLAR}`, undefined, ctx.cookie);
      expect(log.entries.map((e) => e.action)).toEqual(["switched_on"]);
      await servers.pop()?.close();
      expect(await titles(await start(undefined, path))).toEqual([]);
    } finally {
      for (const server of servers.splice(0)) await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an evaluation that was remembered, or that a note already covered", async () => {
    const ctx = await start();
    const [first, second] = stored(ctx.server.orchestrator.store, "r1", {}, [said("request_changes", "Remembered"), said("request_changes", "Known")]);
    expect(await titles(ctx)).toEqual(["Remembered", "Known"]);
    const made = await api<{ results: { node_id: string }[] }>(ctx.url, "POST", "/api/runs/r1/remember", { evaluation: first, title: "Other words" }, ctx.cookie);
    expect(await titles(ctx)).toEqual(["Known"]);
    expect((await api(ctx.url, "POST", "/api/runs/r1/remember", { evaluation: second, already_known: made.body.results[0]?.node_id }, ctx.cookie)).status).toBe(200);
    expect(await titles(ctx)).toEqual([]);
  });

  it("the words of a note that was deleted: accepted, remembered, or said twice in the run", async () => {
    const ctx = await start();
    const [, , , , , remembered] = stored(ctx.server.orchestrator.store, "r1", {}, [...reviewed(blocker("Accepted")), fix, ...reviewed(blocker("Accepted")).slice(0, 1), said("request_changes", "Remembered"), said("request_changes", "Remembered")]);
    const [s] = (await list(ctx)).suggestions as [MemorySuggestion];
    const accepted = await post<MemoryNodeAnswer>(ctx, "accept", form(s));
    const made = await api<{ results: { node_id: string }[] }>(ctx.url, "POST", "/api/runs/r1/remember", { evaluation: remembered }, ctx.cookie);
    for (const id of [accepted.body.node.id, must(made.body.results[0]).node_id]) expect((await remove(ctx, id)).status).toBe(204);
    expect((await api<MemoryNodeList>(ctx.url, "GET", `/api/memory/nodes?${SOLAR}&status=all`, undefined, ctx.cookie)).body.total).toBe(0);
    expect(await titles(ctx)).toEqual([]);
  });

  it("comes back for a refused accept: nothing is stored", async () => {
    const ctx = await start();
    stored(ctx.server.orchestrator.store, "r1", {}, [said("request_changes", "Text")]);
    const s = await only(ctx);
    expect((await post(ctx, "accept", form(s, { anchors: [{ path: `src/${GITHUB_TOKEN}` }] }))).status).toBe(400);
    expect(await titles(ctx)).toEqual(["Text"]);
  });
});

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("missing");
  return value;
};

describe("a workspace run", () => {
  const prepared = (...repos: string[]): [Origin, Event] => ["runner", { type: "workspace.prepared", path: "/w", repo: "shop", base_ref: "", base_sha: "", fetched: true, branch: "b", workspace: "shop", repos: repos.map((repo) => ({ repo, project: `acme/${repo}`, path: `/w/${repo}`, base_ref: "main", base_sha: "ba5e1234", fetched: true })) }];
  const placed = (...repos: string[]): Event => ({ type: "log", level: "info", message: "placed", placed: { workspace_repos: repos } } as unknown as Event);
  const over = (repos: string[], more: Partial<Run> = {}): Partial<Run> => ({ repo: "shop", workspace: "shop", workspace_repos: repos, ...more });
  const prepare: Event = { type: "stage.started", stage: "prepare" };
  const ON = switches(["api", "web", "foreign"], ["shop"]);
  const at = async (ctx: Ctx, scope: MemoryScope) => (await list(ctx, scope.repo !== undefined ? `repo=${scope.repo}` : `workspace=${scope.workspace}`)).suggestions.map((s) => [s.title, ...s.anchors.map((a) => a.path)]);

  it("gives a finding to the repo it names, and the words of people and reports to the workspace", async () => {
    const ctx = await start(ON);
    stored(ctx.server.orchestrator.store, "r1", over(["api", "web"]), [
      prepare,
      placed("api", "web"),
      prepared("api", "web"),
      { type: "stage.ended", stage: "prepare", outcome: "passed" },
      ["runner", { type: "diff.captured", round: 1, repo: "api", base_sha: "ba5e1234", files: [], patch: "", truncated: false, tree: "abc1234" }],
      ["runner", { type: "diff.captured", round: 1, repo: "web", base_sha: "ba5e5678", files: [], patch: "", truncated: false, tree: "def1234" }],
      ...reviewed(blocker("In api", { repo: "api", file: "src/a.ts" }), blocker("In web", { file: "web/src/b.ts" }), blocker("With both", { repo: "api", file: "api/src/c.ts" }), blocker("In all")),
      fix,
      said("request_changes", "Of the whole"),
    ]);
    expect(await at(ctx, { repo: "api" })).toEqual([["In api", "src/a.ts"], ["With both", "src/c.ts"]]);
    expect(await at(ctx, { repo: "web" })).toEqual([["In web", "src/b.ts"]]);
    expect(await at(ctx, { workspace: "shop" })).toEqual([["In all"], ["Of the whole"]]);
    const s = must((await list(ctx, "repo=api")).suggestions[0]);
    expect((await post(ctx, "accept", form(s), "workspace=shop")).status).toBe(404);
    expect((await post<MemoryNodeAnswer>(ctx, "accept", form(s), "repo=api")).body.node).toMatchObject({ repo: "api", source: { base_sha: "ba5e1234", tree: "abc1234" } });
  });

  it("keeps a finding of web when the same words are dismissed for api", async () => {
    const ctx = await start(ON);
    stored(ctx.server.orchestrator.store, "r1", over(["api", "web"]), [prepare, placed("api", "web"), prepared("api", "web"), { type: "stage.ended", stage: "prepare", outcome: "passed" }, ...reviewed(blocker("Same", { repo: "api", file: "src/a.ts" }), blocker("Same", { repo: "web", file: "src/a.ts" })), fix]);
    expect((await post(ctx, "dismiss", { key: (await only(ctx, "repo=api")).key }, "repo=api")).status).toBe(204);
    expect(await at(ctx, { repo: "api" })).toEqual([]);
    expect(await at(ctx, { repo: "web" })).toEqual([["Same", "src/a.ts"]]);
  });

  it("never suggests or accepts a note for a repo that only the runner or the review names", async () => {
    const ctx = await start(ON);
    const { store } = ctx.server.orchestrator;
    const finding = reviewed(blocker("Foreign", { repo: "foreign", file: "src/a.ts" }));
    const ended: Event = { type: "stage.ended", stage: "prepare", outcome: "passed" };
    // Outside the list of the server; a second workspace.prepared; no list of the server; not picked by the person.
    const cursors = [
      stored(store, "r1", over(["api", "foreign"]), [prepare, placed("api"), prepared("api", "foreign"), ended, ...finding, fix]).at(-1),
      stored(store, "r2", over(["api", "foreign"]), [prepare, placed("api", "foreign"), prepared("api"), prepared("api", "foreign"), ended, ...finding, fix]).at(-1),
      stored(store, "r3", over(["api", "foreign"]), [prepare, prepared("api", "foreign"), ended, ...finding, fix]).at(-1),
      stored(store, "r4", over(["api", "foreign"], { picked_repos: ["api"] }), [prepare, placed("api", "foreign"), prepared("api", "foreign"), ended, ...finding, fix]).at(-1),
    ];
    expect(await at(ctx, { repo: "foreign" })).toEqual([]);
    for (const [i, cursor] of cursors.entries()) expect((await post(ctx, "accept", { key: `r${i + 1}:finding:${cursor}.0`, kind: "finding", title: "Foreign" }, "repo=foreign")).status).toBe(404);
    expect(await at(ctx, { workspace: "shop" })).toEqual(Array.from({ length: 4 }, () => ["Foreign", "foreign/src/a.ts"]));
  });
});
