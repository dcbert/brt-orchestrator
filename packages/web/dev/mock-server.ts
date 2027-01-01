// Mock orchestrator for UI work: HTTP API and browser feed from packages/protocol/src/wire/api.ts, with a scripted run.
//   node packages/web/dev/mock-server.ts          port 7400 or PORT
//   MOCK_SEED=1        start with runs in every board column, three more machines (lynx over its slot limit), repo limits, templates
//   MOCK_PROJECTS=1    with MOCK_SEED=1: six projects (billing in two of them, Mobile at its slot limit of 4 with one run on the offline forge), two runs of a repo in no project ("Other"),
//                      eight finished runs with a cost over the last 40 days (one incomplete usage; Archive has only a run of 35 days ago),
//                      a memory switch (off) for every project member not seeded otherwise, and a run whose reason holds a right-to-left override, a zero-width space and HTML
//   MOCK_NO_MACHINES=1 every machine offline
//   MOCK_EMPTY=1       no machine enrolled and no run: a new installation
//   MOCK_BIG=1         add a finished run with about 300 agent nodes and several thousand events
//   MOCK_LONG=1        add a finished run with a row of 400 tool calls, one with an output of 5,000 lines, and a running run
//                      that adds a tool call every 1.5 s (a message every 10 calls), for the transcript
//   MOCK_MARKDOWN=1    with MOCK_SEED=1: a run to evaluate whose task is rich in Markdown, with parts that must not work (dev/mock-markdown.ts)
//   MOCK_ADVICE=1      with MOCK_SEED=1: the queued runs wait since 10 minutes, so the Board shows a suggestion at once;
//                      without MOCK_SEED: a free machine that does not confine, where runs could not fetch, 6 finished prompt
//                      runs of billing and 5 finished runs of its ticket 12, so every suggestion of New run and the one of
//                      Fleet about the preflight can be seen
//   MOCK_FLEET=1       8 machines in every state and 200 runs in mixed states
//   MOCK_BUSY=40       add this many working ticket runs in the implement stage, each with about 5 tool calls per second,
//                      on machines of their own (busy-1, busy-2, …, 8 slots each)
//   MOCK_AUTO_DELIVER_MS=30000  a scripted prompt run left in to_evaluate is delivered after this delay (0: never)
//   MOCK_DELIVER_FAIL=1 the first delivery of each ticket run fails at the push step; approving again works
//   MOCK_PR_MS=20000   how often the PR state of delivered runs (and of each change request of a workspace run) moves on: not read, open with checks pending,
//                      checks passing, merged. A PR with failing checks stays so, and so does the seeded run whose
//                      branch has no PR ("No PR found"). 0: never
//   MOCK_MEMORY_MANY=1 140 more memory notes for billing, for the pagination of the Memory page (with MOCK_SEED=1)
//   MOCK_MEMORY_FAIL=1 the first memory write of each evaluation with "Remember this" fails; trying again works
//                      (a token in the text is redacted with a notice)
//   MOCK_AUTH=1        a login: token "mock-token" (shared) or "mock-user" (the user ana), cookie on every other /api route and on the feed,
//                      429 with Retry-After: 30 after 5 wrong tokens. Off: GET /api/session says no login is needed
// A ticket run with "Approve a plan first" waits for its plan (dev/mock-plan.ts, which also says what MOCK_PLAN=1 seeds).
// MOCK_SEED=1 also switches memory on for billing (a note of each kind) and the workspace work, and off for web and
// design-system (dev/mock-memory.ts). One store serves the Memory page and "Remember this" on the Evaluate page.
// MOCK_SEED=1 also adds two terminal runs: one on atlas that keeps getting hook events, one that ended on vega.
// A ticket run (kind "ticket") plays the whole pipeline: one failed gate round, a fix, a review with one major
// and one minor finding, then to_evaluate. MOCK_SEED=1 also adds ticket runs in several pipeline states.
// MOCK_SEED=1 also keeps one implement run busy (a tool call every 1 to 4 s, open for part of the gap, now and then a
// Bash call open for 70 s; new usage about every 20 s) while the
// other working runs stay silent, so the activity line and the stage light can be compared.
// Like the server, the feed sends an `activity` frame per working run at most every 2 s.
// A ticket run of web-shop plays a GitLab worker (FORGE="gitlab"): the UI says MR for it.
// Machine vega has the workspace "work": a ticket run on that workspace goes there and jumps to its evaluation.
// MOCK_SEED=1 also seeds automatic delivery (dev/mock-auto-delivery.ts: MOCK_AUTO_STOPPED=1, MOCK_AUTO_ENV_OFF=1) and a
// recorded delivery decision on the seeded runs that wait with a gate round: several checks stop, one check stops,
// would qualify, an unknown reason code. A run that waits without a gate round has none.
// With MOCK_AUTO_ON=1 also: ended automatic deliveries and the cases that must not look like one (dev/mock-automatic.ts);
// MOCK_AUTO_MANY=5000 adds that many stored runs, a third of them automatic, for the speed of the Board filter.
import { createHash, randomBytes } from "node:crypto";
import {
  agentForRun,
  agentRefusal,
  DEFAULT_AGENT,
  CreateRunRequest,
  followUpRequestRefusal,
  TicketLookupRequest,
  EnrolMachineRequest,
  EvaluateRequest,
  PushBranchRequest,
  AnswerDecisionsRequest,
  disputeRefusal,
  LoginRequest,
  LookedAtRequest,
  type AutoDeliveryActor,
  ClaimRunRequest,
  RevertRequest,
  Settings,
  SettingsUpdate,
  UpdateMachineRequest,
  UpdateRunRequest,
  FeedClientFrame,
  FeedServerFrame,
  type Machine,
  type RepoDoctor,
  PROTOCOL_VERSION,
  Run,
  type RunChangeRequest,
  SendMessageRequest,
  type Event,
  type RunState,
  type StoredEvent,
  type Usage,
  applySettingsUpdate,
  projectToStore,
  isComputed,
  isStaleSettingsUpdate,
  changedPaths,
  judgeConstraint,
  runnerRefusal,
  sameRepoTrees,
  commentRetryRefusal,
  PREFLIGHT_RUN,
  TYPED_TASK,
  PLAN_STEP,
  CHANGE_READ_REASONS,
  patchFileName,
  CHECKS_ACCESS_HELP,
  preflightRunError,
  preflightRunRefusal,
  preflightRunWaitMs,
  shortMachineName,
  localCopyRefusal,
  remoteBranchRefusal,
  CostLimitRequest,
  costLimitRefusal,
  costLimitValueError,
  runCost,
  stoppedByCostLimit,
  SESSION_STILL_WORKING,
  maskSettings,
  projectIdOf,
  settingsUpdateError,
  isFinalRunState,
  runStats,
  MEMORY_LIMITS,
  RememberEvaluationRequest,
  RememberRequest,
  MemoryMarkRequest,
  MemoryMatchRequest,
  defaultAnchors,
  memoryRepos,
  memoryTargets,
  type MemoryAnchor,
  type MemoryScope,
  memoryEnabled,
  redactTokens,
  type EvaluationMemory,
  mergeCodeText,
  hasAutomaticMerge,
  type SessionInfo,
  findPreset,
  VERIFY_PRESET,
  type Preset,
  type PresetLogEntry,
  type RunPreset,
  findCredentials,
} from "@brt/protocol";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mcpTokensRoute } from "./mock-mcp.ts";
import { createPlanMock, withPlanWords } from "./mock-plan.ts";
import { schedulesRoute } from "./mock-schedules.ts";
import { activeMemoryNodes, addMemoryNode, logMemoryRepeat, logMemoryServed, logMemorySwitches, markMemory, memoryMarks, memoryRoute, nodeScope, seedMemory, seededChecked, seededServed } from "./mock-memory.ts";
import { adviceRoute } from "./mock-advice.ts";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { byQueueOrder, effectiveSlots, predictPlacement, runsAheadOf } from "../src/fleet/queue.ts";
import { buildEvidence, implementTurnOpen } from "./mock-evidence.ts";
import { mockDiff, mockFile } from "./mock-files.ts";
import { autoDeliveryRoute, followProjects, guardText, projectRoute, mockMode, seedAutoDelivery, seededDecision, type AutoContext, type SeededDecision } from "./mock-auto-delivery.ts";
import { mockRevertPreview, seedAutomaticScenes } from "./mock-automatic.ts";
import { MARKDOWN_TICKET, MARKDOWN_TITLE } from "./mock-markdown.ts";
import { seedWorkspaceMerges } from "./mock-workspace-merge.ts";
import { createTicketScripts, type Scenario, type Step as TicketStep, PAST_TASK } from "./mock-ticket.ts";

const port = Number(process.env.PORT ?? 7400);
const empty = process.env.MOCK_EMPTY === "1";
const noMachines = process.env.MOCK_NO_MACHINES === "1" || empty;
const fleet = process.env.MOCK_FLEET === "1";
const autoDeliverMs = Number(process.env.MOCK_AUTO_DELIVER_MS ?? 30_000);
const prMs = Number(process.env.MOCK_PR_MS ?? 20_000);
const seeded = process.env.MOCK_SEED === "1" && !noMachines;
const withProjects = seeded && process.env.MOCK_PROJECTS === "1";
const auth = process.env.MOCK_AUTH === "1";
const MOCK_TOKEN = "mock-token";
const COOKIE = "brt_session";
// Hashes of the cookie ids that are logged in, as the real server keeps them.
const logins = new Map<string, SessionInfo["user"]>();
const wrongTries: number[] = [];
let lockedUntil = 0;

// Set while a script plays instantly, so its events get spread-out timestamps instead of one instant.
let virtualNow: number | null = null;
const iso = (ms = virtualNow ?? Date.now()) => new Date(ms).toISOString();

const machine = (over: Partial<Machine> & Pick<Machine, "id">): Machine => ({
  hostname: over.id,
  labels: [],
  repos: [],
  capacity: 2,
  online: !noMachines,
  enabled: true,
  draining: false,
  last_seen: iso(),
  runner_version: "0.2.0",
  claude_code_version: "2.4.0",
  capabilities: ["ticket", "read_only_prompt", PREFLIGHT_RUN, "push_branch", TYPED_TASK, PLAN_STEP],
  active_runs: [],
  ...over,
});

const HOUR = 3_600_000;
// What a runner's preflight reports: all fine, or the problems a run would meet late.
// gates false: a runner older than the gates check, which reports nothing about them.
const preflightOk = (repos: string[], gates = true): Machine["preflight"] => ({
  finished_at: iso(Date.now() - 12 * 60_000),
  duration_ms: 1840,
  checks: [
    { id: "git_version", status: "ok", message: "git 2.47.3 is new enough" },
    { id: "git_identity", status: "ok", message: "git has a user name and an e-mail for the commits of a delivery" },
    { id: "tracker", status: "ok", message: "the github login works on github.com" },
    { id: "repos", status: "ok", message: `REPOS of workflow.env has ${repos.length} repos, each project and path once` },
    ...repos.flatMap((repo) => [
      { id: "fetch", repo, status: "ok" as const, message: "origin can be read" },
      { id: "origin_head", repo, status: "ok" as const, message: "origin/HEAD is main" },
      ...(gates ? [{ id: "gates", repo, status: "ok" as const, message: `2 gates (test, lint) and 1 setup step; \`node packages/runner/src/main.ts doctor ${repo}\` runs them` }] : []),
    ]),
  ],
});
const preflightBad = (repos: string[]): Machine["preflight"] => {
  const ok = preflightOk(repos) as NonNullable<Machine["preflight"]>;
  const noChecks = { id: "checks_read", repo: repos[0], status: "warn" as const, message: `the login cannot read the checks of acme/${repos[0]}, so BRT never merges its pull requests automatically. ${CHECKS_ACCESS_HELP}` };
  const bad: NonNullable<Machine["preflight"]> = {
    ...ok,
    checks: ok.checks.map((check) =>
      check.id === "git_identity"
        ? { ...check, status: "failed", message: "the runner's user has no git identity (set user.name and user.email in its git config)" }
        : check.id === "origin_head" && check.repo === repos[0]
          ? { ...check, status: "warn", message: `origin/HEAD is dev on the remote, and a run starts from origin/main of the checkout; run "git remote set-head origin --auto" there` }
          : check.id === "gates" && check.repo === repos[1]
            ? { ...check, status: "warn", message: "no gates defined: runs will not be verified" }
            : check,
    ),
  };
  return { ...bad, checks: [...bad.checks, noChecks] };
};
const doctorOf = (repos: Record<string, Partial<RepoDoctor> & Pick<RepoDoctor, "state">>, enabled = true): Machine["doctor"] => ({
  enabled,
  repos: Object.entries(repos).map(([repo, result]) => ({ repo, finished_at: iso(Date.now() - 2 * HOUR), ...result })),
});
const machines: Machine[] = empty
  ? []
  : fleet
  ? [
      machine({ id: "atlas", labels: ["gpu", "linux"], repos: ["billing", "design-system", "mobile-app", "help-center"], capacity: 3, sandbox: { gates: true, sessions: true, dedicated_user: true, gate_net: "proxy", gate_cache: "overlay" }, preflight: preflightOk(["billing", "design-system", "mobile-app", "help-center"]), doctor: doctorOf({ billing: { state: "passed" }, "design-system": { state: "failed", failing_gates: ["lint", "test"] }, "mobile-app": { state: "could_not_run", reason: "the repo could not be cloned, or its gates entry is refused" } }) }),
      machine({ id: "worker-1", labels: ["linux"], repos: ["billing", "design-system", "web-shop", "crm", "price-compare", "website", "desktop-widget"], capacity: 4, sandbox: { gates: true, sessions: false, dedicated_user: true }, preflight: preflightBad(["billing", "design-system", "web-shop"]), doctor: doctorOf({}, false) }),
      // Its workflow.env names a tracker that reads ticket keys (Jira): the only machine for runs such as BIL-214.
      machine({ id: "worker-2", labels: ["linux"], repos: ["billing", "design-system", "web-shop"], capacity: 2, capabilities: ["ticket", "ticket_key", "ticket_comment", "ticket_comment_retry", "read_only_prompt"] }),
      machine({ id: "kestrel", labels: ["linux"], repos: ["website", "landing-page", "price-compare"], capacity: 2, draining: true, capabilities: [] }),
      machine({ id: "forge", labels: ["linux", "big-disk"], repos: ["web-shop", "crm"], capacity: 4, online: false, last_seen: iso(Date.now() - 3 * 60_000) }),
      // Enrolled with the server CLI and not connected since the server started: placeholders, as the server sends.
      machine({ id: "nas", hostname: "", labels: ["linux"], repos: [], capacity: 1, online: false, last_seen: null, runner_version: "", claude_code_version: undefined }),
      machine({ id: "old-laptop", labels: [], repos: ["website"], capacity: 1, online: false, enabled: false, last_seen: iso(Date.now() - 9 * 24 * HOUR), runner_version: "0.1.0" }),
      machine({ id: "gpu-box", labels: ["gpu", "cuda"], repos: ["search-service"], capacity: 1 }),
    ]
  : [
      machine({ id: "m-atlas", hostname: "atlas", labels: ["gpu"], repos: ["billing", "design-system", "mobile-app"], capacity: 2, sandbox: { gates: true, sessions: true, dedicated_user: true }, preflight: preflightOk(["billing", "design-system", "mobile-app"]), doctor: doctorOf({ billing: { state: "passed" }, "design-system": { state: "failed", failing_gates: ["lint", "test"] } }) }),
      machine({ id: "m-kestrel", hostname: "kestrel", labels: ["linux"], repos: ["billing", "website"], capacity: 1, draining: true, capabilities: [] }),
      machine({ id: "m-forge", hostname: "forge", repos: ["web-shop"], capacity: 4, online: false, last_seen: iso(Date.now() - HOUR), claude_code_version: undefined, sandbox: { gates: true, sessions: false, dedicated_user: false } }),
      machine({ id: "m-old", hostname: "old-laptop", repos: ["website"], capacity: 1, online: false, enabled: false, last_seen: iso(Date.now() - 6 * 24 * HOUR) }),
      ...(seeded
        ? [
            // Its runner has the workspace "work" (billing and web side by side): the only machine for workspace runs.
            machine({ id: "m-vega", hostname: "vega", labels: ["linux"], repos: ["billing", "brt-sample", "design-system", "web-shop", "web"], capacity: 3, agents: [{ name: "claude", version: "2.4.0", ready: true }, { name: "grok", version: "1.0.122", ready: true }], capabilities: ["ticket", "ticket_comment", "ticket_comment_retry", "workspace", "workspace_pick", "read_only_prompt", "local_copy_start", "remote_branch_start", "push_branch", "compose", "typed_task", PLAN_STEP], workspace: "work", workspace_repos: ["billing", "web"], sandbox: { gates: false, sessions: false, dedicated_user: false }, preflight: preflightBad(["billing", "design-system", "web-shop", "web"]), doctor: doctorOf({ billing: { state: "passed" } }) }),
            // A Jira worker: the only machine for runs such as BIL-214, and it takes no issue numbers.
            machine({ id: "m-orion", hostname: "orion", labels: ["linux"], repos: ["billing", "mobile-app"], capacity: 2, agents: [{ name: "claude", version: "2.4.0", ready: true }, { name: "grok", version: "1.0.122", ready: false, problem: "Grok Build is not logged in on this worker" }], capabilities: ["ticket", "ticket_key", "ticket_comment", "ticket_comment_retry", "read_only_prompt", PREFLIGHT_RUN, "push_branch", TYPED_TASK, PLAN_STEP], sandbox: { gates: true, sessions: true, dedicated_user: true } }),
            // An older runner, which says nothing about agents.
            machine({ id: "m-lynx", hostname: "lynx", labels: ["linux"], repos: ["mobile-app", "web-shop"], capacity: 2, sandbox: { gates: true, sessions: false, dedicated_user: true, gate_net: "host", gate_net_fallback: true, gate_cache: "empty" } }),
          ]
        : []),
    ];
for (const m of machines) if (m.claude_code_version === undefined) delete m.claude_code_version;
const tokens = new Map<string, string>(machines.map((m) => [m.id, randomBytes(24).toString("base64url")]));
const pins = new Map<string, string>();

