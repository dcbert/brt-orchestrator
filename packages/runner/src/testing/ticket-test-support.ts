import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { Command, EventEnvelope } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture, type FakeDriver } from "@brt/testkit";
import { createRunner, type Runner, type RunnerOptions } from "../runs/runner.ts";
import { removeTree } from "../workspace/workspace.ts";
import { DEFAULT_HOME_RO, createGateSandbox, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import { FakeHub, GhStub, TOKEN, gitT, makeRepo, must, waitFor, type GitFixture } from "./test-support.ts";

export const HASH = expect.stringMatching(/^[0-9a-f]{64}$/);

export const WORKFLOW_ENV = `# kit config
WORKSPACE_ROOT="$HOME/Projects/x"
DEFAULT_BRANCH="main"
TICKET_KEY="GH"   # comment
TRACKER_HOWTO='gh issue view <n> --repo acmeco/<repo>; it''s fine'
REPOS=(
  "solar|solar|acmeco/solar"   # the TUI
  'other-dir|other|acmeco/other'
)
`;

export const GATES = {
  solar: {
    setup: [{ cmd: "echo setup-one" }],
    gates: [
      { id: "unit", cmd: "test -f ok.txt" },
      { id: "out", cmd: 'echo "$BRT_OUT"; pwd' },
      { id: "sub", cmd: "pwd", cwd: "src", required: false },
    ],
  },
};

export const ticketStart = (run_id: string, over: Partial<Extract<Command, { kind: "ticket" }>> = {}): Command => ({
  type: "run.start",
  kind: "ticket",
  run_id,
  repo: "solar",
  ticket: { number: 12 },
  limits: {},
  ...over,
});

export let root: string;
export let ws: string;
export let stateDir: string;
export let repo: GitFixture;
export let gh: GhStub;
export let hub: FakeHub;

export const runners: Runner[] = [];

export const makeRunner = (
  fake: FakeDriver = createFakeDriver({ messages: loadFixture(FIXTURES.toolUse), distinctSessionIds: true }),
  sandbox: ResolvedSandbox | null = null,
  { fetch_timeout_ms = 5000, capacity = 2, idle_doctor, kept_change_days, tracker, ...extra }: Partial<RunnerOptions> & { tracker?: string; fetch_timeout_ms?: number; capacity?: number; idle_doctor?: boolean; kept_change_days?: number } = {},
) => {
  const runner = createRunner({
    ...extra,
    sandbox,
    config: {
      server_url: hub.url,
      token: TOKEN,
      machine_id: "m1",
      hostname: "h",
      labels: [],
      state_dir: stateDir,
      capacity,
      workspace_ttl_days: 7,
      fetch_timeout_ms,
      ...(idle_doctor === undefined ? {} : { idle_doctor }),
      ...(kept_change_days === undefined ? {} : { kept_change_days }),
      ...(tracker === undefined ? {} : { tracker }),
    },
    repos: new Map([["solar", repo.source]]),
    workspace_root: ws,
    gh: gh.bin,
    driver: fake,
    hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
    log: extra.log ?? (() => {}),
  });
  runners.push(runner);
  runner.start();
  return { runner, fake };
};

// A runner that has not been welcomed yet drops commands, and the heartbeats of an earlier runner must not count.
export const restartRunner = async (...args: Parameters<typeof makeRunner>) => {
  const seen = hub.frames.length;
  const started = makeRunner(...args);
  await waitFor(() => hub.frames.slice(seen).some((f) => f.type === "heartbeat"));
  return started;
};

export const writeGates = (gates: unknown) => writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify(gates));

export const ofType = <T extends EventEnvelope["event"]["type"]>(runId: string, type: T) =>
  hub.events(runId).filter((e) => e.event.type === type).map((e) => e.event as Extract<EventEnvelope["event"], { type: T }>);

export const clonePath = (runId: string) => join(stateDir, "runs", runId, "solar");

