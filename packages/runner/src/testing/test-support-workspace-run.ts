// A runner on a workspace of two repos, for the tests of workspace runs.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect } from "vitest";
import type { Command, EventEnvelope } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture, type FakeDriver } from "@brt/testkit";
import type { Tracker } from "../forge/adapters.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { FakeHub, GhStub, TOKEN, gitT, makeRepo, must, waitFor, type GitFixture } from "./test-support.ts";

export const WORKFLOW_ENV = `TICKET_KEY="GH"
REPOS=(
  "api|api|o/api"
  "apps/web|web|o/web"
)
`;

// Called inside a describe. The folders, the forge stub and the hub of w are new in each test.
export function useWorkspaceRuns() {
  const w = {} as { root: string; ws: string; stateDir: string; api: GitFixture; web: GitFixture; gh: GhStub; cli: string; hub: FakeHub };
  const runners: Runner[] = [];

  const makeRunner = (trackers?: Record<string, Tracker>, capacity = 2, sandbox?: ResolvedSandbox, driver?: FakeDriver) => {
    const fake = driver ?? createFakeDriver({ messages: loadFixture(FIXTURES.toolUse), distinctSessionIds: true });
    const runner = createRunner({
      config: { server_url: w.hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: w.stateDir, capacity, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
      repos: new Map([
        ["api", w.api.source],
        ["web", w.web.source],
      ]),
      kit_root: w.ws,
      ...(trackers ? { trackers } : {}),
      ...(sandbox ? { sandbox } : {}),
      gh: w.cli,
      driver: fake,
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    runners.push(runner);
    runner.start();
    return { runner, fake };
  };
  const start = (runId: string, over: Partial<Extract<Command, { kind: "ticket" }>> = {}): Command => ({
    type: "run.start",
    kind: "ticket",
    run_id: runId,
    repo: "api",
    workspace: "work",
    ticket: { number: 12 },
    limits: {},
    ...over,
  });
  const runDir = (runId: string) => join(w.stateDir, "runs", runId);
  const ofType = <T extends EventEnvelope["event"]["type"]>(runId: string, type: T) =>
    w.hub.events(runId).filter((e) => e.event.type === type).map((e) => e.event as Extract<EventEnvelope["event"], { type: T }>);

  beforeEach(() => {
    w.root = realpathSync(mkdtempSync(join(tmpdir(), "brt-wsrun-")));
    w.ws = join(w.root, "work");
    mkdirSync(join(w.ws, "agent-docs"), { recursive: true });
    mkdirSync(join(w.ws, "apps"), { recursive: true });
    mkdirSync(join(w.ws, ".claude", "agents"), { recursive: true });
    writeFileSync(join(w.ws, "agent-docs", "workflow.env"), WORKFLOW_ENV);
    writeFileSync(join(w.ws, "agent-docs", "gates.json"), JSON.stringify({ api: { setup: [{ cmd: "touch setup-ran" }], gates: [{ id: "t", cmd: "true" }] } }));
    writeFileSync(join(w.ws, ".claude", "agents", "reviewer.md"), "reviewer\n");
    writeFileSync(join(w.ws, "AGENTS.md"), "rules\n");
    writeFileSync(join(w.ws, "CLAUDE.md"), "@AGENTS.md\n");
    w.api = makeRepo(w.ws, { "README.md": "api\n" }, "api");
    w.web = makeRepo(join(w.ws, "apps"), { "index.ts": "web\n" }, "web");
    w.stateDir = join(w.root, "state");
    w.gh = new GhStub(join(w.root, "bin"));
    w.cli = w.gh.bin;
    w.hub = new FakeHub();
  });

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await w.hub.close();
    rmSync(w.root, { recursive: true, force: true });
  });
  return { w, makeRunner, start, runDir, ofType };
}

// What the tests of a delivery do with run r1.
export function workspaceDelivery({ w, start, runDir, ofType }: ReturnType<typeof useWorkspaceRuns>) {
  const wholes = () => ofType("r1", "delivery.finished").filter((e) => e.repo === undefined);
  const deliverCommand = (trees: { repo: string; tree: string }[], key = "GH-12"): Command => ({
    type: "workspace.deliver",
    run_id: "r1",
    commit_title: `feat(${key}): add a field`,
    pr_title: `feat(${key}): add a field`,
    repos: trees.map((t) => ({ ...t, pr_body: `Body of ${t.repo}.` })),
  });
  const deliverNow = async (id: string, command: Command) => {
    const before = wholes().length;
    const seen = ofType("r1", "delivery.finished").length;
    expect(await w.hub.command(id, command)).toMatchObject({ ok: true });
    await waitFor(() => wholes().length > before, 20_000);
    return ofType("r1", "delivery.finished").slice(seen).map(({ command_id, ...event }) => {
      expect(command_id).toBe(id);
      return event;
    });
  };
  const roundTrees = async (n: number): Promise<{ repo: string; tree: string }[]> => {
    expect((await w.hub.command(`g${n}`, { type: "gates.run", run_id: "r1", round: n })).ok).toBe(true);
    await waitFor(() => ofType("r1", "gates.finished").some((e) => e.round === n), 20_000);
    const finished = must(ofType("r1", "gates.finished").find((e) => e.round === n));
    return (finished.repos ?? []).map((entry) => ({ repo: entry.repo, tree: must(entry.tree) }));
  };
  // r1 prepared with both clones changed and gate round 1 run.
  const changedBoth = async (over: Partial<Extract<Command, { kind: "ticket" }>> = {}): Promise<{ repo: string; tree: string }[]> => {
    expect((await w.hub.command("c1", start("r1", over))).ok).toBe(true);
    const wsDir = join(runDir("r1"), "ws");
    writeFileSync(join(wsDir, "api", "field.txt"), "api\n");
    writeFileSync(join(wsDir, "apps", "web", "field.ts"), "web\n");
    return roundTrees(1);
  };
  const head = (origin: string, branch = "feature/GH-12") => gitT(origin, "rev-parse", `refs/heads/${branch}`);
  const refs = (origin: string) => gitT(origin, "for-each-ref", "--format=%(refname)");
  const creates = (project: string) => w.gh.calls().filter((c) => c[0] === "pr" && c[1] === "create" && c.includes(`--repo=${project}`)).length;
  const API_PR = "https://github.com/o/api/pull/7";
  const WEB_PR = "https://github.com/o/web/pull/7";
  return { wholes, deliverCommand, deliverNow, roundTrees, changedBoth, head, refs, creates, API_PR, WEB_PR };
}