const FINAL: ReadonlySet<RunState> = new Set(["delivered", "discarded", "failed", "ended"]);
const WAITS_FOR_PERSON: ReadonlySet<RunState> = new Set(["to_evaluate", "needs_attention", "needs_input"]);
// States in which a run holds no slot of its machine (runs that wait for a person hold none).
const WORKS: ReadonlySet<RunState> = new Set(["preparing", "running", "delivering"]);
const NO_SLOT: ReadonlySet<RunState> = new Set([...FINAL, ...WAITS_FOR_PERSON]);
const SESSION_EVENTS: ReadonlySet<string> = new Set([
  "session.started",
  "session.ended",
  "turn.ended",
  "agent.started",
  "agent.ended",
  "message.user",
  "message.assistant",
  "tool.started",
  "tool.finished",
  "policy.denied",
  "usage.updated",
]);
const currentSession = new Map<string, string>();
const runs = new Map<string, Run>();
const events: StoredEvent[] = [];
const seqs = new Map<string, number>();
const timers = new Map<string, NodeJS.Timeout[]>();
const scheduleEnds = new Map<string, number>();
const sessionTotals = new Map<string, Usage>();
const openAgents = new Map<string, Set<string>>();
const clients = new Set<{ ws: WebSocket; subs: Set<string> }>();
let nextRun = 1;
// A large setup: 12 repos and 3 workspaces in 5 projects, plus a sixth project Archive with one repo, two with long names (41 and 60 characters, the limit). billing
// is in two projects; the repos after "web" and the workspaces "lab" and "home" are reported by no machine.
const projectSeed = [
  { id: "tools-k3f9", name: "Tools", colour: "blue", repos: ["billing", "design-system", "team-kit"], workspaces: ["work"], default_preset: "quick" },
  // At its limit with the seeded runs, one of them on the offline machine forge, so the Fleet page says so.
  { id: "mobile-a7q2", name: "Mobile", colour: "orange", repos: ["mobile-app", "search-service", "billing"], workspaces: [], slot_limit: 4 },
  { id: "public-sites-m4p1", name: "Public sites, landing pages and web shops", colour: "green", repos: ["website", "web", "price-compare"], workspaces: [] },
  { id: "data-x9c3", name: "Data", colour: "violet", repos: ["web-shop", "crm"], workspaces: ["lab", "home"] },
  { id: "support-p2r8", name: "Help center articles and the desktop widget of support teams", colour: "rose", repos: ["help-center", "desktop-widget"], workspaces: [] },
  // Its only run is 35 days old: no cost line in Settings.
  { id: "archive-t5v6", name: "Archive", colour: "teal", repos: ["landing-page"], workspaces: [] },
];
// Every member of a project gets a memory switch (off), so the Memory page lists all 13 repos and 3 workspaces.
function withProjectMembers(memory: ReturnType<typeof seedMemory>): ReturnType<typeof seedMemory> {
  const repos = { ...memory.repos };
  const workspaces = { ...memory.workspaces };
  for (const p of projectSeed) {
    for (const r of p.repos) repos[r] ??= { enabled: false };
    for (const w of p.workspaces) workspaces[w] ??= { enabled: false };
  }
  return { repos, workspaces };
}
const PRESETS: Preset[] = [
  { id: "careful-k3f9", name: "Careful review", review: true, fix_rounds: 2, review_rounds: 1, max_cost_usd: 8, review_model: "claude-opus-5-5", implement_instructions: "Keep the change small and add a test for each new branch.", review_instructions: "Look at error handling first." },
  { id: "open-task-8d2a", name: "Open task", review: true, fix_rounds: 3, review_rounds: 1, plan: true },
];
// The change log of the presets, newest first, as the server keeps it.
const presetLog: PresetLogEntry[] = [];
function logPresets(before: readonly RunPreset[], now: readonly RunPreset[], at = iso(Date.now())) {
  const add = (entry: Omit<PresetLogEntry, "seq" | "at">) => presetLog.unshift({ seq: presetLog.length + 1, at, ...entry });
  for (const old of before) if (!now.some((p) => p.id === old.id)) add({ action: "deleted", preset_id: old.id, name: old.name, old });
  for (const p of now) {
    const old = before.find((b) => b.id === p.id);
    if (old === undefined) add({ action: "added", preset_id: p.id, name: p.name, new: p });
    else if (JSON.stringify(old) !== JSON.stringify(p)) add({ action: "changed", preset_id: p.id, name: p.name, old, new: p });
  }
}
function logDefaults(before: Settings, now: Settings) {
  const named = (id: string | undefined) => (id === undefined ? undefined : { id, name: findPreset(id, [...(now.presets ?? []), ...(before.presets ?? [])])?.name ?? id });
  for (const p of now.projects ?? []) {
    const [old, next] = [named(before.projects?.find((b) => b.id === p.id)?.default_preset), named(p.default_preset)];
    const shown = next ?? old;
    if (old?.id === next?.id || shown === undefined) continue;
    presetLog.unshift({ seq: presetLog.length + 1, at: iso(Date.now()), action: "default", preset_id: shown.id, name: shown.name, project: { id: p.id, name: p.name }, ...(old === undefined ? {} : { old_default: old }), ...(next === undefined ? {} : { new_default: next }) });
  }
}
let settings: Settings = Settings.parse(
  seeded
    ? {
        version: 0,
        repo_limits: { "design-system": 1 },
        webhook_url: "https://hooks.example.org/brt/s3cret-token",
        templates: [
          { id: "tpl-billing-fix", name: "billing bug fix", kind: "ticket", repo: "billing", change_type: "fix", instructions: "Keep the current API routes.", priority: 1, limits: { max_cost_usd: 5 }, model: "claude-opus-5-5" },
          { id: "tpl-readme", name: "Check the README", kind: "prompt", repo: "website", prompt: "Read the README and list every step that no longer matches the code.", labels: ["linux"] },
          { id: "tpl-idea", name: "billing idea", kind: "ticket", repo: "billing", change_type: "feat", plan: true },
        ],
        memory: withProjects ? withProjectMembers(seedMemory(process.env.MOCK_MEMORY_MANY === "1")) : seedMemory(process.env.MOCK_MEMORY_MANY === "1"),
        ...(withProjects ? { projects: projectSeed } : {}),
        presets: PRESETS,
      }
    : { version: 0 },
);
if (settings.presets !== undefined) {
  const older = settings.presets.map((p) => ({ ...p, fix_rounds: 3 }));
  logPresets([], older, iso(Date.now() - 26 * HOUR));
  logPresets(older, settings.presets, iso(Date.now() - 2 * HOUR));
}
// Every project id ever stored, deleted or not, as the server's projects table keeps them.
const usedProjectIds = new Set((settings.projects ?? []).map((p) => p.id));

// "Remember this" as the server does it: one node per repo named in the anchors of a workspace run (else one node of
// the run's repo or workspace), at most one per evaluation and scope, only the person's text, a credential redacted
// with a notice, and a credential in an anchor refused. The nodes are kept in memory only.
type MockEvaluation = { run_id: string; repo: string; workspace?: string; repos: string[]; decision: "request_changes" | "discard"; text: string; files: string[] };
const evaluationsMade = new Map<number, MockEvaluation>();
const nodeOfEvaluation = new Map<string, string>();
const memoryFailed = new Set<string>();
let nextEvaluation = 1;
const sameScope = (a: MemoryScope, b: MemoryScope) => a.repo === b.repo && a.workspace === b.workspace;
const scopeKey = (scope: MemoryScope) => (scope.repo !== undefined ? `repo ${scope.repo}` : `workspace ${scope.workspace}`);

function targetsOf(from: Pick<MockEvaluation, "repo" | "workspace" | "repos">, anchors: MemoryAnchor[]) {
  return from.workspace === undefined ? { targets: [{ scope: { repo: from.repo } as MemoryScope, anchors }], left_out: [] as MemoryAnchor[] } : memoryTargets(from.workspace, from.repos, anchors);
}

class MemoryRefusal extends Error {}

function mockRemember(evaluation: number, input: unknown): EvaluationMemory {
  const from = evaluationsMade.get(evaluation);
  if (from === undefined) throw new MemoryRefusal("no such evaluation");
  const parsed = RememberRequest.safeParse(input);
  if (!parsed.success) throw new MemoryRefusal(parsed.error.issues[0]?.message ?? "the memory part is not valid");
  const anchors = parsed.data.anchors ?? defaultAnchors(from.files).anchors;
  const { targets, left_out } = targetsOf(from, anchors);
  const out: EvaluationMemory = { evaluation, results: [], ...(left_out.length > 0 ? { left_out: left_out.map((a) => a.path) } : {}) };
  const known = parsed.data.already_known;
  if (known !== undefined) {
    const node = activeMemoryNodes().find((n) => n.id === known && memoryEnabled(settings.memory, nodeScope(n)));
    if (node === undefined) throw new MemoryRefusal("the node named as already known is not an active node of this run's repo or workspace");
    console.log(`MOCK_MEMORY: repeat of ${node.id} by ${from.run_id}`);
    logMemoryRepeat(node, from.run_id);
    out.results.push({ ...nodeScope(node), node_id: node.id, repeated: true });
    return out;
  }
  const body = parsed.data.body ?? from.text;
  if (body.length > MEMORY_LIMITS.body) throw new MemoryRefusal(`the text is longer than ${MEMORY_LIMITS.body} characters, the most a memory node keeps; shorten it and try again`);
  for (const target of targets) {
    const key = `${evaluation}|${scopeKey(target.scope)}`;
    const result: EvaluationMemory["results"][number] = { ...target.scope };
    out.results.push(result);
    if (!memoryEnabled(settings.memory, target.scope)) {
      result.error = `memory is off for ${scopeKey(target.scope)}`;
      continue;
    }
    const done = nodeOfEvaluation.get(key);
    if (done !== undefined) {
      result.node_id = done;
      continue;
    }
    if (target.anchors.some((a) => redactTokens(a.path) !== a.path)) {
      result.error = "an anchor looks like it holds a credential; remove it";
      continue;
    }
    if (process.env.MOCK_MEMORY_FAIL === "1" && !memoryFailed.has(key)) {
      memoryFailed.add(key);
      result.error = "the memory node could not be saved; try again";
      continue;
    }
    const title = redactTokens(parsed.data.title ?? (body.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, MEMORY_LIMITS.title));
    const node = addMemoryNode(target.scope, {
      kind: from.decision === "discard" ? "rejection" : "change_request",
      title,
      body: redactTokens(body),
      anchors: target.anchors,
      source: { run_id: from.run_id, decision: from.decision, evaluation },
    });
    nodeOfEvaluation.set(key, node.id);
    result.node_id = node.id;
    if (node.body !== body || (parsed.data.title !== undefined && node.title !== parsed.data.title)) result.notice = "A part of the text looked like a credential and was replaced by [redacted].";
    console.log(`MOCK_MEMORY: ${node.id} ${node.kind} in ${scopeKey(target.scope)} of ${from.run_id}, ${node.anchors.length} anchors`);
  }
  return out;
}

// "Already in memory?" like the server: any word of 3 letters or more, or a shared anchor, in the run's own scopes.
function mockMatches(run: Run, text: string, anchors: MemoryAnchor[]) {
  const from = { repo: run.repo, ...(run.workspace !== undefined ? { workspace: run.workspace } : {}), repos: memoryRepos(run) };
  const { targets } = targetsOf(from, anchors);
  if (from.workspace !== undefined) targets.push({ scope: { workspace: from.workspace }, anchors: [] });
  const words = new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 && !["the", "and", "for", "not", "use", "this", "that", "with"].includes(w)));
  const hits = activeMemoryNodes().flatMap((n) => {
    const target = targets.find((t) => sameScope(t.scope, nodeScope(n)));
    if (target === undefined || !memoryEnabled(settings.memory, nodeScope(n))) return [];
    const own = (`${n.title} ${n.body}`.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => words.has(w)).length;
    const path = target.anchors.some((a) => n.anchors.some((b) => a.path.startsWith(b.path.replace(/\/$/, "")) || b.path.startsWith(a.path.replace(/\/$/, ""))));
    return own > 0 || path ? [{ n, rank: (own > 0 && path ? 100 : 0) + own + (path ? 1 : 0) }] : [];
  });
  return hits
    .sort((a, b) => b.rank - a.rank)
    .slice(0, MEMORY_LIMITS.matches)
    .map(({ n }) => ({ id: n.id, ...nodeScope(n), kind: n.kind, title: n.title, excerpt: n.body.slice(0, MEMORY_LIMITS.excerpt) }));
}

// Like the server: the wait before the next preflight on demand, counted when the machine is sent.
function withWait(m: Machine): Machine {
  const wait = preflightRunWaitMs(m.preflight_run, Date.now());
  return m.preflight_run === undefined || wait === 0 ? m : { ...m, preflight_run: { ...m.preflight_run, wait_ms: wait } };
}

const ACTIVITY_STATES = new Set<RunState>(["preparing", "running", "delivering"]);
const activity = new Map<string, { frame: Extract<FeedServerFrame, { type: "activity" }>; sentMs: number; timer: NodeJS.Timeout | null; call: string }>();

type ActivityFrame = Extract<FeedServerFrame, { type: "activity" }>;

// Like the server: the last tool.started of a working run, and its end when the same call reports one.
function noteActivity(runId: string, at: string, event: Event) {
  const entry = activity.get(runId);
  if (event.type === "tool.started") {
    const key = ({ Read: "file_path", Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" } as Record<string, string>)[event.name];
    const input = event.input;
    const path = key !== undefined && typeof input === "object" && input !== null ? (input as Record<string, unknown>)[key] : undefined;
    const target = typeof path === "string" ? path.split("/").at(-1)?.slice(0, 80) : undefined;
    const frame: ActivityFrame = { type: "activity", run_id: runId, at, tool: event.name.slice(0, 64), ...(target ? { target } : {}) };
    if (!entry) {
      activity.set(runId, { frame, sentMs: Date.now(), timer: null, call: event.tool_use_id });
      return broadcast(frame);
    }
    entry.call = event.tool_use_id;
    return queueActivity(entry, frame);
  }
  if (!entry || entry.frame.ended_at !== undefined) return;
  const ends = (event.type === "tool.finished" || event.type === "policy.denied") && event.tool_use_id === entry.call;
  const cut = event.type === "turn.ended" || event.type === "session.ended";
  if (ends || cut) queueActivity(entry, { ...entry.frame, ended_at: at, ...(ends ? {} : { end_unknown: true as const }) });
}

function queueActivity(entry: { frame: ActivityFrame; sentMs: number; timer: NodeJS.Timeout | null }, frame: ActivityFrame) {
  entry.frame = frame;
  if (entry.timer) return;
  const wait = entry.sentMs + 2000 - Date.now();
  if (wait <= 0) {
    entry.sentMs = Date.now();
    return broadcast(frame);
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    entry.sentMs = Date.now();
    broadcast(entry.frame);
  }, wait);
}

function dropActivity(runId: string) {
  const entry = activity.get(runId);
  if (entry?.timer) clearTimeout(entry.timer);
  activity.delete(runId);
}

const BUSY_TOOLS: [string, (n: number) => unknown][] = [
  ["Read", (n) => ({ file_path: `/w/billing/src/${["totals.py", "cli.py", "views/app.py", "model.ts"][n % 4]}` })],
  ["Edit", (n) => ({ file_path: `/w/billing/src/${["cli.py", "totals.py"][n % 2]}`, old_string: "a", new_string: "b" })],
  ["Grep", () => ({ pattern: "timeout" })],
  ["Bash", () => ({ command: "pytest -q tests/test_totals.py" })],
  ["Agent", () => ({ description: "Find callers", prompt: "find the callers of collect()" })],
];

function broadcast(frame: FeedServerFrame, runId?: string) {
  const data = JSON.stringify(FeedServerFrame.parse(frame.type === "machine" ? { ...frame, machine: withWait(frame.machine) } : frame));
  for (const c of clients) if (!runId || c.subs.has(runId)) c.ws.send(data);
}

// Like the server's frame of a heartbeat: the preflight did not change, so it is left out.
function broadcastActiveRuns(m: Machine) {
  const { preflight, ...rest } = m;
  broadcast(preflight === undefined ? { type: "machine", machine: m } : { type: "machine", machine: rest, preflight_unchanged: true });
}

function updateRun(id: string, patch: Partial<Run>) {
  const run = runs.get(id);
  if (!run) return;
  const leaves = run.state === "queued" && run.machine_id !== null && run.started_at === undefined && patch.state !== undefined && !FINAL.has(patch.state);
  // A typed task keeps the title the person wrote.
  const next = Run.parse({ ...run, ...patch, ...(run.task === undefined ? {} : { ticket_title: run.task.title }), ...(leaves ? { started_at: iso() } : {}), updated_at: iso() });
  // Like the server: set at each state change into a waiting state, cleared when the run leaves it.
  if (patch.state !== undefined && patch.state !== run.state) {
    delete next.waits_since;
    if (!WAITS_FOR_PERSON.has(patch.state)) delete next.claimed_by;
    if (WAITS_FOR_PERSON.has(patch.state)) next.waits_since = next.updated_at;
    const worked = leaves ? 0 : run.worked_ms;
    delete next.works_since;
    if (worked !== undefined) {
      next.worked_ms = worked + (run.works_since === undefined ? 0 : Date.parse(next.updated_at) - Date.parse(run.works_since));
      if (WORKS.has(patch.state)) next.works_since = next.updated_at;
    }
  }
  runs.set(id, next);
  if (!ACTIVITY_STATES.has(next.state)) dropActivity(id);
  broadcast({ type: "run", run: next });
}

// Who evaluated a run last, for the steps that play later.
const evaluators = new Map<string, AutoDeliveryActor>();

function emit(runId: string, made: Event, agentId: string | null = null, origin: "runner" | "orchestrator" = "runner") {
  const by = evaluators.get(runId);
  const event: Event = made.type === "evaluation.recorded" && by !== undefined ? { ...made, by } : withPlanWords(made, planMock.approved(runId));
  const run = runs.get(runId);
  if (!run || (run.task !== undefined && event.type === "ticket.fetched")) return;
  const key = `${runId}/${origin}`;
  const seq = seqs.get(key) ?? 0;
  seqs.set(key, seq + 1);
  const stored: StoredEvent = {
    cursor: events.length + 1,
    envelope: {
      v: PROTOCOL_VERSION,
      origin,
      machine_id: run.machine_id,
      run_id: runId,
      session_id: SESSION_EVENTS.has(event.type) ? (currentSession.get(runId) ?? run.session_id) : run.kind === "ticket" ? null : run.session_id,
      agent_id: agentId,
      run_kind: run.kind,
      seq,
      ts: iso(),
      event,
    },
  };
  if (leaky.has(runId) && event.type === "diff.captured") stored.envelope.event = withCredential(event);
  events.push(stored);
  if (stored.envelope.event.type === "diff.captured" && findCredentials(stored.envelope.event.patch).length > 0) updateRun(runId, { credential_found: true });
  if (event.type === "policy.denied") updateRun(runId, { denied_count: (run.denied_count ?? 0) + 1 });
  if (agentId !== null) {
    const open = openAgents.get(runId) ?? new Set<string>();
    if (event.type === "agent.started") open.add(agentId);
    if (event.type === "agent.ended") open.delete(agentId);
    openAgents.set(runId, open);
  }
  broadcast({ type: "event", event: stored }, runId);
  if (origin === "runner" && ACTIVITY_STATES.has(runs.get(runId)?.state ?? "queued")) noteActivity(runId, stored.envelope.ts, event);
}

// Runs whose change has a token in an added line, for the warning. Built from parts: this file must not hold one.
const leaky = new Set<string>();
function withCredential(event: Extract<Event, { type: "diff.captured" }>): Extract<Event, { type: "diff.captured" }> {
  const path = "src/shop/mail/provider-settings.ts";
  const lines = ['export const FROM = "shop@example.com";', `export const TOKEN = "ghp_${"A1b2C3d4E5f6".repeat(3)}";`];
  const patch = [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1,2 @@", ...lines.map((line) => `+${line}`), ""].join("\n");
  return { ...event, files: [...event.files, { path, status: "added", added: lines.length, removed: 0, binary: false }], patch: `${event.patch.replace(/\n?$/, "\n")}${patch}` };
}

function setState(runId: string, state: RunState, reason?: string, by?: AutoDeliveryActor) {
  updateRun(runId, { state });
  emit(runId, { type: "run.state_changed", state, ...(reason ? { reason } : {}), ...(by === undefined ? {} : { by }) }, null, "orchestrator");
  const run = runs.get(runId);
  const machine = machines.find((m) => m.id === run?.machine_id);
  if (!machine || run?.kind === "terminal") return;
  const active = new Set(machine.active_runs);
  if (NO_SLOT.has(state)) active.delete(runId);
  else active.add(runId);
  const changed = active.size !== machine.active_runs.length;
  machine.active_runs = [...active];
  broadcastActiveRuns(machine);
  // A run that ends can also free its repo's limit for a run that waits for another machine.
  if (changed) setTimeout(schedule, 0);
}

// The scheduler of the contract: highest priority first, then oldest, to an online, enabled, not draining
// machine with the repo, every label and a free slot, while the repo is under its limit.
function schedule() {
  const queued = [...runs.values()].filter((r) => r.state === "queued").sort(byQueueOrder);
  for (const run of queued) {
    const placement = predictPlacement({ repo: run.repo, labels: run.labels, machineId: pins.get(run.id), kind: run.kind, ticketKey: run.ticket?.key !== undefined, typed: run.task !== undefined, agent: run.agent, workspace: run.workspace, pickedRepos: run.picked_repos, verify: run.mode === "verify", followUp: run.follow_up_of !== undefined, plan: run.plan, priority: run.priority ?? 0, project: projectIdOf(run, settings.projects) }, machines, { runs: runsAheadOf(run, runs.values()), repoLimits: settings.repo_limits, projects: settings.projects });
    if (placement.kind !== "start") {
      if (run.queued_reason !== placement.reason) updateRun(run.id, { queued_reason: placement.reason });
      continue;
    }
    place(run.id, placement.machine.id);
    // A workspace run jumps to its evaluation: the scripted pipeline knows one repo only.
    if (run.workspace !== undefined) fillWorkspaceRun(run);
    else if (run.plan === true) planMock.start(run.id);
    else play(run.id, run.kind === "ticket" ? ticket.script(run.id, scenarioOf(run)) : firstTurn(run.prompt ?? ""));
  }
}

// A ticket run with a cost limit under one dollar stops at its limit, so the raise can be tried.
const scenarioOf = (run: Run): Scenario =>
  run.mode === "verify" ? (run.verify_gates === true ? "verify_gates" : "verify") : (run.limits?.max_cost_usd ?? Infinity) < 1 ? "cost_limit" : run.follow_up_of !== undefined && runs.get(run.follow_up_of)?.pr_state === "open" ? "remote_branch_found" : "full";

function place(runId: string, machineId: string) {
  updateRun(runId, { machine_id: machineId, session_id: `sess-${runId}`, queued_reason: undefined });
  const m = machines.find((x) => x.id === machineId);
  if (m && !m.active_runs.includes(runId)) {
    m.active_runs = [...m.active_runs, runId];
    broadcastActiveRuns(m);
  }
}

const sha = () => randomBytes(20).toString("hex");

const usage = (input: number, output: number, cost: number): Usage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_tokens: input * 3,
  cache_creation_tokens: 0,
  cost_usd_estimate: cost,
});

