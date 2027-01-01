import { randomUUID } from "node:crypto";
import {
  AGENT_NOT_READY,
  AT_CAPACITY,
  BASE_MERGE,
  CHANGE_REQUEST_CHECK,
  type AutoDeliveryActor,
  AutoDeliveryPersonName,
  DeliveryLookNote,
  redactTokens,
  TypedTask,
  TYPED_TASK,
  TYPED_RUNNER_REFUSAL,
  COMMAND_SEEN,
  SHUTTING_DOWN,
  type BoundMachine,
  type ProtectionClaim,
  claimedProject,
  hasAutomaticMerge,
  WORKSPACE_MERGE,
  forgeKey,
  forgeProjectOf,
  sameForgeProject,
  type BindingCandidate,
  type BindingCandidateMachine,
  type ForgeProject,
  type RepoRemote,
  NOTIFICATION_REASON_MAX,
  PROTOCOL_VERSION,
  projectIdOf,
  projectLoads,
  projectSlotLimits,
  projectToStore,
  TICKET_COMMENT_MERGE,
  TICKET_COMMENT_RETRY_DAYS,
  type AutoDeliveryMode,
  WORKSPACE_PICK,
  READ_ONLY_PROMPT,
  RUN_EXISTS_ERROR,
  MEMORY,
  MEMORY_LIMITS,
  memoryAnswerInHistory,
  type preflightRunRefusal,
  preflightRunWaitMs,
  shortMachineName,
  isFinalRunState,
  isVerifyOnly,
  findPreset,
  VERIFY_PRESET,
  runStats,
  canChangePriority,
  commentRetryRefusal,
  localCopyRefusal,
  remoteBranchRefusal,
  REMOTE_BRANCH_START,
  followUpRequestRefusal,
  costLimitRefusal,
  stoppedByCostLimit,
  runnerMayWrite,
  runnerRefusal,
  stopRefusal,
  maskSettings,
  notifiedProject,
  notifiedRun,
  changeRequestWords,
  type Command,
  type CommandType,
  AGENT_TITLES,
  DEFAULT_AGENT,
  agentForRun,
  agentRefusal,
  type MachineAgent,
  type CreateRunRequest,
  type EnrolMachineRequest,
  type AnswerDecisionsRequest,
  type PlanDecisionRequest,
  PLAN_STEP,
  PLAN_WORKSPACE,
  type EvaluateRequest,
  type PushBranchRequest,
  PUSH_BRANCH,
  type Event,
  type EventEnvelope,
  type EvidencePack,
  type FixedConstraint,
  type RunnerAction,
  ACTIVITY_RUN_STATES,
  type FeedServerFrame,
  type Machine,
  type MachineDoctor,
  type Preflight,
  type MachineToken,
  type MachineTraffic,
  type LostEvents,
  type RefusedCount,
  RESULT_ONLY,
  RESUME_SESSION,
  type SpoolState,
  type RevertPreview,
  type Run,
  type RunNotification,
  type RunState,
  type RunStats,
  type RunnerFrame,
  type ServerFrame,
  type Settings,
  type StoredEvent,
  type TicketLookupRequest,
  type TicketLookupResult,
  type UpdateMachineRequest,
  memoryRepos,
  type MemoryNode,
  type MemoryResultNode,
  type MemoryScope,
  type ScheduleNotification,
  type ScheduleOutcome, CHECKS_PREFLIGHT_ID, isLocalProject } from "@brt/protocol";
import { HttpError } from "../http-error.ts";
import { BY_SERVER, type AccessAction, type AccessWho } from "../access/access-log.ts";
import { MachineExistsError, UnknownMachineError, authenticate, bearerToken, changeMachine, enrolMachine, newMachineToken, type HubAuth } from "../access/machines.ts";
import { buildEvidence, type MemoryLookup } from "../runs/evidence.ts";
import { deliveredChanges, type ScopeChange } from "../memory/memory-staleness.ts";
import { memoryToolsNote, promptWithoutNotes, withoutNotes } from "../runs/prompts.ts";
import { deriveFacts, foldFacts, lastCaptureTrees, constraintRunRepos, memoryRunRepos, type Facts } from "../runs/facts.ts";
import { onlyShown,
  PipelineRefusal,
  commentCommand,
  advancePipeline,
  commandId,
  WORKSPACE_DELIVER_UNSUPPORTED,
  isEmptyStep,
  reportParts,
  pendingCommand,
  unfinishedCommands,
  endsBefore,
  projectRun,
  checkAutomaticDelivery,
  failStep,
  retryId,
  agentField,
  startCommand,
  stepMerge,
  stepPipeline,
  type PipelineInput,
  type PipelineStep,
  type PipelineContext,
} from "../pipeline/pipeline.ts";
import { planLock } from "../pipeline/plan.ts";
import { MERGE_GAP_MS, mergeTargets, type AutomaticInputs, commandOpen } from "../delivery/automatic.ts";
import { STOPPED_BY_USER, isTerminal, reduceRun, waitsForPerson, waitsSince, withoutEndedClaim, workTime, type RunInput } from "../runs/run-state.ts";
import { webUrl } from "../runs/urls.ts";
import { ActivityFeed } from "./activity-feed.ts";
import { ChangeRequests } from "./change-requests.ts";
import { TERMINAL_IDLE_MS, TerminalRuns } from "./terminal-runs.ts";
import {
  PREFLIGHT_RUN_TIMEOUT_MS,
  PROTECTION_READ_TIMEOUT_MS,
  RunnerQuestions,
  TICKET_LOOKUP_TIMEOUT_MS,
  type ListedTickets,
  type TicketListReport,
  type PreflightRunReport,
  type ProtectionReadReport,
  type TicketLookupReport,
} from "./runner-questions.ts";
import { FILE_READ_TIMEOUT_MS, FileReads, type FileReadRequest } from "./file-reads.ts";
import { CHANGE_READ_TIMEOUT_MS, ChangeReads } from "./change-reads.ts";
import type { MachineStat } from "./metrics.ts";
import { countsBlind, effectiveSlots, holdsSlot, limitedRepos, planRuns, type BlindRun, type QueuedRun, type SchedulerMachine } from "./scheduler.ts";
import { isDatabaseBusy, isTemporaryError, type AutoDeliveryWho, type MachineRecord, type Store } from "../store/store.ts";
import { serverLog } from "../log.ts";
import { RevertControl, RevertRefusal } from "../delivery/revert-control.ts";
import { aheadOf, mergeTurns, mergedInto, turnStanding, type Ahead, type MergeTurn } from "../delivery/merge-queue.ts";
import { repoReverts } from "../delivery/revert.ts";

// An older runner would write on the ticket that nothing was merged.
const canSayMerge = (command: Pick<Extract<Command, { type: "ticket.comment" }>, "merge" | "repos">, capabilities: readonly string[]): boolean =>
  (command.merge === undefined || capabilities.includes(TICKET_COMMENT_MERGE)) && (command.repos === undefined || capabilities.includes(WORKSPACE_MERGE));

// The tools that carry words of an agent to another agent.
const AGENT_INPUT = new Set(["Agent", "Task", "SendMessage"]);

// The other texts of a run in which an agent can pass a memory block on.
function quotedBlocksOut({ event, agent_id }: EventEnvelope): Event {
  const clean = <T extends object>(of: T, keys: readonly string[]): T => {
    const changed = Object.entries(of).flatMap(([key, text]) => {
      const kept = typeof text === "string" && keys.includes(key) ? withoutNotes(text) : text;
      return kept === text ? [] : [[key, kept]];
    });
    return changed.length === 0 ? of : { ...of, ...Object.fromEntries(changed) };
  };
  switch (event.type) {
    case "tool.finished":
      return clean(event, ["output"]);
    case "agent.started":
      return clean(event, ["prompt", "description"]);
    case "agent.ended":
      return clean(event, ["last_message"]);
    case "turn.ended":
      return clean(event, ["summary"]);
    case "message.assistant": {
      // The pipeline reads the report of a turn from the stored text of the main agent, live and after a restart.
      const text = withoutNotes(event.text, agent_id === null ? reportParts(event.text) : []);
      return text === event.text ? event : { ...event, text };
    }
    case "tool.started": {
      if (!AGENT_INPUT.has(event.name)) return event;
      if (typeof event.input !== "object" || event.input === null) return event;
      const input = clean(event.input, Object.keys(event.input));
      return input === event.input ? event : { ...event, input };
    }
    default:
      return event;
  }
}

type Hello = Extract<RunnerFrame, { type: "hello" }>;
type Heartbeat = Extract<RunnerFrame, { type: "heartbeat" }>;
type CommandResult = Extract<RunnerFrame, { type: "command.result" }>;
type PrStatusReport = Extract<RunnerFrame, { type: "pr.status" }>;
type TerminalSession = Extract<RunnerFrame, { type: "terminal.session" }>;

const NOTIFY_STATES: ReadonlySet<RunState> = new Set(["needs_input", "to_evaluate", "needs_attention", "delivered", "failed"]);
export { PR_ASK_GAP_MS, PR_NOT_FOUND_MAX_GAP_MS, PR_POLL_DAYS } from "./change-requests.ts";
export { MAX_NEW_TERMINAL_RUNS, MAX_TERMINAL_RUNS, TERMINAL_IDLE_MS, TERMINAL_START_WINDOW_MS } from "./terminal-runs.ts";
const DAY_MS = 86_400_000;
export const TERMINAL_READ_ONLY = "this run is a terminal session; the orchestrator only watches it";

export type Notifier = (url: string, notification: RunNotification) => Promise<void>;
export type ScheduleNotifier = (url: string, notification: ScheduleNotification) => Promise<void>;

// The response body is never read: the URL is set by anyone who can reach the UI.
export function httpNotifier(timeoutMs = 5_000): (url: string, notification: object) => Promise<void> {
  return async (url, notification) => {
    const res = await fetch(url, {
      method: "POST",
      // No kept connection: a receiver that restarted closed it, and a request lost there cannot be sent again without
      // the risk that the receiver gets it twice.
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify(notification),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  };
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "an invalid address";
  }
};

// The error text of fetch can hold the whole URL, with its secret.
function safeCause(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  if (error.name === "TimeoutError") return "timeout";
  const text = error.message.replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/\S*/gi, "<url>").slice(0, 120);
  const code: unknown = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${text} (${code})` : text;
}

// Free text of a person, as it may be stored for good. The limits are checked again: a redaction can make a text longer.
function withoutCredentials(schema: typeof AutoDeliveryPersonName | typeof DeliveryLookNote, text: string): string {
  const parsed = schema.safeParse(redactTokens(text));
  if (!parsed.success) throw new HttpError(400, `after credentials were replaced by [redacted], ${parsed.error.issues[0]?.message ?? "the text is not valid"}`);
  return parsed.data;
}

// As it may be stored for good: credentials replaced, and the limits checked again.
function typedTaskToStore(task: TypedTask): TypedTask {
  const parsed = TypedTask.safeParse({ title: redactTokens(task.title), text: redactTokens(task.text) });
  if (!parsed.success) throw new HttpError(400, `after credentials were replaced by [redacted], ${parsed.error.issues[0]?.message ?? "the task is not valid"}`);
  return parsed.data;
}

// Close codes of the runner hub, next to 1008 (bad frame) and 1001 (server shutting down).
export const CLOSE = {
  replaced: 4000,
  protocolMismatch: 4001,
  noHeartbeat: 4003,
  wrongMachine: 4004,
  disabled: 4005,
  tokenReplaced: 4006,
} as const;

// Runs with dropped events remembered per machine, so that each is logged once.
const MAX_FOREIGN_RUNS = 1000;

export interface RunnerConn {
  // false when the connection can no longer send.
  send(frame: ServerFrame): boolean;
  close(code: number, reason: string): void;
  // The server has not read all the runner sent: an answer may wait there. Absent: never.
  behind?(): boolean;
  // When the last frame arrived, and whether the server has frames that it did not take yet.
  heard?(): { atMs: number; waiting: boolean };
}

export interface FeedClient {
  send(frame: FeedServerFrame): void;
  readonly subscriptions: Set<string>;
}

export { ACTIVITY_INTERVAL_MS, ACTIVITY_LATE_MS } from "./activity-feed.ts";

// As a run keeps it: a name can be typed text.
// The person behind a request, as an event and a run keep it. undefined: the server or a command.
const personOf = (who: AccessWho | undefined): AutoDeliveryActor | undefined =>
  who === undefined || "command" in who.actor || who.actor.login === "orchestrator" ? undefined : storedActor(who.actor);

// The events that name who caused them. stage.started only when it carries the message of the person.
function namedEvent(event: Event, by: AutoDeliveryActor | undefined): Event {
  if (by === undefined) return event;
  switch (event.type) {
    case "evaluation.recorded":
    case "branch.push_requested":
    case "decision.answered":
    case "plan.decided":
    case "cost_limit.changed":
    case "run.stop_requested":
    case "run.state_changed":
      return { ...event, by };
    case "stage.started":
      return event.message === undefined ? event : { ...event, by };
    default:
      return event;
  }
}

const storedActor = ({ name, ...actor }: AutoDeliveryActor): AutoDeliveryActor => (name === undefined ? actor : { ...actor, name: withoutCredentials(AutoDeliveryPersonName, name) });

// What the runner said about itself. Kept after it goes offline, until the server stops.
type Live = {
  hostname: string;
  labels: string[];
  repos: string[];
  capacity: number;
  capabilities: string[];
  runner_version: string;
  claude_code_version?: string;
  agents?: MachineAgent[];
  sandbox?: Hello["sandbox"];
  workspace?: string;
  workspace_repos?: string[];
  repo_remotes?: RepoRemote[];
  // The last preflight the runner sent. A new connection keeps it until the runner sends a newer one.
  preflight?: Preflight;
  doctor?: MachineDoctor;
  active_runs: string[];
  last_seen: string;
  // hello.instance: one runner process. Absent: a runner older than the field.
  instance?: string;
  conn: RunnerConn | null;
  // The hash of the token this connection was made with; null: the shared one.
  tokenHash: string | null;
  lastSeenMs: number;
  // The runner refused a run.start at capacity. No new run goes to the machine until one of its runs changes state,
  // the runner connects again, or untilMs passes. runs: runsKey of the machine at the refusal.
  full?: { untilMs: number; runs: string };
  // hello.spools by run, until the server has compared it with the events of the run.
  spools: Map<string, SpoolState>;
};
const ACCESS_RECHECK_AGE_MS = 5 * 60_000;

export { MAX_PROTECTION_ASKS, MAX_TICKET_LOOKUPS, PREFLIGHT_RUN_TIMEOUT_MS, PROTECTION_READ_TIMEOUT_MS, TICKET_LOOKUP_TIMEOUT_MS } from "./runner-questions.ts";
export const REFUSAL_QUIET_MS = 10_000;
const isPowerOfTen = (n: number): boolean => n >= 10 && /^10*$/.test(String(n));

// engine: a pipeline command. It is sent again when the machine reconnects, so a lost result does not fail the run.
// resent: a prompt run.start sent again after a server restart.
type Pending = { runId: string; machineId: string; type: CommandType; timer: NodeJS.Timeout | null; conn: RunnerConn; engine: boolean; resent: boolean };
// timeoutMs null: wait for the result as long as the connection lives (the prepare stage of a ticket run runs setup commands).
type SendOptions = { id?: string | undefined; engine?: boolean; timeoutMs?: number | null | undefined; resent?: boolean };

// An event from an events frame. `rejected` is an event whose envelope is valid but whose body is not.
export type HubEvent =
  | { envelope: EventEnvelope }
  | { rejected: { run_id: string; origin: EventEnvelope["origin"]; seq: number; error: string } };

type MemoryQueryFrame = Extract<RunnerFrame, { type: "memory.query" }>;
export type MemoryQueryRequest = Pick<MemoryQueryFrame, "op" | "query" | "paths" | "kinds" | "node_id">;
// error: the node of an expand was not found. chars: the characters of the nodes.
export type MemoryQueryAnswer = { nodes: MemoryResultNode[]; truncated: boolean; chars: number; error?: string };

// The memory of the pipeline, the hub and the evidence pack (memory.ts, which imports this file). Every call is a local
// database read, one log line, or the marks after a delivery.
export type MemoryPort = {
  slice(scopes: readonly MemoryScope[], text: string, only?: readonly string[]): { block: string; node_ids: string[]; chars: number; left_out: number } | undefined;
  served(scopes: readonly MemoryScope[], nodeIds: readonly string[], runId: string, stage: string, round: number | undefined): void;
  lookup(scopes: readonly MemoryScope[], id: string): MemoryNode | undefined;
  changedSince(id: string, at: string): boolean;
  constraints(scopes: readonly MemoryScope[]): FixedConstraint[];
  checkedRepos(): string[];
  delivered(runId: string, changes: readonly ScopeChange[]): void;
  enabled(scope: MemoryScope): boolean;
  query(scopes: readonly MemoryScope[], request: MemoryQueryRequest): MemoryQueryAnswer;
};

// The memory of a run: its repos (memoryRunRepos) and its workspace, never from a request.
const memoryScopes = (run: Pick<Run, "workspace">, repos: readonly string[]): MemoryScope[] => [
  ...repos.map((repo) => ({ repo })),
  ...(run.workspace !== undefined ? [{ workspace: run.workspace }] : []),
];

// An answer of the runner may wait behind its events now. Between two frames of a backlog nothing waits for a moment, and
// `behind` stays true for some seconds after the last one.
const mayWait = (conn: RunnerConn): boolean => {
  const heard = conn.heard?.();
  return heard !== undefined && (heard.waiting || (conn.behind?.() === true && Date.now() - heard.atMs < 1_000));
};

export type OrchestratorOptions = {
  store: Store;
  // Dev mode: a token any runner may use; it enrols the machine on first connect.
  sharedToken?: string;
  commandTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  lostRunGraceMs?: number;
  // How long a machine whose runner answered "at capacity" gets no new run while none of its runs changes state.
  capacityHoldMs?: number;
  preflightRunTimeoutMs?: number;
  // Tests set it: how long a person waits for a file of the change.
  fileReadTimeoutMs?: number;
  protectionTimeoutMs?: number;
  // After this long without a refusal of a type, the run gets the count of that type.
  refusalQuietMs?: number;
  notify?: Notifier;
  notifySchedule?: ScheduleNotifier;
  // BRT_AUTO_DELIVERY=off: automatic delivery reads as stopped, and no person can release it.
  autoDeliveryOff?: boolean;
  autoDeliveryOn?: boolean;
  mergeGapMs?: number;
  // The web UI needs the login (BRT_AUTH is not off). Absent: it does not, so every automatic delivery entry is off.
  loginRequired?: boolean;
};

// Why no session of this agent can start on the machine, or null. An agent that is listed and not ready is for the runner
// to refuse: it may have begun with the command before the connection dropped. A runner that does not list the agent
// would ignore the field and start Claude.
function lostAgent(live: Live | undefined, command: Command): string | null {
  if (command.type !== "run.start" && command.type !== "session.start") return null;
  const agent = command.agent ?? DEFAULT_AGENT;
  return agent === DEFAULT_AGENT || live?.agents?.some((one) => one.name === agent) === true ? null : `its runner has no ${AGENT_TITLES[agent]}`;
}

// Why a machine's live connection cannot take a run.start with `workspace`, a read-only prompt run.start or the
// run.start of a follow-up run, or null.
// Read right before the command is sent: the runner may have reconnected as an older version since the run was placed.
function startRefusal(live: Live | undefined, command: Command, run: Run): string | null {
  if (command.type === "run.start" && run.follow_up_of !== undefined && !(live?.capabilities ?? []).includes(REMOTE_BRANCH_START)) return "its runner cannot start a follow-up run";
  if (command.type === "run.start" && run.plan === true && !(live?.capabilities ?? []).includes(PLAN_STEP)) return "its runner cannot run a plan step";
  if (command.type === "run.start" && run.plan === true && run.workspace !== undefined && !(live?.capabilities ?? []).includes(PLAN_WORKSPACE)) return "its runner cannot run a plan step over several repos";
  if (command.type === "run.start" && command.kind === "ticket" && command.task !== undefined) {
    return (live?.capabilities ?? []).includes(TYPED_TASK) ? null : "its runner cannot run a typed task";
  }
  if (command.type === "run.start" && command.kind === "prompt" && command.read_only === true) {
    return (live?.capabilities ?? []).includes(READ_ONLY_PROMPT) ? null : "its runner cannot start a verify-only prompt run";
  }
  if (command.type !== "run.start" || command.kind !== "ticket" || command.workspace === undefined) return null;
  if (!(live?.capabilities ?? []).includes("workspace")) return "its runner cannot do workspace runs";
  if (live?.workspace !== command.workspace) return `its workspace is not ${command.workspace}`;
  if (command.picked_repos !== undefined && !(live?.capabilities ?? []).includes(WORKSPACE_PICK)) return "its runner cannot clone only the picked repos of a workspace run";
  return null;
}

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

// The open runs of a machine with their states: it changes when a slot of the runner may have been freed.
const runsKey = (machineId: string, runs: readonly Run[]): string =>
  runs
    .filter((run) => run.machine_id === machineId && run.kind !== "terminal" && !isTerminal(run.state))
    .map((run) => `${run.id}:${run.state}`)
    .sort()
    .join(",");

export const CLIENT_PATCH_LIMIT = 32 * 1024;
// What the server takes of a patch. A runner cuts at MAX_PATCH, below this; the server reads the whole patch for
// credentials, so a longer one of a hostile runner would hold it up.
export const SERVER_PATCH_LIMIT = 500_000;

function withPatchLimit(envelope: EventEnvelope): EventEnvelope {
  const { event } = envelope;
  if (event.type !== "diff.captured" || event.patch.length <= SERVER_PATCH_LIMIT) return envelope;
  return { ...envelope, event: { ...event, patch: event.patch.slice(0, SERVER_PATCH_LIMIT), truncated: true } };
}

// The patch of a diff can be hundreds of kB. The feed and the events route send a cut copy; the evidence route
// keeps the full patch.
export function clientEvent(stored: StoredEvent): StoredEvent {
  const event = stored.envelope.event;
  const withEvent = (next: Event): StoredEvent => ({ ...stored, envelope: { ...stored.envelope, event: next } });
  if (event.type === "ticket.fetched" && event.url !== undefined && webUrl(event.url) === undefined) {
    const next = { ...event };
    delete next.url;
    return withEvent(next);
  }
  if (event.type === "delivery.finished" && event.pr_url !== undefined && webUrl(event.pr_url) === undefined) {
    const next = { ...event };
    delete next.pr_url;
    return withEvent(next);
  }
  if (event.type === "ticket.commented" && ((event.url !== undefined && webUrl(event.url) === undefined) || event.pr_urls.some((url) => webUrl(url) === undefined))) {
    const next = { ...event, pr_urls: event.pr_urls.filter((url) => webUrl(url) !== undefined) };
    if (webUrl(next.url) === undefined) delete next.url;
    return withEvent(next);
  }
  if (event.type !== "diff.captured" || event.patch.length <= CLIENT_PATCH_LIMIT) return stored;
  return withEvent({ ...event, patch: event.patch.slice(0, CLIENT_PATCH_LIMIT), truncated: true });
}

// Done once per database. A change of the link rule needs a new name here, so stored runs are checked again.
const RECHECK_LINKS_STEP = "recheck_delivery_links";

// A stored link is the runner's text: quoted and cut, never written to the log as it is.
const quotedLink = (url: string): string => JSON.stringify(url.length > 200 ? `${url.slice(0, 200)}...` : url);

// One log line of the start-up check of stored delivery links.
function linkChange(from: string | undefined, to: string | undefined, why: string): string {
  if (to === undefined) return `delivery link ${quotedLink(from ?? "")} dropped: ${why}`;
  if (from === undefined) return `delivery link ${quotedLink(to)} restored: the run's facts have it`;
  return `delivery link ${quotedLink(from)} replaced by ${quotedLink(to)}: the run's facts have that one`;
}

const errorOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Orchestrator {
  readonly store: Store;
  readonly #sharedToken: string | undefined;
  readonly #commandTimeoutMs: number;
  readonly #heartbeatTimeoutMs: number;
  readonly #lostRunGraceMs: number;
  readonly #capacityHoldMs: number;
  readonly #orphansStopped = new Set<string>();
  // Per machine: the runs whose dropped events were logged, and how many there were in all.
  readonly #foreignLogged = new Map<string, { runs: Set<string>; count: number }>();
  readonly #traffic = new Map<string, MachineTraffic>();
  readonly #live = new Map<string, Live>();
  readonly #pending = new Map<string, Pending>();
  // Runs in `delivering` that their machine does not work on, with the time of the first heartbeat that said so.
  readonly #noDelivery = new Map<string, number>();
  readonly #refusalQuietMs: number;
  // run id and event type -> the timer that reports the count once the refusals of that type stop.
  readonly #refusalQuiet = new Map<string, NodeJS.Timeout>();
  // Command id -> the runner process (hello.instance) that answered it.
  readonly #answered = new Map<string, string | undefined>();
  // Each run.stop that got no result in time on a connection that is still open: its ok still ends the run.
  readonly #late = new Map<string, Pending>();
  // Inside #atomically: what waits for the commit.
  #afterCommit: (() => void)[] | null = null;
  // The disabled users that the open pages know about.
  readonly #disabledUsers = new Set<string>();
  // The line of the action that runs now, until a transaction wrote it.
  #accessLine: (() => void) | null = null;
  // Facts of ticket runs, folded from their stored events. A cache: it is rebuilt from the store when missing.
  readonly #facts = new Map<string, Facts>();
  readonly #feeds = new Set<FeedClient>();
  readonly #activity: ActivityFeed;
  readonly #questions: RunnerQuestions;
  readonly #fileReads: FileReads;
  readonly #changeReads: ChangeReads;
  readonly #terminals: TerminalRuns;
  readonly #changeRequests: ChangeRequests;
  readonly #notify: Notifier;
  readonly #notifyOfSchedule: ScheduleNotifier;
  #notificationsFailed = 0;
  #settings: Settings;
  readonly #autoDeliveryOffSince: string | null;
  readonly #autoDeliveryOn: boolean;
  // A machine that has not connected since the start counts as heard then.
  readonly #accessRechecked = new Set<string>();
  readonly #startedMs = Date.now();
  readonly #mergeGapMs: number;
  readonly #loginRequired: boolean;
  readonly #reverts: RevertControl;
  #memory: MemoryPort | undefined;
  #scheduling = false;
  #scheduleAgain = false;
  #closed = false;

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.#sharedToken = options.sharedToken;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    this.#heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
    this.#lostRunGraceMs = options.lostRunGraceMs ?? 30_000;
    this.#capacityHoldMs = options.capacityHoldMs ?? 60_000;
    this.#refusalQuietMs = options.refusalQuietMs ?? REFUSAL_QUIET_MS;
    this.#notify = options.notify ?? httpNotifier();
    this.#notifyOfSchedule = options.notifySchedule ?? httpNotifier();
    this.#autoDeliveryOffSince = options.autoDeliveryOff === true ? new Date().toISOString() : null;
    this.#autoDeliveryOn = options.autoDeliveryOn === true && options.autoDeliveryOff !== true;
    this.#mergeGapMs = options.mergeGapMs ?? MERGE_GAP_MS;
    this.#loginRequired = options.loginRequired === true;
    this.#activity = new ActivityFeed({
      closed: () => this.#closed,
      send: (frame) => {
        for (const feed of this.#feeds) feed.send(frame);
      },
    });
    this.#reverts = this.#revertControl();
    this.#questions = new RunnerQuestions({
      store: this.store,
      preflightRunTimeoutMs: options.preflightRunTimeoutMs ?? PREFLIGHT_RUN_TIMEOUT_MS,
      protectionTimeoutMs: options.protectionTimeoutMs ?? PROTECTION_READ_TIMEOUT_MS,
      closed: () => this.#closed,
      live: (id) => this.#live.get(id),
      listMachines: () => this.listMachines(),
      machine: (id) => this.#view(this.#record(id)),
      name: (id) => this.#name(id),
      broadcastMachine: (id) => this.#broadcastMachineId(id),
      guarded: (what, act) => this.#guarded(what, act),
    });
    this.#fileReads = new FileReads({
      store: this.store,
      timeoutMs: options.fileReadTimeoutMs ?? FILE_READ_TIMEOUT_MS,
      closed: () => this.#closed,
      live: (id) => this.#live.get(id),
      facts: (runId) => this.#factsOf(runId),
    });
    this.#changeReads = new ChangeReads({
      store: this.store,
      timeoutMs: CHANGE_READ_TIMEOUT_MS,
      closed: () => this.#closed,
      live: (id) => this.#live.get(id),
      facts: (runId) => this.#factsOf(runId),
    });
    this.#terminals = new TerminalRuns({
      store: this.store,
      projects: () => this.#settings.projects,
      apply: (runId, input) => this.#apply(runId, input),
      append: (run, event) => void this.#appendOrchestratorEvent(run, event),
      broadcastRun: (run) => this.#broadcastRun(run),
      send: (machineId, frame) => void this.#live.get(machineId)?.conn?.send(frame),
    });
    this.#changeRequests = new ChangeRequests({
      store: this.store,
      live: (machineId) => this.#live.get(machineId),
      facts: (runId) => this.#factsOf(runId),
      broadcastRun: (run) => this.#broadcastRun(run),
      noticeOn: () => this.#settings.change_request_notice === true,
      notify: (run, reason) => this.#notifyChange(run, reason, "run.change_request"),
      revertStatus: (run, report) => this.#reverts.prStatus(run, report),
    });
    if (this.#autoDeliveryOffSince !== null) this.store.logServerStop("the server started with BRT_AUTO_DELIVERY=off");
    this.#settings = this.#withServerStop(this.store.getSettings());
    if (this.#sharedToken !== undefined) {
      for (const id of this.store.adoptRunMachines()) serverLog("warn", `added machine ${id} from the stored runs; it uses the shared BRT_RUNNER_TOKEN`);
    }
    this.#recheckStoredLinks();
    this.#markUncheckedRuns();
  }

  // An open run that an older server stored or judged says nothing about it, or something old. So at every start.
  #markUncheckedRuns(): void {
    for (const run of this.store.listRuns()) {
      if (run.kind !== "ticket" || isTerminal(run.state) || run.gates_passed === undefined) continue;
      const { gates_checked, only_too_large } = projectRun(run, this.#factsOf(run.id));
      if (gates_checked === run.gates_checked && only_too_large === run.only_too_large) continue;
      const next = { ...run };
      delete next.gates_checked;
      delete next.only_too_large;
      this.store.updateRun({ ...next, ...(gates_checked === undefined ? {} : { gates_checked }), ...(only_too_large === undefined ? {} : { only_too_large }) });
    }
  }

  // A run stored before its delivery link was checked against the run's project still has the runner's link. The
  // facts decide it again once per database, so the run lists, the run page, the transcript and the evidence pack
  // agree. A run whose facts have no project to check a link against is left as stored.
  #recheckStoredLinks(): void {
    if (this.store.startupStepDone(RECHECK_LINKS_STEP)) return;
    for (const run of this.store.listRuns()) {
      if (run.kind !== "ticket" || (run.pr_url === undefined && run.change_requests === undefined)) continue;
      const facts = deriveFacts(this.store.eventsAfter(run.id, 0).map((stored) => stored.envelope));
      if (facts.unjudged_links.size > 0) continue;
      const projected = projectRun(run, facts);
      const why = (repo: string): string =>
        facts.refused_links.has(repo) ? "it is not a change request of the run's project" : "the run has no delivery in its deliver stage with this link";
      const lines: string[] = [];
      const next: Run = { ...run };
      if (projected.pr_url !== run.pr_url) {
        delete next.pr_url;
        delete next.pr_state;
        delete next.pr_checks;
        delete next.pr_checks_unknown;
        delete next.pr_checked_at;
        delete next.pr_not_found_since;
        delete next.pr_facts;
        delete next.pr_look;
        if (projected.pr_url !== undefined) next.pr_url = projected.pr_url;
        lines.push(linkChange(run.pr_url, projected.pr_url, why("")));
      }
      const before = new Map((run.change_requests ?? []).map((c) => [c.repo, c.url]));
      const after = new Map((projected.change_requests ?? []).map((c) => [c.repo, c.url]));
      for (const repo of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(repo) !== after.get(repo)) lines.push(`repo ${JSON.stringify(repo.slice(0, 100))}: ${linkChange(before.get(repo), after.get(repo), why(repo))}`);
      }
      if (lines.length === 0) continue;
      if (projected.change_requests === undefined) delete next.change_requests;
      else next.change_requests = projected.change_requests;
      this.store.updateRun(next);
      for (const line of lines) serverLog("info", `run ${run.id}: ${line}`);
    }
    this.store.markStartupStep(RECHECK_LINKS_STEP);
  }

  // Machines

  #view(record: MachineRecord): Machine {
    const live = this.#live.get(record.id);
    const machine: Machine = {
      id: record.id,
      hostname: live?.hostname ?? "",
      labels: union(record.labels, live?.labels ?? []),
      repos: live?.repos ?? [],
      capacity: live?.capacity ?? 1,
      online: live?.conn != null,
      enabled: record.enabled,
      draining: record.draining,
      last_seen: live?.last_seen ?? null,
      runner_version: live?.runner_version ?? "",
      capabilities: live?.capabilities ?? [],
      active_runs: live?.conn != null ? live.active_runs : [],
    };
    if (live?.claude_code_version !== undefined) machine.claude_code_version = live.claude_code_version;
    if (live?.agents !== undefined) machine.agents = live.agents;
    if (live?.sandbox !== undefined) machine.sandbox = live.sandbox;
    if (live?.workspace !== undefined) machine.workspace = live.workspace;
    if (live?.workspace_repos !== undefined) machine.workspace_repos = live.workspace_repos;
    const local = (live?.repo_remotes ?? []).flatMap(({ alias, project }) => (project !== undefined && isLocalProject(project) ? [alias] : []));
    if (local.length > 0) machine.local_repos = local;
    if (live?.preflight !== undefined) machine.preflight = live.preflight;
    if (live?.doctor !== undefined) machine.doctor = live.doctor;
    const preflightRun = this.#questions.preflightRun(record.id);
    if (preflightRun !== undefined) {
      const wait = preflightRunWaitMs(preflightRun, Date.now());
      machine.preflight_run = wait > 0 ? { ...preflightRun, wait_ms: wait } : preflightRun;
    }
    const traffic = this.#traffic.get(record.id);
    if (traffic !== undefined) machine.traffic = traffic;
    if (record.slot_limit !== null) machine.slot_limit = record.slot_limit;
    return machine;
  }

  setMachineTraffic(id: string, traffic: MachineTraffic): void {
    if (this.#closed || this.store.getMachine(id) === undefined) return;
    this.#traffic.set(id, traffic);
    this.#broadcastMachineId(id);
  }

  #record(id: string): MachineRecord {
    const record = this.store.getMachine(id);
    if (record === undefined) throw new HttpError(404, `unknown machine ${id}`);
    return record;
  }

  listMachines(): Machine[] {
    return this.store.listMachines().map((record) => this.#view(record));
  }

  enrolMachine(request: EnrolMachineRequest, who: AccessWho = BY_SERVER): MachineToken {
    try {
      const { record, token } = this.store.transaction(() => enrolMachine(this.store, request, who));
      const machine = this.#view(record);
      this.#broadcastMachine(machine);
      this.#schedule();
      return { machine, token };
    } catch (error) {
      if (error instanceof MachineExistsError) throw new HttpError(409, error.message);
      throw error;
    }
  }

  updateMachine(id: string, request: UpdateMachineRequest, who: AccessWho = BY_SERVER): Machine {
    const record = this.#changeMachine(() => changeMachine(this.store, id, request, who));
    if (!record.enabled) this.#disconnect(id, CLOSE.disabled, `machine ${id} is disabled`);
    const machine = this.#view(record);
    this.#broadcastMachine(machine);
    this.#schedule();
    return machine;
  }

  rotateToken(id: string, who: AccessWho = BY_SERVER): MachineToken {
    const { record, token } = this.#changeMachine(() => newMachineToken(this.store, id, who));
    this.#disconnect(id, CLOSE.tokenReplaced, `the token of machine ${id} was replaced`);
    const machine = this.#view(record);
    this.#broadcastMachine(machine);
    this.#schedule();
    return { machine, token };
  }

  #changeMachine<T>(change: () => T): T {
    try {
      return this.store.transaction(change);
    } catch (error) {
      if (error instanceof UnknownMachineError) throw new HttpError(404, error.message);
      throw error;
    }
  }

  deleteMachine(id: string, who: AccessWho = BY_SERVER): void {
    const runs = this.store.transaction(() => {
      who.check();
      this.#record(id);
      if (this.#live.get(id)?.conn != null) throw new HttpError(409, `machine ${id} is online`);
      const runs = this.store.listRuns().filter((run) => !isTerminal(run.state) && (run.machine_id === id || this.#pinnedTo(run) === id));
      const open = runs.filter((run) => run.kind !== "terminal");
      if (open.length > 0) throw new HttpError(409, `machine ${id} has ${open.length} run(s) that are not final`);
      this.store.deleteMachine(id);
      this.store.logAccess(who.actor, "machine.delete", `machine ${id}`);
      return runs;
    });
    this.#live.delete(id);
    this.#questions.forgetMachine(id);
    this.#traffic.delete(id);
    this.#foreignLogged.delete(id);
    for (const run of runs) this.#terminals.end(run.id, `machine ${id} was removed`);
    for (const feed of this.#feeds) feed.send({ type: "machine_removed", id });
    this.#schedule();
  }

  // A command on the server can change a machine while it is connected. A token counts only at the connect, so without
  // this a replaced one would keep its connection.
  checkMachineAccess(): void {
    if (this.#closed) return;
    for (const [id, live] of this.#live) {
      if (live.conn === null) continue;
      const record = this.store.getMachine(id);
      if (record?.enabled === true && record.token_hash === live.tokenHash) continue;
      if (record?.enabled === false) this.#disconnect(id, CLOSE.disabled, `machine ${id} is disabled`);
      else this.#disconnect(id, CLOSE.tokenReplaced, `the token of machine ${id} was replaced`);
      this.#broadcastMachineId(id);
      this.#schedule();
    }
  }

  #disconnect(id: string, code: number, reason: string): void {
    const live = this.#live.get(id);
    if (live?.conn == null) return;
    live.conn.close(code, reason);
    this.#setOffline(id, live);
  }

  // Feed

  addFeed(client: FeedClient, webBuild?: string): void {
    for (const run of this.store.listRuns()) client.send({ type: "run", run });
    for (const frame of this.#activity.frames()) client.send(frame);
    for (const machine of this.listMachines()) client.send({ type: "machine", machine });
    client.send(this.#settingsFrame());
    client.send({ type: "ready", ...(webBuild === undefined ? {} : { web_build: webBuild }) });
    this.#feeds.add(client);
  }

  removeFeed(client: FeedClient): void {
    this.#feeds.delete(client);
  }

  // Replay and subscription happen in one synchronous step, so no event can fall between them.
  subscribe(client: FeedClient, runId: string, after: number): void {
    if (this.store.getRun(runId) === undefined) {
      client.send({ type: "error", error: `unknown run ${runId}` });
      return;
    }
    for (const event of this.store.eventsAfter(runId, after)) client.send({ type: "event", event: clientEvent(event) });
    client.send({ type: "subscribed", run_id: runId });
    client.subscriptions.add(runId);
  }

  #broadcastRun(run: Run): void {
    if (!ACTIVITY_RUN_STATES.has(run.state)) this.#activity.drop(run.id);
    const shown = withoutEndedClaim(run);
    for (const feed of this.#feeds) feed.send({ type: "run", run: shown });
  }

  #broadcastMachine(machine: Machine, preflightUnchanged = false): void {
    let frame: FeedServerFrame = { type: "machine", machine };
    if (preflightUnchanged && machine.preflight !== undefined) {
      const rest = { ...machine };
      delete rest.preflight;
      frame = { type: "machine", machine: rest, preflight_unchanged: true };
    }
    for (const feed of this.#feeds) feed.send(frame);
  }

  #broadcastMachineId(id: string): void {
    const record = this.store.getMachine(id);
    if (record !== undefined) this.#broadcastMachine(this.#view(record));
  }

  #broadcastEvent(event: StoredEvent): void {
    for (const feed of this.#feeds) {
      if (feed.subscriptions.has(event.envelope.run_id)) feed.send({ type: "event", event: clientEvent(event) });
    }
  }

  // Runner hub

  // 401: no valid token. 403: the token is valid but its machine is disabled.
  authenticateHub(authorization: string | undefined): HubAuth | 401 | 403 {
    const token = bearerToken(authorization);
    if (token === null) return 401;
    const auth = authenticate(this.store.listMachines(), token, this.#sharedToken);
    if (auth === null) return 401;
    if (auth.kind === "machine" && this.store.getMachine(auth.machineId)?.enabled !== true) return 403;
    return auth;
  }

  // Returns false when the connection was refused and closed.
  // `held`: the machine is kept away, and closed with this once its token is checked.
  runnerHello(conn: RunnerConn, hello: Hello, auth: HubAuth, held?: { code: number; reason: string }): boolean {
    const id = hello.machine_id;
    let record = this.store.getMachine(id);
    if (auth.kind === "machine") {
      if (auth.machineId !== id) {
        conn.close(CLOSE.wrongMachine, `this token belongs to machine ${auth.machineId}, not ${id}`);
        return false;
      }
      if (record?.token_hash !== auth.tokenHash) {
        conn.close(CLOSE.tokenReplaced, `the token of machine ${id} was replaced`);
        return false;
      }
    } else if (record === undefined) {
      record = { id, labels: [], enabled: true, draining: false, token_hash: null, slot_limit: null, created_at: new Date().toISOString() };
      const added = record;
      this.store.transaction(() => {
        this.store.insertMachine(added);
        this.store.logAccess(BY_SERVER.actor, "machine.enrol", `machine ${id}`, ["with BRT_RUNNER_TOKEN"]);
      });
      serverLog("warn", `enrolled machine ${id} with the shared BRT_RUNNER_TOKEN`);
    } else if (record.token_hash !== null) {
      conn.close(CLOSE.wrongMachine, `machine ${id} has its own token; the shared token is not accepted for it`);
      return false;
    }
    if (!record.enabled) {
      conn.close(CLOSE.disabled, `machine ${id} is disabled`);
      return false;
    }
    if (held !== undefined) {
      conn.close(held.code, held.reason);
      return false;
    }

    const previous = this.#live.get(id);
    if (previous?.conn) previous.conn.close(CLOSE.replaced, "replaced by a newer connection");
    const live: Live = {
      hostname: hello.hostname,
      labels: hello.labels,
      repos: hello.repos,
      capacity: hello.capacity,
      capabilities: hello.capabilities,
      runner_version: hello.runner_version,
      active_runs: previous?.active_runs ?? [],
      last_seen: new Date().toISOString(),
      conn,
      tokenHash: record.token_hash,
      lastSeenMs: Date.now(),
      spools: new Map((hello.spools ?? []).map((spool) => [spool.run_id, spool])),
    };
    if (hello.claude_code_version !== undefined) live.claude_code_version = hello.claude_code_version;
    if (hello.agents !== undefined) live.agents = hello.agents;
    if (hello.instance !== undefined) live.instance = hello.instance;
    if (hello.sandbox !== undefined) live.sandbox = hello.sandbox;
    if (hello.workspace !== undefined) live.workspace = hello.workspace;
    if (hello.workspace_repos !== undefined) live.workspace_repos = hello.workspace_repos;
    if (hello.repo_remotes !== undefined) live.repo_remotes = hello.repo_remotes;
    const preflight = hello.preflight ?? previous?.preflight;
    if (preflight !== undefined) live.preflight = preflight;
    if (hello.doctor !== undefined) live.doctor = hello.doctor;
    this.#live.set(id, live);
    conn.send({ type: "welcome", protocol: PROTOCOL_VERSION, server_time: new Date().toISOString(), capabilities: [MEMORY] });
    this.#broadcastMachine(this.#view(record));
    // Before any step: a lost event can be one that stops an automatic delivery.
    for (const runId of [...live.spools.keys()]) this.#forRun(runId, () => this.#noteLost(runId, id, live, true));
    this.#resume(id, conn);
    this.#schedule();
    this.pollPrs(Date.now(), id);
    return true;
  }

  // After a restore from a backup the server misses events that it once acknowledged. Every number below first_seq had an
  // ack, so one that is missing here never comes, and it would hold up the ack of all later ones. A gap from first_seq up
  // is only late: the runner still has those events.
  #noteLost(runId: string, machineId: string, live: Live, atHello: boolean): void {
    const spool = live.spools.get(runId);
    const run = spool === undefined ? undefined : this.store.getRun(runId);
    if (spool === undefined || run === undefined || run.machine_id !== machineId) return;
    if (this.store.missesRunnerSeqs(runId, spool.first_seq - 1)) {
      // It can write, so it runs before the transaction.
      this.store.contiguousRunnerSeq(runId);
      const sessions = atHello && run.kind === "ticket" && !isTerminal(run.state) ? this.#lostSessions(runId, spool) : [];
      this.#atomically(runId, () => {
        const lost = this.store.loseRunnerSeqs(runId, spool.first_seq - 1);
        if (lost === null) return;
        const which = lost.count === 1 ? "One event of the runner is" : `${lost.count} events of the runner are`;
        const message = `${which} missing in this run (seq ${lost.first_seq} to ${lost.last_seq}), and the runner cannot send ${lost.count === 1 ? "it" : "them"} again. The database of the server was probably restored from a backup.${run.kind === "ticket" ? " A person decides about every later delivery of the run and every later merge into the base branch, also of a revert" : ""}`;
        this.#appendOrchestratorEvent(run, { type: "log", level: "warn", message, lost: { ...lost, ...(sessions.length > 0 ? { sessions } : {}) } });
        this.#onCommit(() => serverLog("warn", `${lost.count} events of machine ${machineId} are lost (seq ${lost.first_seq} to ${lost.last_seq})`, runId));
      });
    }
    live.spools.delete(runId);
  }

  // The sessions of the run that the runner has no more, or that wait for work while the server waits for them.
  #lostSessions(runId: string, spool: SpoolState): NonNullable<LostEvents["sessions"]> {
    const facts = this.#factsOf(runId);
    return [...facts.live].flatMap((session_id): NonNullable<LostEvents["sessions"]> => {
      const known = spool.sessions?.find((session) => session.session_id === session_id);
      if (known === undefined) return [{ session_id, ended: true }];
      return !known.working && (facts.open_turns.get(session_id) ?? 0) > 0 ? [{ session_id, ended: false }] : [];
    });
  }

  runnerClosed(conn: RunnerConn, machineId: string): void {
    // Before the guard below: after a reconnect the old connection is no longer live, but its lookups will never be answered.
    this.#questions.runnerClosed(conn, machineId);
    this.#fileReads.runnerClosed(conn);
    this.#changeReads.runnerClosed(conn);
    const live = this.#live.get(machineId);
    if (this.#closed || live === undefined || live.conn !== conn) return;
    this.#setOffline(machineId, live);
  }

  #setOffline(id: string, live: Live): void {
    live.conn = null;
    this.#broadcastMachineId(id);
    this.#schedule();
  }

  runnerHeartbeat(machineId: string, heartbeat: Heartbeat): void {
    const live = this.#live.get(machineId);
    if (live === undefined) return;
    live.lastSeenMs = Date.now();
    live.last_seen = new Date().toISOString();
    live.active_runs = heartbeat.active_runs;
    const runnerMs = Date.parse(heartbeat.ts);
    if (Number.isFinite(runnerMs)) this.#activity.clockOffset(machineId, live.lastSeenMs - runnerMs);
    if (heartbeat.preflight !== undefined) live.preflight = heartbeat.preflight;
    if (heartbeat.doctor !== undefined) live.doctor = heartbeat.doctor;
    const record = this.store.getMachine(machineId);
    if (record !== undefined) this.#broadcastMachine(this.#view(record), heartbeat.preflight === undefined);
    this.#failLostRuns(machineId, new Set(heartbeat.active_runs), new Set(heartbeat.unreadable));
    if (heartbeat.delivering !== undefined) this.#checkDeliveries(machineId, new Set(heartbeat.delivering), Date.now());
    for (const runId of heartbeat.active_runs) this.#stopOrphan(machineId, runId, true);
    this.#schedule();
  }

  // A runner that restarted has no sessions any more and sends no session.ended for them.
  #failLostRuns(machineId: string, activeRuns: ReadonlySet<string>, unreadable: ReadonlySet<string>, nowMs = Date.now()): void {
    const starting = new Set([...this.#pending.values()].filter((p) => p.type === "run.start").map((p) => p.runId));
    for (const run of this.store.listRuns()) {
      if (run.machine_id !== machineId || run.kind === "terminal" || isTerminal(run.state) || activeRuns.has(run.id) || starting.has(run.id)) {
        continue;
      }
      // A run that just changed may not be in this heartbeat yet.
      if (!unreadable.has(run.id) && nowMs - Date.parse(run.updated_at) < this.#lostRunGraceMs) continue;
      const reason = unreadable.has(run.id)
        ? `machine ${machineId} cannot go on with this run: it cannot read the event numbers of the run on its disk, for example after a power cut. The run workspace is still on that machine. If a delivery had begun, look on the forge first. Then start a new run`
        : run.session_id === null ? `machine ${machineId} does not report this run` : `machine ${machineId} no longer has this session`;
      const answered = run.kind === "prompt" && this.store.eventsAfter(run.id, 0).some(({ envelope: { origin, event } }) => origin === "runner" && event.type === "turn.ended" && event.outcome === "success");
      this.#forRun(run.id, () => this.#apply(run.id, { kind: "session_lost", reason, answered }));
    }
  }

  // The runner lists its runs also when it lost their work, so #failLostRuns does not see this. A heartbeat can cross
  // the command, so one without the delivery is not enough.
  #checkDeliveries(machineId: string, atWork: ReadonlySet<string>, nowMs: number): void {
    for (const run of this.store.listRuns()) {
      if (run.machine_id !== machineId) continue;
      if (run.state !== "delivering" || atWork.has(run.id)) {
        this.#noDelivery.delete(run.id);
        continue;
      }
      const since = this.#noDelivery.get(run.id) ?? nowMs;
      this.#noDelivery.set(run.id, since);
      if (nowMs - since < this.#lostRunGraceMs) continue;
      this.#noDelivery.delete(run.id);
      this.#forRun(run.id, () => this.#applyTicket(run, { kind: "delivery_lost" }));
    }
  }

  checkHeartbeats(nowMs = Date.now()): void {
    for (const [id, live] of this.#live) {
      // A heartbeat waits behind the events that the runner sent before it, so any frame shows that the machine is there.
      const heard = live.conn?.heard?.();
      if (heard !== undefined && heard.atMs > live.lastSeenMs) {
        live.lastSeenMs = heard.atMs;
        live.last_seen = new Date(heard.atMs).toISOString();
      }
      // While the server works on its frames it does not read the socket, so nothing new can arrive.
      const limitMs = this.#heartbeatTimeoutMs * (heard?.waiting === true ? 2 : 1);
      if (live.conn === null || nowMs - live.lastSeenMs <= limitMs) continue;
      serverLog("warn", `machine ${id} closed: no heartbeat for ${Math.round((nowMs - live.lastSeenMs) / 1000)} s (limit ${Math.round(limitMs / 1000)} s)`);
      live.conn.close(CLOSE.noHeartbeat, "no heartbeat");
      this.#setOffline(id, live);
    }
  }

  // Events of runs that are not assigned to this machine are not stored, but acked, so the runner's spool moves on.
  runnerEvents(conn: RunnerConn, machineId: string, events: readonly HubEvent[]): void {
    const own = new Set<string>();
    const foreign = new Map<string, number>();
    const live = this.#live.get(machineId);
    for (const item of events) {
      const head = "envelope" in item ? item.envelope : item.rejected;
      // The orchestrator seq space is the server's own; a runner may not write into it.
      if (head.origin !== "runner") continue;
      const run = this.store.getRun(head.run_id);
      if (run?.machine_id !== machineId) {
        this.#logForeign(head.run_id, machineId, run);
        foreign.set(head.run_id, Math.max(foreign.get(head.run_id) ?? -1, head.seq));
        continue;
      }
      if (live !== undefined && !own.has(run.id)) this.#noteLost(run.id, machineId, live, false);
      own.add(run.id);
      // A seq that was refused or dropped stays so: a resend with another body does not fill it.
      if ("envelope" in item && this.store.hasRejectedSeq(run.id, head.seq)) continue;
      if ("envelope" in item && !runnerMayWrite(item.envelope.event.type)) {
        this.#refuseType(run, machineId, item.envelope.seq, item.envelope.event.type);
        continue;
      }
      if (run.kind === "terminal" && !this.#terminals.accepts(conn, machineId, run, item)) continue;
      if ("rejected" in item) {
        this.#reject(run, item.rejected.seq, item.rejected.error);
        continue;
      }
      // The run record is the truth about the kind, and the connection about the machine, whatever the runner wrote.
      if (!this.#takeEvent(run, machineId, { ...item.envelope, machine_id: machineId, run_kind: run.kind })) continue;
      if (item.envelope.event.type !== "session.ended") this.#stopOrphan(machineId, run.id, false);
    }
    for (const runId of own) {
      const seq = this.store.contiguousRunnerSeq(runId);
      if (seq >= 0) conn.send({ type: "ack", run_id: runId, seq });
    }
    for (const [runId, seq] of foreign) conn.send({ type: "ack", run_id: runId, seq });
  }

  // Note text does not stay in the history of a run, where a delete of the note does not reach it. The runner takes the
  // answers of the memory tools out too; an older one may not.
  #withoutNotes(run: Run, envelope: EventEnvelope): EventEnvelope {
    const { event } = envelope;
    if (run.kind !== "ticket") return envelope;
    if (event.type === "message.user") {
      // Not by the source of the event: the runner says it, and a message of a person to a ticket run goes out in a prompt too.
      const facts = this.#factsOf(run.id);
      // Of an answer only the text of the person: the decision in its line is the agent's.
      const lines = new Set(facts.answers.map((a) => a.line));
      const requests = [...facts.person_requests.filter((r) => !lines.has(r)), ...facts.answers.map((a) => a.text)];
      const typed = [run.instructions, run.preset?.implement_instructions, run.preset?.review_instructions, ...requests, ...facts.evaluations.map((e) => e.text)].flatMap((words) => (words === undefined ? [] : [words]));
      const served = new Set([...facts.memory_served.flatMap((e) => e.node_ids), ...(facts.constraints?.constraints ?? []).map((c) => c.node_id)]);
      const text = promptWithoutNotes(event.text, typed, served);
      return text === event.text ? envelope : { ...envelope, event: { ...event, text } };
    }
    // By the name of the call, so an answer without the markers goes too.
    if (event.type === "tool.finished" && this.#factsOf(run.id).memory_calls.has(event.tool_use_id)) {
      return { ...envelope, event: { ...event, output: memoryAnswerInHistory(event.output), truncated: false } };
    }
    const clean = quotedBlocksOut(envelope);
    return clean === event ? envelope : { ...envelope, event: clean };
  }

  // The event and the steps it causes are stored together or not at all. An event that is not stored is not acked, so
  // the runner sends it again and its step runs then. false: it was stored before.
  #takeEvent(run: Run, machineId: string, received: EventEnvelope): boolean {
    const envelope = withPatchLimit(this.#withoutNotes(run, received));
    const take = (step: boolean): boolean =>
      this.#atomically(run.id, () => {
        const stored = this.store.appendEvent(envelope);
        if (stored === null) return false;
        this.#remember(stored);
        this.#onCommit(() => {
          if (run.kind === "terminal") this.#terminals.seen(run.id);
          this.#broadcastEvent(stored);
          this.#activity.note(run, machineId, stored.envelope);
        });
        if (step) this.#apply(run.id, { kind: "event", envelope: stored.envelope });
        return true;
      });
    try {
      return take(true);
    } catch (error) {
      if (isTemporaryError(error)) throw error;
      serverLog("error", `the step of runner event seq ${envelope.seq} (${envelope.event.type}) failed, so it is tried once more: ${errorOf(error)}`, run.id);
    }
    // The error may come back at every resend, which would block the machine for all its runs. So the event is stored
    // alone, and a step that fails again leaves the run to a person.
    try {
      if (!take(false)) return false;
    } catch (error) {
      if (isTemporaryError(error)) throw error;
      const lost = `runner event seq ${envelope.seq} (${envelope.event.type}) could not be stored and was dropped: ${errorOf(error)}`;
      // The run may wait for this event forever. First the run, then the ack: after a lock between the two the event
      // comes again, and both are done then.
      if (!onlyShown(envelope, this.#factsOf(run.id))) this.#leaveToPerson(run.id, lost);
      this.#reject(run, envelope.seq, errorOf(error), lost);
      return false;
    }
    this.#forRun(run.id, () => this.#apply(run.id, { kind: "event", envelope }));
    return true;
  }

  // Work for one run of many. A temporary error is thrown: the caller does the work again later. Any other error would
  // come back each time, so the run goes to a person and the other runs go on.
  #forRun(runId: string, act: () => void): void {
    try {
      act();
    } catch (error) {
      if (isTemporaryError(error)) throw error;
      serverLog("error", `a step of the run failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`, runId);
      this.#leaveToPerson(runId, `the server could not go on with this run: ${errorOf(error)}`);
    }
  }

  #leaveToPerson(runId: string, reason: string): void {
    try {
      const run = this.store.getRun(runId);
      if (run === undefined || run.kind === "terminal" || isTerminal(run.state) || run.state === "needs_attention") return;
      if (run.kind === "ticket") {
        this.#commitStep(run, failStep(run, this.#factsOf(runId), reason));
        return;
      }
      this.#atomically(runId, () => {
        const ts = this.#appendOrchestratorEvent(run, { type: "run.state_changed", state: "needs_attention", reason });
        const next = workTime(run, waitsSince(run, { ...run, state: "needs_attention", updated_at: new Date().toISOString() }, ts), ts);
        this.store.updateRun(next);
        this.#onCommit(() => {
          this.#broadcastRun(next);
          this.#notifyChange(next, reason);
          this.#schedule();
        });
      });
    } catch (error) {
      if (isTemporaryError(error)) throw error;
      serverLog("error", `the run could not be left to a person: ${errorOf(error)}`, runId);
    }
  }

  // Runs fn in one transaction, then what fn left for after the commit: a runner or a browser never hears of something
  // that is not stored. Inside another call it is a part of that one.
  #atomically<T>(runId: string, fn: () => T): T {
    if (this.#afterCommit !== null) return fn();
    const after: (() => void)[] = [];
    this.#afterCommit = after;
    let result: T;
    try {
      result = this.store.transaction(() => {
        this.#accessLine?.();
        return fn();
      });
      this.#accessLine = null;
    } catch (error) {
      // They were folded from events that are not stored now.
      this.#facts.delete(runId);
      throw error;
    } finally {
      this.#afterCommit = null;
    }
    const failed: unknown[] = [];
    for (const act of after) {
      try {
        act();
      } catch (error) {
        failed.push(error);
      }
    }
    // The transaction is stored, so an error that repeating does not end is no reason to do it again.
    for (const error of failed) if (!isTemporaryError(error)) serverLog("error", `work after a stored step failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`, runId);
    const temporary = failed.find((error) => isTemporaryError(error));
    if (temporary !== undefined) throw temporary;
    return result;
  }

  // A person's action on a run. Its line in the access log and the check of the login are in the first transaction of the
  // action. Without `who` the server acts, or the caller writes the line.
  #logged<T>(who: AccessWho | undefined, action: AccessAction, runId: string, detail: readonly string[], act: () => T): T {
    if (who === undefined) return act();
    this.#accessLine = () => {
      who.check();
      this.store.logAccess(who.actor, action, `run ${runId}`, detail);
    };
    try {
      const result = act();
      this.#writeAccessLine();
      return result;
    } finally {
      this.#accessLine = null;
    }
  }

  #writeAccessLine(): void {
    const line = this.#accessLine;
    this.#accessLine = null;
    if (line !== null) this.store.transaction(line);
  }

  // Nothing holds back a stop or an interrupt: the line comes after it, and one that fails is told in the server log.
  #loggedAfter(who: AccessWho | undefined, action: AccessAction, runId: string): void {
    if (who === undefined) return;
    try {
      this.store.transaction(() => this.store.logAccess(who.actor, action, `run ${runId}`));
    } catch (error) {
      serverLog("error", `the line of ${action} in the access log could not be written: ${errorOf(error)}`, runId);
    }
  }

  #onCommit(act: () => void): void {
    if (this.#afterCommit === null) act();
    else this.#afterCommit.push(act);
  }

  #logForeign(runId: string, machineId: string, run: Run | undefined): void {
    let logged = this.#foreignLogged.get(machineId);
    if (logged === undefined) this.#foreignLogged.set(machineId, (logged = { runs: new Set(), count: 0 }));
    if (logged.runs.has(runId)) return;
    logged.count += 1;
    if (logged.runs.size < MAX_FOREIGN_RUNS) logged.runs.add(runId);
    // A runner can invent run ids, one per event.
    if (logged.count > 10 && !isPowerOfTen(logged.count)) return;
    const why = run === undefined ? "the run is unknown" : `the run belongs to ${run.machine_id ?? "no machine"}`;
    const many = logged.count > 10 ? ` (${logged.count} times so far)` : "";
    serverLog("warn", `dropped events of run ${runId} from machine ${machineId}: ${why}${many}`, runId);
  }

  // Only the type is logged: it is one of the known types, while the rest of the event is runner text. Every refusal
  // is counted in one row per run and type; the run's history, the server log and the feed hear of the first, of each
  // tenfold count, and of the count when the refusals have stopped for a while, so a flood cannot flood them.
  #refuseType(run: Run, machineId: string, seq: number, type: string): void {
    if (this.store.hasRunnerSeq(run.id, seq)) return;
    const refusal = this.store.refuseRunnerType(run.id, seq, type, `runner event seq ${seq} was refused: a runner may not write ${type}`, new Date().toISOString());
    if (refusal === null) return;
    const key = `${run.id}\n${type}`;
    const pending = this.#refusalQuiet.get(key);
    if (pending !== undefined) clearTimeout(pending);
    this.#refusalQuiet.delete(key);
    if (refusal.count === 1 || isPowerOfTen(refusal.count)) {
      this.#reportRefusal(run.id, machineId, refusal);
      return;
    }
    const timer = setTimeout(() => this.#guarded(`the report of refused events of run ${run.id}`, () => {
      this.#refusalQuiet.delete(key);
      const latest = this.store.runnerRefusal(run.id, type);
      if (latest !== undefined && !this.#closed) this.#reportRefusal(run.id, machineId, latest);
    }), this.#refusalQuietMs);
    timer.unref();
    this.#refusalQuiet.set(key, timer);
  }

  #reportRefusal(runId: string, machineId: string, refusal: RefusedCount): void {
    const run = this.store.getRun(runId);
    if (run === undefined) return;
    const message =
      refusal.count === 1
        ? `runner event seq ${refusal.first_seq} was refused: a runner may not write ${refusal.type}`
        : `${refusal.count} runner events were refused: a runner may not write ${refusal.type} (seq ${refusal.first_seq} to ${refusal.last_seq})`;
    serverLog("warn", `${message} (machine ${machineId})`, run.id);
    this.#appendOrchestratorEvent(run, { type: "log", level: "warn", message, refused: refusal });
  }

  #reject(run: Run, seq: number, error: string, message = `runner event seq ${seq} failed validation and was dropped: ${error}`): void {
    if (!this.store.rejectRunnerSeq(run.id, seq, error)) return;
    serverLog("error", `run ${run.id}: ${message}`, run.id);
    this.#appendOrchestratorEvent(run, { type: "log", level: "error", message });
  }

  // A run can be final while its machine still has it: failed when the answer to run.start was lost, discarded when
  // the user stopped it while its machine was offline. Nobody could stop it from the UI, so the server stops it once,
  // on an event of the run or when the machine reports it in a heartbeat. A failed ticket run keeps its workspace on
  // the machine until the retention time, so only its events count.
  #stopOrphan(machineId: string, runId: string, heartbeat: boolean): void {
    if (this.#orphansStopped.has(runId)) return;
    const run = this.store.getRun(runId);
    if (run === undefined || run.machine_id !== machineId || run.kind === "terminal") return;
    if (run.state !== "discarded" && (run.state !== "failed" || (heartbeat && run.kind === "ticket"))) return;
    this.#orphansStopped.add(run.id);
    try {
      this.#sendCommand(run.machine_id, { type: "run.stop", run_id: run.id });
    } catch {
      this.#orphansStopped.delete(run.id);
    }
  }

  runnerTerminalSession(machineId: string, frame: TerminalSession, nowMs = Date.now()): void {
    this.#terminals.runnerSession(machineId, frame, nowMs);
  }

  // Ends terminal runs whose machine sent no event for them for a long time.
  closeIdleTerminalRuns(nowMs = Date.now(), idleMs = TERMINAL_IDLE_MS): void {
    this.#terminals.closeIdle(nowMs, idleMs);
  }

  #refuseTerminal(runId: string): void {
    if (this.store.getRun(runId)?.kind === "terminal") throw new HttpError(409, TERMINAL_READ_ONLY);
  }

  // `machineId`: the machine of the connection the result came on. A result for a command sent to another machine is ignored.
  runnerCommandResult(result: CommandResult, machineId?: string): void {
    const late = this.#late.get(result.command_id);
    const pending = this.#pending.get(result.command_id) ?? late;
    if (pending === undefined) return;
    if (machineId !== undefined && pending.machineId !== machineId) {
      serverLog("warn", `ignored a command result from machine ${machineId}: the command was sent to machine ${pending.machineId}`, pending.runId);
      return;
    }
    if (pending.timer !== null) clearTimeout(pending.timer);
    this.#pending.delete(result.command_id);
    this.#late.delete(result.command_id);
    this.#answered.set(result.command_id, this.#live.get(pending.machineId)?.instance);
    try {
      this.#forRun(pending.runId, () => this.#takeResult(result, pending));
    } catch (error) {
      // Its step is not stored: #resume sends the command again, and the runner repeats its answer.
      this.#answered.delete(result.command_id);
      throw error;
    }
  }

  #takeResult(result: CommandResult, pending: Pending): void {
    if (this.#reverts.result(this.store.getRun(pending.runId), result)) return;
    if (pending.resent && !result.ok && (result.error ?? "").includes(RUN_EXISTS_ERROR)) {
      // The first run.start reached the runner under another id (a server older than the fixed id) or before a
      // runner restart. The run's events and the heartbeat decide its state.
      this.#log(pending.runId, "warn", `machine ${this.store.getRun(pending.runId)?.machine_id ?? "?"} already has this run (${result.error}); its events decide the state of the run`);
      return;
    }
    const shuttingDown = !result.ok && result.code === SHUTTING_DOWN;
    if (shuttingDown && (pending.type === "run.stop" || (pending.type === "run.start" && this.#stopSent(pending.runId)))) {
      this.#orphansStopped.delete(pending.runId);
      this.#stopUnreached(pending.runId, "shut down");
      return;
    }
    const notReady = !result.ok && result.code === AGENT_NOT_READY;
    if (pending.type === "run.start" && (result.code === AT_CAPACITY || notReady) && !result.ok && this.#stopSent(pending.runId)) {
      this.#stopUnreached(pending.runId, notReady ? "could not use the agent of the run" : "had no free slot");
      return;
    }
    if (pending.type === "run.start" && !result.ok && (shuttingDown || notReady || result.code === AT_CAPACITY) && this.#backToQueue(pending.runId, result.error, shuttingDown ? "shutting_down" : notReady ? "agent" : "full")) return;
    if (shuttingDown && this.#waitForRestart(result.command_id, pending)) return;
    this.#commandDone(pending.runId, pending.type, result.ok, result.error, result.command_id, result.code);
  }

  #waitsFor(run: Run, commandId: string | undefined): boolean {
    const open = pendingCommand(run, this.#factsOf(run.id));
    return open !== null && (commandId === open.id || commandId === retryId(open.id));
  }

  // A runner that shuts down did not take the command, or cut the preparation of the run. #resume sends the command the
  // run waits for again when the machine reconnects, so the run keeps its state. false: nothing sends this command
  // again (a message, an interrupt), so it counts as refused.
  #waitForRestart(commandId: string, pending: Pending): boolean {
    const run = this.store.getRun(pending.runId);
    if (run === undefined) return false;
    if (pending.type === "ticket.comment") {
      // No failure is stored: #resume sends a first comment again, and a person can ask again for a later one.
      this.#log(run.id, "warn", `machine ${pending.machineId} is shutting down its runner; the comment is not confirmed, and an earlier send may have written it`);
      return true;
    }
    const merge = run.state === "merging" ? this.#factsOf(run.id).merge : undefined;
    if (merge === undefined || merge.answer !== undefined || merge.request?.command_id !== commandId) {
      const open = run.kind === "ticket" ? pendingCommand(run, this.#factsOf(run.id)) : null;
      if (open === null || open.command === null || (commandId !== open.id && commandId !== retryId(open.id))) return false;
      this.#answered.delete(open.id);
    }
    // Kept as pending on the connection that goes away: until the reconnect no heartbeat may count the run as lost.
    this.#pending.set(commandId, { ...pending, timer: null });
    this.#log(run.id, "warn", `machine ${pending.machineId} is shutting down its runner; ${pending.type} is sent again when the machine reconnects`);
    return true;
  }

  // The runner counts its slots itself and found none free, its agent is not ready, or it is shutting down. The run waits
  // in the queue again. Its machine gets no new run until a slot there may be free (see Live.full) or it connects again,
  // and no run of that agent until its next hello, so the queue does not send it back at once. A run whose preparation a runner restart cut has events, so #pinnedTo keeps it on
  // its machine.
  #backToQueue(runId: string, error: string | undefined, why: "full" | "agent" | "shutting_down"): boolean {
    const shuttingDown = why === "shutting_down";
    const run = this.store.getRun(runId);
    if (run === undefined || run.machine_id === null) return false;
    const cut = run.state === "preparing" && run.kind === "ticket" && !shuttingDown;
    if (run.state !== "queued" && !cut) return false;
    // Another machine counts the events of the run from 0 again, and the store drops a seq it has.
    if (shuttingDown && this.store.hasRunnerSeq(runId, 0)) return false;
    const machineId = run.machine_id;
    let back: Run = { ...run, state: "queued", machine_id: null, updated_at: new Date().toISOString() };
    const message = shuttingDown
      ? `machine ${machineId} is shutting down its runner; the run is back in the queue`
      : why === "agent"
        ? `${error ?? `machine ${machineId} cannot use the agent of the run now`}; the run is back in the queue until a machine has the agent ready`
        : `${error ?? `machine ${machineId} is at capacity`}; the run is back in the queue until a slot is free`;
    this.#atomically(runId, () => {
      if (cut) back = workTime(run, back, this.#appendOrchestratorEvent(back, { type: "run.state_changed", state: "queued", reason: message }));
      this.store.updateRun(back);
      this.#appendOrchestratorEvent(back, { type: "log", level: "warn", message });
    });
    this.#broadcastRun(back);
    const live = this.#live.get(machineId);
    if (why === "agent") this.#agentNotReady(machineId, run.agent ?? DEFAULT_AGENT);
    else if (live !== undefined) live.full = { untilMs: Date.now() + this.#capacityHoldMs, runs: runsKey(machineId, this.store.listRuns()) };
    this.#schedule();
    return true;
  }

  // The next hello of the machine says it anew.
  #agentNotReady(machineId: string, agent: string): void {
    const live = this.#live.get(machineId);
    if (live?.agents === undefined) return;
    live.agents = live.agents.map((one) => (one.name === agent && one.ready ? { ...one, ready: false } : one));
    this.#broadcastMachineId(machineId);
  }

  #commandDone(runId: string, type: CommandType, ok: boolean, error: string | undefined, commandId?: string, code?: string, unanswered?: string): void {
    const input: RunInput = { kind: "command_result", command: type, ok };
    if (error !== undefined) input.error = error;
    if (code !== undefined) input.code = code;
    if (commandId !== undefined) input.command_id = commandId;
    if (!ok) {
      if (type === "run.stop") this.#orphansStopped.delete(runId);
      const run = this.store.getRun(runId);
      // After a restart a command can come again to a runner that has done it, and its events are here before this answer.
      if (run !== undefined && code === COMMAND_SEEN && !this.#waitsFor(run, commandId)) return serverLog("info", `${type} ${commandId ?? ""} came again, and the runner had done it already`, runId);
      if (run !== undefined) {
        this.#appendOrchestratorEvent(run, {
          type: "log",
          level: unanswered === undefined ? "error" : "warn",
          message: unanswered ?? `command ${type} failed: ${error ?? "no reason given"}`,
        });
        if (type === "ticket.comment") this.#commentFailed(run, `the runner refused the comment: ${error ?? "no reason given"}`, false);
      }
    }
    this.#apply(runId, input);
  }

  #sendCommand(machineId: string, command: Command, options: SendOptions = {}): void {
    const live = this.#live.get(machineId);
    const conn = live?.conn;
    const offline = `machine ${live?.hostname || machineId} is offline`;
    if (conn == null) throw new HttpError(409, offline);
    this.#refuseLocked(command, options.engine ?? false);
    const commandId = options.id ?? randomUUID();
    if (!conn.send({ type: "command", command_id: commandId, command: this.#withMemoryTools(command, live?.capabilities ?? []) })) {
      throw new HttpError(409, offline);
    }
    const engine = options.engine ?? false;
    const timeoutMs = options.timeoutMs === undefined ? this.#commandTimeoutMs : options.timeoutMs;
    const previous = this.#pending.get(commandId);
    if (previous?.timer != null) clearTimeout(previous.timer);
    this.#answered.delete(commandId);
    this.#late.delete(commandId);
    const wait = (ms: number, again: boolean): NodeJS.Timeout => {
      const timer = setTimeout(() => this.#guarded(`the time limit of ${command.type} for run ${command.run_id}`, () => {
        if (this.#pending.get(commandId)?.timer !== timer) return;
        const pending = this.#pending.get(commandId);
        // A person waits for a stop: the backlog does not give it more time.
        if (pending !== undefined && pending.type !== "run.stop" && conn.behind?.() === true && this.#live.get(machineId)?.conn === conn) {
          if (!again) this.#log(command.run_id, "warn", `no result for ${command.type} within ${ms / 1000} s: the server has not read all events of machine ${machineId} yet; it waits for the result`);
          pending.timer = wait(ms, true);
          return;
        }
        if (pending?.type === "run.stop" && this.#live.get(machineId)?.conn !== pending.conn) {
          // The machine is away: the stop is kept, and #resume discards the run when the machine comes back.
          pending.timer = null;
          this.#log(command.run_id, "warn", `no result for run.stop within ${ms / 1000} s and machine ${machineId} disconnected; the run is discarded when the machine reconnects`);
          return;
        }
        this.#pending.delete(commandId);
        if (pending?.resent === true && this.#live.get(machineId)?.conn !== pending.conn) {
          // The runner may have started the session before the connection dropped; the reconnect sends run.start again.
          this.#log(command.run_id, "warn", `no result for ${command.type} within ${ms / 1000} s and machine ${machineId} disconnected; it is sent again when the machine reconnects`);
          return;
        }
        if (engine) {
          // A refusal that comes later must still reach the run, which waits for nothing else.
          if (pending !== undefined) this.#late.set(commandId, { ...pending, timer: null });
          this.#log(command.run_id, "warn", `no result for ${command.type} within ${ms / 1000} s; the run goes on when it comes, and the command is sent again when machine ${machineId} reconnects`);
          return;
        }
        const unanswered =
          pending?.type === "run.stop" && mayWait(conn)
            ? `the stop has no answer from machine ${machineId} after ${ms / 1000} s: the answer waits behind events of the machine that the server has not taken yet, and still ends the run when it comes`
            : undefined;
        if (pending?.type === "run.stop") this.#late.set(commandId, { ...pending, timer: null });
        this.#commandDone(command.run_id, command.type, false, `no result from the runner within ${ms / 1000} s`, undefined, undefined, unanswered);
      }), ms);
      return timer;
    };
    const timer = timeoutMs === null ? null : wait(timeoutMs, false);
    this.#pending.set(commandId, { runId: command.run_id, machineId, type: command.type, timer, conn, engine, resent: options.resent ?? false });
  }

  // Every command of a run that writes, checks or delivers goes out through #sendCommand, so this one check holds it
  // back before a person approved a plan. ChangeRequestWatch sends on its own, only pr.status, which reads the forge.
  #refuseLocked(command: Command, engine: boolean): void {
    const run = this.store.getRun(command.run_id);
    if (run === undefined || run.plan !== true) return;
    const refusal = planLock(run, this.#factsOf(run.id).plan, command);
    if (refusal === null) return;
    serverLog("error", `held back ${command.type}: ${refusal}`, run.id);
    // Nobody waits for the answer to a command of the engine, so the run has to show it.
    if (engine) queueMicrotask(() => this.#guarded(`telling about the held back ${command.type} of run ${run.id}`, () => this.#heldBack(run.id, command.type)));
    throw new HttpError(409, refusal);
  }

  // Later than the step that wanted the command: that step still has the run as it was.
  #heldBack(runId: string, type: CommandType): void {
    const run = this.store.getRun(runId);
    if (run === undefined) return;
    const reason = `the server held back ${type}: no person approved a plan of this run, as after a server without the plan step worked on it. Stop the run and start a new one.`;
    if (isTerminal(run.state)) this.#log(runId, "error", reason);
    else this.#leaveToPerson(runId, reason);
  }

  #log(runId: string, level: "info" | "warn" | "error", message: string): void {
    const run = this.store.getRun(runId);
    if (run !== undefined) this.#appendOrchestratorEvent(run, { type: "log", level, message });
  }

  // Runs

  // by: the person whose request this is.
  #apply(runId: string, input: RunInput, by?: AutoDeliveryActor): void {
    const run = this.store.getRun(runId);
    if (run === undefined) return;
    if (input.kind === "event" && this.#reverts.taken(run, input.envelope)) return;
    if (run.kind === "ticket") {
      const stopping = this.#stopWaits(runId);
      this.#applyTicket(run, input.kind === "event" && stopping ? { ...input, stopping } : input, by);
      return;
    }
    const { run: reduced, change } = reduceRun(run, input, new Date().toISOString());
    if (reduced === run) return;
    this.#atomically(runId, () => {
      let next = reduced;
      if (change !== null) {
        const event: Event = { type: "run.state_changed", state: change.state };
        if (change.reason !== undefined) event.reason = change.reason;
        const ts = this.#appendOrchestratorEvent(next, namedEvent(event, by));
        next = workTime(run, waitsSince(run, this.#startedAt(run, next, ts), ts), ts);
      }
      this.store.updateRun(next);
      this.#onCommit(() => {
        this.#broadcastRun(next);
        if (change === null) return;
        this.#notifyChange(next, change.reason);
        this.#schedule();
      });
    });
  }

  #factsOf(runId: string): Facts {
    let facts = this.#facts.get(runId);
    if (facts === undefined) {
      facts = deriveFacts(this.store.eventsAfter(runId, 0).map((stored) => stored.envelope));
      this.#facts.set(runId, facts);
    }
    return facts;
  }

  #remember(stored: StoredEvent): void {
    const facts = this.#facts.get(stored.envelope.run_id);
    if (facts !== undefined) foldFacts(facts, stored.envelope);
  }

  // Throws PipelineRefusal before anything is stored when a human action is not allowed now.
  #applyTicket(run: Run, input: PipelineInput, by?: AutoDeliveryActor): Run {
    const ctx = this.#pipelineContext();
    return this.#atomically(run.id, () => {
      let current = this.#commitStep(run, stepPipeline(run, this.#factsOf(run.id), input, ctx), by);
      // The steps below are the server's, so they name nobody. Each step closes the stage it completes, so this ends after a few rounds.
      for (let i = 0; i < 20 && !isTerminal(current.state); i++) {
        const step = advancePipeline(current, this.#factsOf(run.id), ctx);
        if (isEmptyStep(step)) break;
        current = this.#commitStep(current, step);
      }
      return current;
    });
  }

  setMemory(memory: MemoryPort): void {
    this.#memory = memory;
    // A crash between the commit of a step and its audit lines leaves them out. A line that exists is not written again.
    for (const run of this.store.listRuns()) {
      if (run.kind !== "ticket" || isTerminal(run.state)) continue;
      for (const event of this.#factsOf(run.id).memory_served) this.#logServed(run, event);
    }
  }

  // Building the notes of a prompt never fails or stops a run: an error gives a prompt without notes and a log line.
  #pipelineContext(): PipelineContext {
    const delivery = (run: Run): AutomaticInputs => this.#deliveryInputs(run);
    const memory = this.#memory;
    // undefined: the machine is not connected, so nobody knows.
    const resumes = (run: Run): boolean | undefined => (run.machine_id === null ? undefined : this.#live.get(run.machine_id)?.capabilities.includes(RESUME_SESSION));
    if (memory === undefined) return { delivery, resumes };
    return {
      delivery,
      resumes,
      memory: (run, repos, request) => {
        try {
          const slice = memory.slice(memoryScopes(run, repos), `${request.issue.title}\n${request.issue.body}`, request.only);
          return slice === undefined ? {} : { slice };
        } catch (error) {
          // Only the kind of error: a message may quote stored text.
          return { error: `the notes could not be read (${error instanceof Error ? error.name : "unknown error"})` };
        }
      },
      constraints: (run, repos) => {
        try {
          const scopes = memoryScopes(run, repos ?? []);
          const constraints = memory.constraints(scopes);
          const missable = run.workspace !== undefined && memory.checkedRepos().some((repo) => repos?.includes(repo) !== true);
          if (constraints.length === 0 && !missable) return undefined;
          return { type: "constraints.fixed", constraints, ...(missable ? { repos: repos === undefined ? null : [...repos] } : {}) };
        } catch (error) {
          return { type: "constraints.fixed", constraints: [], error: error instanceof Error ? error.name : "unknown error" };
        }
      },
      noteTitle: (run, repos, id) => {
        try {
          return memory.lookup(memoryScopes(run, repos).filter((scope) => memory.enabled(scope)), id)?.title;
        } catch {
          return undefined;
        }
      },
    };
  }

  // The run's machine as the machine table has it, and its forge project as its runner claimed it while it prepared
  // the run (claimedProject: the claims a delivery link is checked against, without the bound project this check
  // compares them with and without the readings that only a link gets).
  // ofRepos: the repos of a workspace run whose settings count; without it those of the last capture.
  #deliveryInputs(run: Run, ofRepos?: readonly string[]): AutomaticInputs {
    const live = run.machine_id === null ? undefined : this.#live.get(run.machine_id);
    const record = run.machine_id === null ? undefined : this.store.getMachine(run.machine_id);
    const facts = this.#factsOf(run.id);
    const repos = run.workspace === undefined ? [run.repo] : (ofRepos ?? lastCaptureTrees(facts).map((t) => t.repo));
    const needed = run.workspace === undefined ? ["merge"] : ["merge", "workspace", WORKSPACE_MERGE];
    const capabilities = live?.capabilities ?? [];
    return {
      policy: {
        settings: this.#settings.auto_delivery,
        login_required: this.#loginRequired,
        place: {
          machine: record === undefined ? undefined : { id: record.id, enrolled_at: record.created_at, own_token: record.token_hash !== null },
          projects: repos.flatMap((repo) => {
            const project = claimedProject(facts.delivery_claims, repo);
            return project === null ? [] : [{ repo, project }];
          }),
        },
        projects: this.store.decisionProjects(),
      },
      runner: { online: live?.conn != null, can_merge: needed.every((capability) => capabilities.includes(capability)), can_check_change_request: capabilities.includes(CHANGE_REQUEST_CHECK) },
      can_merge_base: capabilities.includes(BASE_MERGE),
      result_only: capabilities.includes(RESULT_ONLY),
      checks_unreadable: (live?.preflight?.checks ?? []).flatMap((check) => (check.id === CHECKS_PREFLIGHT_ID && check.repo !== undefined ? [check.repo] : [])),
      acting: this.#autoDeliveryOn,
      settings_line: this.store.lastAutoDeliveryOff(run, repos),
    };
  }

  #revertControl(): RevertControl {
    return new RevertControl({
      store: this.store,
      loginRequired: this.#loginRequired,
      gapMs: this.#mergeGapMs,
      facts: (run) => this.#factsOf(run.id),
      automatic: (run, repos) => this.#deliveryInputs(run, repos),
      ahead: (mine, nowMs) => this.#ahead(mine, nowMs),
      heardMs: (machineId) => this.#heardMs(machineId),
      run: (id) => this.store.getRun(id),
      machine: (id) => {
        const record = this.store.getMachine(id);
        const live = this.#live.get(id);
        if (record === undefined) return undefined;
        return { id, name: this.#name(id), enrolled_at: record.created_at, own_token: record.token_hash !== null, enabled: record.enabled, online: live?.conn != null, capabilities: live?.capabilities ?? [], repo_remotes: live?.repo_remotes ?? [] };
      },
      record: (run, events, project) => {
        const stored: StoredEvent[] = [];
        const next = this.#atomically(run.id, () => {
          for (const event of events) if (this.#storeOrchestratorEvent(run, event, stored) === null) throw new Error(`the event ${event.type} could not be stored`);
          const projected = project();
          this.store.updateRun(projected);
          return projected;
        });
        this.#onCommit(() => {
          for (const event of stored) this.#broadcastEvent(event);
          this.#broadcastRun(next);
        });
        return next;
      },
      send: (machineId, command, id) => {
        try {
          this.#sendCommand(machineId, command, { id, engine: true });
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
        }
      },
      onCommit: (act) => this.#onCommit(act),
      notify: (run, reason) => this.#notifyChange(run, reason, "run.revert"),
      log: (runId, message) => this.#log(runId, "warn", message),
    });
  }

  revertPreview(runId: string, repo?: string): RevertPreview {
    return this.#reverts.preview(this.#knownRun(runId), repo);
  }

  // A person asks to take an automatic delivery back. The run stays delivered; only Run.revert and events are written.
  // repo: which one of a workspace run.
  requestRevert(runId: string, who: AutoDeliveryWho, repo?: string): Run {
    try {
      const access = { actor: who.actor, check: () => who.person.check() };
      return this.#logged(access, "run.revert", runId, repo === undefined ? [] : [`repo ${repo}`], () => this.#reverts.request(this.#knownRun(runId), who, storedActor(who.actor), repo));
    } catch (error) {
      if (error instanceof RevertRefusal) throw new HttpError(409, error.message);
      throw error;
    }
  }

  #knownRun(runId: string): Run {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    return run;
  }

  // Runs in `merging`: at most one merge command for each, or the person's turn. Runs that wait for the answer to a base
  // merge: the person's turn when the wait is over. Runs with a revert: its next step. Called by a timer, and at once
  // after a change of the settings, so a stop does not wait for the timer.
  checkMerges(nowMs = Date.now()): void {
    if (this.#closed) return;
    for (const run of this.store.listRuns()) {
      const delivery = run.state === "merging" || run.base_merge?.now === "merging";
      if (!delivery && repoReverts(run).length === 0) continue;
      try {
        this.#forRun(run.id, () => (delivery ? this.#stepMerge(run, nowMs, false) : this.#reverts.step(run, nowMs, false)));
      } catch (error) {
        serverLog("error", `the check of the merge of run ${run.id} failed: ${errorOf(error)}`, run.id);
        // Each further run would wait for the same lock. The next turn of the timer comes in some seconds.
        if (isDatabaseBusy(error)) return;
      }
    }
  }

  // Work of a timer: an error is logged and does not stop the server.
  #guarded(what: string, act: () => void): void {
    try {
      act();
    } catch (error) {
      serverLog("error", `${what} failed: ${errorOf(error)}`);
    }
  }

  #stepMerge(run: Run, nowMs: number, repeat: boolean): void {
    const ctx = this.#pipelineContext();
    if (this.#takeMergeAnswer(run) !== run) return;
    const facts = this.#factsOf(run.id);
    if (this.#rechecksAccess(run, facts, nowMs)) return;
    const ahead = this.#ahead({ run_id: run.id, revert: false, ...turnStanding(facts, nowMs), since: facts.merge?.since ?? run.updated_at }, nowMs);
    const overtaken = run.workspace !== undefined && this.#overtaken(run, facts);
    const step = stepMerge(run, facts, ctx, { now_ms: nowMs, gap_ms: this.#mergeGapMs, silent_since_ms: this.#heardMs(run.machine_id), overtaken }, repeat, ahead);
    if (!isEmptyStep(step)) this.#commitStep(run, step);
  }

  // An old "cannot read the checks" may be from before a new login: the machine checks once more before the run goes to
  // a person. true: wait for that answer.
  #rechecksAccess(run: Run, facts: Facts, nowMs: number): boolean {
    const id = run.machine_id;
    if (id === null || run.state !== "merging" || commandOpen(facts.merge)) return false;
    const live = this.#live.get(id);
    const preflight = live?.preflight;
    if (live?.conn == null || preflight === undefined) return false;
    const repos = facts.merge?.repos?.map((entry) => entry.repo) ?? [run.repo];
    if (!preflight.checks.some((check) => check.id === CHECKS_PREFLIGHT_ID && check.repo !== undefined && repos.includes(check.repo))) return false;
    const running = this.#questions.preflightRun(id);
    if (running !== undefined && running.finished_at === undefined) return true;
    const attempt = `${run.id}:${facts.merge_attempts}`;
    if (this.#accessRechecked.has(attempt) || Math.abs(nowMs - Date.parse(preflight.finished_at)) < ACCESS_RECHECK_AGE_MS || this.preflightRunRefusal(id) !== null) return false;
    this.#accessRechecked.add(attempt);
    this.runPreflight(id);
    return true;
  }

  // One merge at a time for each forge project (merge-queue.ts).
  // Whether the merge that a run waited behind went into one of its repos.
  #overtaken(run: Run, facts: Facts): boolean {
    const queued = facts.merge?.queued;
    const ahead = queued?.behind === undefined ? undefined : this.store.getRun(queued.behind);
    if (queued === undefined || ahead === undefined) return false;
    const built = mergeTargets(run, facts, this.#deliveryInputs(run));
    if ("problem" in built) return false;
    return mergedInto(built.targets.map((target) => target.repo), ahead, queued.at, { facts: (other) => this.#factsOf(other.id), events: (runId) => this.store.eventsAfter(runId, 0).map((stored) => stored.envelope) });
  }

  #heardMs(machineId: string | null): number {
    return (machineId === null ? undefined : this.#live.get(machineId)?.lastSeenMs) ?? this.#startedMs;
  }

  #ahead(mine: Pick<MergeTurn, "run_id" | "revert" | "holds" | "started" | "since">, nowMs: number): Ahead {
    return (projects) => {
      const others = mergeTurns(this.store.listRuns().filter((run) => run.id !== mine.run_id), {
        now_ms: nowMs,
        heard_ms: (machineId) => this.#heardMs(machineId),
        facts: (run) => this.#factsOf(run.id),
        events: (runId) => this.store.eventsAfter(runId, 0).map((stored) => stored.envelope),
        automatic: (run) => this.#deliveryInputs(run),
        online: (machineId) => this.#live.get(machineId)?.conn != null,
      });
      return aheadOf({ ...mine, open: false, online: true, projects }, others);
    };
  }

  // An answer stored just before a restart comes before the time limit, every check and a person's stop. Returns the
  // same run when there is none.
  #takeMergeAnswer(run: Run): Run {
    const step = advancePipeline(run, this.#factsOf(run.id), this.#pipelineContext());
    return isEmptyStep(step) ? run : this.#commitStep(run, step);
  }

  #memoryScopesOf(run: Run): MemoryScope[] {
    return memoryScopes(run, memoryRunRepos(run, this.#factsOf(run.id)));
  }

  // Only to find a node that a stored memory.served or constraints.fixed names. A run stored before `placed` got notes of every clone.
  #servedScopesOf(run: Run, facts: Facts): MemoryScope[] {
    return memoryScopes(run, [...new Set([...memoryRunRepos(run, facts), ...(constraintRunRepos(run, facts) ?? []), ...memoryRepos(run), ...(run.workspace === undefined ? [] : (facts.workspace?.repos ?? []).map((r) => r.repo))])]);
  }

  // Decided when the command is sent: the runner that connected again may be another version.
  #withMemoryTools(command: Command, capabilities: readonly string[]): Command {
    // The tools are a part of the Claude sessions of the runner; the note would name tools that another agent does not have.
    if (command.type === "session.start" && (command.agent ?? DEFAULT_AGENT) !== DEFAULT_AGENT) return command;
    // The planning session has no tool beyond reading.
    if (command.type !== "session.start" || command.plan === true || !capabilities.includes(MEMORY)) return command;
    const run = this.store.getRun(command.run_id);
    if (run === undefined || !this.#hasMemoryTools(run)) return command;
    return { ...command, prompt: `${command.prompt}\n\n${memoryToolsNote(command.stage)}`, memory: { tools: true } };
  }

  #hasMemoryTools(run: Run): boolean {
    return run.kind === "ticket" && !isVerifyOnly(run) && this.#memoryScopesOf(run).some((scope) => this.#memory?.enabled(scope) === true);
  }

  // Everything about the scope comes from the run record. A refusal or an error is an answer: memory never stops a run.
  runnerMemoryQuery(conn: RunnerConn, machineId: string, query: MemoryQueryFrame): void {
    const answer = (result: Omit<Extract<ServerFrame, { type: "memory.result" }>, "type" | "query_id">): void => void conn.send({ type: "memory.result", query_id: query.query_id, ...result });
    let result: MemoryQueryAnswer | { error: string };
    try {
      result = this.#memoryAnswer(machineId, query);
    } catch (error) {
      // Only the kind of error: a message may quote stored text.
      serverLog("error", `memory: a query of machine ${machineId} failed (${error instanceof Error ? error.name : "unknown error"})`);
      result = { error: "memory could not be read" };
    }
    if (result.error !== undefined) answer({ error: result.error });
    else if ("nodes" in result) answer({ nodes: result.nodes, truncated: result.truncated });
  }

  #memoryAnswer(machineId: string, query: MemoryQueryFrame): MemoryQueryAnswer | { error: string } {
    const run = this.store.getRun(query.run_id);
    if (run === undefined || run.machine_id !== machineId) {
      serverLog("warn", `refused a memory query of machine ${machineId}: run ${query.run_id} does not belong to it`);
      return { error: "the run does not belong to this machine" };
    }
    const notWorking = { error: "the run or the session is not working" };
    if (run.state !== "running") return notWorking;
    const facts = this.#factsOf(run.id);
    if (!facts.live.has(query.session_id)) return notWorking;
    const memory = this.#memory;
    if (memory === undefined || !this.#hasMemoryTools(run)) return { error: "memory is off for this run" };
    if ((facts.memory_queries.get(query.session_id) ?? 0) >= MEMORY_LIMITS.sessionQueries) return { error: `this session has used its ${MEMORY_LIMITS.sessionQueries} memory queries` };
    if ([...facts.memory_queries.values()].reduce((sum, n) => sum + n, 0) >= MEMORY_LIMITS.runQueries) return { error: `this run has used its ${MEMORY_LIMITS.runQueries} memory queries` };
    const found = memory.query(this.#memoryScopesOf(run), query);
    const review = query.session_id === facts.review_session;
    const event: Extract<Event, { type: "memory.served" }> = {
      type: "memory.served",
      stage: review ? "review" : facts.stage?.stage === "fix" ? "fix" : "implement",
      via: "tool",
      node_ids: found.nodes.map((node) => node.id),
      chars: found.chars,
    };
    if (review && facts.review_starts > 0) event.round = facts.review_starts;
    if (query.op === "search") event.query = redactTokens(query.query ?? "").slice(0, MEMORY_LIMITS.toolQuery);
    // A run never gets a note that its history does not name.
    if (this.#appendOrchestratorEvent({ ...run, session_id: query.session_id }, event) === null) throw new Error("the event was not stored");
    this.#logServed(run, event);
    return found;
  }

  #logServed(run: Run, event: Extract<Event, { type: "memory.served" }>): void {
    try {
      this.#memory?.served(this.#servedScopesOf(run, this.#factsOf(run.id)), event.node_ids, run.id, event.stage, event.round);
    } catch (error) {
      console.error(`memory: the audit log of run ${run.id} misses served notes (${error instanceof Error ? error.name : "unknown error"})`);
    }
  }

  // Marks the notes on the paths that the run changed. In the transaction that makes the run delivered, which happens once
  // per run: a crash or a replay cannot lose a mark or count one twice. An error leaves the marks out, never the delivery.
  #markMemory(run: Run): void {
    if (this.#memory === undefined) return;
    try {
      this.#memory.delivered(run.id, deliveredChanges(run, this.#factsOf(run.id)));
    } catch (error) {
      console.error(`memory: the notes on the paths of run ${run.id} have no mark for it (${error instanceof Error ? error.name : "unknown error"})`);
    }
  }

  // Stores the events and the run of one step together, then tells the browsers, then sends the commands: after a crash
  // the whole step is stored or nothing of it, and the commands can be rebuilt.
  #commitStep(run: Run, step: PipelineStep, by?: AutoDeliveryActor): Run {
    const change = step.change !== null && step.change.state !== run.state && !isTerminal(run.state) ? step.change : null;
    const stored: StoredEvent[] = [];
    let next = run;
    this.#atomically(run.id, () => {
      for (const event of step.events) this.#storeOrchestratorEvent(run, namedEvent(event, by), stored);
      const evaluated = step.events.some((event) => event.type === "evaluation.recorded" || event.type === "plan.decided" || (event.type === "decision.answered" && change?.state === "running"));
      if (evaluated) {
        next = { ...next };
        delete next.claimed_by;
      }
      if (change !== null) {
        next = { ...next, state: change.state };
        const event: Event = { type: "run.state_changed", state: change.state };
        if (change.reason !== undefined) event.reason = change.reason;
        if (change.cause !== undefined) event.cause = change.cause;
        // An evaluation that cannot go on, such as a delivery the runner is too old for, is a stop by the server.
        const ts = this.#storeOrchestratorEvent(next, namedEvent(event, evaluated && change.state === "needs_attention" ? undefined : by), stored);
        next = workTime(run, waitsSince(run, this.#startedAt(run, next, ts), ts), ts);
      }
      next = projectRun(next, this.#factsOf(run.id));
      if (JSON.stringify(next) !== JSON.stringify(run)) {
        // Of a run that ended it is the time of the end, also when more becomes known later.
        next = { ...next, updated_at: isTerminal(run.state) ? run.updated_at : new Date().toISOString() };
        this.store.updateRun(next);
      }
      if (change?.state === "delivered") this.#markMemory(next);
    });
    this.#onCommit(() => this.#afterStep(run, next, step, change, stored));
    return next;
  }

  #afterStep(run: Run, next: Run, step: PipelineStep, change: PipelineStep["change"], stored: readonly StoredEvent[]): void {
    for (const event of stored) this.#broadcastEvent(event);
    for (const event of step.events) if (event.type === "memory.served") this.#logServed(run, event);
    if (next !== run && JSON.stringify(next) !== JSON.stringify(run)) this.#broadcastRun(next);
    const machineId = next.machine_id;
    let refused: { out: (typeof step.commands)[number]; refusal: string } | undefined;
    if (machineId !== null) {
      for (const out of step.commands) {
        const refusal = this.#agentRefusal(machineId, out.command);
        if (refusal !== null) {
          refused = { out, refusal };
          continue;
        }
        try {
          this.#sendCommand(machineId, out.command, { id: out.id, engine: true, timeoutMs: out.command.type === "run.start" ? null : undefined });
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
        }
      }
    }
    if (change !== null) {
      if (isTerminal(change.state)) this.#facts.delete(run.id);
      this.#changeRequests.forgetTarget(run.id);
      if (change.state === "delivering") this.#changeRequests.deliveryStarts(run.id);
      if (change.state === "delivered") this.#sendComment(next);
      this.#notifyChange(next, change.reason ?? next.attention_reason);
      this.#schedule();
    }
    if (refused !== undefined && machineId !== null) this.#refuseAgent(next, machineId, refused.out.command, refused.out.id, refused.refusal);
  }

  // Why the connected machine must not get this command, or null. Offline: it is asked again at the reconnect.
  #agentRefusal(machineId: string, command: Command): string | null {
    const live = this.#live.get(machineId);
    if (live?.conn == null || (command.type !== "run.start" && command.type !== "session.start")) return null;
    const unknown = this.store.unknownAgent(command.run_id);
    return unknown === undefined ? lostAgent(live, command) : `this server does not know the agent ${JSON.stringify(unknown)} of the run; upgrade the server`;
  }

  #refuseAgent(run: Run, machineId: string, command: Command, id: string | undefined, refusal: string): void {
    if (command.type === "run.start") this.#refusedStart(this.store.getRun(run.id) ?? run, machineId, refusal);
    else this.#apply(run.id, { kind: "command_result", command: command.type, ...(id === undefined ? {} : { command_id: id }), ok: false, error: `machine ${machineId}: ${refusal}` });
  }

  // The server records the failure itself when no runner will: the delivered run then shows why it has no comment.
  // Never after a comment that was written: a late refusal (a replay after the run folder was removed) must not hide it.
  // notWritten: the server knows that no ticket.comment reached a runner. A refusal does not prove it: an earlier send
  // may have reached a runner that stopped during the call and lost the run record since.
  #commentFailed(run: Run, error: string, notWritten: boolean): void {
    if (this.#ticketComments(run.id).some((event) => event.ok)) return;
    const event: Event = { type: "ticket.commented", ok: false, tracker: "unknown", ticket: run.ticket?.key ?? "", pr_urls: [], error };
    if (notWritten) event.not_written = true;
    this.#appendOrchestratorEvent(run, event);
  }

  #ticketComments(runId: string): Extract<Event, { type: "ticket.commented" }>[] {
    return this.store.ticketComments(runId).flatMap((stored) => (stored.envelope.event.type === "ticket.commented" ? [stored.envelope.event] : []));
  }

  // Sent when the run becomes delivered and again at each reconnect of its machine until a ticket.commented is
  // stored. Offline: it waits for the reconnect. A runner without the capability gets no command.
  #sendComment(run: Run): void {
    const out = commentCommand(run);
    if (out === null || run.machine_id === null) return;
    const live = this.#live.get(run.machine_id);
    if (live?.conn == null) return;
    if (!live.capabilities.includes("ticket_comment")) {
      this.#commentFailed(run, `the runner of machine ${run.machine_id} cannot comment on tickets (no capability ticket_comment); upgrade the runner`, true);
      return;
    }
    if (!canSayMerge(out.command, live.capabilities)) {
      this.#commentFailed(run, `the runner of machine ${run.machine_id} cannot write the comment for a run with an automatic merge step; upgrade the runner`, true);
      return;
    }
    if (out.id !== undefined && this.#pending.get(out.id)?.conn === live.conn) return;
    try {
      this.#sendCommand(run.machine_id, out.command, { id: out.id, engine: true });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }

  // After a restart or a reconnect: act on events stored before it, then send the command each open stage waits for.
  #resume(machineId: string, conn: RunnerConn): void {
    const nowMs = Date.now();
    // A stop whose answer was lost with the old connection must hold: without this the run would go on below.
    for (const [id, pending] of this.#pending) {
      if (pending.type !== "run.stop" || pending.machineId !== machineId || pending.conn === conn) continue;
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.#pending.delete(id);
      this.#orphansStopped.delete(pending.runId);
    }
    for (const [id, late] of this.#late) if (late.machineId === machineId) this.#late.delete(id);
    for (const stored of this.store.listRuns()) {
      if (stored.machine_id === machineId) this.#forRun(stored.id, () => this.#resumeRun(stored, machineId, conn, nowMs));
    }
  }

  #resumeRun(stored: Run, machineId: string, conn: RunnerConn, nowMs: number): void {
    // Not when a person sent the run on after that stop.
    if (stored.kind !== "terminal" && !isTerminal(stored.state) && this.#stopSent(stored.id)) {
      this.#stopUnreached(stored.id, "could not be reached");
      return;
    }
    if (stored.kind === "prompt" && stored.state === "queued") {
      this.#resendPromptStart(stored, machineId, conn);
      return;
    }
    if (stored.kind !== "ticket") return;
    if (repoReverts(stored).length > 0) {
      this.#reverts.step(stored, nowMs, true);
      stored = this.store.getRun(stored.id) ?? stored;
    }
    if (stored.state === "delivered" && stored.ticket?.key !== undefined && nowMs - Date.parse(stored.updated_at) <= TICKET_COMMENT_RETRY_DAYS * DAY_MS) {
      if (this.#ticketComments(stored.id).length === 0) this.#sendComment(stored);
      return;
    }
    if (isTerminal(stored.state)) return;
    // The command goes out again below.
    this.#noDelivery.delete(stored.id);
    let run = this.#applyTicket(stored, { kind: "resume" });
    if (isTerminal(run.state)) return;
    const process = this.#live.get(machineId)?.instance;
    for (const { id, command } of unfinishedCommands(run, this.#factsOf(run.id))) {
      if ((process !== undefined && this.#answered.get(id) === process) || this.#pending.get(id)?.conn === conn) continue;
      // The runner was replaced by an older one since the person asked.
      if (command.type === "run.push_branch" && !(this.#live.get(machineId)?.capabilities ?? []).includes(PUSH_BRANCH)) {
        this.#apply(run.id, { kind: "command_result", command: command.type, command_id: id, ok: false, error: "the runner of this machine cannot push a branch before the approval" });
        continue;
      }
      try {
        this.#sendCommand(machineId, command, { id, engine: true });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
      }
    }
    if (run.state === "merging") {
      this.#stepMerge(run, nowMs, true);
      return;
    }
    const checked = checkAutomaticDelivery(run, this.#factsOf(run.id), this.#pipelineContext());
    if (checked !== null) {
      run = this.#commitStep(run, checked);
      if (run.state !== "delivering") return;
    }
    const pending = pendingCommand(run, this.#factsOf(run.id), this.#pipelineContext());
    if (pending === null || pending.command === null) return;
    // The process that said ok still does the work. After its restart, or when an older runner does not say which
    // process it is, the command goes out again: the runner does nothing while the work runs or when it is done.
    const instance = this.#live.get(machineId)?.instance;
    if (instance !== undefined && this.#answered.get(pending.id) === instance) return;
    if (this.#pending.get(pending.id)?.conn === conn) return;
    const noAgent = this.#agentRefusal(machineId, pending.command);
    if (noAgent !== null) {
      this.#refuseAgent(run, machineId, pending.command, pending.id, noAgent);
      return;
    }
    const refusal = startRefusal(this.#live.get(machineId), pending.command, run);
    if (refusal !== null) {
      this.#refusedStart(run, machineId, refusal);
      return;
    }
    // An older runner would not know the command.
    if (pending.command.type === "run.keep" && !(this.#live.get(machineId)?.capabilities ?? []).includes(TYPED_TASK)) {
      this.#apply(run.id, { kind: "command_result", command: "run.keep", command_id: pending.id, ok: false, error: TYPED_RUNNER_REFUSAL });
      return;
    }
    if (pending.command.type === "workspace.deliver" && !(this.#live.get(machineId)?.capabilities ?? []).includes("workspace")) {
      this.#apply(run.id, { kind: "command_result", command: "workspace.deliver", command_id: pending.id, ok: false, error: WORKSPACE_DELIVER_UNSUPPORTED });
      return;
    }
    try {
      for (const { id, command } of endsBefore(run, this.#factsOf(run.id), pending.command)) {
        // unfinishedCommands may have sent it on this connection just now.
        if (this.#pending.get(id)?.conn !== conn) this.#sendCommand(machineId, command, { id, engine: true });
      }
      this.#sendCommand(machineId, pending.command, { id: pending.id, engine: true, timeoutMs: pending.command.type === "run.start" ? null : undefined });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }

  // A prompt run with a machine that is still queued: the answer to run.start was lost with the old server process.
  // The runner answers a repeated id with its first result and never starts the session twice.
  // Like the first run.start, it fails the run when no result comes within the command timeout, unless the connection
  // dropped meanwhile: then the next reconnect sends it again.
  #resendPromptStart(run: Run, machineId: string, conn: RunnerConn): void {
    const id = commandId.start(run.id);
    if (this.#answered.has(id) || this.#pending.get(id)?.conn === conn) return;
    const request = this.store.getRunRequest(run.id);
    if (request?.kind !== "prompt") return;
    const command = this.#promptStart(run, request);
    const refusal = this.#agentRefusal(machineId, command) ?? startRefusal(this.#live.get(machineId), command, run);
    if (refusal !== null) {
      this.#refusedStart(run, machineId, refusal);
      return;
    }
    try {
      this.#sendCommand(machineId, command, { id, resent: true });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }

  #promptStart(run: Run, request: Extract<CreateRunRequest, { kind: "prompt" }>): Command {
    const command: Command = { type: "run.start", kind: "prompt", run_id: run.id, repo: run.repo, prompt: request.prompt, limits: request.limits, ...agentField(run) };
    if (request.model !== undefined) command.model = request.model;
    if (request.mode === "verify") command.read_only = true;
    return command;
  }

  // A run.start with `workspace` that cannot be sent: the machine's live connection cannot take it, or the switch is
  // off. A queued run goes back to the queue; a run whose preparation began is ended as lost.
  #refusedStart(run: Run, machineId: string, refusal: string): void {
    const reason = `machine ${machineId} reconnected and ${refusal}`;
    if (run.state !== "queued") {
      this.#apply(run.id, { kind: "session_lost", reason });
      return;
    }
    const back: Run = { ...run, machine_id: null, updated_at: new Date().toISOString() };
    this.store.updateRun(back);
    this.#appendOrchestratorEvent(back, { type: "log", level: "warn", message: `${reason}; the run is back in the queue` });
    this.#broadcastRun(back);
    this.#schedule();
  }

  // Returns the time of the stored event, or null when the event was not stored.
  #appendOrchestratorEvent(run: Run, event: Event): string | null {
    const stored: StoredEvent[] = [];
    const ts = this.#storeOrchestratorEvent(run, event, stored);
    this.#onCommit(() => {
      for (const event of stored) this.#broadcastEvent(event);
    });
    return ts;
  }

  // The caller tells the browsers about `out` once it is committed.
  #storeOrchestratorEvent(run: Run, event: Event, out: StoredEvent[]): string | null {
    const envelope: EventEnvelope = {
      v: PROTOCOL_VERSION,
      origin: "orchestrator",
      machine_id: run.machine_id,
      run_id: run.id,
      session_id: run.session_id,
      agent_id: null,
      run_kind: run.kind,
      seq: this.store.nextSeq(run.id, "orchestrator"),
      ts: new Date().toISOString(),
      event,
    };
    const stored = this.store.appendEvent(envelope);
    if (stored === null) return null;
    this.#remember(stored);
    out.push(stored);
    return envelope.ts;
  }

  // The run leaves the queue when a machine has it and its state moves on to a live one.
  #startedAt(before: Run, after: Run, ts: string | null): Run {
    if (ts === null || before.started_at !== undefined || before.state !== "queued" || before.machine_id === null || isTerminal(after.state)) return after;
    return { ...after, started_at: ts };
  }

  // keys false: the ticket of the run is an issue number, which a runner that reads ticket keys cannot read.
  #machinesOfForge(alias: string, forge: string, keys: boolean): string[] {
    return this.bindingCandidate("repo", alias).machines
      .filter((m) => m.project !== undefined && forgeKey(m.project) === forge && (keys || this.#live.get(m.id)?.capabilities.includes("ticket_key") !== true))
      .map((m) => m.id);
  }

  // A session of the run started and never said what it cost.
  costUnknown(run: Run): boolean {
    if (run.usage?.incomplete === true) return true;
    const facts = this.#factsOf(run.id);
    return [...facts.session_others.keys()].some((sid) => !facts.usage.has(sid) || ((facts.open_turns.get(sid) ?? 0) > 0 && !facts.usage_current.has(sid)));
  }

  #pinnedTo(run: Run): string | null {
    if (run.machine_id !== null || run.state !== "queued") return null;
    // Another machine has another local copy, and its spool would number the run's events again from the start.
    const agreed = run.kind === "ticket" ? (this.#factsOf(run.id).start_machine ?? this.store.lastRunnerEvent(run.id)?.machine_id) : null;
    return agreed ?? this.store.getRunRequest(run.id)?.machine_id ?? null;
  }

  createRun(request: CreateRunRequest, who: AccessWho = BY_SERVER): Run {
    const workspace = request.kind === "ticket" ? request.workspace : undefined;
    const repo = request.repo ?? workspace;
    if (repo === undefined) throw new HttpError(400, "give repo or workspace");
    const picked = request.kind === "ticket" ? request.picked_repos : undefined;
    if (workspace !== undefined && picked !== undefined) {
      const unknown = this.#unknownWorkspaceRepos(workspace, picked);
      if (unknown.length > 0) throw new HttpError(400, `no machine of the workspace ${workspace} has the repo${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}`);
    }
    const stored = projectToStore({ repo, workspace, picked_repos: picked, project: request.project }, this.#settings.projects, this.store.usedProjectIds());
    if ("error" in stored) throw new HttpError(400, stored.error);
    const preset = request.kind === "ticket" && request.preset !== undefined ? findPreset(request.preset, this.#settings.presets) : undefined;
    if (request.preset !== undefined && preset === undefined) throw new HttpError(400, `preset: no preset has the id ${request.preset}.`);
    if (request.machine_id !== undefined) {
      const record = this.store.getMachine(request.machine_id);
      if (record === undefined) throw new HttpError(409, `machine ${request.machine_id} is not enrolled`);
      if (!record.enabled) throw new HttpError(409, `machine ${request.machine_id} is disabled`);
    }
    const shape = { kind: request.kind, typed: request.kind === "ticket" && request.task !== undefined, mode: request.mode };
    // A model without an agent is one of Claude: the default agent must not get it.
    const agent = agentForRun(request.agent ?? (request.model === undefined ? undefined : DEFAULT_AGENT), this.#settings.default_agent, shape);
    const noAgent = agentRefusal(agent, shape);
    if (noAgent !== null) throw new HttpError(400, noAgent);
    const followed = request.kind === "ticket" && request.follow_up_of !== undefined ? this.#followedRun(request, request.follow_up_of) : undefined;
    const now = new Date().toISOString();
    const run: Run = {
      id: randomUUID(),
      kind: request.kind,
      repo,
      machine_id: null,
      session_id: null,
      state: "queued",
      labels: [...new Set(request.labels)],
      limits: request.limits,
      priority: request.priority,
      ...(request.machine_id !== undefined ? { pinned_machine_id: request.machine_id } : {}),
      created_at: now,
      updated_at: now,
    };
    if (workspace !== undefined) run.workspace = workspace;
    if (picked !== undefined) run.picked_repos = [...picked];
    if (stored.project !== undefined) run.project = stored.project;
    if (request.mode === "verify" || preset?.id === VERIFY_PRESET.id) run.mode = "verify";
    if (preset !== undefined) {
      const { plan, ...copy } = preset;
      void plan;
      run.preset = copy;
      if (preset.max_cost_usd !== undefined && request.limits.max_cost_usd === undefined && request.no_cost_limit !== true) run.limits = { ...request.limits, max_cost_usd: preset.max_cost_usd };
    }
    if (request.kind === "prompt") run.prompt = request.prompt;
    else {
      if (request.verify_gates === true) run.verify_gates = true;
      if (request.task !== undefined) run.task = typedTaskToStore(request.task);
      else run.ticket = request.ticket_key !== undefined ? { key: request.ticket_key } : { number: request.ticket_number };
      if (request.change_type !== undefined) {
        run.change_type = request.change_type;
        run.change_type_chosen = true;
      }
      if (request.instructions !== undefined && request.instructions !== "") run.instructions = request.instructions;
      if (request.allow_unfetched_base === true) run.allow_unfetched_base = true;
      if (request.plan ?? (preset?.plan === true && run.mode !== "verify")) {
          run.plan = true;
      }
      if (followed !== undefined) Object.assign(run, followed);
    }
    const by = personOf(who);
    if (by !== undefined) run.started_by = by;
    if (who.through !== undefined) run.started_through = who.through;
    if (who.schedule !== undefined) run.schedule = who.schedule;
    if (agent !== DEFAULT_AGENT) run.agent = agent;
    // The model of a preset is a model of Claude.
    const model = request.model ?? (agent === DEFAULT_AGENT ? preset?.model : undefined);
    if (model !== undefined) run.model = model;
    const through = who.schedule !== undefined ? [`by schedule ${who.schedule.id}`] : who.through === "mcp" ? [`through MCP token ${"login" in who.actor ? who.actor.login : ""}`] : [];
    this.#logged(who, "run.start", run.id, [run.kind, ...through], () =>
      this.#atomically(run.id, () => {
        this.store.insertRun(run);
        this.store.insertRunRequest(run.id, request);
        who.stored?.(run);
        this.#appendOrchestratorEvent(run, namedEvent({ type: "run.state_changed", state: "queued" }, by));
      }),
    );
    this.#broadcastRun(run);
    try {
      this.#schedule();
    } catch (error) {
      // The run is stored, so the call did its work: the next heartbeat places the run.
      if (!isTemporaryError(error)) throw error;
      serverLog("error", `the run could not be placed yet: ${errorOf(error)}`, run.id);
    }
    return this.store.getRun(run.id) ?? run;
  }

  #followedRun(request: Extract<CreateRunRequest, { kind: "ticket" }>, id: string): Pick<Run, "follow_up_of" | "follow_up_branch"> {
    const delivered = this.store.getRun(id);
    if (delivered === undefined) throw new HttpError(400, "follow_up_of: there is no such run");
    const refusal = followUpRequestRefusal(delivered, request);
    if (refusal !== null) throw new HttpError(409, refusal);
    return { follow_up_of: delivered.id, follow_up_branch: delivered.branch };
  }

  // The picked repos that no machine of the workspace reports in the REPOS of its workspace (an older runner: in its
  // repos). Empty while no machine of the workspace has reported since the server started: then the placement waits
  // for one that has them, and the runner checks them against its REPOS.
  #unknownWorkspaceRepos(workspace: string, picked: readonly string[]): string[] {
    const known = new Set<string>();
    let reported = false;
    for (const live of this.#live.values()) {
      if (live.workspace !== workspace) continue;
      reported = true;
      for (const repo of live.workspace_repos ?? live.repos) known.add(repo);
    }
    return reported ? picked.filter((repo) => !known.has(repo)) : [];
  }

  // Scheduler

  #schedule(): void {
    if (this.#scheduling) {
      this.#scheduleAgain = true;
      return;
    }
    this.#scheduling = true;
    try {
      do {
        this.#scheduleAgain = false;
        this.#scheduleOnce();
      } while (this.#scheduleAgain);
    } finally {
      this.#scheduling = false;
    }
  }

  #scheduleOnce(): void {
    const load = new Map<string, number>();
    const repoLoad = new Map<string, number>();
    const blind: BlindRun[] = [];
    const queued: QueuedRun[] = [];
    const foreign = new Map<string, string>();
    const runs = new Map<string, Run>();
    const all = this.store.listRuns();
    const projects = this.#settings.projects;
    // listRuns is newest first; the scheduler wants insertion order to break created_at ties.
    for (const run of [...all].reverse()) {
      if (isTerminal(run.state)) continue;
      if (run.kind === "terminal") continue;
      if (run.machine_id !== null) {
        // Count assignments, not the heartbeat: it lags behind runs just sent. A run that waits for the human holds
        // no slot, so when the human sends it back to work its machine may run more than its capacity for a while.
        if (holdsSlot(run.state)) {
          load.set(run.machine_id, (load.get(run.machine_id) ?? 0) + 1);
          const live = this.#live.get(run.machine_id);
          const machine = { repos: live?.repos ?? null };
          for (const repo of limitedRepos(run, machine, this.#settings.repo_limits)) repoLoad.set(repo, (repoLoad.get(repo) ?? 0) + 1);
          if (countsBlind(run, machine)) blind.push({ run_id: run.id, machine_id: run.machine_id, online: live?.conn != null });
        }
      } else if (run.state === "queued") {
        runs.set(run.id, run);
        const unknown = this.store.unknownAgent(run.id);
        if (unknown !== undefined) {
          foreign.set(run.id, `this server does not know the agent ${JSON.stringify(unknown)} of the run; upgrade the server`);
          continue;
        }
        queued.push({
          id: run.id,
          kind: run.kind,
          ...(run.ticket?.key !== undefined ? { ticket_key: true } : {}),
          ...(run.task !== undefined ? { typed: true } : {}),
          ...(run.workspace !== undefined ? { workspace: run.workspace } : {}),
          ...(run.picked_repos !== undefined ? { picked_repos: run.picked_repos } : {}),
          ...(run.mode !== undefined ? { mode: run.mode } : {}),
          ...(run.follow_up_of !== undefined ? { follow_up: true } : {}),
          ...(run.plan === true ? { plan: true } : {}),
          ...agentField(run),
          repo: run.repo,
          labels: run.labels,
          pinned: this.#pinnedTo(run),
          ...(run.schedule?.forge === undefined ? {} : { allowed: this.#machinesOfForge(run.repo, run.schedule.forge, run.ticket?.key !== undefined) }),
          priority: run.priority,
          created_at: run.created_at,
          project: projectIdOf(run, projects),
        });
      }
    }
    if (queued.length === 0 && foreign.size === 0) return;
    const machines: SchedulerMachine[] = this.store.listMachines().map((record) => {
      const live = this.#live.get(record.id);
      return {
        id: record.id,
        online: live?.conn != null,
        enabled: record.enabled,
        draining: record.draining,
        repos: live?.repos ?? null,
        labels: union(record.labels, live?.labels ?? []),
        capacity: live?.capacity ?? 1,
        slot_limit: record.slot_limit,
        capabilities: live?.capabilities ?? [],
        ...(live?.workspace !== undefined ? { workspace: live.workspace } : {}),
        ...(live?.agents !== undefined ? { agents: live.agents } : {}),
      };
    });
    for (const machine of machines) {
      const live = this.#live.get(machine.id);
      if (live?.full === undefined) continue;
      if (Date.now() >= live.full.untilMs || runsKey(machine.id, all) !== live.full.runs) delete live.full;
      else load.set(machine.id, Math.max(load.get(machine.id) ?? 0, effectiveSlots(machine)));
    }
    const projectLimits = {
      limits: projectSlotLimits(projects),
      load: projectLoads(all, projects),
      names: new Map((projects ?? []).map((p) => [p.id, p.name])),
    };
    const plan = planRuns(queued, machines, load, { limits: this.#settings.repo_limits, load: repoLoad }, blind, projectLimits);

    for (const [runId, reason] of [...plan.reasons, ...foreign]) {
      const run = runs.get(runId);
      if (run === undefined || run.queued_reason === reason) continue;
      const next = { ...run, queued_reason: reason };
      this.#forRun(runId, () => {
        this.store.updateRun(next);
        this.#broadcastRun(next);
      });
    }
    for (const { runId, machineId } of plan.assignments) {
      const run = runs.get(runId);
      if (run !== undefined) this.#forRun(runId, () => this.#assign(run, machineId));
    }
  }

  #assign(run: Run, machineId: string): void {
    const request = this.store.getRunRequest(run.id);
    if (request === undefined) {
      this.#apply(run.id, { kind: "session_lost", reason: "the request of this run is missing" });
      return;
    }
    const assigned: Run = { ...run, machine_id: machineId, updated_at: new Date().toISOString() };
    delete assigned.queued_reason;
    let command: Command;
    let options: SendOptions;
    if (run.kind === "ticket") {
      const start = startCommand(assigned, this.#factsOf(run.id));
      command = start.command;
      options = { id: start.id, engine: true, timeoutMs: null };
    } else if (request.kind === "prompt") {
      command = this.#promptStart(run, request);
      options = { id: commandId.start(run.id) };
    } else {
      this.#apply(run.id, { kind: "session_lost", reason: "the request of this run does not match its kind" });
      return;
    }
    // All of it is stored before run.start goes out: a runner never works on a run whose placement is not stored.
    this.#atomically(run.id, () => {
      this.store.updateRun(assigned);
      const taken: Extract<Event, { type: "log" }> = { type: "log", level: "info", message: `machine ${machineId} takes the run` };
      const live = this.#live.get(machineId);
      if (run.workspace !== undefined) taken.placed = live?.workspace === run.workspace && live.workspace_repos !== undefined ? { workspace_repos: [...live.workspace_repos] } : {};
      this.#appendOrchestratorEvent(assigned, taken);
      this.#onCommit(() => this.#broadcastRun(assigned));
      const stage = run.kind === "ticket" ? this.#factsOf(run.id).stage : undefined;
      // A run sent back to the queue still has its prepare stage open.
      if (run.kind === "ticket" && !(stage?.stage === "prepare" && stage.open)) {
        this.#commitStep(assigned, { events: [{ type: "stage.started", stage: "prepare" }], commands: [], change: null, stop: false });
      }
    });
    try {
      this.#sendCommand(machineId, command, options);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      // The connection dropped before run.start went out, so the runner cannot have started anything.
      const back: Run = { ...(this.store.getRun(run.id) ?? assigned), machine_id: null, updated_at: new Date().toISOString() };
      this.store.updateRun(back);
      this.#appendOrchestratorEvent(back, {
        type: "log",
        level: "warn",
        message: `machine ${machineId} went offline before the run could be sent; the run is back in the queue`,
      });
      this.#broadcastRun(back);
      const live = this.#live.get(machineId);
      if (live?.conn != null) {
        live.conn = null;
        this.#broadcastMachineId(machineId);
      }
      this.#scheduleAgain = true;
    }
  }

  #activeRun(runId: string): Run & { machine_id: string } {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (isTerminal(run.state)) throw new HttpError(409, `run is ${run.state}`);
    const machineId = run.machine_id;
    if (machineId === null) throw new HttpError(409, "run has no machine yet");
    return { ...run, machine_id: machineId };
  }

  #refuseRunnerAction(run: Run, action: RunnerAction): void {
    const live = run.machine_id === null ? undefined : this.#live.get(run.machine_id);
    const refusal = runnerRefusal(run, action, live?.conn != null, live?.hostname);
    if (refusal !== null) throw new HttpError(409, refusal);
  }

  #sessionOf(run: Run): string {
    if (run.session_id === null) throw new HttpError(409, "run has no session yet");
    return run.session_id;
  }

  // Human actions on a ticket run need its runner, except discard, which works like stop.
  #human(run: Run & { machine_id: string }, input: PipelineInput, by: AutoDeliveryActor | undefined): Run {
    this.#refuseRunnerAction(run, input.kind === "message" ? "message" : "evaluate");
    try {
      return this.#applyTicket(run, input, by);
    } catch (error) {
      if (error instanceof PipelineRefusal) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  sendMessage(runId: string, text: string, who?: AccessWho): void {
    this.#logged(who, "run.message", runId, [], () => this.#sendMessage(runId, text, personOf(who)));
  }

  #sendMessage(runId: string, text: string, by: AutoDeliveryActor | undefined): void {
    this.#refuseTerminal(runId);
    const run = this.#activeRun(runId);
    if (run.kind === "ticket") {
      this.#human(run, { kind: "message", text }, by);
      return;
    }
    this.#refuseRunnerAction(run, "message");
    const sessionId = this.#sessionOf(run);
    // Store first, then send: an error of the database means that nothing went out. After a crash between the two the
    // stop does not count and the runner has no message, so nothing that the person sent on is discarded.
    const stopped = this.store.lastStop(run.id);
    if (stopped !== undefined) this.#atomically(run.id, () => this.#appendOrchestratorEvent(run, namedEvent({ type: "run.stop_requested", taken_back: true }, by)));
    this.#writeAccessLine();
    try {
      this.#sendCommand(run.machine_id, { type: "session.send", run_id: run.id, session_id: sessionId, text });
    } catch (error) {
      if (stopped !== undefined) this.#guarded(`the stop of run ${run.id} after a message that was not sent`, () => this.#appendOrchestratorEvent(run, stopped));
      throw error;
    }
  }

  interrupt(runId: string, who?: AccessWho): void {
    this.#refuseTerminal(runId);
    const run = this.#activeRun(runId);
    this.#refuseRunnerAction(run, "interrupt");
    let sessionId = this.#sessionOf(run);
    if (run.kind === "ticket") {
      const facts = this.#factsOf(run.id);
      const review = facts.review_session;
      if (facts.stage?.stage === "review" && facts.stage.open && review !== null && facts.live.has(review)) sessionId = review;
    }
    this.#sendCommand(run.machine_id, { type: "session.interrupt", run_id: run.id, session_id: sessionId });
    this.#loggedAfter(who, "run.interrupt", runId);
  }

  stop(runId: string, who?: AccessWho): void {
    this.#stop(runId, personOf(who));
    this.#loggedAfter(who, "run.stop", runId);
  }

  #stop(runId: string, by: AutoDeliveryActor | undefined): void {
    this.#refuseTerminal(runId);
    const queued = this.store.getRun(runId);
    if (queued?.state === "queued" && queued.machine_id === null) {
      this.#apply(runId, { kind: "stopped_in_queue" }, by);
      return;
    }
    let run = this.#activeRun(runId);
    if (run.state === "merging") {
      run = { ...this.#takeMergeAnswer(run), machine_id: run.machine_id };
      if (isTerminal(run.state)) return;
    }
    const offline = this.#live.get(run.machine_id)?.conn == null;
    const refusal = stopRefusal(run, !offline);
    if (refusal !== null) throw new HttpError(409, refusal);
    if (offline) {
      this.#stopUnreached(runId, "could not be reached", by);
      return;
    }
    if (run.kind === "ticket") this.#applyTicket(run, { kind: "stop" }, by);
    else this.#appendOrchestratorEvent(run, namedEvent({ type: "run.stop_requested" }, by));
    try {
      this.#sendCommand(run.machine_id, { type: "run.stop", run_id: run.id });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      this.#stopUnreached(run.id, "could not be reached", by);
      return;
    }
    const conn = this.#live.get(run.machine_id)?.conn;
    if (conn != null && mayWait(conn)) this.#log(run.id, "warn", `the stop was sent to machine ${run.machine_id}; its answer waits behind events of the machine that the server has not taken yet`);
  }

  // A person's stop, until a person sends the run on. It is stored, so a restart or a lost answer forgets nothing.
  #stopSent(runId: string): boolean {
    if (this.store.getRun(runId)?.kind === "ticket") return this.#factsOf(runId).stop_requested;
    return this.store.stopRequested(runId);
  }

  // A run.stop is at the runner, which has not answered yet.
  #stopWaits(runId: string): boolean {
    return [...this.#pending.values()].some((p) => p.runId === runId && p.type === "run.stop");
  }

  // A person's stop that no runner carries out now: the run is discarded at once and stored so. When the runner comes
  // back and still has the run, #stopOrphan sends it the stop. by: only when the request itself ends the run; for a later
  // end the name is in run.stop_requested.
  #stopUnreached(runId: string, why: "could not be reached" | "shut down" | "had no free slot" | "could not use the agent of the run", by?: AutoDeliveryActor): void {
    const run = this.store.getRun(runId);
    if (run === undefined || isTerminal(run.state)) return;
    const reason =
      run.state === "delivering" && run.task !== undefined
        ? `${STOPPED_BY_USER} while machine ${run.machine_id} ${why}; the change may not be kept yet, and nothing is pushed for a typed task`
        : run.state === "delivering"
        ? `${STOPPED_BY_USER} during the delivery while machine ${run.machine_id} ${why}; the branch may already be pushed and a ${changeRequestWords(run.forge).long} may already exist`
        : `${STOPPED_BY_USER} while machine ${run.machine_id} ${why}; a session may still run there until its runner reconnects`;
    this.#apply(runId, { kind: "abandoned", reason }, by);
    this.#schedule();
  }

  // The run stays as it is: its runner pushes the run branch, and no change request is opened.
  pushBranch(runId: string, request: PushBranchRequest, who?: AccessWho): Run {
    return this.#logged(who, "run.push-branch", runId, [], () => {
      this.#refuseTerminal(runId);
      const run = this.#activeRun(runId);
      if (run.kind !== "ticket") throw new HttpError(409, "only a ticket run has a branch to push");
      const live = this.#live.get(run.machine_id);
      if (live?.conn != null && !live.capabilities.includes(PUSH_BRANCH)) throw new HttpError(409, `the runner of machine ${run.machine_id} cannot push a branch before the approval; update the runner`);
      this.#human(run, { kind: "push_branch", request }, personOf(who));
      return this.store.getRun(runId) ?? run;
    });
  }

  evaluate(runId: string, request: EvaluateRequest, who?: AccessWho): Run {
    return this.#logged(who, "run.evaluate", runId, [request.decision], () => this.#evaluate(runId, request, personOf(who)));
  }

  #evaluate(runId: string, request: EvaluateRequest, by: AutoDeliveryActor | undefined): Run {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (run.kind === "terminal") throw new HttpError(409, TERMINAL_READ_ONLY);
    if (run.kind !== "ticket") throw new HttpError(409, "prompt runs have no evaluation");
    if (request.decision === "request_changes" && (request.text ?? "").trim() === "") throw new HttpError(400, "request_changes needs a text");
    if (request.decision === "use_local_copy") {
      const record = run.machine_id === null ? undefined : this.store.getMachine(run.machine_id);
      // A run stored before base_not_fetched existed gets it from its events.
      const refusal = localCopyRefusal(projectRun(run, this.#factsOf(runId)), record && this.#view(record));
      if (refusal !== null) throw new HttpError(409, refusal);
    }
    if (request.decision === "use_remote_branch" || request.decision === "use_other_branch") {
      if (request.decision === "use_other_branch" && request.branch === undefined) throw new HttpError(400, "use_other_branch needs a branch");
      const record = run.machine_id === null ? undefined : this.store.getMachine(run.machine_id);
      const refusal = remoteBranchRefusal(projectRun(run, this.#factsOf(runId)), record && this.#view(record));
      if (refusal !== null) throw new HttpError(409, refusal);
    }
    if (request.decision !== "discard") {
      const active = this.#activeRun(runId);
      if (request.decision === "approve" && run.task !== undefined && !(this.#live.get(active.machine_id)?.capabilities ?? []).includes(TYPED_TASK)) throw new HttpError(409, TYPED_RUNNER_REFUSAL);
      const workspaceDelivery = active.workspace === undefined || (this.#live.get(active.machine_id)?.capabilities ?? []).includes("workspace");
      this.#human(active, { kind: "evaluate", request, workspace_delivery: workspaceDelivery }, by);
      return this.store.getRun(runId) ?? run;
    }
    try {
      this.#applyTicket(run, { kind: "evaluate", request }, by);
    } catch (error) {
      if (error instanceof PipelineRefusal) throw new HttpError(error.status, error.message);
      throw error;
    }
    this.#stop(runId, by);
    return this.store.getRun(runId) ?? run;
  }

  answerDecisions(runId: string, request: AnswerDecisionsRequest, who?: AccessWho): Run {
    const given = [...new Set(request.answers.map((a) => a.answer))].sort();
    return this.#logged(who, "run.evaluate", runId, given, () => this.#answerDecisions(runId, request, personOf(who)));
  }

  // Accepts alone start nothing on the machine, so they need no runner.
  #answerDecisions(runId: string, request: AnswerDecisionsRequest, by: AutoDeliveryActor | undefined): Run {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (run.kind === "terminal") throw new HttpError(409, TERMINAL_READ_ONLY);
    if (run.kind !== "ticket") throw new HttpError(409, "prompt runs have no evaluation");
    const input: PipelineInput = { kind: "answers", request };
    if (request.answers.some((a) => a.answer === "change")) {
      this.#human(this.#activeRun(runId), input, by);
    } else {
      try {
        this.#applyTicket(run, input, by);
      } catch (error) {
        if (error instanceof PipelineRefusal) throw new HttpError(error.status, error.message);
        throw error;
      }
    }
    return this.store.getRun(runId) ?? run;
  }

  // A person approves the plan, asks for a new one or goes on without one. It needs no runner: the next command is
  // sent when the machine is connected.
  decidePlan(runId: string, request: PlanDecisionRequest, who?: AccessWho): Run {
    return this.#logged(who, "run.evaluate", runId, [`plan ${request.decision}`], () => {
      const run = this.store.getRun(runId);
      if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
      if (run.kind !== "ticket") throw new HttpError(409, "only a ticket run has a plan step");
      try {
        this.#applyTicket(run, { kind: "plan", request }, personOf(who));
      } catch (error) {
        if (error instanceof PipelineRefusal) throw new HttpError(error.status, error.message);
        throw error;
      }
      return this.store.getRun(runId) ?? run;
    });
  }

  // Only a user can say "I am looking at this". It is no action of a person for the pipeline: no event, and updated_at
  // stays. The transaction reads the owner again, so two claims give one.
  claim(runId: string, who: AccessWho, takeOver: string | undefined): Run {
    const by = personOf(who);
    if (by?.user === undefined || by.name === undefined) throw new HttpError(403, "only a user with a login of its own can say that they look at a run");
    const { user, name } = by;
    return this.#changeClaim(runId, who, (run) => {
      if (!waitsForPerson(run.state)) throw new HttpError(409, `the run is ${run.state} and does not wait for a person`);
      const owner = run.claimed_by;
      if (owner?.user === user) return run;
      if (owner !== undefined && owner.user !== takeOver) throw new HttpError(409, `${owner.name} (user ${owner.user}) is looking at this run. You can take it over.`);
      return { ...run, claimed_by: { user, name, at: new Date().toISOString() } };
    });
  }

  release(runId: string, who: AccessWho): Run {
    const user = personOf(who)?.user;
    return this.#changeClaim(runId, who, (run) => {
      if (run.claimed_by === undefined) return run;
      if (run.claimed_by.user !== user) throw new HttpError(409, `${run.claimed_by.name} (user ${run.claimed_by.user}) is looking at this run, so only they can end that`);
      const next = { ...run };
      delete next.claimed_by;
      return next;
    });
  }

  #changeClaim(runId: string, who: AccessWho, change: (run: Run) => Run): Run {
    const { before, next } = this.store.transaction(() => {
      who.check();
      const before = this.#knownRun(runId);
      const next = change(before);
      if (next !== before) this.store.updateRun(next);
      return { before, next };
    });
    if (next !== before) this.#broadcastRun(next);
    return next;
  }

  // A command on the server disables a user. Its claims end at the next read, so open pages get those runs again.
  checkClaims(): void {
    if (this.#closed) return;
    for (const { id, disabled_at } of this.store.listUsers()) {
      if (disabled_at === null || this.#disabledUsers.has(id)) continue;
      for (const runId of this.store.claimsOf(id)) this.#broadcastRun(this.#knownRun(runId));
      this.#disabledUsers.add(id);
    }
  }

  updatePriority(runId: string, priority: number): Run {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (run.kind === "terminal") throw new HttpError(409, TERMINAL_READ_ONLY);
    if (!canChangePriority(run)) throw new HttpError(409, `the priority can change only while the run waits in the queue; it is ${run.state}`);
    if (run.priority === priority) return run;
    const next: Run = { ...run, priority, updated_at: new Date().toISOString() };
    this.store.updateRun(next);
    this.#broadcastRun(next);
    this.#schedule();
    return this.store.getRun(runId) ?? next;
  }

  updateCostLimit(runId: string, maxCostUsd: number, who?: AccessWho): Run {
    return this.#logged(who, "run.cost-limit", runId, [`${maxCostUsd} USD`], () => this.#updateCostLimit(runId, maxCostUsd, personOf(who)));
  }

  #updateCostLimit(runId: string, maxCostUsd: number, by: AutoDeliveryActor | undefined): Run {
    const stored = this.store.getRun(runId);
    if (stored === undefined) throw new HttpError(404, `unknown run ${runId}`);
    // A run stored before cost_limit_reached existed gets it from its events.
    const run = stored.kind === "ticket" ? projectRun(stored, this.#factsOf(runId)) : stored;
    const refusal = costLimitRefusal(run);
    if (refusal !== null) throw new HttpError(409, refusal);
    // Only the run the limit stopped needs its runner: it goes back to work.
    if (stoppedByCostLimit(run)) this.#refuseRunnerAction(run, "message");
    try {
      return this.#applyTicket(run, { kind: "cost_limit", max_cost_usd: maxCostUsd }, by);
    } catch (error) {
      if (error instanceof PipelineRefusal) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  // A human asks for the ticket comment again after fixing the cause (for example `twg login`). Only after failures
  // that reached no tracker; the runner checks its own record again before it writes.
  retryComment(runId: string): Run {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (run.kind === "terminal") throw new HttpError(409, TERMINAL_READ_ONLY);
    const events = this.store.ticketComments(runId).map((stored) => stored.envelope);
    const record = run.machine_id === null ? undefined : this.store.getMachine(run.machine_id);
    const refusal = commentRetryRefusal(run, deriveFacts(events).ticket_comment, record && this.#view(record));
    if (refusal !== null || run.machine_id === null) throw new HttpError(409, refusal ?? "run has no machine yet");
    const id = commandId.commentRetry(run.id, events.length);
    if (this.#pending.has(id)) throw new HttpError(409, "The comment is being written. Wait for the result.");
    const { merge, repos } = commentCommand(run)?.command ?? {};
    if (!canSayMerge({ merge, repos }, this.#live.get(run.machine_id)?.capabilities ?? [])) {
      throw new HttpError(409, `The runner of machine ${this.#name(run.machine_id)} cannot write the comment for a run with an automatic merge step. Upgrade the runner.`);
    }
    this.#sendCommand(run.machine_id, { type: "ticket.comment", run_id: run.id, retry: true, ...(merge === undefined ? {} : { merge }), ...(repos === undefined ? {} : { repos }) }, { id, engine: true });
    this.#log(run.id, "info", "a human asked for the comment on the ticket again");
    return run;
  }

  // A person looked at a run that was delivered without one. The run is final: only the event and the mark on the run
  // are written. updated_at stays, because it is the time the run ended.
  markLookedAt(runId: string, who: AutoDeliveryWho, note: string | undefined): Run {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (!hasAutomaticMerge(run)) throw new HttpError(409, "only a run that was delivered automatically can be marked as looked at");
    if (run.looked_at !== undefined) throw new HttpError(409, `the run was marked as looked at already, at ${run.looked_at.at}`);
    const stored: StoredEvent[] = [];
    const given = {
      actor: storedActor(who.actor),
      ...(note === undefined ? {} : { note: withoutCredentials(DeliveryLookNote, note) }),
    };
    let next: Run;
    try {
      next = this.store.transaction((): Run => {
        const at = this.#storeOrchestratorEvent(run, { type: "delivery.reviewed", ...given }, stored);
        if (at === null) throw new HttpError(500, "the mark could not be stored; try again");
        return this.store.setLookedAt(run, who.person, { at, ...given });
      });
    } catch (error) {
      this.#facts.delete(run.id);
      throw error;
    }
    for (const event of stored) this.#broadcastEvent(event);
    this.#broadcastRun(next);
    return next;
  }

  // Settings

  get settings(): Settings {
    return this.#settings;
  }

  putSettings(settings: Settings, who?: AccessWho): Settings {
    this.store.putSettings(settings, who);
    this.#settings = this.#withServerStop(this.#withProjectEntries(settings));
    for (const feed of this.#feeds) feed.send(this.#settingsFrame());
    this.#schedule();
    this.checkMerges();
    return this.#settings;
  }

  #settingsFrame(): FeedServerFrame {
    return { type: "settings", settings: maskSettings(this.#settings), auto_delivery_mode: this.autoDeliveryMode };
  }

  get autoDeliveryMode(): AutoDeliveryMode {
    return this.autoDeliveryOff ? "off" : this.#autoDeliveryOn ? "on" : "shadow";
  }

  get autoDeliveryOff(): boolean {
    return this.#autoDeliveryOffSince !== null;
  }

  // After a change through the automatic delivery routes, which write the store directly.
  reloadSettings(): Settings {
    this.#settings = this.#withServerStop(this.store.getSettings());
    for (const feed of this.#feeds) feed.send(this.#settingsFrame());
    this.checkMerges();
    return this.#settings;
  }

  // A save of the projects changes their automatic delivery entries in the store: a member that left is not bound.
  #withProjectEntries(settings: Settings): Settings {
    if (settings.auto_delivery?.projects === undefined) return settings;
    const { projects, ...rest } = settings.auto_delivery;
    void projects;
    const stored = this.store.getSettings().auto_delivery?.projects;
    return { ...settings, auto_delivery: stored === undefined ? rest : { ...rest, projects: stored } };
  }

  #withServerStop(settings: Settings): Settings {
    if (this.#autoDeliveryOffSince === null) return settings;
    const stored = settings.auto_delivery ?? { repos: {}, workspaces: {} };
    return { ...settings, auto_delivery: { ...stored, stopped: { at: this.#autoDeliveryOffSince, by: { env: "BRT_AUTO_DELIVERY" } } } };
  }

  // What switching automatic delivery on would bind now: the online machines that report the repo or workspace, each
  // with its own token, and (repo) the one forge project they all report. Any doubt leaves a machine out; machines
  // that report different projects, or none that can be bound, bind nothing.
  bindingCandidate(scope: "repo" | "workspace", name: string): BindingCandidate {
    const machines: BindingCandidateMachine[] = [];
    const projects: ForgeProject[] = [];
    for (const [id, live] of [...this.#live.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const record = this.store.getMachine(id);
      if (live.conn === null || record === undefined || !record.enabled) continue;
      if (scope === "repo" ? !live.repos.includes(name) : live.workspace !== name) continue;
      const machine: BindingCandidateMachine = { id, hostname: live.hostname, enrolled_at: record.created_at, bindable: true };
      if (scope === "repo") {
        const reported = (live.repo_remotes ?? []).filter((r) => r.alias === name);
        const project = reported.length === 1 ? forgeProjectOf(reported[0]) : null;
        if (reported.length === 1 && reported[0]?.origin_problem === "push_differs") Object.assign(machine, { bindable: false, reason: "origin_pushes_elsewhere" });
        else if (project === null) Object.assign(machine, { bindable: false, reason: "project_unknown" });
        else {
          machine.project = project;
          projects.push(project);
        }
      }
      if (record.token_hash === null) Object.assign(machine, { bindable: false, reason: "shared_token" });
      machines.push(machine);
    }
    const project = projects[0];
    const agreed = project !== undefined && projects.every((p) => sameForgeProject(p, project));
    if (scope === "repo" && project !== undefined && !agreed) {
      for (const machine of machines) if (machine.bindable) Object.assign(machine, { bindable: false, reason: "project_differs" });
    }
    const bound = machines.filter((m) => m.bindable).map((m) => ({ id: m.id, enrolled_at: m.enrolled_at }));
    const candidate: BindingCandidate = { scope, name, machines, bind: null };
    if (machines.length === 0) candidate.problem = `no machine that is online reports the ${scope} ${name}`;
    else if (scope === "repo" && project !== undefined && !agreed) candidate.problem = `the machines that report the repo ${name} report different forge projects`;
    else if (bound.length === 0) candidate.problem = `no machine can be bound: a machine needs a token of its own (not the shared BRT_RUNNER_TOKEN)${scope === "repo" ? " and a forge project that can be read" : ""}`;
    else candidate.bind = scope === "repo" ? { project: project as ForgeProject, machines: bound } : { machines: bound };
    return candidate;
  }

  // The repo aliases and workspace names the runners reported since the server started.
  reportedScopes(): { repos: Set<string>; workspaces: Set<string> } {
    const repos = new Set<string>();
    const workspaces = new Set<string>();
    for (const live of this.#live.values()) {
      for (const repo of [...live.repos, ...(live.workspace_repos ?? [])]) repos.add(repo);
      if (live.workspace !== undefined) workspaces.add(live.workspace);
    }
    return { repos, workspaces };
  }

  #notifyChange(run: Run, reason: string | undefined, type: RunNotification["type"] = "run.state"): void {
    const url = this.#settings.webhook_url;
    if (url === undefined || run.kind === "terminal" || !NOTIFY_STATES.has(run.state) || this.#closed) return;
    const notification: RunNotification = { type, run: notifiedRun(run) };
    const project = notifiedProject(run, this.#settings.projects);
    if (project !== undefined) notification.project = project;
    if (reason !== undefined) notification.reason = reason.length > NOTIFICATION_REASON_MAX ? `${reason.slice(0, NOTIFICATION_REASON_MAX - 1)}…` : reason;
    const base = this.#settings.public_url;
    if (base !== undefined) notification.url = `${base.replace(/\/+$/, "")}/#/runs/${encodeURIComponent(run.id)}`;
    void Promise.resolve()
      .then(() => this.#notify(url, notification))
      .catch((error: unknown) => {
        this.#notificationsFailed += 1;
        serverLog("warn", `the notification of run ${run.id} (${run.state}) to ${hostOf(url)} could not be sent: ${safeCause(error)}`, run.id);
      });
  }

  // PR state

  pollPrs(nowMs = Date.now(), machineId?: string): void {
    this.#changeRequests.pollPrs(nowMs, machineId);
  }

  lookupTicket(request: TicketLookupRequest, timeoutMs = TICKET_LOOKUP_TIMEOUT_MS): Promise<TicketLookupResult> {
    return this.#questions.lookupTicket(request, timeoutMs);
  }

  runnerTicketLookup(machineId: string, report: TicketLookupReport): void {
    this.#questions.runnerTicketLookup(machineId, report);
  }

  askProtection(alias: string, project: ForgeProject, machine: BoundMachine): Promise<ProtectionClaim> {
    return this.#questions.askProtection(alias, project, machine);
  }

  listTickets(machineId: string, repo: string, label: string, timeoutMs: number): Promise<ListedTickets> {
    return this.#questions.listTickets(machineId, repo, label, timeoutMs);
  }

  runnerTicketList(conn: RunnerConn, machineId: string, report: TicketListReport): void {
    this.#questions.runnerTicketList(conn, machineId, report);
  }

  // A schedule that is held back: there is no run to notify about.
  notifySchedule(schedule: { id: string; name: string }, outcome: ScheduleOutcome, reason: string): void {
    const url = this.#settings.webhook_url;
    if (url === undefined || this.#closed) return;
    const notification: ScheduleNotification = { type: "schedule", schedule: { id: schedule.id, name: schedule.name }, outcome, reason: reason.length > NOTIFICATION_REASON_MAX ? `${reason.slice(0, NOTIFICATION_REASON_MAX - 1)}…` : reason };
    const base = this.#settings.public_url;
    if (base !== undefined) notification.url = `${base.replace(/\/+$/, "")}/#/settings?section=schedules`;
    void Promise.resolve()
      .then(() => this.#notifyOfSchedule(url, notification))
      .catch((error: unknown) => {
        this.#notificationsFailed += 1;
        serverLog("warn", `the notification of schedule ${schedule.id} to ${hostOf(url)} could not be sent: ${safeCause(error)}`);
      });
  }

  runnerProtectionRead(conn: RunnerConn, machineId: string, report: ProtectionReadReport): void {
    this.#questions.runnerProtectionRead(conn, machineId, report);
  }

  // The machines of a binding that could be asked now: online, enabled and enrolled as bound.
  onlineBoundMachines(machines: readonly BoundMachine[]): BoundMachine[] {
    return machines.filter((m) => {
      const record = this.store.getMachine(m.id);
      return this.#live.get(m.id)?.conn != null && record !== undefined && record.enabled && record.created_at === m.enrolled_at;
    });
  }

  #name(machineId: string): string {
    return shortMachineName({ id: machineId, hostname: this.#live.get(machineId)?.hostname ?? "" });
  }

  preflightRunRefusal(id: string): ReturnType<typeof preflightRunRefusal> {
    return this.#questions.preflightRunRefusal(id);
  }

  runPreflight(id: string): Machine {
    return this.#questions.runPreflight(id);
  }

  runnerPreflightRun(conn: RunnerConn, machineId: string, report: PreflightRunReport): void {
    this.#questions.runnerPreflightRun(conn, machineId, report);
  }

  readFile(runId: string, request: FileReadRequest, login: string) {
    return this.#fileReads.read(runId, request, login);
  }

  readChange(runId: string, gone?: AbortSignal) {
    return this.#changeReads.read(runId, gone);
  }

  runnerChangeContent(conn: RunnerConn, machineId: string, report: Extract<RunnerFrame, { type: "change.content" }>): void {
    this.#changeReads.answer(conn, machineId, report);
  }

  runnerFileContent(conn: RunnerConn, machineId: string, report: Extract<RunnerFrame, { type: "file.content" }>): void {
    this.#fileReads.answer(conn, machineId, report);
  }

  runnerPrStatus(machineId: string, report: PrStatusReport): void {
    this.#changeRequests.runnerPrStatus(machineId, report);
  }

  evidence(runId: string): EvidencePack {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    if (run.kind !== "ticket") throw new HttpError(404, `${run.kind} runs have no evidence`);
    const memory = this.#memory;
    const events = this.store.eventsAfter(runId, 0).map((stored) => stored.envelope);
    const scopes = this.#servedScopesOf(run, deriveFacts(events));
    let failed: string | undefined;
    // The evaluation must never wait for memory: a node that cannot be read shows as unknown.
    const read = <T>(work: () => T): T | "unknown" => {
      try {
        return work();
      } catch (error) {
        failed ??= error instanceof Error ? error.name : "unknown error";
        return "unknown";
      }
    };
    const lookup: MemoryLookup | undefined =
      memory === undefined ? undefined : { node: (id) => read(() => memory.lookup(scopes, id)), changedSince: (id, at) => read(() => memory.changedSince(id, at)) };
    const pack = buildEvidence(run, events, lookup);
    // A read writes nothing into the history of the run: the server log says it, with the error kind only.
    if (failed !== undefined) console.error(`memory: the notes run ${run.id} saw could not be read for the evidence (${failed})`);
    return pack;
  }

  stats(runId: string, now = Date.now()): RunStats {
    const run = this.store.getRun(runId);
    if (run === undefined) throw new HttpError(404, `unknown run ${runId}`);
    return runStats(
      this.store.eventsAfter(runId, 0).map((stored) => stored.envelope),
      isFinalRunState(run.state) ? undefined : now,
    );
  }

  // Metrics

  // terminal.session frames refused for a limit.
  get terminalSessionsRefused(): number {
    return this.#terminals.sessionsRefused;
  }

  get notificationsFailed(): number {
    return this.#notificationsFailed;
  }

  machineStats(): MachineStat[] {
    return this.store.listMachines().map((record) => {
      const live = this.#live.get(record.id);
      const online = live?.conn != null;
      const offered = online && record.enabled && !record.draining ? effectiveSlots({ capacity: live.capacity, slot_limit: record.slot_limit }) : 0;
      return { id: record.id, online, draining: record.draining, offered };
    });
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) if (pending.timer !== null) clearTimeout(pending.timer);
    this.#pending.clear();
    this.#questions.close();
    this.#fileReads.close();
    this.#changeReads.close();
    for (const timer of this.#refusalQuiet.values()) clearTimeout(timer);
    this.#refusalQuiet.clear();
    this.#activity.close();
    for (const live of this.#live.values()) live.conn?.close(1001, "server shutting down");
    this.#feeds.clear();
  }
}
