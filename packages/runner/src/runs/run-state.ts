import { SHUTTING_DOWN, type AgentName, type Event, type RepoGates, type Stage } from "@brt/protocol";
import type { DriverSession } from "@brt/testkit";
import type { Forge, ForgeOptions, TicketRef, Tracker } from "../forge/adapters.ts";
import type { HostSource } from "../forge/forge.ts";
import { claudeState, nestedClaude } from "../workspace/guard.ts";
import type { EventMapper } from "../session/mapping.ts";
import type { RepoRecord, TicketRecord } from "./run-record.ts";
import type { WorkflowInfo } from "../workspace/workflow-env.ts";
import { clonesClaudeState } from "./workspace-run.ts";

// What the parts of the runner share: the runs as they are in memory, and small facts read from them.

export type EmitFor = (runId: string, sessionId: string | null, agentId: string | null, event: Event) => void;

export interface LiveSession {
  run_id: string;
  session: DriverSession;
  mapper: EventMapper;
  agent: AgentName;
  // The first prompt waits for session.started, so its message.user carries the session id.
  heldPrompt: string | null;
  // The full instruction, when heldPrompt is the short one of a resumed conversation.
  fullPrompt: string;
  promptSource: "human" | "orchestrator";
  // The ids of the commands that started it or gave it a message.
  commands: Set<string>;
  // uuids of the prompts sent whose turn has not ended yet, oldest first. An interrupt with none open must
  // not mark the next turn.
  openSends: string[];
  ended: boolean;
  wallTimer: NodeJS.Timeout | null;
  // Set while a stop waits for the result of its interrupt; called with that result.
  stopping: { done: Promise<void>; settle: () => void } | null;
  // Ticket runs only.
  stage: Stage | null;
  read_only: boolean;
  ticket: TicketRun | null;
}

export interface TicketRun {
  record: TicketRecord;
  sessions: Set<LiveSession>;
  rounds: Map<number, "running" | "done">;
  // Setup, gate rounds and delivery of one run run one after the other, in the order they were accepted.
  chain: Promise<void>;
  // A session.start at work, from its first wait until its session is live or refused.
  starting: Promise<unknown> | null;
  // Operations queued or running on the chain.
  busy: number;
  delivering: boolean;
  // A merge step at work.
  merging: boolean;
  // The base merges that wait or are at work, by command id with their baseMergeKey, and REPAIR: no session may change the
  // clone.
  merging_base: Map<string, string>;
  // The comment after the delivery at work. It holds no slot of the machine: it starts no session.
  commenting: Promise<void> | null;
  abort: AbortController;
  // Aborted only by run.stop: the delivery step at work finishes, then the delivery ends.
  deliveryStop: AbortController;
  stopped: boolean;
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// The change request link of a repo of a workspace run, from any delivery of the run.
export const openedUrl = (repo: RepoRecord): string | undefined => repo.delivery?.opened_url ?? repo.delivery?.pr_url;

export const forgeOptions = (host: string | undefined, source: HostSource): ForgeOptions => (host ? { host, host_source: source } : {});

export interface CommandResult {
  ok: boolean;
  error?: string;
  code?: string;
}

export interface TicketPlan {
  project: string;
  // The ticket as the tracker reads it and as the branch names it.
  ticket: TicketRef;
  gates: RepoGates | null;
  forge: Forge;
  // FORGE_HOST of workflow.env.
  forge_host?: string;
  tracker: Tracker;
  // TRACKER of workflow.env, kept in the run record.
  tracker_name: string;
  workflow: WorkflowInfo;
}

// The same for a typed task, which has no forge and no tracker.
export interface TaskPlan {
  project: string;
  gates: RepoGates | null;
  workflow: WorkflowInfo;
}

export const RESTORED = "The server may have been restored from a backup";

// The kit files that the runner copied into a clone, relative to it. No capture stages them.
export const kitFilesIn = (record: TicketRecord, clone: string): string[] => record.protected.filter((file) => file.startsWith(`${clone}/`)).map((file) => file.slice(clone.length + 1));

// The .claude entries below the top level of the clone; in a workspace run, of every clone.
export const nestedNow = (record: TicketRecord): Record<string, string> =>
  record.repos ? clonesClaudeState(record.repos) : nestedClaude(claudeState(record.path));

export const atWork = (run: TicketRun): boolean => [...run.sessions].some((live) => live.openSends.length > 0);

// A merge call of this runner for the commit started, and its end is not known.
export const mayBeMerged = ({ merges }: TicketRecord, commit: string): boolean =>
  merges?.some((m) => m.kind === "delivery" && m.commit_sha === commit && (m.started === true || m.unproven === true)) === true;

export const SHUT_DOWN = "runner shut down";

export interface Preparing {
  kind: "prompt" | "ticket";
  stopped: string | null;
  abort: AbortController;
}

export const refusedByShutdown = (): CommandResult => ({ ok: false, code: SHUTTING_DOWN, error: "the runner is shutting down; the command can be sent again after the restart" });
