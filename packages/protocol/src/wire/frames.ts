import { MachineAgent, MAX_MACHINE_AGENTS } from "../runs/agents.ts";
import { ChangeContent, ChangeReadAsk } from "./change-read.ts";
import { z } from "zod";
import { ChangeFacts, ChecksUnknown } from "../runs/change-watch.ts";
import { Command } from "./commands.ts";
import { EventEnvelope } from "./events.ts";
import { MAX_READ_FILE_BYTES, MAX_READ_PATH } from "./file-read.ts";
import { FORGE_PROJECT_PATTERN, Id, MAX_LISTED_TICKETS, MAX_LOOKUP_REPO, MachineDoctor, PROTOCOL_VERSION, Preflight, RepoAlias, ScheduleLabel, TicketKey, Timestamp, WorkspaceName } from "../models.ts";
import { ForgeProject, RepoRemote } from "../delivery/forge-project.ts";
import { ProtectionAnswer } from "../delivery/protection.ts";
import { GateCache, GateNet } from "../runs/pipeline.ts";
import { MEMORY_LIMITS, MemoryResultNode } from "../memory/memory.ts";

// first_seq: the lowest event number of the run that the runner can still send. Every lower one had an ack, and the runner
// has no copy of it. A number from first_seq up may be late and is never lost.
export const SpoolState = z.object({
  run_id: Id,
  first_seq: z.number().int().nonnegative(),
  // Ticket runs: the sessions the runner has. working: a turn is open, or the end of one is still in the spool. A session
  // that is not listed has ended, and its end is not in the spool.
  sessions: z.array(z.object({ session_id: Id, working: z.boolean() })).optional(),
});
export type SpoolState = z.infer<typeof SpoolState>;

// The most runs without a waiting event that a hello names in `spools`, the last used first.
export const MAX_QUIET_SPOOLS = 1000;

