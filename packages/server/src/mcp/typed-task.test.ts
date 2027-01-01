import { describe, expect, it } from "vitest";
import { TYPED_TASK, type CreateRunRequest, type Event, type Plan, type RepoRemote, type Run } from "@brt/protocol";
import { BY_SERVER } from "../access/access-log.ts";
import { Harness, IMPL, PATCH, REMOTE, fence, gatesRound, turn } from "../testing/test-support-delivery.ts";
import { callTool, makeToken, mcpServer, rpc } from "../testing/test-support-mcp.ts";
import { connectRunner } from "../testing/test-support.ts";
import { readTools } from "./read-tools.ts";

const TASK = { title: "Add a greeting", text: "Say hello." };
const typed = { kind: "ticket", repo: "solar", task: TASK };
const CAPABILITIES = ["ticket", "merge", "change_request_check", TYPED_TASK, "plan_step"];

async function starter(runs_per_hour = 20) {
  const at = await mcpServer();
  const { token, record } = await makeToken(at.url, at.cookie, { name: "laptop", start: { runs_per_hour, max_cost_usd: 2 } });
  const { store } = at.server.orchestrator;
  const start = (args: object) => callTool(at.url, token, "start_run", args);
  return { ...at, token, id: record.id, store, start, settings: (over: object) => at.server.orchestrator.putSettings({ repo_limits: {}, templates: [], ...over }) };
}