// The runner sends the session running total in usage.updated, then the part of this turn in turn.ended.
function addTurnUsage(runId: string, turn: Usage): Usage {
  const before = sessionTotals.get(runId);
  const total: Usage = before
    ? {
        input_tokens: before.input_tokens + turn.input_tokens,
        output_tokens: before.output_tokens + turn.output_tokens,
        cache_read_tokens: before.cache_read_tokens + turn.cache_read_tokens,
        cache_creation_tokens: before.cache_creation_tokens + turn.cache_creation_tokens,
        cost_usd_estimate: (before.cost_usd_estimate ?? 0) + (turn.cost_usd_estimate ?? 0),
      }
    : turn;
  sessionTotals.set(runId, total);
  return total;
}

function endTurn(id: string, outcome: "success" | "interrupted", turn: Usage, numTurns: number, durationMs: number, reason: string) {
  const total = addTurnUsage(id, turn);
  emit(id, { type: "usage.updated", usage: total });
  emit(id, { type: "turn.ended", outcome, usage: turn, num_turns: numTurns, duration_ms: durationMs });
  updateRun(id, { usage: total });
  setState(id, "to_evaluate", reason);
  // The mock evaluates a run that waits for evaluation after a while, so the board does not fill up.
  if (autoDeliverMs > 0 && virtualNow === null) {
    setTimeout(() => {
      if (runs.get(id)?.state !== "to_evaluate") return;
      emit(id, { type: "session.ended", outcome: "stopped", reason: "approved by the mock" });
      setState(id, "delivered", "approved by the mock (MOCK_AUTO_DELIVER_MS)");
    }, autoDeliverMs);
  }
}

type Step = TicketStep;

const ticket = createTicketScripts(
  {
    emit: (runId, event, agentId = null, origin = "runner") => emit(runId, event, agentId, origin),
    setState,
    updateRun,
    setSession: (runId, sessionId) => {
      currentSession.set(runId, sessionId);
      updateRun(runId, { session_id: sessionId });
    },
    getRun: (runId) => runs.get(runId),
  },
  { deliverFail: process.env.MOCK_DELIVER_FAIL === "1" },
);

const planMock = createPlanMock({
  emit: (runId, event, agentId = null, origin = "runner") => emit(runId, event, agentId, origin),
  setState,
  updateRun,
  getRun: (runId) => runs.get(runId),
  play: (runId, steps, options) => play(runId, steps, options),
  build: (runId, instant) => play(runId, ticket.script(runId, "full"), { instant: instant === true }),
  actor: () => ({ login: "no-login" }),
});

const SCOUT_PROMPT = [
  "Find every pytest fixture used by the tests of this repository and say where each one is defined.",
  "",
  "Context: the repository is checked out at /home/brt/runs/run-001/billing. Work read-only. Do not run the tests.",
  "Look in /home/brt/runs/run-001/billing/tests and in any conftest.py above it. For each fixture give:",
  "- the name and the file:line where it is defined",
  "- the scope (function, module, session)",
  "- the tests that use it, as a count per file",
  "",
  "Also check whether a tests/fixtures/ folder exists and what it holds. If a fixture reads a data file, open the",
  "file and say if it is still valid JSON. Answer in a short table, then one paragraph with anything surprising.",
  "Keep the answer under 300 words.",
].join("\n");

function firstTurn(prompt: string): Step[] {
  const t = (id: string, n: string) => `${id}-${n}`;
  const a = (id: string, n: string) => `${id}-${n}`;
  return [
    [200, (id) => setState(id, "preparing", "the machine accepted the run")],
    [1800, (id) => {
      const repo = runs.get(id)?.repo ?? "repo";
      emit(id, { type: "workspace.prepared", path: `/home/brt/.local/share/brt/runs/${id}/${repo}`, repo, base_ref: "main", base_sha: sha(), fetched: repo !== "mobile-app", ...(repo === "web-shop" ? { sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: false } } : {}) });
    }],
    [2500, (id) => setState(id, "running", "session started")],
    [200, (id) => emit(id, { type: "session.started", model: "claude-opus-5-5", cwd: `/home/brt/runs/${id}/${runs.get(id)?.repo ?? "repo"}`, permission_mode: "dontAsk", claude_code_version: "2.4.0" })],
    [150, (id) => emit(id, { type: "message.user", text: prompt, source: "human" })],
    [900, (id) => emit(id, { type: "message.assistant", text: "I'll look at the layout of the test folder first, then split the work: one agent finds the fixtures, one maps the CLI, and one indexes the docs in the background." })],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "t1"), name: "Bash", input: { command: "ls -la tests && git log --oneline -3", description: "List tests" } })],
    [1000, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "t1"), is_error: false, output: "total 24\ndrwxr-xr-x  test_cli.py\ndrwxr-xr-x  test_totals.py\n-rw-r--r--  test_report.py\n-rw-r--r--  conftest.py\n\n4f2a1c9 fix(GH-12): handle a missing rates file\n9b0e77d feat(GH-11): json output\n1a2b3c4 chore: bump ruff", truncated: false })],
    [300, (id) => emit(id, { type: "usage.updated", usage: addTurnUsage(id, usage(12_400, 820, 0.11)) })],
    [500, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "ta"), name: "Agent", input: { description: "Find fixtures used by the tests", subagent_type: "repo-scout", prompt: SCOUT_PROMPT } })],
    [100, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "tb"), name: "Agent", input: { description: "Map the CLI entry points", subagent_type: "Explore", prompt: "List the CLI entry points and their flags." } })],
    [100, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "tbg"), name: "Agent", input: { description: "Index the docs folder", subagent_type: "general-purpose", run_in_background: true, prompt: "Make a one-line index of every page under docs/." } })],
    [200, (id) => emit(id, { type: "agent.started", agent_type: "repo-scout", parent_agent_id: null, tool_use_id: t(id, "ta"), description: "Find fixtures used by the tests", prompt: SCOUT_PROMPT.replaceAll("run-001", id) }, a(id, "a1"))],
    [150, (id) => emit(id, { type: "agent.started", agent_type: "Explore", parent_agent_id: null, tool_use_id: t(id, "tb"), description: "Map the CLI entry points", prompt: "List the CLI entry points and their flags." }, a(id, "a2"))],
    [150, (id) => emit(id, { type: "agent.started", agent_type: "general-purpose", parent_agent_id: null, tool_use_id: t(id, "tbg"), description: "Index the docs folder", prompt: "Make a one-line index of every page under docs/." }, a(id, "abg"))],
    [100, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "tbg"), is_error: false, output: `Async agent launched successfully. agentId: ${a(id, "abg")}`, truncated: false })],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "g1"), name: "Grep", input: { pattern: "@pytest.fixture", path: "tests" } }, a(id, "a1"))],
    [300, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "gl2"), name: "Glob", input: { pattern: "src/**/cli*.py" } }, a(id, "a2"))],
    [300, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "bg1"), name: "Glob", input: { pattern: "docs/**/*.md" } }, a(id, "abg"))],
    [600, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "g1"), is_error: false, output: "tests/conftest.py:8:@pytest.fixture\ntests/conftest.py:21:@pytest.fixture", truncated: false }, a(id, "a1"))],
    [300, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "gl2"), is_error: false, output: "src/billing/cli.py\nsrc/billing/cli_report.py", truncated: false }, a(id, "a2"))],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "r1"), name: "Read", input: { file_path: "tests/fixtures/rates_sample.json" } }, a(id, "a1"))],
    [300, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "r2"), name: "Read", input: { file_path: "src/billing/cli.py" } }, a(id, "a2"))],
    [700, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "r1"), is_error: true, output: "File does not exist: tests/fixtures/rates_sample.json", truncated: false }, a(id, "a1"))],
    [200, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "r2"), is_error: false, output: Array.from({ length: 40 }, (_, i) => `${String(i + 1).padStart(4)}  ${i === 3 ? "import argparse" : `# line ${i + 1}`}`).join("\n"), truncated: false }, a(id, "a2"))],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "tc"), name: "Agent", input: { description: "Check the argparse flags", subagent_type: "general-purpose", prompt: "Read src/billing/cli.py and list every add_argument call with its default." } }, a(id, "a2"))],
    [200, (id) => emit(id, { type: "agent.started", agent_type: "general-purpose", parent_agent_id: a(id, "a2"), tool_use_id: t(id, "tc"), description: "Check the argparse flags", prompt: "Read src/billing/cli.py and list every add_argument call with its default." }, a(id, "a3"))],
    [500, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "w1"), name: "WebFetch", input: { url: "https://docs.pytest.org/en/stable/how-to/fixtures.html", prompt: "fixture scopes" } }, a(id, "a1"))],
    [150, (id) => emit(id, { type: "policy.denied", tool_use_id: t(id, "w1"), name: "WebFetch", reason: "Web access is denied in read-only sessions." }, a(id, "a1"))],
    [100, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "w1"), is_error: true, output: "Denied by policy: Web access is denied in read-only sessions.", truncated: false }, a(id, "a1"))],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "b3"), name: "Bash", input: { command: "grep -n add_argument src/billing/cli.py" } }, a(id, "a3"))],
    [900, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "b3"), is_error: false, output: "18:    p.add_argument('--once', action='store_true')\n19:    p.add_argument('--json', action='store_true')\n20:    p.add_argument('--interval', type=float, default=1.0)", truncated: false }, a(id, "a3"))],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "b4"), name: "Bash", input: { command: "rm -rf build && python -m billing --help" } }, a(id, "a3"))],
    [150, (id) => emit(id, { type: "policy.denied", tool_use_id: t(id, "b4"), name: "Bash", reason: "The command has a second command (&&) and rm is not on the read-only list." }, a(id, "a3"))],
    [100, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "b4"), is_error: true, output: "Denied by policy.", truncated: false }, a(id, "a3"))],
    [300, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "bg1"), is_error: false, output: "docs/index.md\ndocs/install.md\ndocs/metrics.md", truncated: false }, a(id, "abg"))],
    [500, (id) => emit(id, { type: "message.assistant", text: "Two fixtures live in `tests/conftest.py`: `totals_run` (function scope) and `fake_rates` (session scope). There is no `fixtures/` folder." }, a(id, "a1"))],
    [300, (id) => emit(id, { type: "agent.ended", outcome: "completed", last_message: "Two fixtures in conftest.py", tool_uses: 3, duration_ms: 5_600, context_tokens: 14_000 }, a(id, "a1"))],
    [150, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "ta"), is_error: false, output: "Two fixtures in conftest.py", truncated: false })],
    [600, (id) => emit(id, { type: "message.assistant", text: "The CLI has three flags: `--once`, `--json` and `--interval` (default 1.0)." }, a(id, "a3"))],
    [300, (id) => emit(id, { type: "agent.ended", outcome: "completed", last_message: "Three flags", tool_uses: 2, duration_ms: 3_100, context_tokens: 14_000 }, a(id, "a3"))],
    [150, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "tc"), is_error: false, output: "Three flags: --once, --json, --interval", truncated: false }, a(id, "a2"))],
    [400, (id) => emit(id, { type: "message.assistant", text: "Entry point: `billing = billing.cli:main` with three flags." }, a(id, "a2"))],
    [300, (id) => emit(id, { type: "agent.ended", outcome: "completed", last_message: "One entry point, three flags", tool_uses: 3, duration_ms: 7_900, context_tokens: 14_000 }, a(id, "a2"))],
    [150, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "tb"), is_error: false, output: "One entry point, three flags", truncated: false })],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "e1"), name: "Edit", input: { file_path: "tests/conftest.py", old_string: "@pytest.fixture\ndef fake_rates():\n    return FakeRates()\n", new_string: "@pytest.fixture(scope=\"session\")\ndef fake_rates():\n    \"\"\"A fake rate service that answers from a fixture file.\"\"\"\n    return FakeRates(path=FIXTURES / \"rates.txt\")\n" } })],
    [600, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "e1"), is_error: false, output: "The file tests/conftest.py has been updated.", truncated: false })],
    [300, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "w2"), name: "Write", input: { file_path: "tests/test_missing_rates.py", content: "import pytest\n\nfrom billing.totals import collect\n\n\ndef test_missing_rates_file(monkeypatch):\n    monkeypatch.setenv(\"PATH\", \"/nonexistent\")\n    result = collect()\n    assert result.lines == []\n    assert \"rates file not found\" in result.warnings\n" } })],
    [500, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "w2"), is_error: false, output: "File created successfully at: tests/test_missing_rates.py", truncated: false })],
    [200, (id) => emit(id, { type: "policy.denied", name: "Bash", reason: "Skill shell command `git push --dry-run` is not on the read-only list." })],
    [400, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "t4"), name: "Bash", input: { command: "python -m pytest --collect-only -q" } })],
    [1500, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "t4"), is_error: false, output: Array.from({ length: 60 }, (_, i) => `tests/test_totals.py::test_case_${i}`).join("\n") + "\n\n61 tests collected in 0.41s", truncated: true })],
    [800, (id) => emit(id, { type: "message.assistant", text: "There are **3 test files** with 61 tests in total:\n\n```text\ntests/test_cli.py     12\ntests/test_totals.py   38\ntests/test_report.py  11\n```\n\nThe shared fixtures are in `tests/conftest.py`. I made the `fake_rates` fixture session-scoped and added `tests/test_missing_rates.py`. The docs index is still being built in the background." })],
    [200, (id) => endTurn(id, "success", usage(48_200, 2_950, 0.42), 9, 19_400, "turn ended")],
    // The background subagent outlives the turn: its last events arrive while the run is to_evaluate.
    [1500, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "bg2"), name: "Read", input: { file_path: "docs/metrics.md" } }, a(id, "abg"))],
    [900, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "bg2"), is_error: false, output: "# Metrics\n\nbilling reads invoices, taxes and currency rates.", truncated: false }, a(id, "abg"))],
    [1200, (id) => emit(id, { type: "message.assistant", text: "Indexed 3 pages: index, install, metrics." }, a(id, "abg"))],
    [400, (id) => emit(id, { type: "agent.ended", outcome: "completed", last_message: "Indexed 3 docs pages", tool_uses: 2, duration_ms: 17_200, context_tokens: 14_000 }, a(id, "abg"))],
  ];
}

function followUp(text: string, n: number): Step[] {
  return [
    [0, (id) => emit(id, { type: "message.user", text, source: "human" })],
    [100, (id) => setState(id, "running", "follow-up message")],
    [900, (id) => emit(id, { type: "tool.started", tool_use_id: `${id}-f${n}`, name: "Edit", input: { file_path: "tests/test_totals.py", old_string: "def test_totals():\n    assert collect()\n", new_string: "def test_totals():\n    assert collect()\n\n\ndef test_missing_rates_file(monkeypatch):\n    monkeypatch.setenv(\"PATH\", \"\")\n    assert collect().lines == []\n" } })],
    [500, (id) => emit(id, { type: "tool.finished", tool_use_id: `${id}-f${n}`, is_error: false, output: "The file tests/test_totals.py has been updated.", truncated: false })],
    [600, (id) => emit(id, { type: "message.assistant", text: "I added the test to `tests/test_totals.py`." })],
    [200, (id) => endTurn(id, "success", usage(9_000, 700, 0.09), 3, 2_900, "turn ended")],
  ];
}

function play(runId: string, steps: Step[], options: { instant?: boolean; append?: boolean } = {}) {
  if (!options.append) cancel(runId);
  const handles = timers.get(runId) ?? [];
  const nowMs = Date.now();
  let at = options.append ? Math.max(0, (scheduleEnds.get(runId) ?? nowMs) - nowMs) : 0;
  const base = Date.parse(runs.get(runId)?.created_at ?? iso());
  for (const [delay, step] of steps) {
    at += delay;
    if (options.instant) {
      virtualNow = base + at;
      step(runId);
      virtualNow = null;
    } else {
      handles.push(setTimeout(step, at, runId));
    }
  }
  timers.set(runId, handles);
  scheduleEnds.set(runId, nowMs + at);
}

function cancel(runId: string) {
  for (const t of timers.get(runId) ?? []) clearTimeout(t);
  timers.delete(runId);
  scheduleEnds.delete(runId);
}