const Hello = z.object({
  type: z.literal("hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  machine_id: Id,
  hostname: z.string(),
  runner_version: z.string(),
  claude_code_version: z.string().optional(),
  // The coding agents of this worker, Claude too. Absent: an older runner, which has Claude only.
  agents: z.array(MachineAgent).max(MAX_MACHINE_AGENTS).optional(),
  labels: z.array(z.string()).default([]),
  // Aliases from the worker's workflow.env REPOS list.
  repos: z.array(z.string()).default([]),
  capacity: z.number().int().positive(),
  // What this runner can do beyond prompt runs. "ticket": ticket runs with gates and delivery. "workspace": ticket
  // runs on the whole workspace (it then also says `workspace`).
  capabilities: z.array(z.string()).default([]),
  // The name of the workspace folder of this worker, whose repos are `repos`. Absent: the worker has none, or its
  // runner does not know workspace runs.
  workspace: WorkspaceName.optional(),
  // The aliases of REPOS in the workflow.env of that workspace, the repos a workspace run can pick. `repos` above can
  // hold more. Absent: an older runner; then `repos` stands for them.
  workspace_repos: z.array(RepoAlias).optional(),
  // Per repo of `repos`: where it is on the forge (workflow.env and the origin URL without its login). A person sees
  // it before switching automatic delivery on, and the binding stores it. Absent: an older runner.
  repo_remotes: z.array(RepoRemote).optional(),
  // What confines the code a run executes on this worker. Absent means nothing does.
  sandbox: z
    .object({
      // Gate and setup commands run inside a filesystem sandbox (bubblewrap).
      gates: z.boolean(),
      // The Bash tool of sessions runs inside Claude Code's own sandbox.
      sessions: z.boolean(),
      // The runner runs as a Unix user made for it, not as a person's account.
      dedicated_user: z.boolean(),
      // With the gate sandbox: how its commands reach the network, whether that is a fallback from the proxy, and
      // what happens to the writable tool caches. Absent: a runner older than these fields.
      gate_net: GateNet.optional(),
      gate_net_fallback: z.boolean().optional(),
      gate_cache: GateCache.optional(),
      // What the owner of the worker opened for gate commands besides the public internet. Absent: nothing, or an older runner.
      gate_allow: z.array(z.string()).optional(),
    })
    .optional(),
  // Made new by each runner process. The same value after a reconnect: the process still does the work it said ok to.
  // Absent: an older runner.
  instance: Id.optional(),
  // The last preflight of the runner, when one has finished. Absent: none yet, or an older runner.
  preflight: Preflight.optional(),
  // What the gates doctor found. Absent: an older runner.
  doctor: MachineDoctor.optional(),
  // The server compares them with what it has: after a restore from a backup some events can never come again. Absent: an
  // older runner; then the server keeps waiting for them.
  spools: z.array(SpoolState).optional(),
});

// A session that a person started in a terminal on this worker and that reports through Claude Code hooks.
// The server creates a run of kind "terminal" with this id when it does not know it, on this machine, in
// state `running`. The runner then sends the session's events as usual. Sent again after a reconnect.
const TerminalSession = z.object({
  type: z.literal("terminal.session"),
  // Chosen by the runner: "term-" + the Claude Code session id; "-<n>" is added for the n-th part after an end.
  run_id: Id,
  session_id: Id,
  cwd: z.string().max(4096),
  // Alias of the repo the cwd is in, when it is one of the runner's repos.
  repo: z.string().max(200).optional(),
  started_at: Timestamp,
  // The run of the same session before it ended, when Claude Code continues a session after its end.
  continues: Id.optional(),
});

const Events = z.object({
  type: z.literal("events"),
  events: z.array(EventEnvelope).min(1),
});

const Heartbeat = z.object({
  type: z.literal("heartbeat"),
  ts: Timestamp,
  active_runs: z.array(Id),
  // The runs whose delivery is at work or waits for its turn on this runner, or whose result the server has not taken
  // yet. Absent: an older runner.
  delivering: z.array(Id).optional(),
  // Runs that the runner cannot go on with: it cannot read which event numbers they used. They are not in active_runs.
  unreadable: z.array(Id).optional(),
  // A preflight that finished since the hello. Sent once; a server that does not know the field ignores it.
  preflight: Preflight.optional(),
  // Only when it changed since the last hello or heartbeat that carried it.
  doctor: MachineDoctor.optional(),
});

const CommandResult = z.object({
  type: z.literal("command.result"),
  command_id: Id,
  ok: z.boolean(),
  error: z.string().optional(),
  // Why a refusal happened, for the server to read (AT_CAPACITY). A string, so a code that a server does not know
  // leaves the frame valid; it then counts as a refusal without a code.
  code: z.string().optional(),
});

// Answer to the pr.status command. `error` is set when the forge could not be read; then the rest is absent.
// `not_found` means the forge was read and no pull request has the branch. It comes with an `error` text, so a
// server that does not know the field treats it as before.
const PrStatusReport = z.object({
  type: z.literal("pr.status"),
  run_id: Id,
  // The `repo` of the command this answers (the project on the forge). A workspace run has one change request per
  // repo, so the server needs it there. An older runner does not set it.
  repo: z.string().regex(FORGE_PROJECT_PATTERN).optional(),
  // The `branch` of the command this answers, only for the branch of a revert: a run has a second change request then.
  branch: z.string().optional(),
  state: z.enum(["open", "merged", "closed"]).optional(),
  checks: z.enum(["none", "pending", "passing", "failing"]).optional(),
  // Set instead of `checks` when the state was read and the checks were not. An older server keeps the checks it had.
  checks_unknown: ChecksUnknown.optional(),
  url: z.string().optional(),
  // on_base: it targets, or was merged into, the base branch of the run. other_base: the other branch (text of the forge).
  // Neither: the runner does not know, or is older.
  on_base: z.literal(true).optional(),
  other_base: z.string().max(100).optional(),
  // Only for an open pull request, when the command asked for them, and only from a runner that reads them.
  facts: ChangeFacts.optional(),
  not_found: z.literal(true).optional(),
  error: z.string().optional(),
});

// The error text of a runner that answers "no pull request has the branch" without `not_found`.
export const PR_NOT_FOUND_ERROR = /^no pull request of \S+ has the head \S/;

// Longest ticket title a lookup answer carries; the runner cuts a longer one.
export const MAX_LOOKUP_TITLE = 500;

// Longest error a lookup answer carries; the runner cuts a longer one.
export const MAX_LOOKUP_ERROR = 2000;

// Answer to the ticket.lookup frame of the server. Exactly one of: `title` (the ticket was read), `not_found`
// (the tracker was read and has no such ticket), `error` (the tracker could not be read, or the runner refused).
const TicketLookupReport = z.object({
  type: z.literal("ticket.lookup"),
  lookup_id: Id,
  title: z.string().max(MAX_LOOKUP_TITLE).optional(),
  url: z.string().max(2000).optional(),
  // The text of the ticket without its title: its length in characters, and whether it holds a list.
  body_chars: z.number().int().nonnegative().optional(),
  body_list: z.boolean().optional(),
  not_found: z.literal(true).optional(),
  error: z.string().max(MAX_LOOKUP_ERROR).optional(),
});

// Answer to the ticket.list frame of the server: the open tickets with the label, the oldest first, without pull
// requests. `error` instead: they could not be listed. truncated: there can be more than these.
const TicketListReport = z.object({
  type: z.literal("ticket.list"),
  list_id: Id,
  // key: a ticket named by a key (PROJ-123); number is then its number part. A runner with TICKET_LIST_KEYS sends it.
  tickets: z.array(z.object({ number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), url: z.string().max(2000).optional(), key: TicketKey.optional() })).max(MAX_LISTED_TICKETS).optional(),
  truncated: z.boolean().optional(),
  error: z.string().max(MAX_LOOKUP_ERROR).optional(),
});

