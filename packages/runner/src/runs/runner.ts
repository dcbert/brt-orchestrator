import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentProblem, agentRefusal, AGENT_NOT_READY, AT_CAPACITY, DEFAULT_AGENT, COMMAND_SEEN, MEMORY, Id, SHUTTING_DOWN, SpoolState, BASE_NOT_FETCHED, BASE_MERGE_AT_WORK, forgeProjectOf, REMOTE_BRANCH_FOUND, runBranchProblem, PROTOCOL_VERSION, formatLogLine, type LogLevel as ProtocolLogLevel, PREFLIGHT_RUN_ERRORS, TYPED_PUSH_REFUSAL, isLocalProject, REPO_ALIAS_PATTERN, runExistsError, workHoldsSlot, type AgentName, type AgentRun, type Command, type Event, type MachineAgent, type Preflight, type RepoSandbox, type RunKind, type RunnerFrame, type ServerFrame, type Stage, type RepoRemote } from "@brt/protocol";
import { RESUME_FAILED, type SessionDriver, type StartSessionOptions } from "@brt/testkit";
import { createAcpDriver } from "../agents/acp-driver.ts";
import { ACP_NOTE } from "../agents/acp-driver.ts";
import { AcpMapper } from "../agents/acp-mapper.ts";
import type { LaunchAgent } from "../agents/agent-process.ts";
import { AGENT_PROFILES, agentSandboxNote, agentTitle, instructionPaths } from "../agents/profiles.ts";
import { createForge, createTracker, trackerRefusal, type ForgeOptions, type Tracker } from "../forge/adapters.ts";
import { DEFAULT_PREFLIGHT_INTERVAL_MS, type RunnerConfig } from "../config.ts";
import { batchEvents } from "../hub/event-guard.ts";
import { sessionBashTimeoutMs, sessionGateCommands } from "../gates/gates.ts";
import { claudePaths, quarantineDir, withLinkTargets } from "../workspace/guard.ts";
import { HubClient } from "../hub/hub-client.ts";
import { IdleDoctor } from "../setup/idle-doctor.ts";
import { ensureHookSecret, hookSocketPath, startHookListener, startHookSocket, type HookListener, type HookSocket } from "../session/hook-listener.ts";
import { MemoryQueries } from "../session/memory-tools.ts";
import { SessionMapper, openAfterResult, resumeFailedText } from "../session/mapping.ts";
import type { RepoMap } from "../workspace/repos.ts";
import { loadRecords, readRecord, saveRecord, type TicketRecord } from "./run-record.ts";
import { gateSandboxMode, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import { runnerCapabilities } from "./capabilities.ts";
import { bundledClaudeCodeVersion } from "../setup/claude-check.ts";
import { PREFLIGHT_TIMEOUT_MS, forServer, gatesChecks, runPreflight, type PreflightOptions } from "../setup/preflight.ts";
import { readOnlyShellNote } from "../session/read-only-shell.ts";
import { readEffectiveOrigin, repoRemote, repoRemotes } from "../workspace/repo-remote.ts";
import { Reverts } from "../delivery/revert.ts";
import { createSdkDriver } from "../session/sdk-driver.ts";
import { Spool } from "../hub/spool.ts";
import { TerminalSessions, isTerminalRun, terminalSessionsFile } from "../session/terminal.ts";
import { readWorkflowEnv } from "../workspace/workflow-env.ts";
import { checkPathSegment, createWorkspaceManager, removeTree, type WorkspaceManager } from "../workspace/workspace.ts";
import { workspaceNameOf, workspaceSessionCommands } from "./workspace-run.ts";
import { type LiveSession, type TicketRun, errorText, forgeOptions, type CommandResult, RESTORED, SHUT_DOWN, type Preparing, refusedByShutdown } from "./run-state.ts";
import { runForges } from "./run-forge.ts";
import { runGuards } from "./run-guard.ts";
import { runSetups } from "./run-setup.ts";
import { ticketComments } from "./ticket-comment.ts";
import { runDelivery } from "./run-delivery.ts";
import { runPush } from "./run-push.ts";
import { runMerge } from "./run-merge.ts";
import { runPreparation } from "./run-prepare.ts";
import { runRounds } from "./run-rounds.ts";
import { forgeQuestions } from "./forge-questions.ts";
import { fileReads } from "./file-reads.ts";
import { changeReads } from "./change-reads.ts";
import { sweepKept } from "../delivery/kept-files.ts";
import { SESSION_HOME_DIR, makeSessionHome, removeSessionHomes, type SessionHomeLimits } from "../sandbox/session-home.ts";
import { sessionCleanup } from "./session-cleanup.ts";

export const RUNNER_VERSION = "0.2.0";
export const RETENTION_SWEEP_MS = 60 * 60_000;
const SHUTDOWN_WAIT_MS = 5_000;
// For a session of another agent, when the runner ends. Its sandbox ends with the runner in any case.
const SHUTDOWN_SESSION_MS = 10_000;
// The longest time that the events of another agent keep everything else in the runner waiting.
const PUMP_SLICE_MS = 10;
// Deleting a spool file and starting it again costs several fsyncs, so a run at work keeps its file between two events.
const SPOOL_DROP_MS = 2_000;
const GATES_CHECK_MS = 15_000;
const AGENTS_CHECK_MS = 60_000;
export const STOP_INTERRUPT_WAIT_MS = 4_000;
const bashTimeoutNote = (ms: number | null): string =>
  ms === null
    ? "A Bash command that runs longer than the Bash timeout is killed, so pass a `timeout` (at most 600000 ms) for a long gate command."
    : `A Bash command that runs longer than the Bash timeout is killed (exit 143). The Bash timeout is ${ms} ms, and a \`timeout\` that you pass is not raised above it.`;
export const SANDBOXED_SHELL_NOTE =
  "Bash runs in a sandbox and may run any command, but not in the background. It can write only inside the clone and $BRT_OUT, has no network (so npm install of a new package fails), and cannot change .claude, .mcp.json or the kit files. git add, git restore and git stash work; git commit, branches, tags, git config and push fail. The runner makes the commit from the files of the clone, so what you stage does not change what is delivered. The home folder is hidden except the tool folders, which are read-only or caches. While a command runs, the sandbox puts entries in the clone (.bashrc, .gitconfig, .idea, .vscode and similar), which git ignores: leave them alone and do not delete them.";

const HAS_GATES = "when one cannot run here, say so in one line and go on; it is not an open question and not a reason to call the change untested.";

/** What the runner checks itself after a turn. `network` false: the gates of that repo run without it. */
export function gatesNote(repos: readonly { repo?: string; gates: boolean; network: boolean }[]): string {
  const list = (some: typeof repos) => some.map(({ repo }) => repo).join(", ");
  const checked = repos.filter((one) => one.gates);
  const bare = repos.filter((one) => !one.gates);
  if (checked.length === 0) return "This run has no gates, so nobody runs a check after your turn: test the change here as far as you can, and say what you could not test.";
  const offline = checked.filter((one) => !one.network);
  const net = offline.length === 0 ? "with the network" : offline.length === checked.length ? "without the network" : `with the network, except those of ${list(offline)}`;
  const which = bare.length === 0 ? "every gate" : `the gates of ${list(checked)}`;
  const rest = bare.length === 0 ? "" : ` ${list(bare)} ${bare.length === 1 ? "has" : "have"} no gates, so nobody checks a change there after you: say what you could not test.`;
  return `After your turn the runner itself runs ${which} on your change, ${net}: ${HAS_GATES}${rest}`;
}

export const SESSION_HOME_NOTE =
  "$HOME is a folder of this session: the packages that the setup downloaded are in its caches (for example $HOME/.cache), as a copy that you may write and that the gates never read.";

export const GIT_INDEX_NOTE =
  "Bash also runs git add, git restore (without --source) and git stash. git commit, branches and push are not for you: the runner makes the commit from the files of the clone, so what you stage does not change what is delivered.";

export type LogLevel = ProtocolLogLevel;

export interface RunnerOptions {
  config: RunnerConfig;
  repos: RepoMap;
  // Defaults to the Claude Agent SDK driver. Tests pass the fake driver from @brt/testkit.
  driver?: SessionDriver;
  // The coding agents besides Claude. Absent: Claude only.
  agents?: {
    launch: LaunchAgent;
    // What the hello says of them. Read at each hello and before each start.
    list: () => readonly MachineAgent[];
    // Looks again: every minute and with each preflight.
    check?: () => Promise<readonly MachineAgent[]>;
  };
  // Folder whose kit files (.claude/agents, .claude/skills, AGENTS.md, CLAUDE.md) each run workspace gets.
  kit_root?: string | null;
  // Folder with agent-docs/workflow.env, gates.json and hooks/commit-msg, for ticket runs. Defaults to kit_root.
  workspace_root?: string | null;
  // The GitHub CLI, used when workflow.env names no other forge or tracker. Defaults to "gh" on PATH.
  gh?: string;
  // The GitLab CLI, used when FORGE is gitlab. Defaults to "glab" on PATH.
  glab?: string;
  // The Atlassian twg CLI, used when TRACKER=jira. Defaults to "twg" on PATH.
  twg?: string;
  // Defaults to git clones under state_dir/runs.
  workspaces?: WorkspaceManager;
  // Time between two workspace retention sweeps. Defaults to RETENTION_SWEEP_MS.
  sweep_ms?: number;
  // How long the end of the runner waits for a session of another agent. Defaults to SHUTDOWN_SESSION_MS.
  shutdown_session_ms?: number;
  // How long a stop in the middle of a turn waits for the result of its interrupt. Defaults to STOP_INTERRUPT_WAIT_MS.
  stop_interrupt_wait_ms?: number;
  // How long a command waits for the processes of a killed session to end. Default COMMAND_WAIT_MS.
  session_gone_wait_ms?: number;
  // The limits of the home folder of a session. Default SESSION_HOME_LIMITS.
  session_home_limits?: Partial<SessionHomeLimits>;
  // How long a memory tool waits for the server. Default MEMORY_TIMEOUT_MS.
  memory_timeout_ms?: number;
  // How long the redaction of a file that a person reads may take. Default REDACT_TIMEOUT_MS.
  file_redact_timeout_ms?: number;
  file_redact_script?: URL;
  // Trackers by TRACKER name that come before the built-in ones. Tests pass a fake tracker here.
  trackers?: Readonly<Record<string, Tracker>>;
  // The Claude Code check of the preflight. Default: claudeCheck with the SDK's binary. Tests pass a stub.
  claude_check?: PreflightOptions["claude_check"];
  // Time between two looks of the idle doctor. Defaults to DOCTOR_CHECK_MS.
  doctor_check_ms?: number;
  // Time between two looks at gates.json for the preflight. Defaults to GATES_CHECK_MS.
  gates_check_ms?: number;
  // Time between two looks at the other coding agents. Defaults to AGENTS_CHECK_MS.
  agents_check_ms?: number;
  // What confines the commands of a run. Absent or null: nothing (resolveSandbox decides at start).
  sandbox?: ResolvedSandbox | null;
  // Names of BRT_SETUP_ENV that setup steps also get (parseSetupEnvNames).
  setup_env?: readonly string[];
  hub?: { heartbeatMs?: number; backoffMinMs?: number; backoffMaxMs?: number; authBackoffMinMs?: number; authBackoffMaxMs?: number };
  log?: (level: LogLevel, message: string, runId?: string) => void;
}

export interface Runner {
  start(): void;
  stop(): Promise<void>;
  activeRuns(): string[];
  // Port of the hook listener once it listens; null when it is off or could not start.
  hookPort(): Promise<number | null>;
  // The path of the hook socket, once it listens; null when it does not.
  hookSocket(): Promise<string | null>;
}
const CLOSED_URL_AUTOMATIC = "closed_url is only for a delivery that a person approved";
type SessionCommand = Extract<Command, { type: "session.start" | "session.send" }>;

export function createRunner(options: RunnerOptions): Runner {
  const { config, repos } = options;
  const sandbox = options.sandbox ?? null;
  const driver = options.driver ?? createSdkDriver(sandbox?.sessions ? sandbox.context : null);
  const agentDrivers = new Map<AgentName, SessionDriver>([["claude", driver]]);
  if (options.agents) for (const profile of Object.values(AGENT_PROFILES)) agentDrivers.set(profile.name, createAcpDriver(options.agents.launch, profile));
  // Why this runner does not start a session of this agent for this run, or null.
  const agentRefused = (agent: AgentName, run: AgentRun): { error: string; code?: string } | null => {
    const refusal = agentRefusal(agent, run);
    if (refusal !== null) return { error: refusal };
    const problem = agentProblem(agent, { agents: options.agents?.list() });
    return problem === null ? null : { error: `machine ${config.machine_id} cannot run ${agentTitle(agent)}: ${problem}`, code: AGENT_NOT_READY };
  };
  const log = options.log ?? ((level: LogLevel, message: string, runId?: string) => console.error(formatLogLine(level, message, runId)));
  const workspaceRoot = options.workspace_root === undefined ? (options.kit_root ?? null) : options.workspace_root;
  const tools = { gh: options.gh ?? "gh", glab: options.glab ?? "glab", twg: options.twg ?? "twg" };
  const trackerFor = (name: string | undefined, trackerOptions: ForgeOptions = {}): Tracker | { error: string } => {
    const given = options.trackers;
    return given && name !== undefined && Object.hasOwn(given, name) ? (given[name] as Tracker) : createTracker(name, tools, trackerOptions);
  };
  const capabilities = (): string[] => {
    const facts = { ticket: false, reads_keys: false, lists_tickets: false, workspace: workspaceName() !== null, preflight: config.preflight !== undefined, install: config.install };
    if (!workspaceRoot || !existsSync(join(workspaceRoot, "agent-docs", "workflow.env"))) return runnerCapabilities(facts);
    try {
      const info = readWorkflowEnv(workspaceRoot, config.tracker);
      if (trackerRefusal(info) !== null) return runnerCapabilities(facts);
      const tracker = trackerFor(info.tracker);
      facts.reads_keys = !("error" in tracker) && tracker.reads_keys;
      facts.lists_tickets = !("error" in tracker) && tracker.list !== undefined;
    } catch {
      // A workflow.env that cannot be read: a ticket run says why.
    }
    return runnerCapabilities({ ...facts, ticket: true });
  };
  // The REPOS aliases a workspace run can pick; null when workflow.env cannot be read or holds an alias that is not valid.
  const workspaceAliases = (): string[] | null => {
    if (!workspaceRoot) return null;
    try {
      const aliases = readWorkflowEnv(workspaceRoot).repos.filter((repo) => !isLocalProject(repo.project)).map((repo) => repo.alias);
      return aliases.every((alias) => REPO_ALIAS_PATTERN.test(alias)) ? aliases : null;
    } catch {
      return null;
    }
  };
  const workspaceName = (): string | null => (workspaceRoot ? workspaceNameOf(workspaceRoot, config.workspace_name) : null);
  mkdirSync(config.state_dir, { recursive: true, mode: 0o700 });
  const spool = new Spool(join(config.state_dir, "spool"), config.machine_id, { log, drop_after_ms: SPOOL_DROP_MS });
  const quarantine = quarantineDir(config.state_dir);
  const workspaces =
    options.workspaces ??
    createWorkspaceManager({
      state_dir: config.state_dir,
      kit_root: options.kit_root ?? null,
      skills_root: workspaceRoot,
      fetch_timeout_ms: config.fetch_timeout_ms,
      log,
      on_removed: (runDir) => sandbox?.context.net_release?.(runDir),
    });
  // Prompt runs with their one live session.
  const active = new Map<string, LiveSession>();
  // Runs answered ok whose workspace is still being prepared (for a ticket run: until its setup finished).
  // They are reported in active_runs, count against capacity and are never swept. stopped: why the run was
  // stopped meanwhile.
  const preparing = new Map<string, Preparing>();
  // Ticket runs with a workspace on this machine, with or without a live session.
  const tickets = new Map<string, TicketRun>();
  for (const record of loadRecords(workspaces.runs_dir)) tickets.set(record.run_id, ticketRun(record));
  let sweepTimer: NodeJS.Timeout | null = null;
  // current: the preflight that runs now. asked: a person asked for one (preflight.run) and it has not ended.
  const preflight: { last: Preflight | null; unsent: boolean; current: Promise<boolean> | null; asked: boolean; timer: NodeJS.Timeout | null } = {
    last: null,
    unsent: false,
    current: null,
    asked: false,
    timer: null,
  };
  let gatesTimer: NodeJS.Timeout | null = null;
  let agentsTimer: NodeJS.Timeout | null = null;
  // What the last hello said of the other coding agents.
  let agentsTold: string | null = null;
  let doctorUnsent = false;
  const doctor =
    config.idle_doctor === undefined
      ? null
      : new IdleDoctor({
          enabled: config.idle_doctor,
          ...(options.doctor_check_ms === undefined ? {} : { check_ms: options.doctor_check_ms }),
          doctor: {
            repos,
            workspace_root: workspaceRoot,
            kit_root: options.kit_root ?? null,
            state_dir: config.state_dir,
            sandbox,
            setup_env: options.setup_env ?? [],
            fetch_timeout_ms: config.fetch_timeout_ms,
            on_removed: (runDir) => sandbox?.context.net_release?.(runDir),
          },
          // An open session whose turn has ended waits for a person and may do so for days, so it does not count.
          idle: () =>
            hub.isReady && !shuttingDown && inFlight.size === 0 && slotsInUse() === 0 && reverts.busy().length === 0 && ![...tickets.values()].some((run) => run.commenting !== null),
          changed: () => {
            doctorUnsent = true;
            if (hub.isReady) hub.send(heartbeat());
          },
          log,
        });
  const { results, refused } = loadResults(join(config.state_dir, "commands.jsonl"));
  const inFlight = new Map<string, Promise<CommandResult>>();
  // Results that found the link down. Sent again after the next welcome.
  const unsent = new Map<string, CommandResult>();
  // The version the SDK runs, known before the first session; a session's init message replaces it.
  let claudeCodeVersion: string | undefined = bundledClaudeCodeVersion();
  // Set by stop(): work cut short by the shutdown is not reported as done, so a re-sent command runs it again.
  let shuttingDown = false;
  // Set when stop() returns: a step that ignored the abort signal must not write a result after that.
  let closed = false;
  // The launches of prompt runs, whose run.start is answered before they end.
  const launches = new Set<Promise<void>>();
  const terminal =
    (config.hook_port === null || config.hook_port === undefined) && config.hook_socket !== true
      ? null
      : new TerminalSessions({
          repos,
          own_roots: [workspaces.runs_dir, config.state_dir],
          hook_all: config.hook_all ?? false,
          file: terminalSessionsFile(config.state_dir),
          emit: (runId, sessionId, agentId, event) => emitFor(runId, sessionId, agentId, event, "terminal"),
          announce: (frame) => void hub.send(frame),
          log,
          home: process.env.HOME ?? homedir(),
          env: process.env,
        });
  let hookListener: HookListener | null = null;
  let hookStarted: Promise<number | null> = Promise.resolve(null);
  let hookSocket: HookSocket | null = null;
  let socketStarted: Promise<string | null> = Promise.resolve(null);

  const instance = randomUUID();
  // Where each repo is on the forge, read once at start (a git call per repo), so a hello never waits for git.
  let remotes: RepoRemote[] = [];
  const hub = new HubClient({
    server_url: config.server_url,
    token: config.token,
    ...options.hub,
    log,
    hello: () => {
      const hello: Extract<RunnerFrame, { type: "hello" }> = {
        type: "hello",
        protocol: PROTOCOL_VERSION,
        machine_id: config.machine_id,
        hostname: config.hostname,
        runner_version: RUNNER_VERSION,
        labels: config.labels,
        repos: [...repos.keys()],
        capacity: config.capacity,
        capabilities: capabilities(),
        instance,
      };
      const name = workspaceName();
      if (name !== null && hello.capabilities.includes("ticket")) {
        hello.workspace = name;
        const aliases = workspaceAliases();
        if (aliases !== null) hello.workspace_repos = aliases;
      }
      if (remotes.length > 0) hello.repo_remotes = remotes;
      if (claudeCodeVersion) hello.claude_code_version = claudeCodeVersion;
      if (options.agents) agentsTold = JSON.stringify(options.agents.list());
      if (options.agents) hello.agents = [{ name: "claude", ...(claudeCodeVersion ? { version: claudeCodeVersion } : {}), ready: true }, ...options.agents.list().filter(({ name }) => name !== "claude")];
      const confined = { gates: sandbox?.gates != null, sessions: sandbox?.sessions === true, dedicated_user: config.dedicated_user === true, ...gateSandboxMode(sandbox) };
      if (confined.gates || confined.sessions || confined.dedicated_user) hello.sandbox = confined;
      if (preflight.last !== null) hello.preflight = preflight.last;
      preflight.unsent = false;
      if (doctor !== null) hello.doctor = doctor.report();
      doctorUnsent = false;
      hello.spools = spoolStates();
      return hello;
    },
    heartbeat: () => heartbeat(),
    onReady: () => {
      // The server makes the run of a terminal session from its frame, so the frame goes before its events.
      if (terminal) {
        const pending = new Set(spool.pending().map((envelope) => envelope.run_id));
        for (const frame of terminal.frames()) hub.send(frame);
        for (const frame of terminal.endedFrames()) {
          if (pending.has(frame.run_id)) hub.send(frame);
          else terminal.forget(frame.run_id);
        }
      }
      for (const events of batchEvents(spool.pending())) hub.send({ type: "events", events });
      for (const [commandId, result] of [...unsent]) answer(commandId, result);
      // A preflight that ended after the hello and before the welcome would otherwise wait for the first heartbeat.
      if (preflight.unsent || doctorUnsent) hub.send(heartbeat());
    },
    onFrame: (frame) => onFrame(frame),
  });

  const memory = new MemoryQueries((frame) => hub.serverSays(MEMORY) && hub.send(frame), options.memory_timeout_ms);

  function spoolStates(): SpoolState[] {
    // Per run the sessions of which an end is still on its way: true when it is the end of the session itself.
    const ends = new Map<string, Map<string, boolean>>();
    for (const { run_id, session_id, event } of spool.pending()) {
      if (session_id === null || (event.type !== "turn.ended" && event.type !== "session.ended")) continue;
      const known = ends.get(run_id) ?? new Map<string, boolean>();
      ends.set(run_id, known.set(session_id, event.type === "session.ended"));
    }
    return spool.firstSeqs().flatMap((first) => {
      const sessions = new Map<string, boolean>();
      for (const { mapper, openSends } of tickets.get(first.run_id)?.sessions ?? []) if (mapper.session_id !== null) sessions.set(mapper.session_id, openSends.length > 0);
      for (const [id, closed] of ends.get(first.run_id) ?? []) if (closed || sessions.has(id)) sessions.set(id, true);
      const state = sessions.size === 0 ? first : { ...first, sessions: [...sessions].map(([session_id, working]) => ({ session_id, working })) };
      // The name of a foreign file in the folder must not make the server refuse the hello.
      const parsed = SpoolState.safeParse(state);
      return parsed.success ? [parsed.data] : [];
    });
  }

  // At work, or its result still waits for the server.
  const deliveringRuns = (): string[] => [
    ...new Set([
      ...[...tickets.values()].flatMap((run) => (run.delivering ? [run.record.run_id] : [])),
      ...spool.pending().flatMap(({ run_id, event }) => (event.type === "delivery.finished" ? [run_id] : [])),
    ]),
  ];

  function heartbeat(): Extract<RunnerFrame, { type: "heartbeat" }> {
    const frame: Extract<RunnerFrame, { type: "heartbeat" }> = { type: "heartbeat", ts: new Date().toISOString(), active_runs: [...knownRuns(), ...(terminal?.runIds() ?? [])].filter((runId) => !spool.unreadable(runId)), delivering: deliveringRuns() };
    const unreadable = spool.unreadableRuns().filter((runId) => Id.safeParse(runId).success);
    if (unreadable.length > 0) frame.unreadable = unreadable;
    if (preflight.unsent && preflight.last !== null) {
      frame.preflight = preflight.last;
      preflight.unsent = false;
    }
    if (doctorUnsent && doctor !== null && hub.isReady) {
      frame.doctor = doctor.report();
      doctorUnsent = false;
    }
    return frame;
  }

  // Reports only: a failed check never stops the runner or a run. The interval and a person's request both come here,
  // so they run the same checks and never two at once. Resolves true when a new preflight was made.
  function runPreflightNow(): Promise<boolean> {
    if (preflight.current !== null) return Promise.resolve(false);
    if (shuttingDown) return Promise.resolve(false);
    const current = preflightOnce().finally(() => {
      preflight.current = null;
    });
    preflight.current = current;
    return current;
  }

  async function preflightOnce(): Promise<boolean> {
    try {
      const report = await runPreflight({
        repos,
        workspace_root: workspaceRoot,
        state_dir: config.state_dir,
        tools,
        tracker_for: (name, trackerOptions) => trackerFor(name, trackerOptions),
        sandbox,
        ...(options.claude_check ? { claude_check: options.claude_check } : {}),
        ...(options.agents?.check ? { agents_check: options.agents.check } : {}),
        timeout_ms: Math.min(config.fetch_timeout_ms, PREFLIGHT_TIMEOUT_MS),
        ...(config.preflight?.ticket !== undefined ? { ticket: config.preflight.ticket } : {}),
        ...(config.tracker !== undefined ? { tracker: config.tracker } : {}),
      });
      const failed = report.checks.filter((item) => item.status === "failed" || item.status === "warn");
      for (const item of failed) log("warn", `preflight ${item.id}${item.repo !== undefined ? ` ${item.repo}` : ""}: ${item.detail ?? item.message}`);
      if (failed.length === 0) log("info", `preflight: ${report.checks.length} checks, no problem found`);
      preflight.last = forServer(report);
      preflight.unsent = true;
      // Not sent (no welcome yet, or offline): a later heartbeat or the next hello carries it.
      if (!hub.send(heartbeat())) preflight.unsent = true;
      tellAgents();
      return true;
    } catch (err) {
      log("warn", `the preflight stopped: ${errorText(err)}`);
      return false;
    }
  }

  // Only a hello tells the server of the agents, and only it places a run on a worker whose agent is ready.
  function tellAgents(): void {
    if (agentsTold !== null && JSON.stringify(options.agents?.list()) !== agentsTold) hub.greetAgain("the coding agents of this worker changed");
  }

  async function refreshAgents(): Promise<void> {
    try {
      await options.agents?.check?.();
      if (!shuttingDown) tellAgents();
    } catch (err) {
      log("warn", `the check of the coding agents stopped: ${errorText(err)}`);
    }
  }

  // gates.json can change at any time and a run reads it anew, so the page must not wait for the next preflight.
  function refreshGates(): void {
    const last = preflight.last;
    if (last === null || preflight.current !== null) return;
    const now = new Map(forServer({ ...last, checks: gatesChecks(repos, workspaceRoot, sandbox) }).checks.map((item) => [item.repo, item]));
    const checks = last.checks.map((item) => (item.id === "gates" ? (now.get(item.repo) ?? item) : item));
    if (JSON.stringify(checks) === JSON.stringify(last.checks)) return;
    log("info", "agent-docs/gates.json changed: its checks were made again");
    preflight.last = { ...last, checks };
    preflight.unsent = true;
    if (!hub.send(heartbeat())) preflight.unsent = true;
  }

  // A preflight that a person asked for. One that runs already started before the request, so it may miss a fix made
  // since: wait for it, then run a new one. The answer carries fixed texts only; the details are in this log.
  async function preflightOnDemand(frame: Extract<ServerFrame, { type: "preflight.run" }>): Promise<void> {
    const reply = (code?: "no_preflight" | "busy" | "shutting_down" | "stopped"): void => {
      hub.send(code === undefined ? { type: "preflight.run", request_id: frame.request_id, ok: true } : { type: "preflight.run", request_id: frame.request_id, ok: false, code, error: PREFLIGHT_RUN_ERRORS[code] });
    };
    if (!config.preflight) return reply("no_preflight");
    if (preflight.asked) return reply("busy");
    preflight.asked = true;
    try {
      while (preflight.current !== null) await preflight.current;
      if (shuttingDown) return reply("shutting_down");
      log("info", "preflight: asked for by the server");
      reply((await runPreflightNow()) ? undefined : "stopped");
    } finally {
      preflight.asked = false;
    }
  }

  function ticketRun(record: TicketRecord): TicketRun {
    // A crash can come after the end of a round was spooled and before the record was saved. The server asks for that
    // round until the spool reaches it, and it must not run twice.
    const spooled = spool.pending().flatMap(({ run_id, event }) => (run_id === record.run_id && event.type === "gates.finished" ? [event.round] : []));
    return {
      record,
      sessions: new Set(),
      rounds: new Map([...record.rounds_done, ...spooled].map((round) => [round, "done"])),
      chain: Promise.resolve(),
      starting: null,
      busy: 0,
      delivering: false,
      merging: false,
      merging_base: new Map(),
      commenting: null,
      abort: new AbortController(),
      deliveryStop: new AbortController(),
      stopped: false,
    };
  }

  const knownRuns = (): string[] => [...new Set([...active.keys(), ...preparing.keys(), ...tickets.keys()])];

  // The parts of the runner. Each gets only its port, and a part comes after the parts it takes something from.
  const cleanup = sessionCleanup({ sandbox, emitFor, persist, ...(options.session_gone_wait_ms === undefined ? {} : { command_wait_ms: options.session_gone_wait_ms }) });
  const { beforeRound, afterRound, tamperedNow, afterBash, markTampered, guardIn, afterWorkspaceRound } = runGuards({ sandbox, quarantine, emitFor, persist, stopSession, log });
  const { runForge, workflowInfo, workflowForge, repoForge } = runForges({ workspaceRoot, repos, tools, log });
  const { warnNotOpened, runSetup, setupSteps, stepPlace, repoPlace } = runSetups({ sandbox, setup_env: options.setup_env ?? [], emitFor, shuttingDown: () => shuttingDown });
  const { warnUnfetched, agentContextOf, planTicket, planWorkspace, prepareWorkspaceTicket, prepareTicket, planTask, prepareTask } = runPreparation({ config, repos, workspaceRoot, tools, sandbox, workspaces, trackerFor, emitFor, preparing, tickets, ticketRun, enqueue, beforeRound, afterRound, runSetup });
  const { startRound, repeatRound } = runRounds({ sandbox, spool, quarantine, emitFor, persist, enqueue, shuttingDown: () => shuttingDown, tamperedNow, beforeRound, afterRound, guardIn, afterWorkspaceRound, warnNotOpened, setupSteps, stepPlace, repoPlace });
  const { reportPr, lookupTicket, listTickets, readProtection } = forgeQuestions({ config, repos, tools, hub, answer, tickets, workspaceName, trackerFor, planTicket, runForge, repoForge, workflowForge, workflowInfo });
  const { refuseDelivery, takeDelivery, startDelivery, startWorkspaceDelivery, startKeep } = runDelivery({ state_dir: config.state_dir, kept_change_days: config.kept_change_days ?? null, repos, workspaceRoot, emitFor, persist, enqueue, tamperedNow, runForge, repoForge, spool });
  const pushBranchCommand = runPush({ repos, workspaceRoot, emitFor, persist, enqueue, tamperedNow, runForge, repoForge, spool });
  const { startMerge, repeatMerge, repairBaseCheckout, mergeBaseOnce } = runMerge({ repos, workspaceRoot, emitFor, persist, enqueue, tamperedNow, runForge, repoForge, markTampered, quarantine, shuttingDown: () => shuttingDown });
  const { commentOnce } = ticketComments({ trackerFor, persist, emitFor, workspaces });
  const readChange = changeReads({ state_dir: config.state_dir, send: (answer) => void hub.send(answer), log });
  const readFile = fileReads({ ticketOf, tamperedNow, send: (answer) => void hub.send(answer), log, redactTimeoutMs: options.file_redact_timeout_ms, redactScript: options.file_redact_script });

  const reverts = new Reverts({
    workspaces,
    source: (alias) => repos.get(alias),
    own: async (alias) => {
      const path = repos.get(alias);
      const origin = path === undefined ? undefined : await readEffectiveOrigin(path);
      if (origin === undefined || !("origin" in origin)) return null;
      const project = forgeProjectOf(repoRemote(alias, workflowInfo(), origin));
      return project === null ? null : { project, origin: origin.origin };
    },
    forge: async (project) => createForge(project.forge, tools, forgeOptions(project.host, workflowInfo()?.forge_host !== undefined ? "FORGE_HOST" : "origin")),
    hook: workspaceRoot ? join(workspaceRoot, "agent-docs", "hooks", "commit-msg") : null,
    emit: (runId, event) => emitFor(runId, null, null, event),
    log,
  });

  // Runs that hold a slot of this machine: preparing, a live session, or gates or a delivery at work.
  function busyRuns(): Set<string> {
    const busy = new Set([...active.keys(), ...preparing.keys()]);
    for (const [runId, run] of tickets) if (run.sessions.size > 0 || run.busy > 0) busy.add(runId);
    return busy;
  }

  // Runs that hold a slot by the server's rule: an idle session (the run waits for the human) holds none.
  function slotsInUse(): number {
    const turnOpen = (live: LiveSession | undefined): boolean => live !== undefined && live.openSends.length > 0;
    return knownRuns().filter((runId) => {
      const run = tickets.get(runId);
      return workHoldsSlot({
        preparing: preparing.has(runId),
        turn_open: turnOpen(active.get(runId)) || [...(run?.sessions ?? [])].some(turnOpen),
        chain_busy: (run?.busy ?? 0) > 0,
      });
    }).length;
  }

  function emitFor(runId: string, sessionId: string | null, agentId: string | null, event: Event, runKind?: RunKind): void {
    if (spool.unreadable(runId)) return;
    const envelope = spool.append({ machine_id: config.machine_id, run_id: runId, session_id: sessionId, agent_id: agentId, ...(runKind === undefined ? {} : { run_kind: runKind }), event });
    hub.send({ type: "events", events: [envelope] });
  }

  function emit(live: LiveSession, agentId: string | null, event: Event): void {
    emitFor(live.run_id, live.mapper.session_id, agentId, event);
  }

  function releasePrompt(live: LiveSession): void {
    if (live.heldPrompt === null) return;
    emit(live, null, { type: "message.user", text: live.heldPrompt, source: live.promptSource });
    live.heldPrompt = null;
  }

  function end(live: LiveSession, outcome: "stopped" | "error" | "closed", reason?: string): void {
    if (live.ended) return;
    live.ended = true;
    if (live.wallTimer) clearTimeout(live.wallTimer);
    live.stopping?.settle();
    releasePrompt(live);
    for (const held of live.mapper.flushHeld()) emit(live, held.agent_id, held.event);
    const cut = live.mapper.cutTurnUsage();
    if (cut) emit(live, null, { type: "usage.updated", usage: cut });
    const event: Event = { type: "session.ended", outcome };
    if (reason) event.reason = reason;
    emit(live, null, event);
    if (live.ticket) {
      live.ticket.sessions.delete(live);
      forgetSession(live.ticket, live.mapper.session_id);
      void cleanup.ended(live.ticket);
    } else active.delete(live.run_id);
    workspaces.touch(live.run_id);
  }

  const knownSession = ({ record }: TicketRun, id: string | null): boolean =>
    id !== null && [...(record.sessions ?? []).map((one) => one.session_id), ...(record.implement_sessions ?? []), ...(record.plan_sessions ?? [])].includes(id);

  async function pump(live: LiveSession): Promise<void> {
    // Each event is flushed to the disk, and another agent can send thousands of them at once.
    const other = live.agent !== "claude";
    let since = performance.now();
    const breathe = async (): Promise<void> => {
      if (performance.now() - since < PUMP_SLICE_MS) return;
      await new Promise((resolve) => setImmediate(resolve));
      since = performance.now();
    };
    try {
      for await (const message of live.session.messages) {
        if (other) await breathe();
        if (live.ended) continue;
        if (message.type === ACP_NOTE) {
          emit(live, null, { type: "log", level: "warn", message: String(message.text) });
          continue;
        }
        // The driver starts over without the conversation: it reads the full instruction.
        if (message.type === RESUME_FAILED) live.heldPrompt = live.fullPrompt;
        const events = live.mapper.map(message);
        if (live.agent !== "claude" && live.ticket && events.some(({ event }) => event.type === "session.started") && knownSession(live.ticket, live.mapper.session_id)) {
          // No event of this session may look like one of the other.
          live.mapper.session_id = null;
          throw new Error(`${agentTitle(live.agent)} gave its session the id of an earlier session of this run`);
        }
        for (const mapped of events) {
          if (other) await breathe();
          if (other && live.ended) break;
          if (mapped.event.type === "session.started" && live.stage) {
            mapped.event.stage = live.stage;
            mapped.event.read_only = live.read_only;
          } else if (mapped.event.type === "session.started" && live.read_only) mapped.event.read_only = true;
          // The turn a stop interrupted is not finished work: only its usage goes out, then the session ends.
          if (live.stopping && mapped.event.type === "turn.ended") {
            live.stopping.settle();
            continue;
          }
          emit(live, mapped.agent_id, mapped.event);
          if (mapped.event.type === "turn.ended") live.openSends = openAfterResult(live.openSends, message);
          if (mapped.event.type === "session.started") {
            claudeCodeVersion = live.mapper.claude_code_version ?? claudeCodeVersion;
            releasePrompt(live);
            if (live.ticket && live.stage && live.mapper.session_id) {
              const sessions = (live.ticket.record.sessions ??= []);
              sessions.push({ session_id: live.mapper.session_id, stage: live.stage });
              if (live.stage === "implement") (live.ticket.record.implement_sessions ??= []).push(live.mapper.session_id);
              if (live.stage === "prepare") (live.ticket.record.plan_sessions ??= []).push(live.mapper.session_id);
              persist(live.ticket);
            }
          }
        }
      }
      end(live, "error", `the ${agentTitle(live.agent)} session ended without a stop`);
    } catch (err) {
      end(live, "error", errorText(err));
      // The error may be of the mapping, with the agent still at work.
      if (live.agent !== "claude") await live.session.stop().catch((cause: unknown) => log("warn", `run ${live.run_id}: the session could not be stopped: ${errorText(cause)}`, live.run_id));
    }
  }

  async function stopSession(live: LiveSession, reason?: string, outcome: "stopped" | "closed" = "stopped"): Promise<void> {
    end(live, outcome, reason);
    await live.session.stop();
  }

  // A stop with a turn open interrupts it first: Claude Code answers an interrupt with a result that carries the
  // session totals and cost, which a plain stop loses. The wait is bounded, then the session stops anyway: the SDK's
  // interrupt() waits for Claude Code's answer with no timeout, so it is not awaited on its own.
  async function interruptThenStop(live: LiveSession, reason?: string): Promise<void> {
    if (!live.ended && live.openSends.length > 0) {
      if (!live.stopping) {
        let settle = () => {};
        const done = new Promise<void>((resolve) => (settle = resolve));
        live.stopping = { done, settle };
        Promise.resolve()
          .then(() => live.session.interrupt())
          .catch((err: unknown) => {
            log("warn", `run ${live.run_id}: the interrupt before the stop failed: ${errorText(err)}`, live.run_id);
            settle();
          });
      }
      let timer: NodeJS.Timeout | undefined;
      const waitMs = options.stop_interrupt_wait_ms ?? STOP_INTERRUPT_WAIT_MS;
      await Promise.race([live.stopping.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
      clearTimeout(timer);
    }
    await stopSession(live, reason);
  }

  function startSession(
    runId: string,
    start: StartSessionOptions,
    meta: { agent: AgentName; stage: Stage | null; read_only: boolean; ticket: TicketRun | null; source: "human" | "orchestrator"; command?: string },
  ): LiveSession {
    // The hook config sends BRT_RUN_ID back, so the hook listener can tell this session from a terminal one.
    const promptUuid = randomUUID();
    const agentDriver = agentDrivers.get(meta.agent);
    if (agentDriver === undefined) throw new Error(`this runner has no ${agentTitle(meta.agent)}`);
    const session = agentDriver.start({ ...start, prompt_uuid: promptUuid, env: { ...start.env, BRT_RUN_ID: runId } });
    const live: LiveSession = {
      run_id: runId,
      session,
      mapper: meta.agent === "claude" ? new SessionMapper() : new AcpMapper(meta.agent),
      agent: meta.agent,
      heldPrompt: start.resume?.prompt ?? start.prompt,
      fullPrompt: start.prompt,
      promptSource: meta.source,
      commands: new Set(meta.command === undefined ? [] : [meta.command]),
      openSends: [promptUuid],
      ended: false,
      wallTimer: null,
      stopping: null,
      stage: meta.stage,
      read_only: meta.read_only,
      ticket: meta.ticket,
    };
    const wallMs = start.limits.max_wall_ms;
    if (wallMs) live.wallTimer = setTimeout(() => void interruptThenStop(live, `max_wall_ms ${wallMs} reached`), wallMs);
    void pump(live);
    return live;
  }

  // A repo that REPOS names local/... has no origin by design.
  function isLocalRepo(alias: string): boolean {
    if (!workspaceRoot) return false;
    try {
      return readWorkflowEnv(workspaceRoot).repos.some((repo) => repo.alias === alias && isLocalProject(repo.project));
    } catch {
      return false;
    }
  }

  async function launch(command: Extract<Command, { type: "run.start"; kind: "prompt" }>, source: string): Promise<void> {
    const runId = command.run_id;
    const state = preparing.get(runId) as Preparing;
    const ended = (outcome: "stopped" | "error", reason: string) => emitFor(runId, null, null, { type: "session.ended", outcome, reason });
    let workspace;
    try {
      workspace = await workspaces.prepare(runId, source, { alias: command.repo, allow_no_origin: isLocalRepo(command.repo), signal: state.abort.signal });
    } catch (err) {
      preparing.delete(runId);
      if (state.stopped) return;
      return ended("error", `the run workspace could not be prepared: ${errorText(err)}`);
    }
    preparing.delete(runId);
    if (state.stopped) {
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return;
    }
    // Without an origin the base is the branch of the repo itself, so there was nothing to fetch.
    const noOrigin = !workspace.fetched && workspace.base_ref === workspace.default_branch;
    if (!noOrigin) warnUnfetched(runId, command.repo, workspace);
    emitFor(runId, null, null, {
      type: "workspace.prepared",
      ...(noOrigin ? { local_source: realpathSync(source) } : {}),
      ...(noOrigin && workspace.base_date !== undefined ? { base_date: workspace.base_date } : {}),
      path: workspace.path,
      repo: workspace.repo,
      base_ref: workspace.base_ref,
      base_sha: workspace.base_sha,
      fetched: workspace.fetched,
      ...(workspace.fetch_error !== undefined ? { fetch_error: workspace.fetch_error } : {}),
      ...agentContextOf(runId, workspace, [{ path: workspace.path }], workspace.run_dir),
    });
    const protectedFiles = workspace.kit_files.filter((file) => file.startsWith(`${workspace.path}/`));
    const readOnly = command.read_only === true;
    const prompt = readOnly ? `${command.prompt}\n\nThis run is verify-only: you cannot change files.\n\n${readOnlyShellNote()}` : command.prompt;
    const start: StartSessionOptions = { cwd: workspace.path, model: command.model, limits: command.limits, prompt, run_dir: workspace.run_dir };
    // Without a workspace the file tools may not write anywhere.
    if (!readOnly) start.workspace = { root: workspace.path, protected: protectedFiles };
    try {
      const live = startSession(runId, start, { agent: DEFAULT_AGENT, stage: null, read_only: readOnly, ticket: null, source: "human" });
      active.set(runId, live);
    } catch (err) {
      return ended("error", `the Claude Code session could not start: ${errorText(err)}`);
    }
  }

  function enqueue(run: TicketRun, op: () => Promise<void>): Promise<void> {
    run.busy++;
    const next = run.chain
      .then(op)
      .catch((err: unknown) => {
        emitFor(run.record.run_id, null, null, { type: "log", level: "error", message: `brt runner: ${errorText(err)}` });
      })
      .finally(() => {
        run.busy--;
        workspaces.touch(run.record.run_id);
      });
    run.chain = next;
    return next;
  }

  function forgetSession(run: TicketRun, sessionId: string | null): void {
    const sessions = run.record.sessions;
    if (!sessions || sessionId === null || !sessions.some((s) => s.session_id === sessionId)) return;
    run.record.sessions = sessions.filter((s) => s.session_id !== sessionId);
    persist(run);
  }

  // Sessions a record lists were live when the runner went away without ending them.
  function endLostSessions(): void {
    for (const run of tickets.values()) {
      const lost = run.record.sessions ?? [];
      if (lost.length === 0 && run.record.own_empty === undefined && !existsSync(join(run.record.run_dir, SESSION_HOME_DIR))) continue;
      void cleanup.ended(run);
      if (lost.length === 0) continue;
      for (const { session_id } of lost) {
        emitFor(run.record.run_id, session_id, null, { type: "session.ended", outcome: "error", reason: "the runner restarted" });
      }
      run.record.sessions = [];
      persist(run);
    }
  }

  // false when the record is not on disk: a call to the forge that a later try must know of is not made then.
  function persist(run: TicketRun): boolean {
    if (run.stopped) return false;
    try {
      saveRecord(run.record);
      return true;
    } catch (err) {
      log("error", `run ${run.record.run_id}: could not save its record: ${errorText(err)}`, run.record.run_id);
      return false;
    }
  }

  type ResumedCommand = Extract<Command, { type: "gates.run" | "run.deliver" | "run.keep" | "run.push_branch" | "workspace.deliver" | "ticket.comment" | "change_request.merge" | "run.merge_base" | "change_request.revert" }>;
  const RESUMED: ReadonlySet<string> = new Set<ResumedCommand["type"]>(["gates.run", "run.deliver", "run.keep", "run.push_branch", "workspace.deliver", "ticket.comment", "change_request.merge", "run.merge_base", "change_request.revert"]);
  const isResumed = (command: Command): command is ResumedCommand => RESUMED.has(command.type);

  // A session command of a ticket run that was answered ok before. undefined: its turn goes on. Otherwise a refusal: the
  // events of that turn go out before this answer, so a server that still waits for the command never gets them. One that
  // has them ignores the refusal.
  function repeatSession({ run_id }: SessionCommand, commandId: string): CommandResult | undefined {
    const run = ticketOf(run_id);
    if (run === null || [...run.sessions].some((live) => live.commands.has(commandId) && live.openSends.length > 0)) return undefined;
    return { ok: false, code: COMMAND_SEEN, error: `the runner has already seen this command for a session, and nothing of it is at work, so it did nothing. Look at the change of the run before you go on` };
  }

  // A command answered ok before: its work that never finished runs again, and a result that the server does not have is
  // sent again. The return value, when there is one, takes the place of the stored ok.
  function resume(command: ResumedCommand, commandId: string): CommandResult | undefined {
    if (command.type === "change_request.revert") return void reverts.make(command, true);
    if (command.type === "change_request.merge" && command.kind === "revert") return void reverts.merge(command, commandId, true);
    if (preparing.has(command.run_id)) return;
    const run = ticketOf(command.run_id);
    if (!run) return;
    if (command.type === "change_request.merge") {
      repeatMerge(run, command, commandId);
      return;
    }
    if (command.type === "run.merge_base") {
      mergeBaseOnce(run, command);
      return;
    }
    if (command.type === "ticket.comment") {
      commentOnce(run, command.retry === true, command);
      return;
    }
    if (command.type === "gates.run") return repeatRound(run, command.round);
    if (command.type === "run.push_branch") return pushBranchCommand(run, command, commandId);
    if (command.type === "run.keep") {
      if (!run.delivering && !spool.pending().some(({ run_id, event }) => run_id === command.run_id && event.type === "delivery.finished" && (event.command_id ?? commandId) === commandId)) startKeep(run, command, commandId);
      return;
    }
    if (refuseDelivery(run, command, commandId)) return;
    // Its result is on its way to the server; one of an older runner names no command.
    if (run.delivering || spool.pending().some(({ run_id, event }) => run_id === command.run_id && event.type === "delivery.finished" && event.repo === undefined && (event.command_id ?? commandId) === commandId)) return;
    if (!takeDelivery(run, command, commandId)) return;
    if (command.type === "workspace.deliver") startWorkspaceDelivery(run, command, commandId);
    else startDelivery(run, command, commandId);
  }

  function ticketOf(runId: string): TicketRun | null {
    const known = tickets.get(runId);
    if (known) return known.stopped ? null : known;
    if (checkPathSegment("run id", runId)) return null;
    const record = readRecord(join(workspaces.runs_dir, runId));
    if (!record || record.run_id !== runId || !existsSync(record.path)) return null;
    const run = ticketRun(record);
    tickets.set(runId, run);
    return run;
  }

  const noWorkspace = (runId: string): CommandResult => ({ ok: false, error: `run ${runId} has no ticket workspace on machine ${config.machine_id}` });

  async function stopTicket(run: TicketRun, reason: string): Promise<void> {
    run.stopped = true;
    run.abort.abort(reason);
    run.deliveryStop.abort(reason);
    await Promise.all([...run.sessions].map((live) => interruptThenStop(live)));
    await run.starting;
    await run.chain;
    tickets.delete(run.record.run_id);
    workspaces.remove(run.record.run_id, reason);
    sweepQuarantine();
  }

  function findLive(runId: string, sessionId: string): LiveSession | null {
    const prompt = active.get(runId);
    if (prompt && prompt.mapper.session_id === sessionId) return prompt;
    for (const live of tickets.get(runId)?.sessions ?? []) if (live.mapper.session_id === sessionId) return live;
    return null;
  }

  // A run stopped before its session exists ends at once; the preparation cleans up when it finishes.
  function stopPreparing(runId: string, reason: string): boolean {
    const state = preparing.get(runId);
    if (!state || state.stopped) return false;
    state.stopped = reason;
    state.abort.abort(reason);
    // A ticket run cut by the shutdown starts again, maybe on another machine, whose events count from 0 too: an event
    // sent here would take the place of the first one there.
    if (state.kind === "prompt" || reason !== SHUT_DOWN) emitFor(runId, null, null, { type: "session.ended", outcome: "stopped", reason });
    return true;
  }

  // What a failed delete left in the quarantine folder. What still cannot be removed is logged, once per entry.
  function sweepQuarantine(): void {
    let names: string[];
    try {
      names = readdirSync(quarantine);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(quarantine, name);
      try {
        removeTree(path);
      } catch (err) {
        if (quarantineWarned.has(path)) continue;
        quarantineWarned.add(path);
        log("warn", `could not remove ${path} from the quarantine folder: ${errorText(err)}`);
      }
    }
  }
  const quarantineWarned = new Set<string>();
  sweepQuarantine();

  function sweep(): void {
    terminal?.sweep();
    sweepQuarantine();
    sweepKept(config.state_dir, config.kept_change_days ?? null, (message) => log("warn", message));
    try {
      const commenting = [...tickets].filter(([, run]) => run.commenting !== null).map(([runId]) => runId);
      const removed = workspaces.sweep(new Set([...busyRuns(), ...commenting, ...reverts.busy()]), config.workspace_ttl_days * 86_400_000);
      for (const runId of removed) tickets.delete(runId);
    } catch (err) {
      log("error", `workspace retention sweep failed: ${errorText(err)}`);
    }
  }

  async function startTicketSession(run: TicketRun, command: Extract<Command, { type: "session.start" }>, commandId: string): Promise<CommandResult> {
    const refusal = (): CommandResult | null => {
      if (shuttingDown) return refusedByShutdown();
      if (run.stopped) return { ok: false, error: `run ${command.run_id} was stopped` };
      // Before the guard: during the checkout the guarded files of the clone change, which reads as tampering.
      if (run.merging_base.size > 0) return { ok: false, error: BASE_MERGE_AT_WORK };
      const untrusted = tamperedNow(run);
      return untrusted === null ? null : { ok: false, error: untrusted };
    };
    const early = refusal();
    if (early !== null) return early;
    // The server asks for a new session of the stage: it does not know the one that is here.
    for (const other of [...run.sessions].filter((one) => one.stage === command.stage)) {
      if (other.openSends.length > 0) return { ok: false, error: `the ${command.stage} session ${other.mapper.session_id ?? ""} of run ${command.run_id} is at work. ${RESTORED}` };
      await stopSession(other, "a new session of this stage takes its place", "closed");
    }
    const { record } = run;
    const agent = record.agent ?? DEFAULT_AGENT;
    if (command.agent !== undefined && command.agent !== agent) return { ok: false, error: `run ${command.run_id} was started with ${agentTitle(agent)}, so it gets no session of ${agentTitle(command.agent)}` };
    const unfit = agentRefused(agent, { kind: "ticket", typed: record.typed });
    if (unfit !== null) return { ok: false, error: unfit.error };
    const claude = agent === "claude";
    const commands = command.read_only ? [] : record.repos ? workspaceSessionCommands(record.repos) : sessionGateCommands(record.gates);
    const general = !command.read_only && command.stage === "implement";
    const networkOf = (gates: TicketRecord["gates"]) => sandbox?.gates == null || (sandbox.gate_network && gates?.sandbox?.network !== false);
    const checks = (record.repos ?? [{ gates: record.gates }]).map((one) => ({ ...("repo" in one ? { repo: one.repo } : {}), gates: (one.gates?.gates.length ?? 0) > 0, network: networkOf(one.gates) }));
    const bashTimeout = command.read_only ? null : sessionBashTimeoutMs(record.gates);
    const timeoutNote = bashTimeoutNote(bashTimeout);
    const listed = commands.map((c) => `\`${c}\``).join(", ");
    // In a workspace run the top folder is not a repository and git -C takes only the commands that read.
    const gitIndex = general && record.repos === undefined;
    const index = gitIndex ? ` ${GIT_INDEX_NOTE}` : "";
    const shell = readOnlyShellNote({ commands: commands.length > 0, git_index: gitIndex, clones: record.repos !== undefined });
    const agentNotes = (text: string): string => {
      const notes = agentSandboxNote({ agent, write: !command.read_only, network: networkOf(record.gates) });
      return command.read_only ? `${text}\n\n${notes}` : `${text}\n\n${notes} ${gatesNote(checks)}${commands.length > 0 ? ` The gate commands are: ${listed}.` : ""}`;
    };
    const claudeNotes = (text: string): string =>
      general && sandbox?.sessions
        ? `${text}\n\n${SANDBOXED_SHELL_NOTE} ${gatesNote(checks)}${commands.length > 0 ? ` The gate commands are: ${listed}.` : ""}\n${timeoutNote}`
        : commands.length > 0
          ? `${text}\n\nYou may run exactly these commands with Bash: ${listed}.${index}\n${timeoutNote}\n\n${shell}`
          : gitIndex
            ? `${text}\n\n${GIT_INDEX_NOTE}\n\n${shell}`
            : `${text}\n\n${shell}`;
    const withNotes = claude ? claudeNotes : agentNotes;
    const start: StartSessionOptions = { cwd: record.path, model: command.model ?? record.model, limits: command.limits, prompt: withNotes(command.prompt), run_dir: record.run_dir };
    const earlier = command.resume;
    if (earlier !== undefined) {
      if (record.implement_sessions?.includes(earlier.session_id) || record.plan_sessions?.includes(earlier.session_id)) start.resume = { session_id: earlier.session_id, prompt: withNotes(earlier.prompt) };
      else emitFor(command.run_id, null, null, { type: "log", level: "warn", message: resumeFailedText("this machine does not know it as a session of this run") });
    }
    if (general && claude) start.general_shell = true;
    start.git_clones = record.repos ? record.repos.map((repo) => repo.path) : [record.path];
    if (bashTimeout !== null && claude) start.bash_timeout_ms = bashTimeout;
    let live: LiveSession | null = null;
    // The ids come from this session, never from the input of a tool call.
    // Another agent has no tools for it.
    if (command.memory?.tools === true && claude) start.memory = (op, input) => memory.ask(command.run_id, live === null || live.ended || live.stopping ? null : live.mapper.session_id, op, input);
    start.after_bash = (call) => afterBash(run, live, call);
    if (!command.read_only) {
      const out = join(record.run_dir, "out", "session");
      mkdirSync(out, { recursive: true });
      start.workspace = { root: record.path, protected: record.protected };
      if (record.repos) start.workspace.clones = record.repos.map((repo) => repo.path);
      start.env = { BRT_OUT: out };
      if (claude) start.allowed_commands = commands;
      const homeOf = (settings: RepoSandbox | undefined): string[] => (settings ? (sandbox?.gates?.homeReads?.(settings) ?? []) : []);
      const repoHome = record.repos ? [...new Set(record.repos.flatMap((repo) => homeOf(repo.gates?.sandbox)))] : homeOf(record.gates?.sandbox);
      if (repoHome.length > 0) start.home_read = repoHome;
      // Claude Code keeps the home folder of the runner and only its shell gets this one. The home
      // folder of another agent, with its caches, is made by its sandbox.
      const caches = claude && general && sandbox?.sessions ? (sandbox.gates?.runCaches?.(record.run_dir) ?? []) : [];
      if (sandbox && caches.length > 0) {
        try {
          const made = await makeSessionHome(record.run_dir, sandbox.context.home, caches, [...(sandbox.context.home_read ?? []), ...repoHome], {
            signal: run.abort.signal,
            ...(options.session_home_limits ? { limits: options.session_home_limits } : {}),
          });
          start.shell_home = made;
          if (made.linked > 0) emitFor(command.run_id, null, null, { type: "log", level: "info", message: `the tool caches of this run are too large to copy all of them for the session: it can only read ${made.linked} of the files or folders in them` });
          start.prompt += `\n\n${SESSION_HOME_NOTE}`;
          if (start.resume) start.resume.prompt += `\n\n${SESSION_HOME_NOTE}`;
        } catch (err) {
          if (!run.abort.signal.aborted) emitFor(command.run_id, null, null, { type: "log", level: "warn", message: `the session gets no copy of the tool caches of this run, so a build that needs them can fail there; the gates are not affected: ${errorText(err)}` });
        }
        // The copy takes seconds, and the run was free to change.
        const late = refusal();
        if (late !== null) {
          void removeSessionHomes(record.run_dir).catch(() => undefined);
          return late;
        }
      }
    }
    // After the copy: a link of the clone can lead somewhere else by then.
    const nested = claudePaths(record.claude_nested ?? {});
    const fixed = [...nested, ...(claude ? [] : instructionPaths(agent).filter((rel) => existsSync(join(record.path, rel))))];
    if (fixed.length > 0) start.deny_write = withLinkTargets(record.path, fixed.map((rel) => join(record.path, rel)));
    cleanup.beforeSession(run);
    try {
      live = startSession(command.run_id, start, { agent, stage: command.stage, read_only: command.read_only, ticket: run, source: "orchestrator", command: commandId });
      run.sessions.add(live);
    } catch (err) {
      return { ok: false, error: `the ${agentTitle(agent)} session could not start: ${errorText(err)}` };
    }
    workspaces.touch(command.run_id);
    return { ok: true };
  }

  // The guard reads what a killed session left as a change, and that would end the run for good.
  function leftBySession(command: Command): Promise<string | null> | null {
    if (command.type !== "session.start" && !isResumed(command)) return null;
    const run = preparing.has(command.run_id) ? null : ticketOf(command.run_id);
    return run === null ? null : cleanup.settle(run);
  }

  // Commands that reach a forge or a remote. A run with a typed task takes none of them.
  const OUTWARD: ReadonlySet<Command["type"]> = new Set(["run.deliver", "workspace.deliver", "run.push_branch", "ticket.comment", "change_request.merge", "run.merge_base", "change_request.revert"]);

  async function execute(command: Command, commandId: string): Promise<CommandResult> {
    if (OUTWARD.has(command.type) && ticketOf(command.run_id)?.record.typed === true) return { ok: false, error: TYPED_PUSH_REFUSAL };
    const settling = leftBySession(command);
    const held = settling === null ? null : await settling;
    if (held !== null) return { ok: false, error: held };
    switch (command.type) {
      case "run.start": {
        const runId = command.run_id;
        if (active.has(runId) || preparing.has(runId) || tickets.has(runId)) return { ok: false, error: runExistsError(runId) };
        // The refused start already sent events of the run (ticket.fetched), so the spool alone does not mean it runs.
        const why = refused.get(runId);
        const again =
          command.kind === "ticket" &&
          (why === SHUTTING_DOWN ||
            (why === BASE_NOT_FETCHED && command.allow_unfetched_base === true) ||
            (why === REMOTE_BRANCH_FOUND && (command.from_remote_branch === true || command.branch !== undefined)));
        if (spool.nextSeq(runId) > 0 && !again) return { ok: false, error: runExistsError(runId) };
        const unfit = agentRefused(command.agent ?? DEFAULT_AGENT, { kind: command.kind, typed: command.kind === "ticket" && command.task !== undefined });
        if (unfit !== null) return { ok: false, ...unfit };
        const workspace = command.kind === "ticket" ? command.workspace : undefined;
        // A workspace run with a ticket key names no repo: `repo` is the workspace name.
        const source = workspace === undefined ? repos.get(command.repo) : "";
        if (source === undefined) return { ok: false, error: `unknown repo "${command.repo}" on machine ${config.machine_id}` };
        if (slotsInUse() >= config.capacity) {
          return { ok: false, error: `machine ${config.machine_id} is at capacity (${config.capacity})`, code: AT_CAPACITY };
        }
        const bad = checkPathSegment("run id", runId);
        if (bad) return { ok: false, error: bad };
        if (command.kind === "ticket") {
          // A name is only compared, never used as a path.
          const own = workspaceName();
          if (workspace !== undefined && (!workspaceRoot || own === null)) return { ok: false, error: `machine ${config.machine_id} has no workspace with a valid name` };
          if (workspace !== undefined && workspace !== own) return { ok: false, error: `the workspace of machine ${config.machine_id} is "${own}", not "${workspace}"` };
          if (workspace !== undefined && (command.from_remote_branch === true || command.branch !== undefined)) return { ok: false, error: "a workspace run cannot continue a branch on origin or take another branch name" };
          const badBranch = command.branch === undefined ? null : runBranchProblem(command.branch);
          if (badBranch !== null) return { ok: false, error: badBranch };
          if (command.task !== undefined) {
            const task = planTask(command);
            if ("error" in task) return { ok: false, error: task.error };
            if (again) workspaces.remove(runId, "left by a start that was refused in prepare");
            preparing.set(runId, { kind: "ticket", stopped: null, abort: new AbortController() });
            return prepareTask(command, source, task, command.task);
          }
          const plan = planTicket(command);
          if ("error" in plan) return { ok: false, error: plan.error };
          if (again) workspaces.remove(runId, "left by a start that was refused in prepare");
          if (workspace !== undefined) {
            const planned = planWorkspace(plan, command.picked_repos);
            if ("error" in planned) return { ok: false, error: planned.error };
            preparing.set(runId, { kind: "ticket", stopped: null, abort: new AbortController() });
            return prepareWorkspaceTicket(command, workspace, plan, planned);
          }
          preparing.set(runId, { kind: "ticket", stopped: null, abort: new AbortController() });
          return prepareTicket(command, source, plan);
        }
        preparing.set(runId, { kind: "prompt", stopped: null, abort: new AbortController() });
        // Answered before the clone: the server waits for workspace.prepared, then session.started.
        const launching = launch(command, source).finally(() => launches.delete(launching));
        launches.add(launching);
        return { ok: true };
      }
      case "session.start": {
        const run = ticketOf(command.run_id);
        while (run?.starting) await run.starting;
        if (!run || run.stopped || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        const starting = startTicketSession(run, command, commandId);
        run.starting = starting.catch(() => undefined);
        try {
          return await starting;
        } finally {
          run.starting = null;
        }
      }
      case "session.send": {
        const live = findLive(command.run_id, command.session_id);
        if (!live) {
          if (!active.has(command.run_id) && !tickets.get(command.run_id)?.sessions.size) return { ok: false, error: `run ${command.run_id} has no live session` };
          return { ok: false, error: `session ${command.session_id} is not the live session of run ${command.run_id}` };
        }
        if (live.stopping) return { ok: false, error: `session ${command.session_id} of run ${command.run_id} is stopping` };
        if ((live.ticket?.merging_base.size ?? 0) > 0) return { ok: false, error: BASE_MERGE_AT_WORK };
        const untrusted = live.ticket ? tamperedNow(live.ticket) : null;
        if (untrusted !== null) return { ok: false, error: untrusted };
        emit(live, null, { type: "message.user", text: command.text, source: command.source ?? "human" });
        const uuid = randomUUID();
        live.commands.add(commandId);
        live.openSends.push(uuid);
        live.session.send(command.text, uuid);
        return { ok: true };
      }
      case "session.interrupt": {
        const live = findLive(command.run_id, command.session_id);
        if (!live) return { ok: false, error: `session ${command.session_id} is not live in run ${command.run_id}` };
        if (live.openSends.length > 0) live.mapper.markInterrupted();
        await live.session.interrupt();
        return { ok: true };
      }
      case "session.end": {
        // Ending a session that is not live any more is a no-op.
        const live = findLive(command.run_id, command.session_id);
        if (live) await stopSession(live, undefined, "closed");
        return { ok: true };
      }
      case "gates.run": {
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        if (run.record.repos && command.round === 0) return { ok: false, error: "a workspace run has no round 0: the baseline of a repo runs in the first gate round that changes it" };
        if (command.base_merge !== undefined && (command.round !== 0 || !run.record.base_merges?.some(({ event }) => event.ok))) return { ok: false, error: "gates.run with base_merge is for round 0 after a base merge of the run" };
        const untrusted = tamperedNow(run);
        if (untrusted !== null) return { ok: false, error: untrusted };
        if (!run.rounds.has(command.round)) startRound(run, command.round);
        return { ok: true };
      }
      case "run.deliver": {
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        if (run.record.repos) return { ok: false, error: "run.deliver is for a run on one repo; this is a workspace run" };
        if (command.automatic === true && command.closed_url !== undefined) return { ok: false, error: CLOSED_URL_AUTOMATIC };
        if (refuseDelivery(run, command, commandId)) return { ok: true };
        // The delivery would wait for the merge and then commit the change of before on the new base.
        if (run.merging_base.size > 0) return { ok: false, error: BASE_MERGE_AT_WORK };
        const untrusted = tamperedNow(run);
        if (untrusted !== null) return { ok: false, error: untrusted };
        const progress = run.record.delivery;
        // On the new base, a commit of the old tree would take back what the base brought in.
        if (command.tree !== progress.tree && run.record.base_merges?.some(({ from_tree }) => from_tree === command.tree)) return { ok: false, error: "this change was captured before the base merge of the run; let the gates run again" };
        if (takeDelivery(run, command, commandId)) startDelivery(run, command, commandId);
        return { ok: true };
      }
      case "run.keep": {
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        if (run.record.typed !== true) return { ok: false, error: "run.keep is for a run with a typed task" };
        const untrusted = tamperedNow(run);
        if (untrusted !== null) return { ok: false, error: untrusted };
        if (!run.delivering) startKeep(run, command, commandId);
        return { ok: true };
      }
      case "run.push_branch": {
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        return pushBranchCommand(run, command, commandId);
      }
      case "ticket.comment": {
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        commentOnce(run, command.retry === true, command);
        return { ok: true };
      }
      case "run.stop": {
        stopPreparing(command.run_id, "stopped while its workspace was prepared");
        const live = active.get(command.run_id);
        if (live) {
          await interruptThenStop(live);
          // A stopped run is discarded. A run that ended any other way keeps its workspace until the TTL.
          workspaces.remove(live.run_id, "the run was stopped");
        }
        const run = tickets.get(command.run_id) ?? ticketOf(command.run_id);
        if (run) await stopTicket(run, "the run was stopped");
        return { ok: true };
      }
      case "workspace.deliver": {
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        const all = run.record.repos;
        if (!all) return { ok: false, error: "workspace.deliver is for a workspace run; this run is on one repo" };
        if (command.automatic === true && command.repos.some((r) => r.closed_url !== undefined)) return { ok: false, error: CLOSED_URL_AUTOMATIC };
        if (refuseDelivery(run, command, commandId)) return { ok: true };
        // The alias is looked up in the run record only, and the tree must be one this runner captured for that repo.
        for (const { repo, tree } of command.repos) {
          const known = all.find((r) => r.repo === repo);
          if (!known) return { ok: false, error: `repo "${repo}" is not a repo of run ${command.run_id}` };
          if (!(known.captured ?? []).includes(tree)) return { ok: false, error: `tree ${tree} of repo "${repo}" was not captured in run ${command.run_id}` };
        }
        const untrusted = tamperedNow(run);
        if (untrusted !== null) return { ok: false, error: untrusted };
        if (takeDelivery(run, command, commandId)) startWorkspaceDelivery(run, command, commandId);
        return { ok: true };
      }
      case "pr.status":
        return { ok: false, error: "pr.status is not run as a recorded command" };
      case "change_request.revert":
        return reverts.make(command);
      case "change_request.merge": {
        if (command.kind === "revert") return reverts.merge(command, commandId);
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        if (command.result_only === true) {
          repeatMerge(run, command, commandId);
          return { ok: true };
        }
        if (run.merging) return { ok: false, error: `a merge step of run ${command.run_id} is at work; its merge.finished follows` };
        startMerge(run, command, commandId);
        return { ok: true };
      }
      case "run.merge_base": {
        const run = ticketOf(command.run_id);
        if (!run || preparing.has(command.run_id)) return noWorkspace(command.run_id);
        if (run.record.repos) return { ok: false, error: "run.merge_base is for a run on one repo; this is a workspace run" };
        mergeBaseOnce(run, command);
        return { ok: true };
      }
    }
  }

  const notKept = (result: CommandResult): boolean => result.code === AT_CAPACITY || result.code === AGENT_NOT_READY || result.code === SHUTTING_DOWN;

  function answer(commandId: string, result: CommandResult): void {
    const frame: RunnerFrame = { type: "command.result", command_id: commandId, ok: result.ok };
    if (result.error) frame.error = result.error;
    if (result.code !== undefined) frame.code = result.code;
    // A refusal that is not kept is not sent again: the server sends the command again after a reconnect, and an old
    // refusal would then answer the new attempt.
    if (hub.send(frame) || notKept(result)) unsent.delete(commandId);
    else unsent.set(commandId, result);
  }

  async function onCommand(commandId: string, command: Command): Promise<void> {
    if (isTerminalRun(command.run_id)) return answer(commandId, { ok: false, error: `read-only: run ${command.run_id} is a terminal session` });
    if (spool.unreadable(command.run_id) && command.type !== "run.stop" && command.type !== "pr.status") {
      return answer(commandId, { ok: false, error: `the runner cannot read the event numbers of run ${command.run_id} on its disk, so it cannot go on with it; start a new run` });
    }
    if (command.type === "pr.status") return shuttingDown ? answer(commandId, refusedByShutdown()) : reportPr(commandId, command);
    const done = results.get(commandId);
    if (done) {
      if (done.ok && isResumed(command)) {
        // An ok would say that the work goes on. The server sends the command again after the restart, and resume then
        // continues from what is saved.
        if (shuttingDown) return answer(commandId, refusedByShutdown());
        doctor?.interrupt();
        const settling = leftBySession(command);
        const held = settling === null ? null : await settling;
        if (held !== null) return answer(commandId, { ok: false, error: held });
        return answer(commandId, resume(command, commandId) ?? done);
      }
      if (done.ok && (command.type === "session.start" || command.type === "session.send")) return answer(commandId, repeatSession(command, commandId) ?? done);
      return answer(commandId, done);
    }
    let running = inFlight.get(commandId);
    if (!running) {
      if (shuttingDown) return answer(commandId, refusedByShutdown());
      doctor?.interrupt();
      unsent.delete(commandId);
      running = execute(command, commandId).catch((err: unknown) => ({ ok: false, error: errorText(err) }));
      inFlight.set(commandId, running);
      const result = await running;
      if (closed) return;
      if (result.code !== AT_CAPACITY && result.code !== AGENT_NOT_READY) {
        if (!notKept(result)) results.set(commandId, result);
        // Without the command id no runner, also an older one, reads the line as the answer of this command.
        const line: Record<string, unknown> = notKept(result) ? { ...result } : { command_id: commandId, ...result };
        if (command.type === "run.start") {
          line.run_id = command.run_id;
          if (isStartAgain(result.code)) refused.set(command.run_id, result.code);
          else if (result.ok) refused.delete(command.run_id);
        }
        appendFileSync(join(config.state_dir, "commands.jsonl"), `${JSON.stringify(line)}\n`);
      }
      inFlight.delete(commandId);
      answer(commandId, result);
      // After the answer: the server takes it before the connection closes.
      if (result.code === AGENT_NOT_READY) tellAgents();
      return;
    }
    answer(commandId, await running);
  }

  function onFrame(frame: ServerFrame): void {
    if (frame.type === "ack") spool.ack(frame.run_id, frame.seq);
    else if (frame.type === "command") void onCommand(frame.command_id, frame.command);
    else if (frame.type === "terminal.refused") terminal?.refused(frame);
    else if (frame.type === "ticket.lookup") void lookupTicket(frame);
    else if (frame.type === "preflight.run") void preflightOnDemand(frame);
    else if (frame.type === "forge.protection") readProtection(frame);
    else if (frame.type === "ticket.list") void listTickets(frame);
    else if (frame.type === "memory.result") memory.answer(frame);
    else if (frame.type === "file.read") void readFile(frame);
    else if (frame.type === "change.read") readChange(frame);
  }

  return {
    start: () => {
      endLostSessions();
      for (const run of tickets.values()) if (run.record.base_checkout_open) repairBaseCheckout(run);
      sweep();
      sweepTimer = setInterval(sweep, options.sweep_ms ?? RETENTION_SWEEP_MS);
      sweepTimer.unref();
      remotes = repoRemotes(repos, workflowInfo());
      doctor?.start();
      hub.start();
      if (options.agents?.check) {
        agentsTimer = setInterval(() => void refreshAgents(), options.agents_check_ms ?? AGENTS_CHECK_MS);
        agentsTimer.unref();
      }
      if (config.preflight) {
        void runPreflightNow();
        gatesTimer = setInterval(refreshGates, options.gates_check_ms ?? GATES_CHECK_MS);
        gatesTimer.unref();
        const every = config.preflight.interval_ms === undefined ? DEFAULT_PREFLIGHT_INTERVAL_MS : config.preflight.interval_ms;
        if (every !== null) {
          preflight.timer = setInterval(() => void runPreflightNow(), every);
          preflight.timer.unref();
        }
      }
      if (terminal && config.hook_all === true) {
        log("warn", "BRT_HOOK_ALL=1: watching terminal sessions outside the runner's repos too; only the folder name is sent, and prompts and tool output are redacted before they leave this runner");
      }
      if (terminal && config.hook_port !== null && config.hook_port !== undefined) {
        const port = config.hook_port;
        hookStarted = (async () => {
          try {
            const secret = ensureHookSecret(config.state_dir);
            hookListener = await startHookListener({ port, secret, onHook: (request) => terminal.handle(request), log });
            if (shuttingDown) {
              await hookListener.close();
              return null;
            }
            log("info", `listening for Claude Code hooks on 127.0.0.1:${hookListener.port}`);
            return hookListener.port;
          } catch (err) {
            log("error", `the hook listener on 127.0.0.1:${port} could not start: ${errorText(err)}. Terminal sessions are not watched`);
            return null;
          }
        })();
      }
      if (terminal && config.hook_socket === true) {
        const path = hookSocketPath(config.state_dir);
        socketStarted = (async () => {
          try {
            hookSocket = await startHookSocket({ path, onHook: (request) => terminal.handle(request), log });
            if (shuttingDown) {
              await hookSocket.close();
              return null;
            }
            log("info", `listening for Claude Code hooks on ${path}`);
            return path;
          } catch (err) {
            log("error", `the hook socket ${path} could not start: ${errorText(err)}. Terminal sessions with the command hooks are not watched`);
            return null;
          }
        })();
      }
    },
    async stop() {
      if (sweepTimer) clearInterval(sweepTimer);
      if (preflight.timer) clearInterval(preflight.timer);
      if (gatesTimer) clearInterval(gatesTimer);
      if (agentsTimer) clearInterval(agentsTimer);
      shuttingDown = true;
      await hookStarted;
      await hookListener?.close();
      await socketStarted;
      await hookSocket?.close();
      for (const runId of [...preparing.keys()]) stopPreparing(runId, SHUT_DOWN);
      const sessions = [...active.values(), ...[...tickets.values()].flatMap((run) => [...run.sessions])];
      for (const run of tickets.values()) run.abort.abort(SHUT_DOWN);
      await Promise.all(sessions.map((live) => (live.agent === "claude" ? stopSession(live, SHUT_DOWN) : Promise.race([stopSession(live, SHUT_DOWN), new Promise((resolve) => setTimeout(resolve, options.shutdown_session_ms ?? SHUTDOWN_SESSION_MS).unref())]))));
      // Gates stop at once; a git or gh call of a delivery or of a run being prepared may not. Its progress is saved
      // step by step, and a command still at work writes its result to the state folder when it ends.
      const chains = Promise.all([...[...tickets.values()].flatMap((run) => [run.chain, run.commenting ?? Promise.resolve()]), ...inFlight.values(), ...launches, reverts.stop(), doctor?.stop()]);
      await Promise.race([chains, new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS).unref())]);
      await hub.stop();
      spool.close();
      closed = true;
    },
    activeRuns: () => [...active.keys()],
    hookPort: () => hookStarted,
    hookSocket: () => socketStarted,
  };
}

// The codes after which a second run.start of the same run can be taken.
const isStartAgain = (code: string | undefined): code is string => code === BASE_NOT_FETCHED || code === REMOTE_BRANCH_FOUND || code === SHUTTING_DOWN;

// refused: the runs whose run.start was refused with one of the codes of isStartAgain and has not been taken since,
// with that code.
function loadResults(path: string): { results: Map<string, CommandResult>; refused: Map<string, string> } {
  const results = new Map<string, CommandResult>();
  const refused = new Map<string, string>();
  if (!existsSync(path)) return { results, refused };
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const { command_id, ok, error, code, run_id } = JSON.parse(line) as { command_id?: string; ok: boolean; error?: string; code?: string; run_id?: string };
      const result: CommandResult = { ok };
      if (error !== undefined) result.error = error;
      if (code !== undefined) result.code = code;
      if (command_id !== undefined) results.set(command_id, result);
      if (run_id !== undefined && isStartAgain(code)) refused.set(run_id, code);
      else if (run_id !== undefined && ok) refused.delete(run_id);
    } catch {
      // A line cut by a crash: that command gets executed again.
    }
  }
  return { results, refused };
}

export { lookupNotFound } from "./forge-questions.ts";