// A finished run with about 300 agent nodes: rounds of parallel subagents, nested up to depth 3.
function bigRun() {
  const created = Date.now() - 3 * 3_600_000;
  const run = createRun({ kind: "prompt", repo: "design-system", prompt: "Audit every package for unused exports and dead code", model: "claude-opus-5-5", labels: [], limits: {} }, created);
  const id = run.id;
  if (atlas) place(id, atlas.id);
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)] as T;
  const between = (lo: number, hi: number) => Math.round(lo + rnd() * (hi - lo));
  const items: { t: number; agent: string | null; event: Event }[] = [];
  const push = (t: number, agent: string | null, event: Event) => items.push({ t, agent, event });
  const files = ["src/index.ts", "src/server.ts", "src/hub.ts", "src/store.ts", "src/policy.ts", "src/driver.ts", "src/spool.ts", "src/api.ts"];
  const types = ["Explore", "repo-scout", "general-purpose", "reviewer"];
  let tools = 0;
  let agents = 0;

  const toolCall = (agent: string | null, t: number): number => {
    const tid = `${id}-x${tools++}`;
    const kind = pick(["Read", "Read", "Grep", "Glob", "Bash", "Bash", "WebFetch", "Edit"] as const);
    const input =
      kind === "Read" ? { file_path: `packages/${pick(["server", "runner", "web"])}/${pick(files)}` }
      : kind === "Grep" ? { pattern: pick(["export function", "TODO", "deprecated", "import type"]), path: "packages" }
      : kind === "Glob" ? { pattern: "packages/**/*.test.ts" }
      : kind === "Bash" ? { command: pick(["git log --oneline -20", "rg -l 'export const' packages", "wc -l packages/*/src/*.ts"]) }
      : kind === "WebFetch" ? { url: "https://example.org/style-guide" }
      : { file_path: `packages/server/${pick(files)}`, old_string: "export function unused() {}\n", new_string: "" };
    push(t, agent, { type: "tool.started", tool_use_id: tid, name: kind, input });
    const end = t + between(150, 3500);
    if (kind === "WebFetch" || kind === "Edit") {
      push(t + 40, agent, { type: "policy.denied", tool_use_id: tid, name: kind, reason: "Denied in read-only sessions." });
      push(t + 80, agent, { type: "tool.finished", tool_use_id: tid, is_error: true, output: "Denied by policy.", truncated: false });
      return t + 200;
    }
    const failed = rnd() < 0.06;
    push(end, agent, { type: "tool.finished", tool_use_id: tid, is_error: failed, output: failed ? "No such file or directory" : `ok ${tid}`, truncated: false });
    return end + between(50, 600);
  };

  const subagent = (parent: string | null, depth: number, t: number, toolUseId: string): number => {
    const aid = `${id}-ag${agents++}`;
    const description = `${pick(["Check", "Scan", "Review", "Map"])} ${pick(files)} for ${pick(["unused exports", "dead branches", "duplicate helpers", "stale comments"])}`;
    push(t, aid, { type: "agent.started", agent_type: pick(types), parent_agent_id: parent, tool_use_id: toolUseId, description, prompt: `${description}.\nWork read-only and answer in a short list.` });
    let now = t + between(100, 800);
    const steps = between(3, 9);
    let used = 0;
    for (let i = 0; i < steps; i++) {
      const spawn = depth === 1 ? i === 1 && rnd() < 0.85 : depth === 2 ? i === 1 && rnd() < 0.25 : false;
      if (spawn) {
        const count = depth === 1 ? between(2, 6) : 1;
        const calls = Array.from({ length: count }, () => `${id}-x${tools++}`);
        for (const call of calls) push(now, aid, { type: "tool.started", tool_use_id: call, name: "Agent", input: { description: "nested check" } });
        const ends = calls.map((call, k) => subagent(aid, depth + 1, now + 100 + k * 150, call));
        now = Math.max(...ends);
        for (const call of calls) push(now, aid, { type: "tool.finished", tool_use_id: call, is_error: false, output: "done", truncated: false });
        used += count;
      } else {
        now = toolCall(aid, now);
        used += 1;
      }
    }
    push(now, aid, { type: "message.assistant", text: `Finished: ${description.toLowerCase()}.` });
    now += 200;
    const outcome = rnd() < 0.05 ? "failed" : "completed";
    push(now, aid, { type: "agent.ended", outcome, last_message: outcome === "completed" ? "Nothing unused found" : "Gave up", tool_uses: used, duration_ms: now - t, context_tokens: 14_000 });
    return now + 100;
  };

  let t = created + 1000;
  push(t, null, { type: "session.started", model: "claude-opus-5-5", cwd: `/home/brt/runs/${id}/design-system`, permission_mode: "dontAsk", claude_code_version: "2.4.0" });
  push((t += 100), null, { type: "message.user", text: run.prompt ?? "", source: "human" });
  let turnStart = t;
  for (let round = 0; round < 15; round++) {
    t = toolCall(null, t + 300);
    const calls = Array.from({ length: 4 }, () => `${id}-x${tools++}`);
    for (const call of calls) push(t, null, { type: "tool.started", tool_use_id: call, name: "Agent", input: { description: "audit part" } });
    const ends = calls.map((call, k) => subagent(null, 1, t + 200 + k * 300, call));
    calls.forEach((call, k) => push(ends[k] ?? t, null, { type: "tool.finished", tool_use_id: call, is_error: false, output: "done", truncated: false }));
    t = Math.max(...ends) + 300;
    push(t, null, { type: "message.assistant", text: `Round ${round + 1} of the audit is done.` });
    if (round % 5 === 4) {
      const turn = usage(between(200_000, 400_000), between(10_000, 30_000), 1 + rnd() * 3);
      const total = addTurnUsage(id, turn);
      push((t += 50), null, { type: "usage.updated", usage: total });
      push((t += 50), null, { type: "turn.ended", outcome: "success", usage: turn, num_turns: 40, duration_ms: t - turnStart });
      if (round < 14) {
        push((t += 20_000), null, { type: "message.user", text: "Continue with the next packages.", source: "human" });
        turnStart = t;
      }
    }
  }

  items.sort((x, y) => x.t - y.t);
  virtualNow = created + 500;
  setState(id, "running", "session started");
  for (const item of items) {
    virtualNow = item.t;
    emit(id, item.event, item.agent);
  }
  virtualNow = t + 100;
  updateRun(id, { usage: sessionTotals.get(id) });
  setState(id, "to_evaluate", "turn ended");
  virtualNow = null;
  console.log(`MOCK_BIG: ${id} with ${agents + 1} agent nodes and ${items.length} events`);
}

function machineOnline(run: Run): boolean {
  return machines.find((m) => m.id === run.machine_id)?.online === true;
}

function machineHostname(run: Run): string | undefined {
  return machines.find((m) => m.id === run.machine_id)?.hostname;
}

function createRun(input: z.input<typeof CreateRunRequest>, createdAt = Date.now(), startedBy?: AutoDeliveryActor): Run {
  const req = CreateRunRequest.parse(input);
  const id = `run-${String(nextRun++).padStart(3, "0")}`;
  const preset = req.kind === "ticket" && req.preset !== undefined ? findPreset(req.preset, settings.presets) : undefined;
  const limits = req.limits.max_cost_usd === undefined && req.no_cost_limit !== true && preset?.max_cost_usd !== undefined ? { ...req.limits, max_cost_usd: preset.max_cost_usd } : req.limits;
  const agent = agentForRun(req.agent, settings.default_agent, { kind: req.kind, typed: req.kind === "ticket" && req.task !== undefined, mode: req.mode });
  const model = req.model ?? (agent === DEFAULT_AGENT ? preset?.model : undefined);
  const planFirst = req.kind === "ticket" && (req.plan ?? (preset?.plan === true && req.mode !== "verify"));
  // As the server: the run's copy of a preset never holds the plan step.
  const copy = preset && { ...preset, plan: undefined };
  const base: Record<string, unknown> = {
    id,
    kind: req.kind,
    repo: req.repo ?? (req.kind === "ticket" ? req.workspace : undefined),
    ...(req.kind === "ticket" && req.workspace !== undefined ? { workspace: req.workspace } : {}),
    ...(req.kind === "ticket" && req.picked_repos !== undefined ? { picked_repos: req.picked_repos } : {}),
    ...(req.project !== undefined ? { project: req.project } : {}),
    ...(req.kind === "prompt" ? { prompt: req.prompt } : {
          ...(req.task !== undefined ? { task: req.task, ticket_title: req.task.title } : { ticket: req.ticket_key !== undefined ? { key: req.ticket_key } : { number: req.ticket_number } }),
          ...(req.change_type ? { change_type: req.change_type } : {}),
          ...(req.instructions ? { instructions: req.instructions } : {}),
          ...(req.allow_unfetched_base ? { allow_unfetched_base: true } : {}),
          ...(req.verify_gates ? { verify_gates: true } : {}),
          ...(planFirst ? { plan: true } : {}),
          ...(req.follow_up_of ? { follow_up_of: req.follow_up_of, follow_up_branch: runs.get(req.follow_up_of)?.branch } : {}),
          fix_rounds: 0,
        }),
    ...(preset === undefined ? {} : { preset: copy }),
    ...(startedBy === undefined ? {} : { started_by: startedBy }),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
    machine_id: null,
    session_id: null,
    state: "queued",
    labels: req.labels,
    priority: req.priority,
    ...(req.machine_id ? { pinned_machine_id: req.machine_id } : {}),
    created_at: iso(createdAt),
    updated_at: iso(createdAt),
  };
  if (model) base.model = model;
  if (agent !== DEFAULT_AGENT) base.agent = agent;
  if (req.mode === "verify" || preset?.id === VERIFY_PRESET.id) base.mode = "verify";
  if (req.machine_id) pins.set(id, req.machine_id);
  const run = Run.parse(base);
  runs.set(id, run);
  broadcast({ type: "run", run });
  return run;
}

function broadcastMachine(m: Machine) {
  broadcast({ type: "machine", machine: m });
  schedule();
}

// Like the server: the same refusals, then the runner's new preflight about 2.5 s later, with the same checks and a new
// time, so the page shows "nothing changed". A machine that goes offline meanwhile ends the run with the server's text.
function runPreflight(m: Machine, res: ServerResponse) {
  const refusal = preflightRunRefusal(m, Date.now());
  if (refusal !== null) {
    if (refusal.retry_after_s !== undefined) res.setHeader("retry-after", String(refusal.retry_after_s));
    return send(res, refusal.status, { error: refusal.message });
  }
  const started = new Date().toISOString();
  m.preflight_run = { started_at: started };
  broadcastMachine(m);
  setTimeout(() => {
    if (!machines.includes(m) || m.preflight_run?.started_at !== started) return;
    if (!m.online) {
      m.preflight_run = { started_at: started, finished_at: new Date().toISOString(), error: preflightRunError(`Machine ${shortMachineName(m)} went offline before the preflight ended.`) };
    } else {
      const before = m.preflight;
      m.preflight = { ...(before ?? preflightOk(m.repos)), finished_at: new Date().toISOString(), duration_ms: 2400 } as NonNullable<Machine["preflight"]>;
      m.preflight_run = { started_at: started, finished_at: new Date().toISOString(), changed: before === undefined };
    }
    broadcastMachine(m);
  }, 2500).unref();
  return send(res, 202, withWait(m));
}

// A runner that installs the new token connects a little later.
function connectLater(m: Machine, ms: number, repos: string[]) {
  setTimeout(() => {
    if (!machines.includes(m) || !m.enabled) return;
    m.online = true;
    m.last_seen = iso();
    if (!m.hostname) {
      m.hostname = m.id;
      m.capacity = 2;
    }
    if (m.repos.length === 0) m.repos = repos;
    if (!m.runner_version) {
      m.runner_version = "0.2.0";
      m.capabilities = ["ticket", "read_only_prompt"];
    }
    m.claude_code_version ??= "2.4.0";
    broadcastMachine(m);
  }, ms);
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function send(res: ServerResponse, status: number, json: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(json));
}

const hashId = (id: string) => createHash("sha256").update(id).digest("hex");

function cookieOf(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE) return rest.join("=");
  }
  return null;
}

const loggedIn = (req: IncomingMessage) => {
  const id = cookieOf(req);
  return id !== null && logins.has(hashId(id));
};

function noContent(res: ServerResponse, headers: Record<string, string> = {}) {
  res.writeHead(204, headers);
  res.end();
}