export const implementStart: Extract<Command, { type: "session.start" }> = { type: "session.start", run_id: "r1", stage: "implement", prompt: "Fix GH-12.", read_only: false, limits: {} };

export const logs = (runId: string) => ofType(runId, "log").map((e) => e.message);

export const sandboxHome = () => {
  const context = { home: realpathSync(mkdtempSync(join(root, "home-"))), state_dir: stateDir, env_file: null };
  vi.stubEnv("HOME", context.home);
  for (const dir of ["tools/sdk", ".gradle/caches", ".ssh"]) mkdirSync(join(context.home, dir), { recursive: true });
  writeFileSync(join(context.home, "tools", "sdk", "version"), "sdk-7\n");
  return context;
};

// A stand-in for bwrap that confines nothing; the real sandbox builds its arguments, so it says what it bound.
export const fakeBox = (context: { home: string; state_dir: string; env_file: null }, gateNetwork = true, homeRw: string[] = [], cache: "run" | "shared" = "run"): ResolvedSandbox => {
  const real = createGateSandbox({ mode: "auto", home_rw: homeRw, home_ro: DEFAULT_HOME_RO, gate_network: gateNetwork, cache }, context);
  const args: typeof real.args = (request, bound) => {
    real.args(request, bound);
    return [];
  };
  return { context, gates: { ...real, bin: "env", args }, sessions: false, gate_network: gateNetwork, notes: [] };
};

// A tracked lib/.claude folder, pushed before the run starts.
export const trackNestedClaude = () => {
  mkdirSync(join(repo.source, "lib", ".claude", "agents"), { recursive: true });
  writeFileSync(join(repo.source, "lib", ".claude", "agents", "a.md"), "agent\n");
  gitT(repo.source, "add", "-A");
  gitT(repo.source, "commit", "-q", "-m", "nested claude");
  gitT(repo.source, "push", "-q", "origin", "HEAD:main");
};

export const plantSkill = "mkdir -p src/.claude/skills/x && printf -- '---\\nhooks: {}\\n---\\n' > src/.claude/skills/x/SKILL.md";

export const BASH_CALL = "toolu_01KYtAA71LH1zPn1sd7d3t79";

export const SUBAGENT_BASH_CALL = "toolu_012SWk9dZA9sSajHTHqhzGDo";

export const sessionEnded = (runId: string) => ofType(runId, "session.ended");

export const stopRunner = async (runner: Runner) => {
  await runner.stop();
  runners.splice(runners.indexOf(runner), 1);
};

export const deliverOf = (tree: string): Extract<Command, { type: "run.deliver" }> => ({
  type: "run.deliver",
  run_id: "r1",
  tree,
  commit_title: "feat(GH-12): add ok file",
  pr_title: "feat(GH-12): add ok file",
  pr_body: "body",
});

// Prepare, baseline, a hand-written change, gate round 1. Returns the captured tree.
export const throughRoundOne = async (): Promise<string> => {
  await hub.command("c1", ticketStart("r1"));
  await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
  await waitFor(() => ofType("r1", "gates.finished").length === 1);
  writeFileSync(join(clonePath("r1"), "ok.txt"), "ok\n");
  await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
  await waitFor(() => ofType("r1", "gates.finished").length === 2);
  return must(ofType("r1", "diff.captured")[0]?.tree);
};

export const prReports = () => hub.frames.filter((f) => f.type === "pr.status");

export const prStatusJson = JSON.stringify([
  { url: "https://github.com/acmeco/solar/pull/7", state: "OPEN", isCrossRepository: false, headRepositoryOwner: { login: "acmeco" }, statusCheckRollup: [] },
]);

// Call this once inside the describe of each ticket test file.
export function useTicketFixture(): void {
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-ticket-")));
    repo = makeRepo(root, { "README.md": "hi\n", "src/app.py": "print(1)\n" });
    ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), WORKFLOW_ENV);
    writeGates(GATES);
    stateDir = join(root, "state");
    gh = new GhStub(join(root, "bin"));
    hub = new FakeHub();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    removeTree(root);
  });
}
