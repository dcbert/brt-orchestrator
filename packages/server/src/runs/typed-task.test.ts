import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TYPED_TASK, type Event, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { createServer } from "../http/server.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { api, connectRunner, login } from "../testing/test-support.ts";
import { Harness, IMPL, PATCH, REMOTE, dirs, fence, gatesRound, turn } from "../testing/test-support-delivery.ts";

const CAPABILITIES = ["ticket", "merge", "change_request_check", TYPED_TASK];
const OLDER = ["ticket", "merge", "change_request_check"];
const FILE = Buffer.from("From 1111111111111111111111111111111111111111\nSubject: [PATCH] feat: add a greeting\n");
const KEPT = { bytes: FILE.length, sha256: createHash("sha256").update(FILE).digest("hex") };
const TOKEN = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
const TASK = { title: "Add a greeting", text: "Say hello." };

function create(h: Harness, task = TASK): string {
  return h.orchestrator.createRun({ kind: "ticket", repo: "solar", task, labels: [], limits: {}, priority: 0 }).id;
}

function toEvaluate(h: Harness, task = TASK, patch = PATCH): string {
  h.patch = patch;
  const id = create(h, task);
  const start = h.take("run.start", false);
  h.emit(id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/main", base_sha: h.base, fetched: false, branch: "feature/add-a-greeting-r1", repo_remote: REMOTE });
  h.result(start);
  gatesRound(h, id, 0);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
  turn(h, id, IMPL, fence({ summary: "Added.", commit_subject: "add a greeting", open_decisions: [] }));
  gatesRound(h, id, 1);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
  turn(h, id, "s-rev", fence({ summary: "Looks right.", findings: [] }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, "s-rev");
  return id;
}

const approve = (h: Harness, id: string) => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree1" });
const keptEvent = (command_id: string, over: Partial<Extract<Event, { type: "delivery.finished" }>> = {}): Event => ({ type: "delivery.finished", command_id, ok: true, branch: "feature/add-a-greeting-r1", commit_sha: "d".repeat(40), kept: KEPT, ...over });

function keep(h: Harness, id: string): void {
  approve(h, id);
  const frame = h.take("run.keep");
  h.emit(id, keptEvent(frame.command_id));
}

type Ask = Extract<ServerFrame, { type: "change.read" }>;
const asks = (h: Harness): Ask[] => h.sent.filter((f): f is Ask => f.type === "change.read");
const answer = (h: Harness, over: Partial<Extract<RunnerFrame, { type: "change.content" }>> = {}) =>
  h.orchestrator.runnerChangeContent(h.conn, "m1", { type: "change.content", request_id: asks(h).at(-1)?.request_id ?? "", data: FILE.toString("base64"), ...over });

function setup(capabilities = CAPABILITIES, path = ":memory:", autoDeliveryOn = false): Harness {
  const h = new Harness(path, { loginRequired: true, ...(autoDeliveryOn ? { autoDeliveryOn } : {}) }, capabilities);
  h.base = "b".repeat(40);
  return h;
}

describe("a run with a typed task", () => {
  it.each([
    ["records its decisions", false],
    ["acts on them (BRT_AUTO_DELIVERY=on)", true],
  ])("asks no tracker, approves into a kept change and never delivers, with automatic delivery on for the repo and a server that %s", (_name, on) => {
    const h = setup(CAPABILITIES, ":memory:", on);
    h.switchOn();
    const id = toEvaluate(h);
    const run = h.store.getRun(id);
    expect(run).toMatchObject({ state: "to_evaluate", task: TASK });
    expect(run).not.toHaveProperty("ticket");
    expect(h.sent.flatMap((f) => (f.type === "command" && f.command.type === "run.start" ? [f.command] : []))[0]).toMatchObject({ task: TASK });
    expect(h.decisions(id)).toEqual([]);
    const pack = h.orchestrator.evidence(id);
    expect(pack.ticket).toMatchObject({ title: TASK.title, body: TASK.text });
    expect(pack.ticket).not.toHaveProperty("number");
    expect(pack).not.toHaveProperty("kept");

    approve(h, id);
    expect(() => approve(h, id)).toThrow();
    expect(h.commandTypes().filter((t) => t === "run.keep")).toHaveLength(1);
    const frame = h.take("run.keep");
    expect(frame.command).toEqual({ type: "run.keep", run_id: id, tree: "tree1", commit_title: "feat: add a greeting" });
    h.emit(id, keptEvent(frame.command_id));
    expect(h.store.getRun(id)).toMatchObject({ state: "delivered", ticket_title: TASK.title });
    expect(h.store.getRun(id)).not.toHaveProperty("pr_url");
    expect(h.orchestrator.evidence(id).kept).toEqual({ file: "add-a-greeting-" + id.slice(0, 8) + ".patch", bytes: KEPT.bytes, branch: "feature/add-a-greeting-r1", base_sha: h.base });
    expect(h.commandTypes().filter((t) => /deliver|push|merge|comment/.test(t))).toEqual([]);
    expect(() => h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "again" })).toThrow();
    expect(() => h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 1, follow_up_of: id, labels: [], limits: {}, priority: 0 })).toThrow();
  });

  it("stops at its cost limit and goes on after a raise, with the text of the task", () => {
    const h = setup();
    const id = h.orchestrator.createRun({ kind: "ticket", repo: "solar", task: TASK, labels: [], limits: { max_cost_usd: 1 }, priority: 0 }).id;
    const start = h.take("run.start", false);
    h.emit(id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/main", base_sha: h.base, fetched: false, branch: "feature/add-a-greeting-r1", repo_remote: REMOTE });
    h.result(start);
    gatesRound(h, id, 0);
    h.take("session.start");
    h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
    h.emit(id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 1.2 } }, IMPL);
    h.result(h.take("session.interrupt"));
    h.emit(id, { type: "turn.ended", outcome: "interrupted" }, IMPL);
    h.emit(id, { type: "session.ended", outcome: "closed" }, IMPL);
    expect(h.store.getRun(id)).toMatchObject({ state: "needs_attention", cost_limit_reached: true });
    h.orchestrator.updateCostLimit(id, 5);
    expect(h.store.getRun(id)).toMatchObject({ state: "running" });
    const next = h.take("session.start").command;
    expect(next).toMatchObject({ stage: "implement", prompt: expect.stringContaining(TASK.text) });
  });

  it("still waits for a person after a restart of a server that acts on decisions", () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-typed-"));
    dirs.push(dir);
    const h = setup(CAPABILITIES, join(dir, "db.sqlite"), true);
    const id = toEvaluate(h);
    h.restart();
    h.connect(CAPABILITIES);
    expect(h.store.getRun(id)).toMatchObject({ state: "to_evaluate" });
    h.orchestrator.evaluate(id, { decision: "request_changes", override: false, text: "again" });
    expect(h.store.getRun(id)).toMatchObject({ state: "running" });
  });

  it("says nothing of a branch or a pull request when it is stopped while its machine is away", () => {
    const h = setup();
    const id = toEvaluate(h);
    approve(h, id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    h.orchestrator.stop(id);
    const run = h.store.getRun(id);
    expect(run?.state).toBe("discarded");
    const said = JSON.stringify(h.events(id));
    expect(said).toContain("nothing is pushed for a typed task");
    expect(said).not.toMatch(/pull request may|may already be pushed/);
  });

  it("asks the runner once for downloads of one run at the same time", async () => {
    const h = setup();
    const id = toEvaluate(h);
    keep(h, id);
    const both = [h.orchestrator.readChange(id), h.orchestrator.readChange(id), h.orchestrator.readChange(id)];
    expect(asks(h)).toHaveLength(1);
    answer(h);
    for (const file of await Promise.all(both)) expect(file.bytes).toEqual(FILE);
  });

  it("asks on while one client waits, and ends the question with the last one", async () => {
    const h = setup();
    const id = toEvaluate(h);
    keep(h, id);
    const [first, second] = [new AbortController(), new AbortController()];
    const one = h.orchestrator.readChange(id, first.signal);
    const two = h.orchestrator.readChange(id, second.signal);
    first.abort();
    expect(asks(h)).toHaveLength(1);
    answer(h);
    expect((await two).bytes).toEqual(FILE);
    await one;

    const alone = h.orchestrator.readChange(id, second.signal);
    second.abort();
    await expect(alone).rejects.toThrow();
    const next = h.orchestrator.readChange(id);
    expect(asks(h)).toHaveLength(3);
    answer(h);
    expect((await next).bytes).toEqual(FILE);
  });

  it("is not kept when the runner answers without a file", async () => {
    const h = setup();
    const id = toEvaluate(h);
    approve(h, id);
    const frame = h.take("run.keep");
    h.emit(id, keptEvent(frame.command_id, { kept: undefined }));
    expect(h.store.getRun(id)?.state).toBe("needs_attention");
    await expect(h.orchestrator.readChange(id)).rejects.toThrow("after it was approved");
  });

  it("stores the typed text redacted and keeps its title out of the commit subject's form", () => {
    const h = setup();
    const id = toEvaluate(h, { title: `feat(GH-1)!: use ${TOKEN} now`, text: `Token: ${TOKEN}` });
    expect(JSON.stringify(h.store.getRun(id))).not.toContain(TOKEN);
    approve(h, id);
    const command = h.take("run.keep").command;
    if (command.type !== "run.keep") throw new Error("no keep");
    expect(command.commit_title).not.toContain(TOKEN);
    expect(command.commit_title).not.toMatch(/GH-|[\n\r\u2028]/);
    expect(command.commit_title.length).toBeLessThanOrEqual(100);
  });

  it("waits for a runner that can run it, and is not approved when the runner is older by then", () => {
    const h = setup(OLDER);
    const id = create(h);
    expect(h.store.getRun(id)).toMatchObject({ state: "queued" });
    expect(h.store.getRun(id)?.queued_reason).toContain("typed tasks");
    expect(h.commandTypes()).toEqual([]);

    const newer = setup();
    const run = toEvaluate(newer);
    newer.connect(OLDER);
    expect(() => approve(newer, run)).toThrow("older than typed tasks");
    expect(newer.commandTypes()).not.toContain("run.keep");
  });

  it("keeps the change after a restart between the command and the answer, and reads it from the database again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-typed-"));
    dirs.push(dir);
    const h = setup(CAPABILITIES, join(dir, "db.sqlite"));
    const id = toEvaluate(h);
    approve(h, id);
    const frame = h.take("run.keep", false);
    h.restart();
    h.connect(CAPABILITIES);
    h.emit(id, keptEvent(frame.command_id));
    expect(h.store.getRun(id)).toMatchObject({ state: "delivered", task: TASK });
    const pending = h.orchestrator.readChange(id);
    answer(h);
    expect((await pending).bytes).toEqual(FILE);
  });

  it("hands out only the file that came with the approval", async () => {
    const h = setup();
    const id = toEvaluate(h);
    await expect(h.orchestrator.readChange(id)).rejects.toThrow("after it was approved");
    keep(h, id);
    const refused = async (over: Parameters<typeof answer>[1], words: RegExp) => {
      const pending = h.orchestrator.readChange(id);
      answer(h, over);
      await expect(pending).rejects.toThrow(words);
    };
    await refused({ data: Buffer.from("another file").toString("base64") }, /is not the one that was made/);
    await refused({ data: undefined, error_code: "gone" }, /is not on the/);
    await refused({ data: undefined, error_code: "<b>x</b>" }, /^(?!.*<b>)/);
    const offline = h.orchestrator.readChange(id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    await expect(offline).rejects.toThrow();
    h.connect(OLDER);
    await expect(h.orchestrator.readChange(id)).rejects.toThrow(/newer|older/);
  });

  it.each([
    ["/state/kept/r1.patch", { path: "/state/kept/r1.patch" }],
    ["/state/\u202Ekept/r1.patch", {}],
  ])("gives the page the place of the file on the worker, never with hidden characters: %j", (path, shown) => {
    const h = setup();
    const id = toEvaluate(h);
    approve(h, id);
    h.emit(id, keptEvent(h.take("run.keep").command_id, { kept: { ...KEPT, path } }));
    const { path: given } = h.orchestrator.evidence(id).kept ?? {};
    expect(given === undefined ? {} : { path: given }).toEqual(shown);
  });

  it("shows until when the file is there, and asks the runner again after an answer of gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-typed-"));
    dirs.push(dir);
    const h = setup(CAPABILITIES, join(dir, "db.sqlite"));
    const id = toEvaluate(h);
    approve(h, id);
    const expires_at = "2027-03-28T10:00:00.000Z";
    h.emit(id, keptEvent(h.take("run.keep").command_id, { kept: { ...KEPT, expires_at } }));
    const pack = h.orchestrator.evidence(id);
    expect(pack.kept).toMatchObject({ expires_at });
    expect(pack.kept).not.toHaveProperty("path");
    const events = h.events(id).length;

    const lost = h.orchestrator.readChange(id);
    answer(h, { data: undefined, error_code: "gone" });
    await expect(lost).rejects.toThrow(/not on the machine any more/);
    expect(h.events(id)).toHaveLength(events);
    expect(h.orchestrator.evidence(id)).toEqual(pack);

    h.restart();
    h.connect(CAPABILITIES);
    const back = h.orchestrator.readChange(id);
    answer(h);
    expect((await back).bytes).toEqual(FILE);
  });

  it("goes over HTTP to a logged-in person as a download", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-typed-"));
    dirs.push(dir);
    const dbPath = join(dir, "db.sqlite");
    const h = setup(CAPABILITIES, dbPath);
    const id = toEvaluate(h, { title: 'Say "hi"\\ and ; more — ünï', text: "" });
    keep(h, id);
    const { token } = h.orchestrator.rotateToken("m1");
    h.close();
    h.close = () => {};
    const server = await createServer({ auth: { mode: "on", uiToken: "t".repeat(24) }, dbPath });
    try {
      const runner = await connectRunner(server.url, token, { machine_id: "m1", capabilities: CAPABILITIES });
      const url = `${server.url}/api/runs/${id}/change`;
      expect((await fetch(url)).status).toBe(401);
      const cookie = await login(server.url, "t".repeat(24));
      expect((await api(server.url, "POST", `/api/runs/${id}/change`, {}, cookie)).status).toBe(405);
      const read = vi.spyOn(Orchestrator.prototype, "readChange");
      const leaving = new AbortController();
      const left = fetch(url, { headers: { cookie }, signal: leaving.signal }).catch(() => "left");
      await runner.frames.take((f) => f.type === "change.read");
      leaving.abort();
      await left;
      await vi.waitFor(() => expect(read.mock.calls[0]?.[1]?.aborted).toBe(true));
      read.mockRestore();
      const pending = fetch(url, { headers: { cookie } });
      const ask = await runner.frames.take((f) => f.type === "change.read");
      if (ask.type !== "change.read") throw new Error("no ask");
      expect(ask).toMatchObject({ run_id: id, sha256: KEPT.sha256 });
      runner.send({ type: "change.content", request_id: ask.request_id, data: FILE.toString("base64") });
      const response = await pending;
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toBe(`attachment; filename="say-hi-and-more-uni-${id.slice(0, 8)}.patch"`);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(FILE);
      runner.ws.close();
    } finally {
      await server.close();
    }
  });
});
