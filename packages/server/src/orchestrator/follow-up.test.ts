import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CreateRunRequest, QUICK_PRESET, REMOTE_BRANCH_START, type Event, type Preset, type Run, type RunnerFrame } from "@brt/protocol";
import { DELIVERING, Harness, IMPL, REMOTE, dirs, fence, gatesRound, toEvaluate, turn } from "../testing/test-support-delivery.ts";
import { CAPABLE, run, shop, wsDecision, wsDelivered, treeOf, SHOP } from "../testing/test-support-workspace.ts";

const ABLE = ["ticket", "merge", "change_request_check", REMOTE_BRANCH_START];
const PR = "https://github.com/acme/solar/pull/13";
const FOUND = "the branch feature/GH-12-b already exists on the origin of solar at 0123456789ab with the open pull request. The run did not start.";
const REMOTE_BRANCH = { found: true, sha: "0123456789abcdef", fetched: true, fast_forward: false, continued: true, ahead: 1 } as const;

const request = (over: object = {}) => CreateRunRequest.parse({ kind: "ticket", repo: "solar", ticket_number: 12, instructions: "Rename the flag.", ...over });
const follow = (h: Harness, of: string, over: object = {}): Run => h.orchestrator.createRun(request({ follow_up_of: of, ...over }));

function approveAndDeliver(h: Harness, id: string, branch: string): void {
  h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: h.tree(1) });
  h.take("run.deliver");
  h.emit(id, { type: "delivery.finished", ok: true, branch, commit_sha: "c0ffee", pr_url: PR });
  expect(run(h, id).state).toBe("delivered");
}

// The answer to a run.start that went well, up to the server's decision about the delivery.
function work(h: Harness, id: string, over: Partial<Extract<Event, { type: "workspace.prepared" }>>, review = true): void {
  h.emit(id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "b", labels: [], ticket_key: "GH" });
  h.emit(id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: h.base, fetched: true, branch: "feature/GH-12-b", forge: "github", repo_remote: REMOTE, ...over });
  h.result(h.sent.findLast((f) => f.type === "command" && f.command.type === "run.start" && f.command.run_id === id) as Parameters<Harness["result"]>[0]);
  gatesRound(h, id, 0);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
  turn(h, id, IMPL, fence({ summary: "Renamed.", commit_subject: "rename the flag", open_decisions: [] }));
  gatesRound(h, id, 1);
  if (!review) return;
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
  turn(h, id, "s-rev", fence({ summary: "ok", findings: [] }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, "s-rev");
}

// A run that was delivered under another name than the runner makes from the ticket.
function delivered(options: ConstructorParameters<typeof Harness>[1] = { loginRequired: true }, path = ":memory:"): { h: Harness; id: string } {
  const h = new Harness(path, options, ABLE);
  const { id } = h.orchestrator.createRun(request());
  const first = h.take("run.start", false);
  expect(first.command).not.toHaveProperty("branch");
  h.result(first, { error: FOUND, code: "remote_branch_found" });
  h.orchestrator.evaluate(id, { decision: "use_other_branch", override: false, branch: "feature/GH-12-b" });
  h.take("run.start", false);
  work(h, id, {});
  approveAndDeliver(h, id, "feature/GH-12-b");
  return { h, id };
}