async function loginRoute(req: IncomingMessage, res: ServerResponse) {
  const now = Date.now();
  if (now < lockedUntil) {
    res.setHeader("retry-after", String(Math.ceil((lockedUntil - now) / 1000)));
    return send(res, 429, { error: "Too many wrong tokens. Wait and try again." });
  }
  const parsed = LoginRequest.safeParse(await body(req));
  if (!parsed.success || (parsed.data.token !== MOCK_TOKEN && parsed.data.token !== "mock-user")) {
    wrongTries.push(now);
    while (wrongTries.length > 0 && (wrongTries[0] ?? 0) < now - 10 * 60_000) wrongTries.shift();
    if (wrongTries.length >= 5) {
      lockedUntil = now + 30_000;
      wrongTries.length = 0;
    }
    console.log(`MOCK_AUTH: wrong token (${wrongTries.length} of 5 before the lock)`);
    return send(res, 401, { error: "The token is not valid." });
  }
  const id = randomBytes(24).toString("base64url");
  logins.set(hashId(id), parsed.data.token === "mock-user" ? { id: "ana", name: "Ana Rossi" } : undefined);
  noContent(res, { "set-cookie": `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 24 * 3600}` });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  try {
    if (req.method === "GET" && path === "/api/session") return send(res, 200, { required: auth, authenticated: auth && loggedIn(req), user: logins.get(hashId(cookieOf(req) ?? "")) });
    if (req.method === "GET" && path === "/api/health") return send(res, 200, { ok: true });
    if (auth && req.method === "POST" && path === "/api/login") return await loginRoute(req, res);
    if (auth && req.method === "POST" && path === "/api/logout") {
      const id = cookieOf(req);
      if (id) logins.delete(hashId(id));
      return noContent(res, { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
    }
    if (auth && path.startsWith("/api/") && !loggedIn(req)) return send(res, 401, { error: "Log in first." });
    if (req.method === "GET" && path === "/api/machines") return send(res, 200, machines.map(withWait));
    if (req.method === "POST" && path === "/api/machines") {
      const parsed = EnrolMachineRequest.safeParse(await body(req));
      if (!parsed.success) return send(res, 400, { error: "The machine id or a label is not valid." });
      if (machines.some((m) => m.id === parsed.data.id)) return send(res, 409, { error: `A machine with the id "${parsed.data.id}" is already enrolled.` });
      const m = machine({ id: parsed.data.id, hostname: "", labels: parsed.data.labels, capacity: 1, online: false, last_seen: null, runner_version: "", claude_code_version: undefined });
      delete m.claude_code_version;
      machines.push(m);
      const token = randomBytes(24).toString("base64url");
      tokens.set(m.id, token);
      broadcast({ type: "machine", machine: m });
      connectLater(m, 8000, ["billing", "design-system"]);
      return send(res, 201, { machine: m, token });
    }
    const machineMatch = /^\/api\/machines\/([^/]+)(\/token|\/preflight)?$/.exec(path);
    if (machineMatch?.[1]) {
      const m = machines.find((x) => x.id === decodeURIComponent(machineMatch[1] ?? ""));
      if (!m) return send(res, 404, { error: "Machine not found." });
      if (req.method === "PATCH" && !machineMatch[2]) {
        const parsed = UpdateMachineRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: "Invalid request." });
        const { enabled, draining, labels, slot_limit } = parsed.data;
        if (labels) m.labels = labels;
        if (slot_limit === null) delete m.slot_limit;
        else if (slot_limit !== undefined) m.slot_limit = slot_limit;
        if (draining !== undefined) m.draining = draining;
        if (enabled === false && m.enabled) {
          m.enabled = false;
          if (m.online) m.last_seen = iso();
          m.online = false;
        } else if (enabled === true && !m.enabled) {
          m.enabled = true;
          connectLater(m, 3000, m.repos);
        }
        broadcastMachine(m);
        return send(res, 200, m);
      }
      if (machineMatch[2] === "/preflight") {
        if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
        return runPreflight(m, res);
      }
      if (req.method === "POST" && machineMatch[2]) {
        const token = randomBytes(24).toString("base64url");
        tokens.set(m.id, token);
        if (m.online) m.last_seen = iso();
        m.online = false;
        broadcastMachine(m);
        connectLater(m, 12_000, m.repos);
        return send(res, 200, { machine: m, token });
      }
      if (req.method === "DELETE" && !machineMatch[2]) {
        if (m.online) return send(res, 409, { error: `${m.hostname} is online. Disable it or stop its runner first.` });
        const open = [...runs.values()].filter((r) => (r.machine_id === m.id || (r.state === "queued" && r.pinned_machine_id === m.id)) && !FINAL.has(r.state));
        if (open.length > 0) return send(res, 409, { error: `${m.hostname} has ${open.length} run${open.length === 1 ? "" : "s"} that are not final: ${open.map((r) => r.id).join(", ")}.` });
        machines.splice(machines.indexOf(m), 1);
        tokens.delete(m.id);
        broadcast({ type: "machine_removed", id: m.id });
        res.writeHead(204);
        res.end();
        return;
      }
    }
    if (path === "/api/auto-delivery" || path.startsWith("/api/auto-delivery/")) return await autoDeliveryRoute(req, res, url, autoContext, () => body(req), send);
    if (path.startsWith("/api/projects/")) return await projectRoute(req, res, url, autoContext, () => body(req), send, () => maskSettings(settings));
    if (path === "/api/advice" || path.startsWith("/api/advice/")) {
      const [status, answer] = await adviceRoute(req.method ?? "GET", url, () => body(req), process.env.MOCK_ADVICE === "1" ? runs.values() : [], process.env.MOCK_ADVICE === "1" && !seeded ? [{ machine_id: "a-raven", runs: 2, last_at: iso(Date.now() - HOUR) }] : []);
      if (answer !== undefined) return send(res, status, answer);
      res.writeHead(status);
      res.end();
      return;
    }
    if (path.startsWith("/api/memory/")) return await memoryRoute(req, res, url, settings.memory, () => body(req));
    if (path === "/api/mcp-tokens" || path.startsWith("/api/mcp-tokens/")) {
      return await mcpTokensRoute(req, res, path, { auth, user: logins.get(hashId(cookieOf(req) ?? "")) !== undefined }, () => body(req), send);
    }
    if (path === "/api/schedules" || path.startsWith("/api/schedules/")) return await schedulesRoute(req, res, path, () => body(req), send);
    if (path === "/api/settings") {
      if (req.method === "GET") return send(res, 200, maskSettings(settings));
      if (req.method === "PUT") {
        const parsed = SettingsUpdate.safeParse(await body(req));
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          return send(res, 400, { error: issue ? `${issue.path.join(".") || "settings"}: ${issue.message}` : "Invalid settings." });
        }
        if (isStaleSettingsUpdate(settings, parsed.data)) return send(res, 409, { error: "another save changed the settings first; reload them and make your change again" });
        const tooLong = settingsUpdateError(settings, parsed.data, usedProjectIds);
        if (tooLong !== null) return send(res, 400, { error: tooLong });
        const guard = parsed.data.projects === undefined ? null : guardText(autoContext, parsed.data.projects);
        if (guard !== null) return send(res, 409, { error: guard, code: "project_guard" });
        const before = settings.memory;
        const saved = applySettingsUpdate(settings, parsed.data);
        logDefaults(settings, saved);
        logPresets(settings.presets ?? [], saved.presets ?? []);
        settings = applySettingsUpdate(settings, parsed.data);
        if (settings.auto_delivery !== undefined) settings = { ...settings, auto_delivery: followProjects(settings.auto_delivery, settings.projects ?? []) };
        for (const p of settings.projects ?? []) usedProjectIds.add(p.id);
        logMemorySwitches(before, settings.memory);
        broadcast({ type: "settings", settings: maskSettings(settings), auto_delivery_mode: mockMode });
        schedule();
        return send(res, 200, maskSettings(settings));
      }
    }
    if (req.method === "GET" && path === "/api/presets/log") {
      const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const entries = presetLog.filter((e) => e.seq < before).slice(0, limit);
      return send(res, 200, { entries, next_before: entries.length === limit ? entries.at(-1)?.seq : null });
    }
    if (req.method === "GET" && path === "/api/events") {
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 500);
      if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 2000) {
        return send(res, 400, { error: "after must be a cursor of 0 or more and limit a whole number from 1 to 2000." });
      }
      const timeOf = (name: string): number | null | "bad" => {
        const raw = url.searchParams.get(name);
        if (raw === null) return null;
        return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(raw) && Number.isFinite(Date.parse(raw)) ? Date.parse(raw) : "bad";
      };
      const sinceMs = timeOf("since");
      const untilMs = timeOf("until");
      for (const [name, value] of [["since", sinceMs], ["until", untilMs]] as const) {
        if (value === "bad") return send(res, 400, { error: `${name} must be an ISO time such as 2026-01-31T12:00:00Z` });
      }
      const carry = url.searchParams.get("carry");
      if (carry !== null && carry !== "state") return send(res, 400, { error: "carry must be state" });
      if (carry !== null && sinceMs === null) return send(res, 400, { error: "carry needs since" });
      if (typeof sinceMs === "number" && typeof untilMs === "number" && sinceMs > untilMs) return send(res, 400, { error: "since must not be later than until" });
      const lo = typeof sinceMs === "number" ? sinceMs : null;
      const hi = typeof untilMs === "number" ? untilMs : null;
      const at = (e: (typeof events)[number]): number => Date.parse(e.envelope.ts);
      const inside = (e: (typeof events)[number]): boolean => (lo === null || at(e) >= lo) && (hi === null || at(e) <= hi);
      const carried = new Set(["run.state_changed", "stage.started", "stage.ended", "gate.started", "gates.verdict", "ticket.fetched", "workspace.prepared", "message.user"]);
      const wanted = new Set<string>();
      if (carry !== null && lo !== null) {
        const last = new Map<string, string>();
        for (const e of events) {
          if (inside(e)) wanted.add(e.envelope.run_id);
          const ev = e.envelope.event;
          if (at(e) < lo && ev.type === "run.state_changed") last.set(e.envelope.run_id, ev.state);
        }
        for (const [runId, state] of last) if (!["failed", "discarded", "delivered", "ended"].includes(state)) wanted.add(runId);
      }
      const inWindow = (e: (typeof events)[number]): boolean =>
        inside(e) || (lo !== null && at(e) < lo && carried.has(e.envelope.event.type) && wanted.has(e.envelope.run_id));
      return send(res, 200, events.filter((e) => e.cursor > after && inWindow(e)).slice(0, limit));
    }
    if (req.method === "GET" && path === "/api/runs") {
      return send(res, 200, [...runs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)));
    }
    // The title under the issue field. 404 is a ticket that does not exist, 503 one that no machine can read;
    // any other ticket gets a made-up title after a short wait.
    if (req.method === "POST" && path === "/api/tickets/lookup") {
      const parsed = TicketLookupRequest.safeParse(await body(req));
      if (!parsed.success) return send(res, 400, { error: "Invalid request." });
      const { ticket_number: number, ticket_key: key } = parsed.data;
      const label = key ?? `#${number}`;
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (number === 404) return send(res, 200, { status: "not_found", machine_id: "atlas", message: `${label} was not found` });
      if (number === 503) return send(res, 200, { status: "unavailable", message: `No online machine with the repo ${parsed.data.repo ?? parsed.data.workspace} can look up ${label} now. The run can still start; its title shows once a machine prepares it.` });
      // Issue 7 has a list; a key comes from a runner that reports neither field.
      const facts = key !== undefined ? {} : number === 7 ? { body_chars: 1240, body_list: true } : { body_chars: 55, body_list: false };
      return send(res, 200, { status: "found", machine_id: "atlas", ...facts, title: key !== undefined ? "Fix the login redirect" : "Show the customer name on the web page", url: `https://github.com/acme/billing/issues/${number ?? 1}` });
    }
    if (req.method === "POST" && path === "/api/runs") {
      const parsed = CreateRunRequest.safeParse(await body(req));
      if (!parsed.success) return send(res, 400, { error: "Invalid request." });
      const pinned = parsed.data.machine_id ? machines.find((m) => m.id === parsed.data.machine_id) : undefined;
      if (parsed.data.machine_id && !pinned) return send(res, 409, { error: `There is no machine "${parsed.data.machine_id}".` });
      if (pinned && !pinned.enabled) return send(res, 409, { error: `${pinned.hostname || pinned.id} is disabled.` });
      if (parsed.data.kind === "ticket" && parsed.data.workspace !== undefined && parsed.data.picked_repos !== undefined) {
        const space = parsed.data.workspace;
        const known = new Set(machines.filter((m) => m.workspace === space).flatMap((m) => m.workspace_repos ?? m.repos));
        const unknown = parsed.data.picked_repos.filter((r) => !known.has(r));
        if (known.size > 0 && unknown.length > 0) return send(res, 400, { error: `no machine of the workspace ${space} has the repo${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}` });
      }
      if (parsed.data.kind === "ticket" && parsed.data.follow_up_of !== undefined) {
        const delivered = runs.get(parsed.data.follow_up_of);
        if (delivered === undefined) return send(res, 400, { error: "follow_up_of: there is no such run" });
        const refusal = followUpRequestRefusal(delivered, parsed.data);
        if (refusal !== null) return send(res, 409, { error: refusal });
      }
      const target = parsed.data.kind === "ticket" ? parsed.data.workspace : undefined;
      const stored = projectToStore(
        { repo: parsed.data.repo ?? target ?? "", workspace: target, picked_repos: parsed.data.kind === "ticket" ? parsed.data.picked_repos : undefined, project: parsed.data.project },
        settings.projects,
        usedProjectIds,
      );
      if ("error" in stored) return send(res, 400, { error: stored.error });
      if (parsed.data.preset !== undefined && findPreset(parsed.data.preset, settings.presets) === undefined) return send(res, 400, { error: `preset: no preset has the id ${parsed.data.preset}.` });
      const noAgent = parsed.data.agent === undefined ? null : agentRefusal(parsed.data.agent, { kind: parsed.data.kind, typed: parsed.data.kind === "ticket" && parsed.data.task !== undefined, mode: parsed.data.mode });
      if (noAgent !== null) return send(res, 400, { error: `agent: ${noAgent}.` });
      const run = createRun({ ...parsed.data, project: stored.project }, Date.now(), autoContext.actor(req));
      schedule();
      return send(res, 201, runs.get(run.id) ?? run);
    }
    const match = /^\/api\/runs\/([^/]+)(?:\/(events|messages|interrupt|stop|evidence|stats|evaluate|answers|plan|push-branch|remember|memory-matches|memory-marks|cost-limit|retry-comment|looked-at|revert|claim|file|change))?$/.exec(path);
    const run = match?.[1] ? runs.get(decodeURIComponent(match[1])) : undefined;
    if (match && !run) return send(res, 404, { error: "Run not found." });
    if (match && run) {
      const action = match[2];
      if (req.method === "GET" && !action) return send(res, 200, run);
      if (req.method === "POST" && action === "cost-limit") {
        const parsed = CostLimitRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: z.prettifyError(parsed.error) });
        const max = parsed.data.max_cost_usd;
        const from = run.limits?.max_cost_usd;
        const stopped = stoppedByCostLimit(run);
        const refusal =
          costLimitRefusal(run) ??
          (stopped ? runnerRefusal(run, "message", machineOnline(run), machineHostname(run)) : null) ??
          costLimitValueError(runCost(run), max, from) ??
          (from !== max && implementTurnOpen(events.filter((e) => e.envelope.run_id === run.id)) ? SESSION_STILL_WORKING : null);
        if (refusal !== null) return send(res, 409, { error: refusal });
        if (from === max) return send(res, 200, run);
        emit(run.id, { type: "cost_limit.changed", ...(from === undefined ? {} : { from }), to: max, spent: runCost(run), by: autoContext.actor(req) }, null, "orchestrator");
        updateRun(run.id, { limits: { ...run.limits, max_cost_usd: max }, cost_limit_reached: undefined });
        if (stopped) play(run.id, ticket.message(run.id, "The run stopped because it reached its cost limit. The human raised the limit. Finish the work on the issue."));
        return send(res, 200, runs.get(run.id) ?? run);
      }
      if (action === "claim") {
        const { user, name } = autoContext.actor(req);
        const who = run.claimed_by;
        if (user === undefined || name === undefined) return send(res, 403, { error: "only a login with a user can claim a run, because a claim names a person" });
        const keep = (claimed_by: Run["claimed_by"]) => {
          const next = Run.parse({ ...run, claimed_by });
          runs.set(run.id, next);
          broadcast({ type: "run", run: next });
          return send(res, 200, next);
        };
        if (req.method === "DELETE") return who === undefined ? send(res, 200, run) : who.user === user ? keep(undefined) : send(res, 409, { error: `${who.name} (user ${who.user}) is looking at this run, so only they can end that` });
        if (req.method !== "POST") return send(res, 405, { error: "use POST or DELETE" });
        const parsed = ClaimRunRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: z.prettifyError(parsed.error) });
        if (!WAITS_FOR_PERSON.has(run.state)) return send(res, 409, { error: `run is ${run.state}: only a run that waits for a person can be claimed` });
        if (who?.user === user) return send(res, 200, run);
        if (who !== undefined && parsed.data.take_over !== who.user) return send(res, 409, { error: `${who.name} (user ${who.user}) is looking at this run` });
        return keep({ user, name, at: iso() });
      }
      if (req.method === "POST" && action === "looked-at") {
        const parsed = LookedAtRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: z.prettifyError(parsed.error) });
        if (!hasAutomaticMerge(run)) return send(res, 409, { error: "only a run that was delivered automatically can be marked as looked at" });
        if (run.looked_at !== undefined) return send(res, 409, { error: `the run was marked as looked at already, at ${run.looked_at.at}` });
        const name = parsed.data.name === undefined ? undefined : redactTokens(parsed.data.name);
        const note = parsed.data.note === undefined ? undefined : redactTokens(parsed.data.note);
        const mark = { actor: autoContext.actor(req, name), ...(note === undefined ? {} : { note }) };
        emit(run.id, { type: "delivery.reviewed", ...mark }, null, "orchestrator");
        const next = Run.parse({ ...run, looked_at: { at: iso(), ...mark } });
        runs.set(run.id, next);
        broadcast({ type: "run", run: next });
        return send(res, 200, next);
      }
      if (action === "revert") {
        const previewOf = (repo: string | undefined) => mockRevertPreview(run, auth, settings.auto_delivery?.stopped !== undefined, machineOnline(run), repo);
        if (req.method === "GET") return send(res, 200, previewOf(url.searchParams.get("repo") ?? undefined));
        if (req.method !== "POST") return send(res, 405, { error: "use GET or POST" });
        const parsed = RevertRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: z.prettifyError(parsed.error) });
        const { repo } = parsed.data;
        const preview = previewOf(repo);
        if (!preview.allowed) return send(res, 409, { error: preview.reason });
        const set = (over: Partial<NonNullable<Run["revert"]>>) => {
          const now = runs.get(run.id) ?? run;
          const next = Run.parse(repo === undefined ? { ...now, revert: { ...now.revert, ...over } } : { ...now, change_requests: now.change_requests?.map((cr) => (cr.repo === repo ? { ...cr, revert: { ...cr.revert, ...over } } : cr)) });
          runs.set(run.id, next);
          broadcast({ type: "run", run: next });
          return next;
        };
        const next = set({ state: "making", attempt: ((repo === undefined ? run.revert : run.change_requests?.find((cr) => cr.repo === repo)?.revert)?.attempt ?? 0) + 1, requested_at: iso(), requested_by: autoContext.actor(req, parsed.data.name === undefined ? undefined : redactTokens(parsed.data.name)), merge_commit: preview.merge_commit as string, branch: preview.branch as string, reason: undefined, failed_step: undefined });
        const step = (ms: number, over: () => Partial<NonNullable<Run["revert"]>>) => setTimeout(() => set(over()), ms).unref();
        step(2500, () => ({ state: "waiting", commit: "a".repeat(40), pr_url: (run.pr_url ?? run.change_requests?.find((cr) => cr.repo === repo)?.url ?? "").replace(/\d+$/, "900"), pr_state: "open", pr_checks: "pending", pr_checked_at: iso() }));
        if (preview.person_merges !== undefined) step(3500, () => ({ state: "open", held: true, reason: preview.person_merges }));
        else step(8000, () => ({ state: "merged", merged_by: "brt", merged_commit: "f".repeat(40), pr_state: "merged", pr_checks: "passing" }));
        return send(res, 202, next);
      }
      if (req.method === "POST" && action === "retry-comment") {
        const own = events.filter((e) => e.envelope.run_id === run.id);
        const comment = run.kind === "ticket" ? buildEvidence(run, own).ticket_comment : undefined;
        const refusal = commentRetryRefusal(run, comment, machines.find((m) => m.id === run.machine_id));
        if (refusal !== null) return send(res, 409, { error: refusal });
        const key = run.ticket?.key ?? "";
        play(run.id, [[800, (id) => emit(id, { type: "ticket.commented", ok: true, tracker: "jira", ticket: key, pr_urls: run.pr_url ? [run.pr_url] : [], url: `https://acme.atlassian.net/browse/${key}?focusedCommentId=10043` }, null, "runner")]], { append: true });
        return send(res, 202, run);
      }
      if (run.kind === "terminal" && req.method !== "GET") return send(res, 409, { error: "A terminal session is read-only." });
      if (req.method === "PATCH" && !action) {
        const parsed = UpdateRunRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: "The priority must be a whole number from -100 to 100." });
        if (run.state !== "queued") return send(res, 409, { error: `The run is ${run.state.replace("_", " ")}; only a queued run can change its priority.` });
        updateRun(run.id, { priority: parsed.data.priority });
        schedule();
        return send(res, 200, runs.get(run.id) ?? run);
      }
      if (req.method === "GET" && action === "events") {
        const after = Number(url.searchParams.get("after") ?? 0);
        return send(res, 200, events.filter((e) => e.envelope.run_id === run.id && e.cursor > after));
      }
      if (req.method === "GET" && action === "evidence") {
        if (run.kind !== "ticket") return send(res, 404, { error: "A prompt run has no evidence pack." });
        return send(res, 200, buildEvidence(run, events.filter((e) => e.envelope.run_id === run.id)));
      }
      if (req.method === "GET" && action === "change") {
        if (run.task === undefined || run.state !== "delivered") return send(res, 409, { error: "the change can be downloaded only after it was approved and kept" });
        if (run.task.title === PAST_TASK) return send(res, 409, { error: CHANGE_READ_REASONS.gone });
        res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${patchFileName(run.task.title, run.id)}"` });
        return res.end("From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] mock\n");
      }
      if (req.method === "GET" && action === "file") {
        return send(res, 200, mockFile(url.searchParams.get("repo") ?? undefined, url.searchParams.get("path") ?? "", url.searchParams.get("tree") ?? ""));
      }
      if (req.method === "GET" && action === "stats") {
        const own = events.filter((e) => e.envelope.run_id === run.id).map((e) => e.envelope);
        return send(res, 200, runStats(own, isFinalRunState(run.state) ? undefined : Date.now()));
      }
      if (req.method === "POST" && action === "plan") {
        const [status, answer] = planMock.decide(run, await body(req), machineOnline(run));
        return send(res, status, answer);
      }
      if (req.method === "POST" && action === "answers") {
        const parsed = AnswerDecisionsRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: "Invalid request." });
        if (run.state !== "to_evaluate" && run.state !== "needs_attention") return send(res, 409, { error: `The run is ${run.state}; its open decisions can be answered only in to_evaluate or needs_attention.` });
        const { report, answers } = parsed.data;
        const stored = buildEvidence(run, events.filter((e) => e.envelope.run_id === run.id)).decisions ?? [];
        const latest = Math.max(0, ...stored.map((d) => d.report));
        for (const answer of answers) {
          const entry = stored.find((d) => d.report === report && d.entry === answer.entry);
          if (report !== latest || entry?.decision !== answer.decision) return send(res, 409, { error: "The run has a newer report than the one you looked at. Reload the evaluation." });
          if (!entry.open) return send(res, 409, { error: "This decision has an answer already." });
          if (answer.answer === "change" && !answer.text?.trim()) return send(res, 400, { error: "a change needs a text" });
        }
        for (const answer of answers) emit(run.id, { type: "decision.answered", report, ...answer, by: autoContext.actor(req) }, null, "orchestrator");
        const changes = answers.flatMap((a) => (a.answer === "change" ? [`${a.decision}\n${a.text ?? ""}`] : []));
        if (changes.length > 0) play(run.id, ticket.requestChanges(run.id, changes.join("\n\n")));
        return send(res, 202, runs.get(run.id) ?? run);
      }
      if (req.method === "POST" && action === "push-branch") {
        const parsed = PushBranchRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: "Invalid request." });
        if (run.state !== "to_evaluate") return send(res, 409, { error: `run is ${run.state}; its branch can be pushed only while it waits for your evaluation` });
        const pack = buildEvidence(run, events.filter((e) => e.envelope.run_id === run.id));
        const trees = run.workspace === undefined ? [{ tree: pack.tree ?? "" }] : (pack.trees ?? []);
        const command_id = `${run.id}:push:${events.filter((e) => e.envelope.run_id === run.id && e.envelope.event.type === "branch.push_requested").length + 1}`;
        emit(run.id, { type: "branch.push_requested", command_id, round: parsed.data.round, trees, by: autoContext.actor(req) }, null, "orchestrator");
        // MOCK_PUSH_FAIL=1: the remote refuses the push.
        const refused = process.env.MOCK_PUSH_FAIL === "1" ? "git push: ! [remote rejected] (pre-receive hook declined)" : undefined;
        setTimeout(() => emit(run.id, { type: "branch.pushed", command_id, ok: refused === undefined, repos: trees.map((t) => ({ ...t, ok: refused === undefined, ...(refused === undefined ? { commit_sha: sha() } : { error: refused }) })) }), Number(process.env.MOCK_PUSH_MS ?? 1500));
        return send(res, 202, run);
      }
      if (req.method === "POST" && action === "evaluate") {
        if (run.kind !== "ticket") return send(res, 409, { error: "A prompt run has no evaluation." });
        const parsed = EvaluateRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: "Invalid request." });
        const { decision, text, override, tree, trees, branch, confirmed_disputes } = parsed.data;
        if (FINAL.has(run.state)) return send(res, 409, { error: `run is ${run.state}` });
        const evaluateRefusal = decision === "discard" ? null : runnerRefusal(run, "evaluate", machineOnline(run), machineHostname(run));
        if (evaluateRefusal !== null) return send(res, 409, { error: evaluateRefusal });
        if (run.state !== "to_evaluate" && run.state !== "needs_attention") return send(res, 409, { error: `The run is ${run.state}; it can be evaluated only in to_evaluate or needs_attention.` });
        evaluators.set(run.id, autoContext.actor(req));
        console.log(`MOCK_EVALUATE: ${run.id} ${decision}${override ? " override" : ""} tree=${tree ?? "(none)"}`);
        if (decision === "approve" && run.workspace !== undefined) {
          if (!trees) return send(res, 400, { error: "approve of a workspace run needs the trees of the evidence you looked at" });
          const own = events.filter((e) => e.envelope.run_id === run.id);
          if (implementTurnOpen(own)) return send(res, 409, { error: "The session is still working." });
          const pack = buildEvidence(run, own);
          if ((pack.trees ?? []).length === 0) return send(res, 409, { error: "No repo is changed in the last gate round, so there is nothing to deliver." });
          if (!sameRepoTrees(trees, pack.trees ?? [])) return send(res, 409, { error: "The run has a newer change than the one you looked at. Reload the evaluation." });
          if (!pack.gates_passed && !override) return send(res, 409, { error: "The gates did not pass. Approve with override to deliver anyway." });
          const dispute = disputeRefusal(pack.blockers_sent_to_fix, confirmed_disputes);
          if (dispute !== null) return send(res, 409, { error: dispute });
          play(run.id, workspaceDelivery(run, !pack.gates_passed, pack.trees ?? []));
        } else if (decision === "approve" && run.mode === "verify") {
          return send(res, 409, { error: "A verify-only run delivers nothing. Close it, or ask a follow-up question with request changes." });
        } else if (decision === "approve") {
          if (!tree) return send(res, 400, { error: "approve needs the tree of the evidence you looked at" });
          const own = events.filter((e) => e.envelope.run_id === run.id);
          if (implementTurnOpen(own)) return send(res, 409, { error: "The session is still working." });
          const pack = buildEvidence(run, own);
          if (!pack.tree) return send(res, 409, { error: "There is no captured change to deliver. Let the gates run once." });
          if (pack.diff?.files.length === 0) return send(res, 409, { error: "The change is empty, so there is nothing to deliver. Discard the run to accept that nothing needs to change, or request changes." });
          if (tree !== pack.tree) return send(res, 409, { error: "The run has a newer change than the one you looked at. Reload the evaluation." });
          if (!pack.gates_passed && !override) return send(res, 409, { error: "The gates did not pass. Approve with override to deliver anyway." });
          const dispute = disputeRefusal(pack.blockers_sent_to_fix, confirmed_disputes);
          if (dispute !== null) return send(res, 409, { error: dispute });
          play(run.id, ticket.approve(run.id, !pack.gates_passed, tree, confirmed_disputes));
        } else if (decision === "use_local_copy") {
          const refusal = localCopyRefusal(run, machines.find((m) => m.id === run.machine_id));
          if (refusal !== null) return send(res, 409, { error: refusal });
          play(run.id, ticket.useLocalCopy(run.id));
        } else if (decision === "use_remote_branch" || decision === "use_other_branch") {
          const refusal = remoteBranchRefusal(run, machines.find((m) => m.id === run.machine_id));
          if (refusal !== null) return send(res, 409, { error: refusal });
          if (decision === "use_other_branch" && branch === undefined) return send(res, 400, { error: "use_other_branch needs a branch" });
          play(run.id, ticket.chooseBranch(run.id, branch !== undefined && decision === "use_other_branch" ? { branch } : { continued: true }));
        } else if (decision === "request_changes") {
          if (!text?.trim()) return send(res, 400, { error: "A request for changes needs a text." });
          play(run.id, ticket.requestChanges(run.id, text.trim()));
        } else {
          cancel(run.id);
          play(run.id, ticket.discard());
        }
        const after = runs.get(run.id) ?? run;
        const reason = text?.trim() ?? "";
        if (parsed.data.remember === undefined || (decision !== "request_changes" && decision !== "discard") || reason === "") return send(res, 202, after);
        const evaluation = nextEvaluation++;
        const pack = buildEvidence(run, events.filter((e) => e.envelope.run_id === run.id));
        const files = pack.repos !== undefined ? pack.repos.flatMap((r) => (r.diff?.files ?? []).map((f) => `${r.repo}/${f.path}`)) : (pack.diff?.files ?? []).map((f) => f.path);
        const repos = memoryRepos(run);
        evaluationsMade.set(evaluation, { run_id: run.id, repo: run.repo, ...(run.workspace !== undefined ? { workspace: run.workspace } : {}), repos, decision, text: reason, files });
        let memory: EvaluationMemory;
        try {
          memory = mockRemember(evaluation, parsed.data.remember);
        } catch (error) {
          memory = { evaluation, results: [], error: error instanceof Error ? error.message : String(error) };
        }
        return send(res, 202, { ...after, memory });
      }
      if (req.method === "POST" && action === "remember") {
        const parsed = RememberEvaluationRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: parsed.error.issues[0]?.message ?? "Invalid request." });
        const { evaluation, ...rest } = parsed.data;
        if (evaluationsMade.get(evaluation)?.run_id !== run.id) return send(res, 404, { error: `run ${run.id} has no request changes or discard with a text at evaluation ${evaluation}` });
        try {
          return send(res, 200, mockRemember(evaluation, rest));
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (req.method === "POST" && action === "memory-matches") {
        const parsed = MemoryMatchRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: parsed.error.issues[0]?.message ?? "Invalid request." });
        if (run.kind !== "ticket") return send(res, 404, { error: `no ticket run ${run.id}` });
        return send(res, 200, { matches: mockMatches(run, parsed.data.text, parsed.data.anchors) });
      }
      if (req.method === "GET" && action === "memory-marks") return send(res, 200, memoryMarks(run.id));
      if (req.method === "POST" && action === "memory-marks") {
        const parsed = MemoryMarkRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: parsed.error.issues[0]?.message ?? "Invalid request." });
        const refusal = markMemory(run.id, parsed.data.node_id, parsed.data.mark);
        return refusal === null ? send(res, 200, memoryMarks(run.id)) : send(res, 404, { error: refusal });
      }
      if (req.method === "POST" && action === "messages") {
        const parsed = SendMessageRequest.safeParse(await body(req));
        if (!parsed.success) return send(res, 400, { error: "Message text is empty." });
        if (FINAL.has(run.state)) return send(res, 409, { error: `run is ${run.state}` });
        const messageRefusal = runnerRefusal(run, "message", machineOnline(run), machineHostname(run));
        if (messageRefusal !== null) return send(res, 409, { error: messageRefusal });
        if (run.kind === "ticket") {
          if (run.state === "running") return send(res, 409, { error: "The run is working. Interrupt it first, or wait until it needs you." });
          if (run.state !== "to_evaluate" && run.state !== "needs_attention") return send(res, 409, { error: `The run is ${run.state}; wait until it needs you.` });
          const max = run.limits?.max_cost_usd;
          if (max !== undefined && (run.usage?.cost_usd_estimate ?? 0) > max) {
            return send(res, 409, { error: `The cost limit of $${max.toFixed(2)} is reached. Evaluate the run or discard it.` });
          }
          play(run.id, ticket.message(run.id, parsed.data.text));
          return send(res, 202, {});
        }
        // The real runner queues a message sent during a turn; it is read when the turn ends.
        play(run.id, followUp(parsed.data.text, events.length), { append: run.state === "running" });
        return send(res, 202, {});
      }
      if (req.method === "POST" && action === "interrupt") {
        if (FINAL.has(run.state) || !run.session_id) return send(res, 409, { error: `The run is ${run.state}; it cannot be interrupted.` });
        const interruptRefusal = runnerRefusal(run, "interrupt", machineOnline(run), machineHostname(run));
        if (interruptRefusal !== null) return send(res, 409, { error: interruptRefusal });
        cancel(run.id);
        for (const agent of openAgents.get(run.id) ?? []) emit(run.id, { type: "agent.ended", outcome: "stopped" }, agent);
        if (run.kind === "ticket") {
          play(run.id, ticket.interrupt(run.id));
          return send(res, 202, {});
        }
        endTurn(run.id, "interrupted", usage(3_000, 200, 0.03), 2, 1_000, "interrupted by the user");
        return send(res, 202, {});
      }
      if (req.method === "POST" && action === "stop") {
        if (FINAL.has(run.state)) return send(res, 409, { error: `The run is ${run.state}; it cannot be stopped.` });
        const onMachine = machines.find((m) => m.id === run.machine_id);
        if (run.state === "delivering" && onMachine?.online) return send(res, 409, { error: "The run is being delivered. Wait for the result." });
        cancel(run.id);
        if (run.session_id && run.kind === "prompt" && run.state === "running") {
          // As the runner: the interrupt before the stop gives the total with the cost of the cut turn, and no turn end.
          const before = sessionTotals.get(run.id) ?? usage(0, 0, 0);
          const total: Usage = { ...before, input_tokens: before.input_tokens + 2_000, output_tokens: before.output_tokens + 150, cost_usd_estimate: (before.cost_usd_estimate ?? 0) + 0.02 };
          emit(run.id, { type: "usage.updated", usage: total });
          updateRun(run.id, { usage: total });
        }
        if (run.session_id) emit(run.id, { type: "session.ended", outcome: "stopped", reason: "stopped by the user" });
        setState(run.id, "discarded", "stopped by the user", autoContext.actor(req));
        return send(res, 202, {});
      }
    }
    send(res, 404, { error: "Not found." });
  } catch (err) {
    send(res, 500, { error: String(err) });
  }
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  if (new URL(req.url ?? "/", "http://localhost").pathname !== "/api/feed") return socket.destroy();
  if (auth && !loggedIn(req)) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const client = { ws, subs: new Set<string>() };
    clients.add(client);
    const sendFrame = (frame: FeedServerFrame) => ws.send(JSON.stringify(FeedServerFrame.parse(frame)));
    for (const run of runs.values()) sendFrame({ type: "run", run });
    for (const entry of activity.values()) sendFrame(entry.frame);
    for (const machine of machines) sendFrame({ type: "machine", machine: withWait(machine) });
    sendFrame({ type: "settings", settings: maskSettings(settings), auto_delivery_mode: mockMode });
    sendFrame({ type: "ready" });
    ws.on("message", (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(String(raw));
      } catch {
        return sendFrame({ type: "error", error: "frame is not valid JSON" });
      }
      const frame = FeedClientFrame.safeParse(json);
      if (!frame.success) return sendFrame({ type: "error", error: "invalid frame" });
      if (frame.data.type === "unsubscribe") {
        client.subs.delete(frame.data.run_id);
        return;
      }
      const { run_id, after } = frame.data;
      for (const e of events) if (e.envelope.run_id === run_id && e.cursor > after) sendFrame({ type: "event", event: e });
      sendFrame({ type: "subscribed", run_id });
      client.subs.add(run_id);
    });
    ws.on("close", () => clients.delete(client));
  });
});