// Why a runner answers preflight.run without ok, and the text the server shows for each. The details stay in the
// runner's log. The server shows a code it does not know, or an answer without a code, as one generic text.
export const PREFLIGHT_RUN_ERRORS: Readonly<Record<string, string>> = {
  no_preflight: "this runner runs no preflight",
  busy: "a preflight asked for earlier is still running on this machine",
  shutting_down: "the runner is shutting down",
  stopped: "the preflight stopped on the runner; the runner's log says why",
};
export const PREFLIGHT_RUN_UNKNOWN_ERROR = "the runner gave no known reason; the runner's log says why";

// Answer to the preflight.run frame of the server, after the preflight ended. With ok the new preflight went to the
// server in a heartbeat just before. Without ok, `code` is a key of PREFLIGHT_RUN_ERRORS and `error` its text.
const PreflightRunReport = z.object({
  type: z.literal("preflight.run"),
  request_id: Id,
  ok: z.boolean(),
  code: z.string().max(40).optional(),
  error: z.string().max(500).optional(),
});

// Answer to the forge.protection frame of the server, of the same request_id: what the runner read on the forge. The
// server stores it only as the answer to a request it sent to this machine, with the time it received it.
const ProtectionRead = ProtectionAnswer.extend({
  type: z.literal("protection.read"),
  request_id: Id,
});

// A session asks for the memory of its run. Sent only for a session whose session.start had `memory`. It names no repo
// and no workspace: the server takes them from the run record. The runner checks the limits before it sends, because a
// frame that does not decode closes the connection. The server answers with a memory.result of the same query_id.
const MemoryQuery = z.object({
  type: z.literal("memory.query"),
  query_id: Id,
  run_id: Id,
  session_id: Id,
  op: z.enum(["search", "expand"]),
  // search. paths: files the agent works on, relative to the repo (workspace run: starting with the repo alias); a node
  // with an anchor on one of them ranks higher. kinds: only these; a kind the server does not know matches nothing.
  query: z.string().max(MEMORY_LIMITS.toolQuery).optional(),
  paths: z.array(z.string().max(MEMORY_LIMITS.anchorPath)).max(MEMORY_LIMITS.toolPaths).optional(),
  kinds: z.array(z.string().max(40)).max(10).optional(),
  // expand
  node_id: z.string().max(100).optional(),
});

// Answer to the file.read frame of the server, of the same request_id. Without error_code, `old` and `new` are the
// file at the base commit and in the captured tree; a side that does not exist is absent.
const FileContent = z.object({
  type: z.literal("file.content"),
  request_id: Id,
  old: z.string().max(MAX_READ_FILE_BYTES).optional(),
  new: z.string().max(MAX_READ_FILE_BYTES).optional(),
  redacted: z.number().int().nonnegative().optional(),
  // A key of FILE_READ_REASONS. A string, so a code that a server does not know leaves the frame valid.
  error_code: z.string().max(40).optional(),
});

export const RunnerFrame = z.discriminatedUnion("type", [Hello, Events, Heartbeat, CommandResult, PrStatusReport, TerminalSession, TicketLookupReport, PreflightRunReport, ProtectionRead, MemoryQuery, FileContent, TicketListReport, ChangeContent]);
export type RunnerFrame = z.infer<typeof RunnerFrame>;

const Welcome = z.object({
  type: z.literal("welcome"),
  protocol: z.literal(PROTOCOL_VERSION),
  server_time: Timestamp,
  // The runner frames this server knows and an older one does not: "memory" (MEMORY) for memory.query. An unknown frame
  // closes the connection, so the runner sends one of these only on a connection whose welcome names it.
  capabilities: z.array(z.string()).optional(),
});

// Every runner event of run_id with seq <= this value is stored, or recorded as refused or lost. The runner may drop them from its spool.
const Ack = z.object({
  type: z.literal("ack"),
  run_id: Id,
  seq: z.number().int().nonnegative(),
});

// The runner must treat a repeated command_id as already done and answer with the first result.
const CommandFrame = z.object({
  type: z.literal("command"),
  command_id: Id,
  command: Command,
});