describe("a follow-up run", () => {
  it("can have a plan step of its own, with the instructions of the follow-up in the planning prompt", () => {
    const { h, id } = delivered();
    h.connect([...ABLE, "resume_session", "plan_step"]);
    const next = follow(h, id, { plan: true });
    const first = h.take("run.start", false);
    h.emit(next.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "b", labels: [], ticket_key: "GH" });
    h.emit(next.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: h.base, fetched: true, branch: "feature/GH-12-b", forge: "github", repo_remote: REMOTE });
    h.result(first);
    const planning = h.take("session.start");
    expect(planning.command).toMatchObject({ run_id: next.id, stage: "prepare", read_only: true, plan: true, prompt: expect.stringContaining("Rename the flag.") });
  });

  it("takes the branch of the delivered run in every run.start and delivers to it", () => {
    const { h, id } = delivered();
    const next = follow(h, id);
    expect(next).toMatchObject({ follow_up_of: id, follow_up_branch: "feature/GH-12-b", instructions: "Rename the flag." });
    const first = h.take("run.start", false);
    expect(first.command).toMatchObject({ run_id: next.id, ask_remote_branch: true, branch: "feature/GH-12-b" });
    h.result(first, { error: FOUND, code: "remote_branch_found" });
    expect(run(h, next.id)).toMatchObject({ state: "needs_attention", remote_branch_found: true });

    h.orchestrator.evaluate(next.id, { decision: "use_remote_branch", override: false });
    const second = h.take("run.start", false);
    expect(second.command).toMatchObject({ from_remote_branch: true, branch: "feature/GH-12-b" });
    expect(second.command).not.toHaveProperty("ask_remote_branch");
    work(h, next.id, { base_ref: "origin/feature/GH-12-b", remote_branch: REMOTE_BRANCH });
    approveAndDeliver(h, next.id, "feature/GH-12-b");
    expect(run(h, next.id)).toMatchObject({ follow_up_of: id, branch: "feature/GH-12-b", pr_url: PR });
    expect(run(h, id)).toMatchObject({ state: "delivered", branch: "feature/GH-12-b" });

    follow(h, next.id);
    expect(h.take("run.start", false).command).toMatchObject({ branch: "feature/GH-12-b" });
  });

  it("stops at its cost limit and goes on after a raise", () => {
    const { h, id } = delivered();
    const next = follow(h, id, { limits: { max_cost_usd: 1 } });
    h.result(h.take("run.start", false), { error: FOUND, code: "remote_branch_found" });
    h.orchestrator.evaluate(next.id, { decision: "use_remote_branch", override: false });
    const start = h.take("run.start", false);
    h.emit(next.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "b", labels: [], ticket_key: "GH" });
    h.emit(next.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/feature/GH-12-b", base_sha: h.base, fetched: true, branch: "feature/GH-12-b", forge: "github", repo_remote: REMOTE, remote_branch: REMOTE_BRANCH });
    h.result(start);
    gatesRound(h, next.id, 0);
    h.take("session.start");
    h.emit(next.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
    h.emit(next.id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 1.2 } }, IMPL);
    h.result(h.take("session.interrupt"));
    h.emit(next.id, { type: "turn.ended", outcome: "interrupted" }, IMPL);
    expect(run(h, next.id)).toMatchObject({ state: "needs_attention", cost_limit_reached: true });
    h.orchestrator.updateCostLimit(next.id, 5);
    expect(run(h, next.id)).toMatchObject({ state: "running", limits: { max_cost_usd: 5 } });
  });

  it("goes to another name only when the person gives one", () => {
    const { h, id } = delivered();
    const next = follow(h, id);
    h.result(h.take("run.start", false), { error: FOUND, code: "remote_branch_found" });
    h.orchestrator.evaluate(next.id, { decision: "use_other_branch", override: false, branch: "feature/GH-12-c" });
    expect(h.take("run.start", false).command).toMatchObject({ ask_remote_branch: true, branch: "feature/GH-12-c" });
  });

  it("is never delivered automatically when it continues the branch", () => {
    const { h, id } = delivered({ loginRequired: true, autoDeliveryOn: true });
    h.switchOn();
    const next = follow(h, id);
    h.result(h.take("run.start", false), { error: FOUND, code: "remote_branch_found" });
    h.orchestrator.evaluate(next.id, { decision: "use_remote_branch", override: false });
    h.take("run.start", false);
    const acts = h.commandTypes().filter((type) => DELIVERING.test(type)).length;
    work(h, next.id, { base_ref: "origin/feature/GH-12-b", remote_branch: REMOTE_BRANCH });
    expect(run(h, next.id).state).toBe("to_evaluate");
    const decision = h.decisions(next.id).at(-1);
    expect(decision?.mode).toBe("person");
    expect(JSON.stringify(decision)).toContain("branch_chosen");
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toHaveLength(acts);
  });

  it.each(["quick", "own-a1b2"])("gets the preset %s as any ticket run does, and waits for a person when it continues the branch", (preset) => {
    const { h, id } = delivered({ loginRequired: true, autoDeliveryOn: true });
    h.switchOn();
    const own: Preset = { id: "own-a1b2", name: "Own", review: true, fix_rounds: 1, review_rounds: 1, max_cost_usd: 4, implement_instructions: "Keep it small." };
    h.orchestrator.putSettings({ ...h.orchestrator.settings, presets: [own] });
    const next = follow(h, id, { preset });
    const copy = preset === "quick" ? QUICK_PRESET : own;
    expect(next).toMatchObject({ follow_up_of: id, follow_up_branch: "feature/GH-12-b", preset: copy, limits: preset === "quick" ? {} : { max_cost_usd: 4 } });
    h.result(h.take("run.start", false), { error: FOUND, code: "remote_branch_found" });
    h.orchestrator.evaluate(next.id, { decision: "use_remote_branch", override: false });
    h.take("run.start", false);
    const acts = h.commandTypes().filter((type) => DELIVERING.test(type)).length;
    work(h, next.id, { base_ref: "origin/feature/GH-12-b", remote_branch: REMOTE_BRANCH }, copy.review);
    expect(run(h, next.id)).toMatchObject({ state: "to_evaluate", preset: copy });
    if (copy.review) expect(JSON.stringify(h.decisions(next.id))).toContain("branch_chosen");
    else expect(h.decisions(next.id)).toEqual([]);
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toHaveLength(acts);
    approveAndDeliver(h, next.id, "feature/GH-12-b");
  });

  it("does not take the preset of the delivered run or the default of the project, and cannot be verify-only", () => {
    const { h, id } = delivered();
    h.orchestrator.putSettings({ ...h.orchestrator.settings, projects: [{ id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [], default_preset: "verify" }] });
    h.store.updateRun({ ...run(h, id), preset: QUICK_PRESET });
    const next = follow(h, id);
    expect(next).not.toHaveProperty("preset");
    expect(next).not.toHaveProperty("mode");
    const body = { ...request({ follow_up_of: id }) } as Extract<CreateRunRequest, { kind: "ticket" }>;
    for (const over of [{ mode: "verify" as const }, { preset: "verify" }]) expect(() => h.orchestrator.createRun({ ...body, ...over })).toThrow("A follow-up run cannot be verify-only.");
  });

  it("is refused for a run that is unknown, not delivered, of another ticket or repo, or on a workspace", () => {
    const { h, id } = delivered();
    expect(() => follow(h, "nope")).toThrow("there is no such run");
    expect(() => follow(h, id, { ticket_number: 13 })).toThrow("is on the ticket of the delivered run");
    expect(() => follow(h, id, { ticket_number: undefined, ticket_key: "GH-12" })).toThrow("is on the ticket of the delivered run");
    expect(() => follow(h, id, { repo: "web" })).toThrow("is on the repo of the delivered run, solar");
    expect(() => follow(h, toEvaluate(h))).toThrow("Only a delivered run can have a follow-up run; this one is to_evaluate.");
    const prompt = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "p", labels: [], limits: {}, priority: 0 });
    expect(() => follow(h, prompt.id)).toThrow("Only a delivered ticket run");

    const w = shop({ loginRequired: true }, CAPABLE);
    const ws = wsDecision(w);
    w.orchestrator.evaluate(ws, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) });
    wsDelivered(w, ws);
    expect(() => follow(w, ws, { repo: "web" })).toThrow("A run on a whole workspace cannot have a follow-up run.");
  });

  it("does not take a protected or invalid branch that a runner reported", () => {
    const { h, id } = delivered();
    for (const branch of ["main", "origin/x", "-f"]) {
      h.store.updateRun({ ...run(h, id), branch });
      expect(() => follow(h, id)).toThrow("cannot be used again");
    }
  });

  it("waits for a runner that takes a branch name, also after its machine came back older", () => {
    const { h, id } = delivered();
    const next = follow(h, id);
    h.connect(["ticket"]);
    expect(run(h, next.id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: "no machine that can do follow-up runs (a newer runner) has the repo solar" });
    const starts = () => h.sent.filter((f) => f.type === "command" && f.command.type === "run.start" && f.command.run_id === next.id).length;
    expect(starts()).toBe(1);
    h.connect(ABLE);
    expect(starts()).toBe(2);
  });
});