// An automatic delivery whose change request is open: merged after 20 s, or refused by the runner.
function seedAutomatic(run: Run, merges: boolean): void {
  const url = `https://github.com/acme/${run.repo}/pull/${merges ? 97 : 98}`;
  const commit = "c0ffee5e7a1b".padEnd(40, "0");
  const merge = { delivered_commit: commit, method: "merge" as const, since: new Date().toISOString(), no_independent_check: true as const };
  emit(run.id, { type: "stage.started", stage: "deliver", automatic: true }, null, "orchestrator");
  emit(run.id, { type: "delivery.finished", ok: true, branch: run.branch ?? "feature/GH-1", commit_sha: commit, pr_url: url });
  emit(run.id, { type: "stage.ended", stage: "deliver", outcome: "passed" }, null, "orchestrator");
  updateRun(run.id, { stage: "deliver", pr_url: url, automatic_delivery: true, merge: { state: "waiting", ...merge } });
  setState(run.id, "merging");
  const repo = `acme/${run.repo}`;
  const base = "a11ce".padEnd(40, "0");
  const merged = "0ddba11feed5".padEnd(40, "0");
  let attempt = 0;
  const step = (result: { state: string; code?: string; merge_commit_sha?: string }) => {
    const command_id = `${run.id}:merge:1:${++attempt}`;
    emit(run.id, { type: "merge.requested", command_id, kind: "delivery", attempt: 1, repos: [{ repo, branch: run.branch ?? "feature/GH-1", commit_sha: commit, base_sha: base, method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } }] }, null, "orchestrator");
    emit(run.id, { type: "merge.finished", command_id, kind: "delivery", state: result.state, repos: [{ repo, commit_sha: commit, method: "merge", ...result }] });
  };
  if (!merges) {
    step({ state: "refused", code: "conflict" });
    const reason = `not merged automatically: ${mergeCodeText("conflict")}. Look at the pull request ${url}`;
    updateRun(run.id, { automatic_delivery: undefined, attention_reason: reason, merge: { state: "refused", code: "conflict", ...merge } });
    setState(run.id, "needs_attention", reason);
    return;
  }
  step({ state: "waiting", code: "checks_pending" });
  updateRun(run.id, { merge: { state: "waiting", code: "checks_pending", ...merge } });
  setTimeout(() => {
    if (runs.get(run.id)?.state !== "merging") return;
    step({ state: "merged", merge_commit_sha: merged });
    updateRun(run.id, { automatic_delivery: undefined, delivered_by: "auto", merge: { state: "merged", commit: merged, at: new Date().toISOString(), ...merge } });
    setState(run.id, "delivered", "Delivered automatically: the change is merged. No person approved it.");
  }, 20_000);
}

const atlas = machines[0];
const vega = machines.find((m) => m.id === "m-vega");
const autoContext: AutoContext = {
  machines: () => machines,
  get: () => settings.auto_delivery,
  set: (next) => {
    settings = { ...settings, auto_delivery: next };
    broadcast({ type: "settings", settings: maskSettings(settings), auto_delivery_mode: mockMode });
  },
  projects: () => settings.projects ?? [],
  setProjects: (projects, auto) => {
    settings = { ...settings, projects, auto_delivery: auto, version: (settings.version ?? 0) + 1 };
    broadcast({ type: "settings", settings: maskSettings(settings), auto_delivery_mode: mockMode });
  },
  version: () => settings.version ?? 0,
  loginRequired: auth,
  actor: (req, name) => {
    const id = hashId(cookieOf(req) ?? "none");
    const user = auth ? logins.get(id) : undefined;
    return { login: auth ? id.slice(0, 8) : "no-login", ...(user !== undefined ? { name: user.name, user: user.id } : name === undefined ? {} : { name }) };
  },
  runs: () => runs.values(),
  size: (id) => {
    const decided = events.findLast((e) => e.envelope.run_id === id && e.envelope.event.type === "delivery.decided")?.envelope.event;
    const limits = decided?.type === "delivery.decided" ? decided.policy?.limits[0] : undefined;
    return limits === undefined ? undefined : { changed_lines: limits.changed_lines, files: limits.files };
  },
};
if (seeded) seedAutoDelivery(autoContext);
if (seeded && atlas && vega) seedBoard(atlas, vega);
if (seeded && atlas && vega && process.env.MOCK_PLAN === "1") seedPlans(atlas, vega);
// Each seeded run that waits gets a recorded decision of another kind; the last one gets none.
if (seeded) {
  const kinds: SeededDecision[] = ["several_stops", "one_stop", "would_qualify", "unknown_code"];
  const waiting = [...runs.values()]
    .filter((r) => r.kind === "ticket" && r.state === "to_evaluate")
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((run) => ({ run, pack: buildEvidence(run, events.filter((e) => e.envelope.run_id === run.id)) }))
    .filter(({ pack }) => pack.latest !== undefined);
  const acting = mockMode === "on";
  const refusedId = waiting.slice(0, kinds.length).find(({ run }, i) => run.workspace === undefined && kinds[i] !== "would_qualify")?.run.id;
  waiting.slice(0, kinds.length).forEach(({ run, pack }, i) => {
    const kind = kinds[i] as SeededDecision;
    const automatic = acting && run.workspace === undefined && (kind === "would_qualify" || run.id === refusedId);
    emit(run.id, { type: "delivery.decided", ...seededDecision(automatic ? "would_qualify" : kind, pack, run.repo), shadow: !acting }, null, "orchestrator");
    if (automatic) seedAutomatic(run, kind === "would_qualify");
  });
}

if (seeded && mockMode === "on" && atlas)
  seedAutomaticScenes(
    {
      machineId: atlas.id,
      add: (run) => void runs.set(run.id, run),
      emit: (id, event, origin, at) => {
        virtualNow = at;
        emit(id, event, null, origin);
        virtualNow = null;
      },
    },
    Number(process.env.MOCK_AUTO_MANY ?? 0),
  );

if (seeded && mockMode === "on" && atlas)
  seedWorkspaceMerges({
    machineId: atlas.id,
    create: (number, title, hoursAgo) => {
      virtualNow = Date.now() - hoursAgo * HOUR - 20 * 60_000;
      const run = createRun({ kind: "ticket", workspace: "work", repo: "billing", picked_repos: ["billing", "web", "api"], ticket_number: number }, virtualNow);
      place(run.id, atlas.id);
      fillWorkspaceRun(run, true);
      updateRun(run.id, { ticket_title: title });
      virtualNow = null;
      return run.id;
    },
    emit: (id, event, origin) => void emit(id, event, null, origin),
    update: (id, over) => void updateRun(id, over),
    setState: (id, state, reason) => setState(id, state, reason),
  });

// A person lowered the slot limit of lynx below its load: the server accepts that, and the two runs go on.
const lynx = machines.find((m) => m.id === "m-lynx");
if (seeded && lynx) lynx.slot_limit = 1;

// The first delivery of a workspace run fails at the change request of its second repo; approve again delivers it.
const workspaceTries = new Map<string, number>();

function workspaceDelivery(run: Run, override: boolean, trees: { repo: string; tree: string }[]): Step[] {
  const attempt = (workspaceTries.get(run.id) ?? 0) + 1;
  workspaceTries.set(run.id, attempt);
  const branch = run.branch ?? "feature/GH-61";
  const projects: Record<string, string> = { billing: "acme/billing", web: "acme/billing-web" };
  const urlOf = (repo: string) => `https://github.com/${projects[repo] ?? `acme/${repo}`}/pull/${repo === "web" ? 14 : 92}`;
  const failing = attempt === 1 && trees.length > 1 ? trees.at(-1)?.repo : undefined;
  const orch = (id: string, event: Event) => emit(id, event, null, "orchestrator");
  return [
    [0, (id) => {
      orch(id, { type: "evaluation.recorded", decision: "approve", override, trees });
      orch(id, { type: "stage.ended", stage: run.stage === "deliver" ? "deliver" : "evaluate", outcome: "passed" });
      orch(id, { type: "stage.started", stage: "deliver" });
      updateRun(id, { stage: "deliver", attention_reason: undefined });
      setState(id, "delivering");
    }],
    [1500, (id) => {
      for (const { repo } of trees) {
        if (repo === failing) emit(id, { type: "delivery.finished", repo, ok: false, branch, commit_sha: "c0ffee5e7a1b", failed_step: "pr", error: "gh pr create failed: HTTP 502" });
        else emit(id, { type: "delivery.finished", repo, ok: true, branch, commit_sha: repo === "web" ? "c0ffee5e7a1b" : "0ddba11feed5", pr_url: urlOf(repo), ...(failing !== undefined ? { draft: true } : {}) });
      }
      if (failing !== undefined) {
        const reason = `the delivery failed for repo ${failing} at the step pr: gh pr create failed: HTTP 502. Delivered: ${trees.filter((t) => t.repo !== failing).map((t) => `repo ${t.repo} (as a draft)`).join(", ")}. Approve again to deliver what is missing.`;
        emit(id, { type: "delivery.finished", ok: false, branch, failed_at: "repos", error: `repo ${failing} failed at the step pr: gh pr create failed: HTTP 502` });
        orch(id, { type: "stage.ended", stage: "deliver", outcome: "failed", reason });
        updateRun(id, { attention_reason: reason, change_requests: trees.filter((t) => t.repo !== failing).map((t) => ({ repo: t.repo, project: projects[t.repo] ?? t.repo, url: urlOf(t.repo) })) });
        setState(id, "needs_attention", reason);
        return;
      }
      emit(id, { type: "delivery.finished", ok: true, branch });
      orch(id, { type: "stage.ended", stage: "deliver", outcome: "passed" });
      updateRun(id, { change_requests: trees.map((t) => ({ repo: t.repo, project: projects[t.repo] ?? t.repo, url: urlOf(t.repo), state: "open" as const, checks: "pending" as const })) });
      setState(id, "delivered");
    }],
  ];
}

// A workspace run over two repos that waits for its evaluation: both repos have a gate named tests.
function seedWorkspaceRun(m: Machine) {
  const run = createRun({ kind: "ticket", workspace: "work", repo: "billing", ticket_number: 61, model: "claude-opus-5-5" }, Date.now() - 20 * 60_000);
  place(run.id, m.id);
  fillWorkspaceRun(run);
}