// The server does not watch this terminal session. "limit": too many terminal runs on the machine; "ended": the run
// has ended, a later part of the session needs a new run; "invalid": the frame cannot become a run. The runner stops
// sending the frame. A runner that does not know this frame logs it and goes on.
const TerminalRefused = z.object({
  type: z.literal("terminal.refused"),
  run_id: Id,
  cause: z.enum(["limit", "ended", "invalid"]),
  reason: z.string().max(500),
});

// Read the title of a ticket before a run exists, for the new-run form. Sent only to a runner with the
// capability "ticket_lookup" (TICKET_LOOKUP). Not a command: it is not recorded, touches no workspace and gets no
// command.result. The runner reads the ticket the way the prepare stage of a ticket run would, with the same `repo`
// and `workspace` as run.start, and answers with a ticket.lookup frame of the same lookup_id.
const TicketLookup = z.object({
  type: z.literal("ticket.lookup"),
  lookup_id: Id,
  repo: z.string().min(1).max(MAX_LOOKUP_REPO),
  workspace: WorkspaceName.optional(),
  number: z.number().int().positive().optional(),
  key: TicketKey.optional(),
});

// List the open tickets of the repo `repo` (an alias of the runner) with a label, for a schedule. Sent only to a runner
// with the capability "ticket_list" (TICKET_LIST) or "ticket_list_keys" (TICKET_LIST_KEYS). Not a command, like ticket.lookup. The runner reads only, and answers
// with a ticket.list frame of the same list_id.
const TicketList = z.object({
  type: z.literal("ticket.list"),
  list_id: Id,
  repo: z.string().min(1).max(MAX_LOOKUP_REPO),
  label: ScheduleLabel,
});

// Run the preflight now, because a person asked for it on the Fleet page. Sent only to a runner with the capability
// "preflight_run" (PREFLIGHT_RUN). Not a command, like ticket.lookup: it is not recorded and gets no command.result.
// The runner runs the same checks as at its interval, never two at once: a preflight of the interval that is running
// is waited for, then a new one starts. It answers with a preflight.run frame of the same request_id.
const PreflightRunAsk = z.object({
  type: z.literal("preflight.run"),
  request_id: Id,
});

// Read whether the default branch of the repo `repo` (an alias of the runner) is protected with a required check, on
// the forge project `project`: the bound project of the automatic delivery entry, never a value of a run. Sent only to a
// runner with the capability "forge_protection" (FORGE_PROTECTION), by the server only (a person switched the repo on,
// or asked again). Not a command, like ticket.lookup. The runner reads only (HTTP GET), only when its own origin of the
// alias is that project, and answers with a protection.read frame of the same request_id.
const ForgeProtectionAsk = z.object({
  type: z.literal("forge.protection"),
  request_id: Id,
  repo: RepoAlias,
  project: ForgeProject,
});

// Read one file of the file list of a captured round, for the review page. Sent only to a runner with the capability
// "file_read" (FILE_READ). Not a command: it is not recorded and gets no command.result. The server names the run,
// the base commit and the tree of the round; the runner reads git objects only, and only of a tree it captured.
const FileReadAsk = z.object({
  type: z.literal("file.read"),
  request_id: Id,
  run_id: Id,
  repo: RepoAlias.optional(),
  base_sha: z.string().max(64),
  tree: z.string().max(64),
  path: z.string().max(MAX_READ_PATH),
  old_path: z.string().max(MAX_READ_PATH).optional(),
});

// Answer to the memory.query frame of a runner. `nodes` (best first, empty when nothing matches) or `error`, never both.
// truncated: a text was cut, or more nodes match.
const MemoryResult = z.object({
  type: z.literal("memory.result"),
  query_id: Id,
  nodes: z.array(MemoryResultNode).optional(),
  truncated: z.boolean().optional(),
  error: z.string().max(300).optional(),
});

export const ServerFrame = z.discriminatedUnion("type", [Welcome, Ack, CommandFrame, TerminalRefused, TicketLookup, PreflightRunAsk, ForgeProtectionAsk, MemoryResult, FileReadAsk, TicketList, ChangeReadAsk]);
export type ServerFrame = z.infer<typeof ServerFrame>;

export type Decoded<T> = { ok: true; frame: T } | { ok: false; error: string };

function decode<S extends z.ZodType>(schema: S, raw: string): Decoded<z.infer<S>> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "frame is not valid JSON" };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, frame: parsed.data };
  return { ok: false, error: z.prettifyError(parsed.error) };
}

export const decodeRunnerFrame = (raw: string): Decoded<RunnerFrame> => decode(RunnerFrame, raw);
export const decodeServerFrame = (raw: string): Decoded<ServerFrame> => decode(ServerFrame, raw);