describe("a run that was prepared on another branch", () => {
  const ON = { loginRequired: true, autoDeliveryOn: true };
  const onDisk = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-branch-"));
    dirs.push(dir);
    return join(dir, "db.sqlite");
  };
  // A run with no choice of a person: the branch of the delivered run is gone, or it is a normal ticket run.
  function played(kind: "follow-up" | "normal", branch: string, path?: string, over: object = {}): { h: Harness; id: string } {
    const { h, id } = delivered(ON, path);
    h.switchOn();
    const next = kind === "follow-up" ? follow(h, id) : h.orchestrator.createRun(request(over));
    h.take("run.start", false);
    work(h, next.id, { branch, remote_branch: { found: false } });
    return { h, id: next.id };
  }
  const reasons = (h: Harness, id: string) => h.decisions(id).at(-1)?.checks.flatMap((c) => c.reasons);

  it.each([["follow-up", "feature/GH-12-b"], ["normal", "feature/GH-12"], ["normal", "fix/GH-12"], ["normal", "chore/GH-12"]] as const)("goes on as before on the right one: %s, %s", (kind, branch) => {
    const { h, id } = played(kind, branch);
    expect(h.decisions(id)).toMatchObject([{ mode: "auto" }]);
    expect(run(h, id).state).toBe("delivering");
    expect(h.orchestrator.evidence(id)).not.toHaveProperty("other_branch");
  });

  it.each([
    ["follow-up", "feature/OTHER", { expected: "feature/GH-12-b", sent: true }],
    ["follow-up", "feature/GH-12", { expected: "feature/GH-12-b", sent: true }],
    ["normal", "feature/OTHER", { expected: "feature/GH-12" }],
    ["normal", "feature/GH-13", { expected: "feature/GH-12" }],
  ] as const)("waits for a person, also after a restart: %s, %s", { timeout: 30_000 }, (kind, branch, other_branch) => {
    const { h, id } = played(kind, branch, onDisk());
    const check = () => {
      expect(run(h, id).state).toBe("to_evaluate");
      expect(h.decisions(id)).toMatchObject([{ mode: "person" }]);
      expect(reasons(h, id)).toEqual([{ code: "warning", kind: "other_branch" }]);
      expect(h.orchestrator.evidence(id)).toMatchObject({ branch, other_branch });
    };
    check();
    h.restart();
    h.connect(ABLE);
    check();
    approveAndDeliver(h, id, branch);
  });

  it("has the type that the request named, and any type when it named none", () => {
    const right = played("normal", "docs/GH-12", undefined, { change_type: "docs" });
    expect(run(right.h, right.id).state).toBe("delivering");
    const wrong = played("normal", "fix/GH-12", undefined, { change_type: "docs" });
    expect(run(wrong.h, wrong.id).state).toBe("to_evaluate");
    expect(wrong.h.orchestrator.evidence(wrong.id)).toMatchObject({ other_branch: { expected: "docs/GH-12" } });
    // The server reads the type of the run from the labels here, and its reading is not what the runner was sent.
    const { h } = delivered(ON);
    h.switchOn();
    const read = h.orchestrator.createRun(request());
    const start = h.take("run.start", false);
    h.emit(read.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: ["Bug"], ticket_key: "GH" });
    h.emit(read.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: h.base, fetched: true, branch: "fix/GH-12", forge: "github", repo_remote: REMOTE });
    h.result(start);
    expect(h.orchestrator.evidence(read.id)).not.toHaveProperty("other_branch");
  });

  it("is seen when the runner names another branch later", () => {
    const { h, id } = delivered(ON);
    h.switchOn();
    const next = follow(h, id);
    h.take("run.start", false);
    const emit = h.emit.bind(h);
    h.emit = (of, event, sid) => {
      if (event.type === "diff.captured" && event.round === 1) emit(of, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: h.base, fetched: true, branch: "feature/OTHER", forge: "github", repo_remote: REMOTE });
      return emit(of, event, sid);
    };
    work(h, next.id, { remote_branch: { found: false } });
    expect(h.decisions(next.id)).toMatchObject([{ mode: "person" }]);
  });

  it("an older runner that reports no branch stops the run as before", () => {
    const { h, id } = delivered(ON);
    const next = follow(h, id);
    const start = h.take("run.start", false);
    h.emit(next.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    h.emit(next.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: h.base, fetched: true });
    h.result(start);
    expect(run(h, next.id)).toMatchObject({ state: "needs_attention", attention_reason: "the runner did not report the ticket and the branch of the run" });
  });
});