describe("start_run with a typed task", () => {
  it.each(["claude", "grok"] as const)("starts it with %s, marked as started through MCP, within the cost limit of the token", async (agent) => {
    const { start, store, url, token } = await starter();
    const made = await start({ ...typed, agent });
    expect(made.data).toMatchObject({ state: "queued", agent, cost_limit_usd: 2, evaluate_link: expect.stringContaining("tab=evaluate"), next: expect.stringContaining("patch file") });
    expect(store.getRun(made.data.run_id)).toMatchObject({ task: TASK, started_through: "mcp", started_by: { user: "ana" }, limits: { max_cost_usd: 2 }, ...(agent === "grok" ? { agent } : {}) });
    const got = await callTool(url, token, "get_run", { run_id: made.data.run_id });
    expect(got.data).toMatchObject({ agent, typed_task: true, untrusted_text: { ticket_title: TASK.title } });
    expect(got.data).not.toHaveProperty("ticket");
    expect(got.text).not.toContain(TASK.text);
    expect((await start({ ...typed, limits: { max_cost_usd: 3 } })).text).toContain("at most $2 per run");
  });

  it("takes the default agent for the runs that it can do", async () => {
    const { start, settings } = await starter();
    settings({ default_agent: "grok" });
    expect((await start(typed)).data.agent).toBe("grok");
    expect((await start({ ...typed, agent: "claude" })).data.agent).toBe("claude");
    expect((await start({ kind: "ticket", repo: "solar", ticket_number: 1 })).data.agent).toBe("claude");
    expect((await start({ kind: "prompt", repo: "solar", prompt: "x" })).data.agent).toBe("claude");
    expect((await start({ ...typed, model: "opus" })).data.agent).toBe("claude");
  });

  it("does not promise a limit that is checked only after a turn", async () => {
    const { start, url, token } = await starter();
    expect((await start({ ...typed, agent: "grok" })).data.cost_limit_note).toBe("The limit is checked after each turn of Grok Build, so the run can cost more than $2.");
    expect((await start(typed)).data).not.toHaveProperty("cost_limit_note");
    const { tools } = (await rpc(url, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result;
    expect(tools.find((t: { name: string }) => t.name === "start_run").description).toContain("Not exact for Grok Build");
  });

  it("refuses what does not fit, and then stores and counts nothing", async () => {
    const { start, store, id } = await starter();
    const only = "Grok Build can only do typed tasks for now";
    const one = "give exactly one of ticket_number, ticket_key, task and prompt";
    const cases: [object, string][] = [
      [{ kind: "ticket", repo: "solar", ticket_number: 1, agent: "grok" }, only],
      [{ kind: "prompt", repo: "solar", prompt: "x", agent: "grok" }, only],
      [{ ...typed, agent: "nope" }, "agent"],
      [{ ...typed, ticket_number: 1 }, one],
      [{ ...typed, ticket_key: "PROJ-1" }, one],
      [{ ...typed, prompt: "x" }, one],
      [{ ...typed, kind: "prompt" }, "a task is for a run of the kind ticket"],
      [{ kind: "ticket", repo: "solar" }, "ticket_number, ticket_key or task"],
      [{ kind: "ticket", workspace: "shop", task: TASK }, "a typed task runs on one repo, not on a whole workspace"],
      [{ ...typed, picked_repos: ["solar"] }, "picked_repos"],
      [{ ...typed, task: { title: " " } }, "give the task a title"],
      [{ ...typed, task: { title: "a\nb" } }, "a title is one line"],
      [{ ...typed, task: { title: "a".repeat(201) } }, "200"],
      [{ ...typed, task: { title: "a", text: "a".repeat(20_001) } }, "20000"],
      [{ ...typed, task: { ...TASK, labels: ["x"] } }, "labels"],
      [{ ...typed, plan: false }, "MCP cannot turn off a plan step"],
      [{ ...typed, plan: true, mode: "verify" }, "a verify-only run writes no code, so it has no plan step"],
      [{ ...typed, follow_up_of: "r" }, "not allowed through MCP: follow_up_of"],
      [{ ...typed, machine_id: "m1" }, "not allowed through MCP: machine_id"],
    ];
    for (const [args, text] of cases) {
      const answer = await start(args);
      expect([answer.isError, answer.text]).toEqual([true, expect.stringContaining(text)]);
    }
    expect(store.listRuns()).toEqual([]);
    expect(store.mcpStartsInLastHour(id)).toBe(0);
  });

  it("counts for the runs per hour", async () => {
    const { start, store } = await starter(2);
    const answers = await Promise.all([start(typed), start({ ...typed, agent: "grok" }), start(typed)]);
    expect(answers.filter((a) => !a.isError)).toHaveLength(2);
    expect(answers.find((a) => a.isError)?.text).toContain("2 runs of the last hour");
    expect(store.listRuns()).toHaveLength(2);
  });

  it("keeps the plan step and the preset of the project, without the Claude model for another agent", async () => {
    const { start, store, settings } = await starter();
    settings({
      presets: [{ id: "careful", name: "Careful", review: true, fix_rounds: 1, review_rounds: 1, model: "haiku", plan: true }],
      projects: [
        { id: "p", name: "P", colour: "blue", repos: ["solar"], workspaces: [], default_preset: "careful" },
        { id: "q", name: "Q", colour: "blue", repos: ["look"], workspaces: [], default_preset: "verify" },
      ],
    });
    const grok = await start({ ...typed, agent: "grok" });
    expect(grok.data).toMatchObject({ plan: true, preset: "careful", next: expect.stringContaining("approves a plan") });
    expect(store.getRun(grok.data.run_id)).not.toHaveProperty("model");
    // Another preset does not skip it.
    expect((await start({ ...typed, agent: "grok", preset: "full" })).data.plan).toBe(true);
    const look = await start({ ...typed, repo: "look", agent: "grok" });
    expect(store.getRun(look.data.run_id)).toMatchObject({ mode: "verify", agent: "grok" });
    expect(look.data.next).not.toContain("patch file");
  });

  it("redacts a credential before it stores the task", async () => {
    const { start, store } = await starter();
    const secret = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const made = await start({ ...typed, task: { title: "Use it", text: `token ${secret}` } });
    expect(JSON.stringify([store.getRun(made.data.run_id), store.getRunRequest(made.data.run_id)?.kind])).not.toContain(secret);
  });
});

it("list_targets names the local repos and what each agent can run, and no tool gives a patch", async () => {
  const { url, token, server } = await starter();
  const runner = await connectRunner(url, server.orchestrator.enrolMachine({ id: "m1", labels: [] }).token, {
    repos: ["solar", "brt-sample"],
    capabilities: CAPABILITIES,
    repo_remotes: [{ alias: "solar", forge: "github", project: "acme/solar" }, { alias: "brt-sample", project: "local/brt-sample" }],
    agents: [{ name: "claude", ready: true }, { name: "grok", ready: true }, { name: "future", ready: true }],
  });
  const { data } = await callTool(url, token, "list_targets");
  expect(data).toMatchObject({
    repos: ["brt-sample", "solar"],
    local_repos: ["brt-sample"],
    agents: [{ id: "claude", can_run: ["ticket", "task", "prompt"], machines_ready: 1 }, { id: "grok", can_run: ["task"], machines_ready: 1 }],
  });
  const { tools } = (await rpc(url, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result;
  expect(tools.map((t: { name: string }) => t.name).sort()).toEqual(["get_run", "list_runs", "list_targets", "start_run"]);
  runner.ws.close();
});

describe("a typed task of MCP with Grok", () => {
  const PLAN: Plan = { goal: "A greeting.", changes: [{ paths: ["src/a.ts"], what: "Add it." }], checks: [], not_doing: [], questions: [] };
  const remote: RepoRemote = REMOTE;

  function setup(over: Partial<Extract<CreateRunRequest, { kind: "ticket" }>> = {}): { h: Harness; id: string } {
    const h = new Harness(":memory:", { loginRequired: true, autoDeliveryOn: true }, CAPABILITIES);
    h.base = "b".repeat(40);
    h.patch = PATCH;
    h.agents = [{ name: "claude", ready: true }, { name: "grok", ready: true }];
    h.connect(CAPABILITIES);
    h.switchOn();
    const { id } = h.orchestrator.createRun({ kind: "ticket", repo: "solar", task: TASK, agent: "grok", labels: [], limits: {}, priority: 0, ...over }, { ...BY_SERVER, actor: { login: "0123abcd", user: "ana" }, through: "mcp" });
    const start = h.take("run.start", false);
    h.emit(id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/main", base_sha: h.base, fetched: false, branch: "feature/add-a-greeting-r1", repo_remote: remote });
    h.result(start);
    return { h, id };
  }
  const started = (stage: "prepare" | "implement" | "review", read_only = false): Event => ({ type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage, agent: "grok", ...(read_only ? { read_only } : {}) });
  const getRun = (h: Harness, id: string) => readTools({ orchestrator: h.orchestrator, base: "https://brt.example" })[1]?.call({ run_id: id }) as Record<string, unknown>;

  function build(h: Harness, id: string): string {
    gatesRound(h, id, 0);
    const frame = h.take("session.start");
    h.emit(id, started("implement"), IMPL);
    turn(h, id, IMPL, fence({ summary: "Added.", commit_subject: "add a greeting", open_decisions: [] }));
    gatesRound(h, id, 1);
    h.take("session.start");
    h.emit(id, started("review", true), "s-rev");
    turn(h, id, "s-rev", fence({ summary: "Looks right.", findings: [] }));
    return frame.command.type === "session.start" ? frame.command.prompt : "";
  }

  it("says that an AI session wrote it, waits for a person, and tells where the patch is without giving it", () => {
    const { h, id } = setup();
    const prompt = build(h, id);
    expect(prompt).toContain("Issue: none, another AI session wrote this task");
    expect(prompt).not.toContain("a person typed this task");
    expect(h.decisions(id)).toEqual([]);
    expect(getRun(h, id)).toMatchObject({ state: "to_evaluate", agent: "grok", next: expect.stringContaining("downloads the change there as a patch file") });

    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree1" });
    const keep = h.take("run.keep");
    h.emit(id, { type: "delivery.finished", command_id: keep.command_id, ok: true, branch: "feature/add-a-greeting-r1", commit_sha: "d".repeat(40), kept: { bytes: 12, sha256: "a".repeat(64), path: "/home/w/kept/x.patch" } });
    const done = getRun(h, id);
    expect(done).toMatchObject({ state: "delivered", patch_file: { bytes: 12 }, pull_requests: [], link: `https://brt.example/#/runs/${id}`, next: expect.stringContaining("No tool gives the file") });
    for (const absent of ["/home/w", "sha256", "diff --git"]) expect(JSON.stringify(done)).not.toContain(absent);
    expect(h.commandTypes().filter((t) => /deliver|push|merge/.test(t))).toEqual([]);
  });

  it.each([
    ["build", {}],
    ["plan", { plan: true }],
    ["check", { mode: "verify" as const }],
  ])("does not call its instructions the words of a human: %s", (_name, over) => {
    const { h, id } = setup({ instructions: "Use the old style.", ...over });
    if (!("mode" in over) && !("plan" in over)) gatesRound(h, id, 0);
    const { command } = h.take("session.start");
    const prompt = command.type === "session.start" ? command.prompt : "";
    expect(prompt).toContain("Another AI session, which started this run with the token of a person, gives you these instructions");
    expect(prompt).toContain("Use the old style.");
    expect(prompt).not.toContain("The human who started this run");
  });

  it("goes through the plan step, which a person approves", () => {
    const { h, id } = setup({ plan: true });
    expect(h.take("session.start").command).toMatchObject({ plan: true, read_only: true, agent: "grok" });
    h.emit(id, started("prepare", true), "s-plan");
    turn(h, id, "s-plan", fence(PLAN));
    expect(getRun(h, id)).toMatchObject({ state: "needs_input", plan_waits: true });
    expect(h.commandTypes()).not.toContain("gates.run");
    h.take("session.end");
    h.emit(id, { type: "session.ended", outcome: "closed" }, "s-plan");
    const proposed = h.store.eventsAfter(id, 0).flatMap(({ envelope: { event } }) => (event.type === "plan.proposed" ? [event] : []))[0];
    h.orchestrator.decidePlan(id, { decision: "approve", number: proposed?.number ?? 0, hash: proposed?.hash ?? "" });
    build(h, id);
    expect(h.store.getRun(id)?.state).toBe("to_evaluate");
  });

  it("in verify mode reads only, and cannot be approved", () => {
    const { h, id } = setup({ mode: "verify" });
    expect(h.take("session.start").command).toMatchObject({ read_only: true, agent: "grok" });
    h.emit(id, started("implement", true), IMPL);
    turn(h, id, IMPL, fence({ summary: "It is right.", open_decisions: [] }));
    expect(getRun(h, id)).toMatchObject({ state: "to_evaluate", next: expect.not.stringContaining("patch file") });
    expect(() => h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: "tree1" })).toThrow();
  });

  it("of a person keeps its old line in the prompt", () => {
    const h = new Harness(":memory:", { loginRequired: true }, CAPABILITIES);
    const run: Run = h.orchestrator.createRun({ kind: "ticket", repo: "solar", task: TASK, labels: [], limits: {}, priority: 0 });
    const start = h.take("run.start", false);
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/main", base_sha: h.base, fetched: false, branch: "feature/add-a-greeting-r1", repo_remote: remote });
    h.result(start);
    gatesRound(h, run.id, 0);
    expect(h.take("session.start").command).toMatchObject({ prompt: expect.stringContaining("Issue: none, a person typed this task") });
  });
});