// A delivered workspace run: one change request is merged, the other is open with checks pending.
function seedDeliveredWorkspaceRun(m: Machine) {
  const run = createRun({ kind: "ticket", workspace: "work", repo: "billing", ticket_number: 58 }, Date.now() - 6 * HOUR);
  place(run.id, m.id);
  fillWorkspaceRun(run);
  const branch = "feature/GH-58";
  emit(run.id, { type: "evaluation.recorded", decision: "approve", override: false }, null, "orchestrator");
  emit(run.id, { type: "stage.ended", stage: "evaluate", outcome: "passed" }, null, "orchestrator");
  emit(run.id, { type: "stage.started", stage: "deliver" }, null, "orchestrator");
  for (const [repo, url] of [["billing", "https://github.com/acme/billing/pull/88"], ["web", "https://github.com/acme/billing-web/pull/12"]] as const) {
    emit(run.id, { type: "delivery.finished", repo, ok: true, branch, commit_sha: sha().slice(0, 12), pr_url: url });
  }
  emit(run.id, { type: "delivery.finished", ok: true, branch });
  emit(run.id, { type: "stage.ended", stage: "deliver", outcome: "passed" }, null, "orchestrator");
  updateRun(run.id, {
    stage: "deliver",
    change_requests: [
      { repo: "billing", project: "acme/billing", url: "https://github.com/acme/billing/pull/88", state: "merged", checks: "passing", checked_at: iso(Date.now() - 3 * 60_000) },
      { repo: "web", project: "acme/billing-web", url: "https://github.com/acme/billing-web/pull/12", state: "open", checks: "failing", checked_at: iso(Date.now() - 3 * 60_000), facts: { failing_checks: ["build"], mergeable: "yes", changes_requested: 0, comments: 0 }, look: ["checks"] },
    ],
  });
  setState(run.id, "delivered");
}

// clean: nothing to warn about, as before an automatic delivery.
function fillWorkspaceRun(run: Run, clean = false) {
  const id = run.id;
  const key = run.ticket?.key;
  const number = key !== undefined ? Number(key.split("-")[1]) : (run.ticket?.number ?? 61);
  const branch = `feature/${key ?? `GH-${number}`}`;
  const files = (path: string, added: number) => [{ path, status: "modified" as const, added, removed: 1, binary: false }];
  const patch = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,2 @@\n import x\n-old()\n+${line}\n`;
  const gate = (repo: string, round: number, status: "passed" | "failed", failing: string[] = []): Event => ({
    type: "gate.finished",
    repo,
    gate_id: "tests",
    round,
    required: true,
    status,
    exit_code: status === "passed" ? 0 : 1,
    duration_ms: 4200,
    output_tail: status === "passed" ? "12 passed" : `1 failed: ${failing.join(", ")}`,
    failing_tests: failing,
    tests_total: 12,
    tests_passed: 12 - failing.length,
  });
  const verdict = (repo: string | undefined, gate_id: string, v: "passed" | "failed", fresh: string[] = []) => ({ ...(repo ? { repo } : {}), gate_id, required: true, verdict: v, new_failures: fresh, fixed: [] });
  emit(id, { type: "stage.started", stage: "prepare" }, null, "orchestrator");
  emit(id, { type: "ticket.fetched", repo: "acme/billing", number, ...(key !== undefined ? { key } : {}), title: "Show the customer name on the web page", body: "The API has the name; the page does not show it.", labels: [], ticket_key: key?.split("-")[0] ?? "GH" });
  // The run clones only its picked repos; the script has data for billing and web, and plain data for any other repo.
  const scripted = [
    { repo: "billing", project: "acme/billing", rel: "billing", base: "4be1c0ffee12", file: "src/billing/api.py", line: "return {'customer': name}", tree: (round: number) => `5017${round}aa1b2c3`, fails: false },
    { repo: "web", project: "acme/billing-web", rel: "apps/web", base: "9ad5eed0b7a1", file: "src/Customer.tsx", line: "<b>{customer.name}</b>", tree: (round: number) => `ee0${round}b4d5e6f7`, fails: !clean },
  ];
  const picked = run.picked_repos;
  const repos =
    picked === undefined
      ? scripted
      : picked.map((repo, i) => scripted.find((r) => r.repo === repo) ?? { repo, project: `acme/${repo}`, rel: repo, base: `c0de${i}0ba5e12`, file: "src/index.ts", line: "export const customer = name;", tree: (round: number) => `a1${i}${round}c0ffee9`, fails: false });
  emit(id, {
    type: "workspace.prepared",
    path: `/home/brt/.local/share/brt/runs/${id}/ws`,
    repo: "work",
    base_ref: "",
    base_sha: "",
    fetched: true,
    branch,
    workspace: "work",
    repos: repos.map((r) => ({ repo: r.repo, project: r.project, path: `/home/brt/.local/share/brt/runs/${id}/ws/${r.rel}`, base_ref: "origin/main", base_sha: r.base, fetched: true })),
  });
  emit(id, { type: "stage.ended", stage: "prepare", outcome: "passed" }, null, "orchestrator");
  // As the server: the checks are fixed once, and each round is judged by the same ones.
  const captured = repos.flatMap((r) => changedPaths(mockDiff(r.repo)?.files ?? files(r.file, clean ? 1 : 6), `${r.repo}/`));
  const checked = seededChecked.flatMap((n) => (n.check !== undefined && n.workspace !== undefined ? [{ node_id: n.id, workspace: n.workspace, node_updated_at: n.updated_at, check: n.check }] : []));
  if (checked.length > 0) emit(id, { type: "constraints.fixed", constraints: checked }, null, "orchestrator");
  const constraintRows = checked.flatMap(({ check, ...node }) => {
    if (!isComputed(check)) return [];
    const { failed, paths } = judgeConstraint(check, captured);
    return [{ gate_id: `brt:constraint:${node.node_id}`, required: check.mode === "block", verdict: failed ? ("failed" as const) : ("passed" as const), new_failures: [], fixed: [], constraint: { ...node, type: check.type, mode: check.mode, paths } }];
  });
  for (const round of [1, 2] as const) {
    const status = (r: (typeof repos)[number]) => (r.fails && round === 1 ? "failed" : "passed");
    for (const r of repos) emit(id, { type: "diff.captured", repo: r.repo, round, base_sha: r.base, ...(mockDiff(r.repo) ?? { files: files(r.file, clean ? 1 : 6), patch: patch(r.file, r.line) }), truncated: false, tree: r.tree(round) });
    if (round === 1) for (const r of repos) emit(id, gate(r.repo, 0, "passed"));
    for (const r of repos) emit(id, gate(r.repo, round, status(r), status(r) === "failed" ? ["customer::shows the name"] : []));
    emit(id, {
      type: "gates.finished",
      round,
      configured: true,
      repos: repos.map((r) => ({ repo: r.repo, tree: r.tree(round), configured: true, ...(r.fails && round === 2 ? { changed_during: ["dist/index.js"] } : {}) })),
    });
    emit(
      id,
      {
        type: "gates.verdict",
        round,
        passed: repos.every((r) => status(r) === "passed"),
        verdicts: [
          ...repos.flatMap((r) => [verdict(r.repo, "tests", status(r), status(r) === "failed" ? ["customer::shows the name"] : []), verdict(r.repo, "brt:diff-truncated", "passed")]),
          verdict(undefined, "brt:empty-diff", "passed"),
          verdict(undefined, "brt:diff-size", "passed"),
          ...constraintRows,
        ],
        trees: repos.map((r) => ({ repo: r.repo, tree: r.tree(round) })),
      },
      null,
      "orchestrator",
    );
  }
  // The seeded notes, and one id of a note that was deleted since.
  const notes = [...seededServed, "mem_mock0deletednote0001"];
  emit(id, { type: "memory.served", stage: "implement", via: "prompt", node_ids: notes, chars: 412, left_out: 2 }, null, "orchestrator");
  logMemoryServed(notes, id, "implement");
  emit(id, { type: "memory.served", stage: "implement", via: "tool", node_ids: notes.slice(1, 2), chars: 188, query: "customer name in the api" }, null, "orchestrator");
  emit(id, { type: "report.parsed", report: { summary: "The API returns the customer name and the page shows it.", commit_subject: "show the customer name on the web page", open_decisions: [] } }, null, "orchestrator");
  emit(id, { type: "memory.served", stage: "review", round: 1, via: "prompt", node_ids: notes.slice(0, 2), chars: 301 }, null, "orchestrator");
  logMemoryServed(notes.slice(0, 2), id, "review", 1);
  emit(
    id,
    {
      type: "review.parsed",
      review: {
        summary: "Both sides agree on the field name.",
        findings: clean ? [] : [
          { severity: "major", title: "The page shows an empty box without a customer", detail: "Hide the box when the name is missing.", file: "src/Customer.tsx", line: 8, repo: "web" },
          { severity: "minor", title: "The field is not in the API docs", detail: "", repo: "billing" },
          { severity: "note", title: "Release the API before the page", detail: "" },
        ],
      },
      blockers: [],
    },
    null,
    "orchestrator",
  );
  updateRun(id, { stage: "evaluate", branch, workspace_repos: repos.map((r) => r.repo), ticket_title: "Show the customer name on the web page", gates_passed: true, fix_rounds: clean ? 0 : 1 });
  setState(id, "to_evaluate");
}

// Runs in every column of the board, over two machines, with the queue held back by every kind of limit.
function seedBoard(a: Machine, v: Machine) {
  a.capacity = 4;
  a.slot_limit = 3;
  const MIN = 60_000;
  const prompt = (repo: string, text: string, ageMin: number, priority = 0, labels: string[] = []) =>
    createRun({ kind: "prompt", repo, prompt: text, labels, priority, model: "claude-opus-5-5" }, Date.now() - ageMin * MIN);
  const ticketRun = (m: Machine, scenario: Scenario, repo: string, number: number, ageMin: number, type?: "fix" | "feat", preset?: string) => {
    const run = createRun({ kind: "ticket", repo, ticket_number: number, limits: { max_cost_usd: 5 }, model: "claude-opus-5-5", ...(type ? { change_type: type } : {}), ...(preset ? { preset } : {}) }, Date.now() - ageMin * MIN);
    place(run.id, m.id);
    play(run.id, ticket.script(run.id, scenario), { instant: true });
    return run.id;
  };

  for (const [title, scenario, ageMin] of [["Add a discount code to the cart", "full", 40], ["Refuse a negative quantity", "delivered", 120]] as const) {
    const typed = createRun({ kind: "ticket", repo: "brt-sample", task: { title, text: "total(items, code) takes an optional code. The code SAVE10 takes 10 percent off. Add tests." }, limits: { max_cost_usd: 5 }, model: "claude-opus-5-5" }, Date.now() - ageMin * MIN);
    place(typed.id, v.id);
    play(typed.id, ticket.script(typed.id, scenario), { instant: true });
  }

  const old = prompt("mobile-app", "Explain how push messages are parsed", 90);
  place(old.id, a.id);
  play(old.id, firstTurn(old.prompt ?? ""), { instant: true });
  emit(old.id, { type: "session.ended", outcome: "stopped" });
  setState(old.id, "discarded", "stopped by the user");

  const broken = prompt("billing", "Port the parser to the new event format", 70);
  place(broken.id, v.id);
  play(broken.id, firstTurn(broken.prompt ?? "").slice(0, 12), { instant: true });
  updateRun(broken.id, { attention_reason: "The runner of vega restarted and the session could not be resumed." });
  setState(broken.id, "failed", "session lost");

  const done = prompt("billing", "List the test files and count the tests in each one", 10);
  place(done.id, a.id);
  play(done.id, firstTurn(done.prompt ?? ""), { instant: true });

  // The next run is the first ticket of the list.
  evaluators.set(`run-${String(nextRun).padStart(3, "0")}`, { login: "c07b93ff", name: "Ben Okafor", user: "ben" });
  const delivered: [string, Partial<Run>][] = [
    [ticketRun(a, "delivered", "design-system", 9, 300), { pr_state: "open", pr_checks: "passing" }],
    [ticketRun(v, "delivered", "billing", 20, 260, "fix"), {
      pr_state: "open",
      pr_checks: "failing",
      pr_facts: { failing_checks: ["test (ubuntu, 3.12)", "lint <b>all</b>"], mergeable: "conflict", changes_requested: 2, comments: 5 },
      pr_look: ["checks", "conflict", "changes_requested"],
    }],
    [ticketRun(a, "delivered", "mobile-app", 33, 240), { pr_state: "merged", pr_checks: "passing" }],
    [ticketRun(a, "delivered", "design-system", 57, 90), { pr_state: "open", pr_checks_unknown: "no_access", pr_facts: { mergeable: "yes", changes_requested: 0, comments: 0 } }],
    [ticketRun(v, "delivered", "billing", 23, 200), {}],
    [ticketRun(a, "delivered", "billing", 27, 180), { pr_not_found_since: iso(Date.now() - 40 * MIN) }],
    [ticketRun(v, "delivered", "web-shop", 51, 150), { pr_state: "open", pr_checks: "pending", pr_facts: { mergeable: "unknown", changes_requested: 0, comments: 1 } }],
  ];
  for (const [id, pr] of delivered) if (Object.keys(pr).length > 0) updateRun(id, { ...pr, pr_checked_at: iso(Date.now() - 2 * MIN) });
  // A merge result no server asked for: the run page shows that it was not counted.
  const claimed = delivered[0]?.[0];
  if (claimed !== undefined) {
    emit(claimed, {
      type: "merge.finished",
      kind: "delivery",
      state: "refused",
      repos: [{ repo: "acme/design-system", commit_sha: "c0ffee5e7a1b".padEnd(40, "0"), state: "refused", code: "checks_failed", error: "<b>forge text</b> that the page never shows" }],
    });
  }

  const people = {
    ana: { login: "5d1e0a42", name: "Ana Rossi", user: "ana" },
    ben: { login: "c07b93ff", name: "Ben Okafor", user: "ben" },
    typed: { login: "3fa91c07", name: "Ana Rossi" },
  };
  ticketRun(a, "no_gates", "mobile-app", 41, 66);
  seedWorkspaceRun(v);
  seedDeliveredWorkspaceRun(v);
  updateRun(ticketRun(v, "attention", "billing", 15, 50, "fix"), { started_through: "schedule", schedule: { id: "5c0d11aa", name: "nightly billing" }, claimed_by: { user: "ben", name: people.ben.name, at: iso(Date.now() - 6 * MIN) } });
  ticketRun(v, "cost_limit", "mobile-app", 52, 45);
  ticketRun(v, "base_not_fetched", "billing", 31, 40);
  ticketRun(v, "remote_branch_found", "billing", 35, 38);
  ticketRun(a, "full", "billing", 12, 33);
  updateRun(ticketRun(a, "full", "billing", 53, 32, "feat", "quick"), { started_by: people.ben, claimed_by: { user: "ana", name: people.ana.name, at: iso(Date.now() - 9 * MIN) } });
  ticketRun(a, "full", "billing", 54, 31, "feat", "careful-k3f9");
  updateRun(ticketRun(a, "review_answered", "billing", 46, 30), { started_by: people.typed, claimed_by: { user: "ben", name: people.ben.name, at: iso(Date.now() - 2 * MIN) } });
  ticketRun(a, "review_unchanged", "billing", 48, 29);
  ticketRun(a, "review_blocked", "billing", 47, 28);
  ticketRun(a, "gates2", "design-system", 7, 15);
  keepImplementing(ticketRun(a, "implement", "billing", 18, 5), 4000);
  ticketRun(v, "implement", "web-shop", 44, 8, "feat");
  const mail = createRun({ kind: "ticket", repo: "web-shop", ticket_number: 63, limits: { max_cost_usd: 5 }, model: "claude-opus-5-5" }, Date.now() - 400 * MIN);
  leaky.add(mail.id);
  place(mail.id, a.id);
  play(mail.id, ticket.script(mail.id, "full"), { instant: true });
  for (const [m, repo, text, age] of [
    [a, "mobile-app", "Find why the activity chart drops to zero at midnight", 12],
    [v, "billing", "Add a JSON output flag to the CLI", 4],
    [v, "web-shop", "Explain why the build is slow on CI", 3],
  ] as const) {
    const run = prompt(repo, text, age);
    place(run.id, m.id);
    play(run.id, firstTurn(run.prompt ?? "").slice(0, 30), { instant: true });
  }
  // Two more machines, full, so the queue below still waits.
  const orion = machines.find((m) => m.id === "m-orion");
  const lynx = machines.find((m) => m.id === "m-lynx");
  if (orion && lynx) {
    ticketRun(orion, "refused", "billing", 27, 40, "fix");
    ticketRun(orion, "gates2", "billing", 29, 11);
    ticketRun(orion, "implement", "mobile-app", 36, 6, "fix");
    ticketRun(lynx, "full", "mobile-app", 45, 28);
    for (const [repo, text, age, steps] of [
      ["web-shop", "Find the slowest query of the product search", 9, 22],
      ["mobile-app", "Explain the retry logic of the sync job", 5, 39],
    ] as const) {
      const run = prompt(repo, text, age);
      place(run.id, lynx.id);
      play(run.id, firstTurn(run.prompt ?? "").slice(0, steps), { instant: true });
    }
  }

  createRun({ kind: "ticket", repo: "design-system", ticket_number: 31, priority: 2, model: "claude-opus-5-5", instructions: "Keep the current API routes." }, Date.now() - 9 * MIN);
  createRun({ kind: "ticket", repo: "billing", ticket_key: "BIL-214", model: "claude-opus-5-5" }, Date.now() - 8 * MIN);
  prompt("billing", "Profile the export on the big GPU machine", 7, 0, ["gpu"]);
  prompt("website", "Update the README install steps", 6, 1);
  prompt("billing", "Write tests for the queue position", 2, -1);
  prompt("mobile-app", "Check the migration for data loss", 1);
  if (withProjects) {
    const stray = prompt("dotfiles", "Find why the shell starts slowly", 26);
    place(stray.id, v.id);
    play(stray.id, firstTurn(stray.prompt ?? "").slice(0, 12), { instant: true });
    updateRun(stray.id, { attention_reason: "The session stopped: it asked for a tool that this machine does not allow." });
    setState(stray.id, "needs_attention", "tool not allowed");
    prompt("dotfiles", "Sort the aliases by name", 3);
    // A reason with text a gate or a runner wrote: a right-to-left override, a zero-width space and HTML, then the
    // fixed note of the server. The note must read as written.
    const hostile = prompt("help-center", "Check the article links", 18);
    place(hostile.id, v.id);
    play(hostile.id, firstTurn(hostile.prompt ?? "").slice(0, 12), { instant: true });
    updateRun(hostile.id, {
      attention_reason:
        "gate lint said: \u202Eevil text\u200B <b>bold</b> <img src=x onerror=alert(1)>. The session changed files after the last gate round. Those changes are not in the tree that would be delivered.",
    });
    setState(hostile.id, "needs_attention", "gate text");
    // Finished runs over the last 40 days, so the cost of 7 and 30 days in Settings differ; Mobile has one incomplete
    // usage ("at least"), Archive has no run in the last 30 days.
    for (const [repo, text, days, cost, incomplete] of [
      ["billing", "Rename the export flags", 2, 1.84, false],
      ["design-system", "Split the scheduler tests", 5, 3.1, false],
      ["mobile-app", "Read the battery level on tablets", 9, 2.45, true],
      ["website", "Add the talks page", 15, 0.92, false],
      ["billing", "Profile the PDF export", 22, 4.6, false],
      ["dotfiles", "Clean the old aliases", 28, 0.35, false],
      ["landing-page", "Fix the hero image on a second screen", 35, 1.2, false],
      ["mobile-app", "Add the sync latency metric", 39, 2.8, false],
    ] as const) {
      const done = prompt(repo, text, days * 24 * 60);
      updateRun(done.id, { usage: { ...usage(20_000, 2_000, cost), ...(incomplete ? { incomplete: true } : {}) } });
      setState(done.id, "discarded", "stopped by the user");
    }
    // A run that still holds a slot of forge, which went offline: it counts for the Mobile limit but not in "Slots in use".
    const forge = machines.find((m) => m.id === "m-forge");
    if (forge) {
      forge.repos = [...forge.repos, "search-service"];
      const away = prompt("search-service", "Measure the indexing rate on the big GPU", 70);
      place(away.id, forge.id);
      setState(away.id, "running");
    }
  }

  seedTerminals(a, v);

  // A kept change after its date. Made last, so the other runs keep their ids.
  const past = createRun({ kind: "ticket", repo: "brt-sample", task: { title: PAST_TASK, text: "" }, limits: { max_cost_usd: 5 }, model: "claude-opus-5-5" }, Date.now() - 200 * MIN);
  place(past.id, v.id);
  play(past.id, ticket.script(past.id, "delivered"), { instant: true });

  if (process.env.MOCK_MARKDOWN === "1") {
    const rich = createRun({ kind: "ticket", repo: "brt-sample", task: { title: MARKDOWN_TITLE, text: MARKDOWN_TICKET }, limits: { max_cost_usd: 5 }, model: "claude-opus-5-5" }, Date.now() - 20 * MIN);
    place(rich.id, v.id);
    play(rich.id, ticket.script(rich.id, "full"), { instant: true });
  }

  for (const [title, scenario, ageMin] of [["Round the total to cents", "full", 15], ["Count the items of the cart", "implement", 6]] as const) {
    const grok = createRun({ kind: "ticket", repo: "brt-sample", task: { title, text: "total(items) gives 0.30000000000000004 for three items of 10 cents. Add tests." }, agent: "grok", limits: { max_cost_usd: 5 } }, Date.now() - ageMin * MIN);
    place(grok.id, v.id);
    play(grok.id, ticket.script(grok.id, scenario), { instant: true });
  }
}

function seedPlans(a: Machine, v: Machine) {
  const MIN = 60_000;
  const away = machines.find((m) => m.id === "m-forge");
  const make = (on: Machine, number: number, title: string, ageMin: number, limit = 5) => {
    const run = createRun({ kind: "ticket", repo: on.repos[0] ?? "billing", ticket_number: number, plan: true, limits: { max_cost_usd: limit }, model: "claude-opus-5-5" }, Date.now() - ageMin * MIN);
    updateRun(run.id, { ticket_title: title });
    place(run.id, on.id);
    return run.id;
  };
  planMock.seed(make(a, 51, "Add a --csv flag to the report command", 3));
  planMock.seed(make(v, 52, "Semicolon CSV for the weekly sheet", 9), { corrected: true });
  planMock.seed(make(v, 53, "An unreadable plan about CSV", 12));
  planMock.seed(make(a, 54, "CSV with a low cost limit", 15, 0.4));
  if (away) planMock.seed(make(away, 55, "CSV on a worker that is away", 20));
  planMock.seed(make(a, 56, "A slow plan for the CSV report", 1));
  const held = make(v, 58, "CSV held back by the lock", 30);
  planMock.seed(held);
  updateRun(held, { attention_reason: "the server held back session.input: no person approved a plan of this run, as after a server without the plan step worked on it. Stop the run and start a new one." });
  setState(held, "needs_attention", "the server held back session.input: no person approved a plan of this run, as after a server without the plan step worked on it. Stop the run and start a new one.");
  planMock.seed(make(a, 59, "A plan with nochange listed", 4));
  for (const [number, title, how] of [[60, "CSV built from its plan", "approve"], [61, "CSV built without a plan", "without"]] as const) {
    const built = make(a, number, title, 40);
    planMock.seed(built);
    planMock.finish(built, how);
  }
  const stopped = make(v, 57, "A plan that was stopped", 60);
  planMock.seed(stopped);
  setState(stopped, "discarded", "stopped by the user");
}

function terminalRun(id: string, m: Machine, repo: string, ageMin: number, cwd: string): string {
  const created = Date.now() - ageMin * 60_000;
  const run = Run.parse({ id, kind: "terminal", repo, machine_id: m.id, session_id: `cc-${id}`, cwd, state: "running", labels: [], created_at: iso(created), updated_at: iso(created) });
  runs.set(id, run);
  broadcast({ type: "run", run });
  return id;
}

// What the runner turns Claude Code hooks into: prompts, tool calls, subagents, turn ends. Hooks give no
// assistant text between tools, only the last one at the Stop hook.
function terminalTurn(prompt: string, n: number, cwd: string): Step[] {
  const t = (id: string, k: string) => `${id}-${n}-${k}`;
  return [
    [0, (id) => emit(id, { type: "message.user", text: prompt, source: "human" })],
    [1500, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "g"), name: "Grep", input: { pattern: "timeout", path: cwd } })],
    [700, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "g"), is_error: false, output: "src/totals.py:41:    timeout = 30\nsrc/totals.py:88:    proc.wait(timeout)", truncated: false })],
    [900, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "r"), name: "Read", input: { file_path: `${cwd}/src/totals.py` } })],
    [600, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "r"), is_error: false, output: "import subprocess\n\ndef collect():\n    ...", truncated: false })],
    [800, (id) => emit(id, { type: "agent.started", agent_type: "Explore", parent_agent_id: null, tool_use_id: t(id, "a"), description: "Find callers of collect()" }, `${id}-${n}-sub`)],
    [900, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "s"), name: "Grep", input: { pattern: "collect\\(", path: cwd } }, `${id}-${n}-sub`)],
    [600, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "s"), is_error: false, output: "src/cli.py:12\nsrc/email.py:77", truncated: false }, `${id}-${n}-sub`)],
    [700, (id) => emit(id, { type: "agent.ended", outcome: "completed", last_message: "Two callers: src/cli.py and src/email.py." }, `${id}-${n}-sub`)],
    [900, (id) => emit(id, { type: "tool.started", tool_use_id: t(id, "b"), name: "Bash", input: { command: "pytest -x tests/test_totals.py" } })],
    [1800, (id) => emit(id, { type: "tool.finished", tool_use_id: t(id, "b"), is_error: n % 2 === 1, output: n % 2 === 1 ? "FAILED tests/test_totals.py::test_timeout - TimeoutExpired" : "4 passed in 1.92s", truncated: false })],
    [900, (id) => emit(id, { type: "turn.ended", outcome: "success", summary: n % 2 === 1 ? "The export waits 30 s for the rate service. I lowered it to 5 s; one test still fails." : "The export returns at once when the rate service is down. The tests pass." })],
  ];
}

function terminalPrompt(n: number): string {
  const prompts = ["why does the export hang when there is no rates file?", "lower the timeout and run the tests again", "check the email caller too", "explain the retry loop in totals.py"];
  return prompts[n % prompts.length] ?? "go on";
}

function keepTyping(id: string, cwd: string, n = 0) {
  const run = runs.get(id);
  if (!run || run.state !== "running") return;
  const steps = terminalTurn(terminalPrompt(n), n, cwd);
  steps.push([9000, () => keepTyping(id, cwd, n + 1)]);
  play(id, steps);
}

function seedTerminals(a: Machine, v: Machine) {
  const cwd = "/home/dev/billing";
  const live = terminalRun("term-7f3a9c", a, "billing", 6, cwd);
  emit(live, { type: "session.started", model: "claude-opus-5-5", cwd, permission_mode: "default", claude_code_version: "2.4.0" });
  play(live, terminalTurn(terminalPrompt(0), 0, cwd), { instant: true });
  setTimeout(() => keepTyping(live, cwd, 1), 3000);

  const doneCwd = "/home/dev/web-shop";
  const done = terminalRun("term-21bd04", v, "web-shop", 50, doneCwd);
  virtualNow = Date.now() - 50 * 60_000;
  emit(done, { type: "session.started", model: "claude-opus-5-5", cwd: doneCwd, permission_mode: "default" });
  virtualNow = null;
  play(done, [...terminalTurn("list the routes that need the login cookie", 0, doneCwd), ...terminalTurn("now the feed upgrade", 2, doneCwd)], { instant: true });
  virtualNow = Date.now() - 30 * 60_000;
  emit(done, { type: "session.ended", outcome: "closed", reason: "the terminal session ended" });
  setState(done, "ended", "the session ended");
  virtualNow = null;
}


// A working implement run that keeps calling tools at random gaps up to maxGapMs, with new usage now and then.
function keepImplementing(id: string, maxGapMs: number, n = 0) {
  const run = runs.get(id);
  if (!run || !ACTIVITY_STATES.has(run.state)) return;
  const [name, input] = BUSY_TOOLS[Math.floor(Math.random() * BUSY_TOOLS.length)] ?? ["Grep", () => ({})];
  const call = `busy-${id}-${n}`;
  emit(id, { type: "tool.started", tool_use_id: call, name, input: input(n) });
  // The seeded run keeps its call open during the gap; every tenth Bash call runs for 70 s ("Running a command · 1m").
  const open = maxGapMs >= 1000 ? (name === "Bash" && n % 10 === 3 ? 70_000 : maxGapMs * 0.3) : 0;
  const finish = () => emit(id, { type: "tool.finished", tool_use_id: call, is_error: false, output: "ok", truncated: false });
  if (open === 0) finish();
  if (maxGapMs >= 1000 && n % 8 === 7) {
    const total = addTurnUsage(id, usage(4_000, 300, 0.04));
    emit(id, { type: "usage.updated", usage: total });
    updateRun(id, { usage: total });
  }
  if (open > 0) {
    setTimeout(() => {
      finish();
      setTimeout(() => keepImplementing(id, maxGapMs, n + 1), maxGapMs * 0.7 * Math.random());
    }, open);
    return;
  }
  setTimeout(() => keepImplementing(id, maxGapMs, n + 1), maxGapMs * (0.3 + 0.7 * Math.random()));
}

function busyRuns(count: number) {
  const repos = ["billing", "mobile-app", "web-shop", "design-system"];
  // The busy runs get machines of their own, so no machine holds more runs than it has slots.
  const pool: Machine[] = [];
  for (let i = 0; i < count; i++) {
    let m = pool.find((x) => x.active_runs.length < effectiveSlots(x));
    if (!m) {
      m = machine({ id: `m-busy-${pool.length + 1}`, hostname: `busy-${pool.length + 1}`, labels: ["linux"], repos, capacity: 8 });
      machines.push(m);
      tokens.set(m.id, randomBytes(24).toString("base64url"));
      pool.push(m);
    }
    const run = createRun({ kind: "ticket", repo: repos[i % repos.length] ?? "billing", ticket_number: 500 + i, model: "claude-opus-5-5" });
    place(run.id, m.id);
    updateRun(run.id, { state: "running", stage: "implement", ticket_title: `Busy run ${i + 1}` });
    keepImplementing(run.id, 300);
  }
  console.log(`MOCK_BUSY: ${count} working runs, about 5 tool calls per second each`);
}

if (process.env.MOCK_BIG === "1" && !noMachines) bigRun();
if (Number(process.env.MOCK_BUSY ?? 0) > 0 && !noMachines) busyRuns(Number(process.env.MOCK_BUSY));
if (process.env.MOCK_LONG === "1" && !noMachines) longRuns();

function longRuns() {
  const created = Date.now() - 3_600_000;
  const done = createRun({ kind: "prompt", repo: "billing", prompt: "Run every export one by one and list the slow ones", model: "claude-opus-5-5", labels: [], limits: {} }, created).id;
  if (atlas) place(done, atlas.id);
  virtualNow = created + 500;
  setState(done, "running", "session started");
  emit(done, { type: "session.started", model: "claude-opus-5-5", cwd: "/home/brt/runs/long/billing", permission_mode: "dontAsk", claude_code_version: "2.4.0" });
  emit(done, { type: "message.user", text: "Run every export one by one and list the slow ones.", source: "human" });
  emit(done, { type: "message.assistant", text: "I will run the 400 exports in a row." });
  for (let i = 0; i < 400; i++) {
    virtualNow = created + 1000 + i * 700;
    emit(done, { type: "tool.started", tool_use_id: `long-${i}`, name: "Bash", input: { command: `billing export --id ${i}` } });
    virtualNow += 400 + (i % 7) * 90;
    const output = i === 200 ? Array.from({ length: 5000 }, (_, k) => `export ${i} sample ${k}: ${(k * 7919) % 1000} us`).join("\n") : `export ${i}: ${(i * 37) % 900} us`;
    emit(done, { type: "tool.finished", tool_use_id: `long-${i}`, is_error: false, output, truncated: false });
  }
  emit(done, { type: "message.assistant", text: "Probe 200 printed every sample; the others are fast." });
  emit(done, { type: "turn.ended", outcome: "success", num_turns: 400, duration_ms: 400 * 700 });
  setState(done, "to_evaluate", "turn ended");
  virtualNow = null;

  const live = createRun({ kind: "prompt", repo: "billing", prompt: "Watch the export log and report each new line", model: "claude-opus-5-5", labels: [], limits: {} }, Date.now()).id;
  if (atlas) place(live, atlas.id);
  setState(live, "running", "session started");
  emit(live, { type: "session.started", model: "claude-opus-5-5", cwd: "/home/brt/runs/live/billing", permission_mode: "dontAsk", claude_code_version: "2.4.0" });
  emit(live, { type: "message.user", text: "Watch the export log and report each new line.", source: "human" });
  let n = 0;
  const timer = setInterval(() => {
    if (n >= 400) return clearInterval(timer);
    const id = `live-${n}`;
    emit(live, { type: "tool.started", tool_use_id: id, name: "Bash", input: { command: `tail -n 1 export.log # ${n}` } });
    emit(live, { type: "tool.finished", tool_use_id: id, is_error: false, output: `line ${n}`, truncated: false });
    n += 1;
    if (n % 10 === 0) emit(live, { type: "message.assistant", text: `${n} lines read, nothing slow yet.` });
  }, 1500);
  console.log(`MOCK_LONG: ${done} with a row of 400 tool calls, ${live} adds a call every 1.5 s`);
}