describe("the watch with a follow-up run on the same change request", () => {
  type Report = Extract<RunnerFrame, { type: "pr.status" }>;
  const asks = (h: Harness) => h.sent.flatMap((f) => (f.type === "command" && f.command.type === "pr.status" ? [f.command] : []));

  it("reads the facts once, and only the newest delivered run has the mark and the notice", async () => {
    const sent: string[] = [];
    const { h, id } = delivered({ loginRequired: true, notify: async (_url, n) => void (n.type === "run.change_request" && sent.push(n.run.id)) });
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example.org/brt", change_request_notice: true });
    const report = (of: string, facts?: Report["facts"]) => h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: of, state: "open", checks: "failing", ...(facts === undefined ? {} : { facts }) });
    const facts = { mergeable: "conflict", changes_requested: 0 } as const;
    h.orchestrator.pollPrs();
    expect(asks(h)).toMatchObject([{ run_id: id, facts: true }]);
    report(id, facts);
    expect(run(h, id).pr_look).toEqual(["checks", "conflict"]);

    const next = follow(h, id);
    h.store.updateRun({ ...run(h, id), created_at: "2026-12-01T00:00:00.000Z" });
    h.take("run.start", false);
    work(h, next.id, { remote_branch: { found: false } });
    approveAndDeliver(h, next.id, "feature/GH-12-b");
    h.sent.length = 0;
    h.orchestrator.pollPrs(Date.now() + 10 * 60_000);
    expect(asks(h).filter((ask) => ask.facts === true).map((ask) => ask.run_id)).toEqual([next.id]);
    expect(asks(h).map((ask) => ask.run_id).sort()).toEqual([id, next.id].sort());
    report(id);
    report(next.id, facts);
    for (const field of ["pr_look", "pr_facts"]) expect(run(h, id)).not.toHaveProperty(field);
    expect(run(h, id)).toMatchObject({ pr_state: "open", pr_checks: "failing" });
    expect(run(h, next.id).pr_look).toEqual(["checks", "conflict"]);
    await new Promise((resolve) => setImmediate(resolve));
    // The conflict was there before the follow-up run: one notice in total.
    expect(sent).toEqual([id]);

    // The machine of the newest run goes away: the older run reads, takes the mark over, and nobody hears it again.
    h.store.updateRun({ ...run(h, next.id), machine_id: "m2" });
    h.sent.length = 0;
    report(id);
    expect(run(h, next.id).pr_look).toEqual(["checks", "conflict"]);
    h.orchestrator.pollPrs(Date.now() + 20 * 60_000);
    expect(asks(h)).toMatchObject([{ run_id: id, facts: true }]);
    report(id, { mergeable: "unknown" });
    expect(run(h, id).pr_look).toEqual(["checks", "conflict"]);
    expect(run(h, next.id)).not.toHaveProperty("pr_look");

    // It is back: the mark goes with it, and an answer of the older run changes nothing any more.
    h.store.updateRun({ ...run(h, next.id), machine_id: "m1" });
    h.orchestrator.pollPrs(Date.now() + 30 * 60_000);
    report(id);
    expect(run(h, id).pr_look).toEqual(["checks", "conflict"]);
    report(next.id, facts);
    expect(run(h, id)).not.toHaveProperty("pr_look");
    expect(run(h, next.id).pr_look).toEqual(["checks", "conflict"]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toEqual([id]);
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: next.id, state: "open", checks: "passing", facts: { mergeable: "yes", changes_requested: 0 } });
    report(next.id, facts);
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toEqual([id, next.id]);
  });

  it.each(["a late answer", "a runner that sends no facts"])("gives one notice for a conflict that lasts, also after %s", async (kind) => {
    const sent: string[] = [];
    const { h, id } = delivered({ loginRequired: true, notify: async (_url, n) => void (n.type === "run.change_request" && sent.push(n.run.id)) });
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: "https://hooks.example.org/brt", change_request_notice: true });
    const conflict = { mergeable: "conflict", changes_requested: 0 } as const;
    const report = (of: string, facts?: Report["facts"]) => h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: of, state: "open", checks: "passing", ...(facts === undefined ? {} : { facts }) });
    let minutes = 0;
    const poll = () => h.orchestrator.pollPrs(Date.now() + (minutes += 10) * 60_000);
    poll();
    report(id, conflict);
    const next = follow(h, id);
    h.store.updateRun({ ...run(h, id), created_at: "2026-12-01T00:00:00.000Z" });
    h.take("run.start", false);
    work(h, next.id, { remote_branch: { found: false } });
    approveAndDeliver(h, next.id, "feature/GH-12-b");
    const newestOn = (machine_id: string) => h.store.updateRun({ ...run(h, next.id), machine_id });
    for (let i = 0; i < 3; i++) {
      newestOn("m1");
      poll();
      if (kind === "a runner that sends no facts") {
        report(next.id);
        expect(run(h, next.id).pr_look).toEqual(["conflict"]);
      }
      // Asked for the state only above; its machine is the only one online now, and it is asked with the facts.
      newestOn("m2");
      poll();
      if (kind === "a late answer") report(id);
      report(id, conflict);
      expect(run(h, id).pr_look).toEqual(["conflict"]);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toEqual([id]);
    // The end of the conflict is still seen.
    report(id, { mergeable: "yes", changes_requested: 0 });
    expect(run(h, id)).not.toHaveProperty("pr_look");
  });

  it("reads only the runs of that change request for an answer", () => {
    const { h, id } = delivered();
    const list = h.store.listRuns.bind(h.store);
    let reads = 0;
    h.store.listRuns = () => {
      reads += 1;
      return list();
    };
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: id, state: "open", checks: "failing" });
    expect(run(h, id).pr_look).toEqual(["checks"]);
    expect(reads).toBe(0);
    expect(h.store.deliveredOn(PR).map((r) => r.id)).toEqual([id]);
  });
});

describe("the request of a follow-up run", () => {
  const parse = (over: object) => CreateRunRequest.safeParse({ kind: "ticket", repo: "solar", ticket_number: 12, follow_up_of: "r1", instructions: "x", ...over });

  it("needs instructions, delivers something, and names no branch", () => {
    for (const preset of [undefined, "full", "quick", "own-a1b2"]) expect(parse({ preset }).success).toBe(true);
    for (const over of [{ instructions: undefined }, { instructions: "  " }, { mode: "verify" }, { preset: "verify" }, { mode: "verify", preset: "verify" }, { branch: "main" }]) expect(parse(over).success).toBe(false);
    expect(CreateRunRequest.safeParse({ kind: "ticket", repo: "solar", ticket_number: 12, branch: "feature/x" }).success).toBe(false);
  });
});