if (fleet) seedFleet();

function seedFleet() {
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)] as T;
  const prompts = [
    "Fix the flaky test in the scheduler",
    "Add a JSON output flag to the CLI",
    "Explain why the build is slow on CI",
    "Update the README install steps",
    "Find unused exports in the web package",
    "Make the error message for a missing token clearer",
    "Port the parser to the new event format",
    "Add a dark theme toggle",
    "Check the migration for data loss",
    "Write tests for the queue position",
  ];
  const finalStates: RunState[] = ["delivered", "discarded", "failed", "to_evaluate", "needs_attention", "delivered", "delivered", "discarded"];
  const total = 200;
  const queuedCount = 14;
  for (let i = 0; i < total; i++) {
    const age = (total - i) * 21 * 60_000 + Math.floor(rnd() * 60_000);
    const createdAt = Date.now() - age;
    const candidates = machines.filter((m) => m.enabled && m.repos.length > 0);
    const m = pick(candidates);
    const repo = pick(m.repos);
    const queued = i >= total - queuedCount;
    const labels = queued && i % 5 === 0 ? ["gpu", "a100"] : queued && i % 4 === 0 ? ["big-disk"] : [];
    const run = createRun({ kind: "prompt", repo: queued ? pick(["billing", "design-system", "web-shop", "search-service", "crm"]) : repo, prompt: `${pick(prompts)} (${i + 1})`, labels, limits: {} }, createdAt);
    if (queued) continue;
    place(run.id, m.id);
    const load = m.active_runs.filter((id) => id !== run.id).length;
    const live = m.online && load < m.capacity && i > total - queuedCount - 30 && rnd() < 0.5;
    let state: RunState = live ? pick(["running", "running", "preparing", "needs_input"] as const) : pick(finalStates);
    // Keeps the runs that wait for the user few, as they were when such runs held a slot.
    if (!live && !FINAL.has(state) && load >= Math.ceil(m.capacity / 2)) state = pick(["delivered", "discarded", "failed"] as const);
    virtualNow = createdAt + 60_000;
    updateRun(run.id, { state, usage: usage(Math.floor(rnd() * 90_000), Math.floor(rnd() * 6000), rnd() * 2) });
    virtualNow = null;
    m.active_runs = m.active_runs.filter((id) => id !== run.id);
    if (!NO_SLOT.has(state)) m.active_runs.push(run.id);
  }
  // Fill the slots of the working machines so the queue has to wait.
  for (const m of machines.filter((x) => x.online && x.enabled && !x.draining)) {
    while (m.active_runs.length < effectiveSlots(m)) {
      const run = createRun({ kind: "prompt", repo: pick(m.repos), prompt: pick(prompts), labels: [], limits: {} }, Date.now() - 5 * 60_000);
      place(run.id, m.id);
      updateRun(run.id, { state: "running" });
    }
  }
  schedule();
  console.log(`MOCK_FLEET: ${machines.length} machines, ${runs.size} runs`);
}

const nextPrState = (state: Run["pr_state"], checks: Run["pr_checks"]): Partial<Pick<RunChangeRequest, "state" | "checks">> =>
  state === undefined ? { state: "open", checks: "pending" } : checks === "pending" ? { checks: "passing" } : checks === "passing" ? { state: "merged" } : {};

// The runner reads the PR of a delivered run from time to time; here it moves one step at each read. A workspace run
// has one state per change request.
function advancePrs() {
  for (const run of runs.values()) {
    if (run.state === "delivered" && run.change_requests !== undefined) {
      const open = run.change_requests.filter((cr) => cr.state !== "merged" && cr.state !== "closed" && cr.not_found_since === undefined);
      if (open.length === 0) continue;
      updateRun(run.id, {
        change_requests: run.change_requests.map((cr) => (open.includes(cr) ? { ...cr, ...nextPrState(cr.state, cr.checks), checked_at: iso() } : cr)),
      });
      continue;
    }
    if (run.state !== "delivered" || !run.pr_url || run.pr_state === "merged" || run.pr_state === "closed") continue;
    if (run.pr_not_found_since) continue;
    const next: Partial<Run> =
      run.pr_state === undefined ? { pr_state: "open", pr_checks: "pending" }
      : run.pr_checks === "pending" ? { pr_checks: "passing" }
      : run.pr_checks === "passing" ? { pr_state: "merged" }
      : {};
    updateRun(run.id, { ...next, pr_checked_at: iso() });
  }
}
if (prMs > 0) setInterval(advancePrs, prMs);

if (process.env.MOCK_ADVICE === "1" && !seeded) {
  machines.push(machine({ id: "a-raven", hostname: "raven", repos: ["billing"], capacity: 2, sandbox: { gates: false, sessions: false, dedicated_user: false } }));
  for (const [i, cost] of [0.8, 1.2, 4.1, 2.4, 0.95, 3].entries()) {
    const done = createRun({ kind: "prompt", repo: "billing", prompt: `Finished run ${i + 1}`, labels: [], limits: {} }, Date.now() - (i + 1) * 24 * HOUR);
    updateRun(done.id, { state: "discarded", machine_id: "m-atlas", usage: usage(20_000, 2_000, cost) });
  }
  for (let i = 0; i < 5; i++) {
    const done = createRun({ kind: "ticket", repo: "billing", ticket_number: 12, labels: [], limits: { max_cost_usd: 12 } }, Date.now() - (i + 1) * 20 * HOUR);
    updateRun(done.id, { state: i < 2 ? "discarded" : "delivered", machine_id: "m-atlas", usage: usage(20_000, 2_000, 6 + i), ...(i < 2 ? {} : { branch: `feature/GH-12-${i}`, pr_url: `https://github.com/example/billing/pull/${40 + i}`, pr_state: "open" as const }) });
  }
}

if (seeded) schedule();
if (process.env.MOCK_ADVICE === "1" && seeded) {
  for (const r of runs.values()) if (r.state === "queued" && r.machine_id === null) runs.set(r.id, { ...r, updated_at: iso(Date.now() - 10 * 60_000) });
}

server.listen(port, "127.0.0.1", () => {
  console.log(`mock orchestrator on http://127.0.0.1:${port}`);
});
