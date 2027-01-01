import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  AUTO_DELIVERY_DEFAULTS,
  AUTO_DELIVERY_UNREADABLE_STOP,
  AutoDeliveryActor,
  AutoDeliveryProject,
  AutoDeliveryRepo,
  AutoDeliveryStop,
  AutoDeliveryWorkspace,
  MergeMethod,
  OLD_DEFAULT_MERGE_METHOD,
  type RefusedCount,
  ORCHESTRATOR_ACTOR,
  FINAL_RUN_STATES,
  ProjectBinding,
  RepoBinding,
  ProtectionClaim,
  boundClaims,
  brtMergeOf,
  type ConstraintCheck,
  WorkspaceBinding,
  Settings,
  type AutoDeliveryCondition,
  ADVICE_ENTRIES,
  ADVICE_LIMITS,
  type AdviceKey,
  type AdviceLog,
  type AdviceSettings,
  type FetchFailures,
  type RecordAdviceRequest,
  type RunDigestQuery,
  type AutoDeliverySettings,
  type SettingsLogEntry,
  type SettingsLogField,
  type SettingsLogScope,
  AGENT_TITLES,
  AgentName,
  DEFAULT_AGENT,
  type CreateRunRequest,
  type DeliveryLook,
  type EventEnvelope,
  type LostEvents,
  MEMORY_LIMITS,
  type MemoryAction,
  type MemoryKind,
  type MemoryLogEntry,
  type MemoryMark,
  type MemoryNode,
  type MemoryScope,
  type MemoryScopes,
  type MemorySettings,
  type DecisionProject,
  findPreset,
  Preset,
  type PresetLogEntry,
  BUILTIN_PRESETS,
  runPreset,
  type LooseningRemoval,
  looseningText,
  type Project,
  type Run,
  runSort,
  type StoredEvent,
  type RunState,
} from "@brt/protocol";
import { ACCESS_LOG_TABLE, BY_COMMAND, BY_SERVER, type AccessAction, type AccessActor, type AccessLine, type AccessWho } from "../access/access-log.ts";
import { AUTO_DELIVERY_OFF, AUTO_DELIVERY_TABLES, allowProjectScope, offArguments } from "./auto-delivery-tables.ts";
import { prepareDatabaseFiles } from "./db-files.ts";
import { serverLog } from "../log.ts";
import { LoginEndedError, assertPerson, type PersonActor } from "../access/memory-actor.ts";
import { withoutEndedClaim } from "../runs/run-state.ts";
import { UserRefusedError, nameKey, type User } from "../access/users.ts";
import { ACTIVE_RUN, SCHEDULE_TABLES, ScheduleTables } from "./schedule-tables.ts";
import { MCP_TOKEN_TABLES, addMcpStartColumns, endMcpTokens, insertMcpToken, liveMcpToken, liveMcpTokensOf, mcpStartsInLastHour, takeMcpStart, type McpTokenRow, type NewMcpToken } from "./mcp-token-tables.ts";

// The row of advice_switches for all rules. No rule id can be this.
const ALL_ADVICE = "*";

const SCHEMA = `
${AUTO_DELIVERY_TABLES}
${ACCESS_LOG_TABLE}
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  data TEXT NOT NULL
);
-- The automatic deliveries of a repo by the time of the merge, found without reading every run.
CREATE INDEX IF NOT EXISTS runs_automatic ON runs (json_extract(data, '$.repo'), json_extract(data, '$.merge.at')) WHERE json_extract(data, '$.delivered_by') = 'auto';
-- The other runs on one repo of which brt merged a change: the runner said so late, or it is not as expected.
CREATE INDEX IF NOT EXISTS runs_other_merges ON runs (json_extract(data, '$.repo')) WHERE json_extract(data, '$.delivered_by') IS NULL AND json_extract(data, '$.workspace') IS NULL AND (json_extract(data, '$.merge.state') = 'merged' OR json_extract(data, '$.earlier_merge.state') = 'merged');
-- The workspace runs with an automatic merge: one of them can belong to the list of several repos.
CREATE INDEX IF NOT EXISTS runs_workspace_merges ON runs (id) WHERE json_extract(data, '$.workspace') IS NOT NULL AND (json_extract(data, '$.merge') IS NOT NULL OR json_extract(data, '$.earlier_merge') IS NOT NULL);
-- The runs of a change request, found without reading every run.
CREATE INDEX IF NOT EXISTS runs_change_request ON runs (json_extract(data, '$.pr_url')) WHERE json_extract(data, '$.pr_url') IS NOT NULL;
CREATE TABLE IF NOT EXISTS events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  seq INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  UNIQUE (run_id, origin, seq)
);
-- The comments after a delivery, found without reading the other events of a run.
CREATE INDEX IF NOT EXISTS events_ticket_commented ON events (run_id) WHERE json_extract(envelope, '$.event.type') = 'ticket.commented';
-- The runs of the last days, for the suggestions advisor.
CREATE INDEX IF NOT EXISTS runs_created ON runs (created_at);
-- The tool calls the policy refused, for the digest of a finished run.
CREATE INDEX IF NOT EXISTS events_denied ON events (run_id) WHERE json_extract(envelope, '$.event.type') = 'policy.denied';
-- The time window of GET /api/events, found without reading every event.
CREATE INDEX IF NOT EXISTS events_ts ON events (json_extract(envelope, '$.ts'));
-- The last state of each run before a moment, found without reading the other events.
CREATE INDEX IF NOT EXISTS events_state ON events (run_id, cursor) WHERE json_extract(envelope, '$.event.type') = 'run.state_changed';
CREATE TABLE IF NOT EXISTS run_requests (
  run_id TEXT PRIMARY KEY,
  request TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  labels TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  draining INTEGER NOT NULL,
  token_hash TEXT
);
CREATE TABLE IF NOT EXISTS rejected_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  error TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
-- Every runner seq of the run up to seq is stored or was rejected; the rows of rejected_events up to it are deleted.
CREATE TABLE IF NOT EXISTS runner_marks (
  run_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL
);
-- One row per run and event type the server refused from the runner: how often, the first and the last.
CREATE TABLE IF NOT EXISTS runner_refusals (
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  count INTEGER NOT NULL,
  first_seq INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (run_id, type)
);
-- Start-up steps that run once per database: a row is written when the step is done.
CREATE TABLE IF NOT EXISTS startup_steps (
  name TEXT PRIMARY KEY,
  done_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ui_token (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- user_id: none for the shared login. token_hash: the token the login was made with; a row of an older server has none.
CREATE TABLE IF NOT EXISTS logins (
  hash TEXT PRIMARY KEY,
  expires_ms INTEGER NOT NULL,
  user_id TEXT,
  token_hash TEXT
);
-- A row is never deleted, so an id is never used again.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled_at TEXT
);
-- Shared memory. seq is the rowid of the search entry; id is the name the API shows.
${MCP_TOKEN_TABLES}
${SCHEDULE_TABLES}
CREATE TABLE IF NOT EXISTS memory_nodes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  repo TEXT,
  workspace TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  anchors TEXT NOT NULL,
  concept TEXT,
  source TEXT NOT NULL,
  text_origin TEXT NOT NULL,
  supersedes TEXT,
  retired_reason TEXT,
  level INTEGER NOT NULL DEFAULT 0,
  parent_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((repo IS NULL) <> (workspace IS NULL))
);
CREATE INDEX IF NOT EXISTS memory_nodes_repo ON memory_nodes (repo, status) WHERE repo IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_nodes_workspace ON memory_nodes (workspace, status) WHERE workspace IS NOT NULL;
-- Append-only: the store has no statement that changes or removes a row. It never holds node text.
CREATE TABLE IF NOT EXISTS memory_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT,
  repo TEXT,
  workspace TEXT,
  action TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  user_id TEXT
);
CREATE INDEX IF NOT EXISTS memory_log_node ON memory_log (node_id, seq) WHERE node_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_log_changes ON memory_log (node_id, at) WHERE action IN ('edited', 'retired', 'restored');
CREATE TRIGGER IF NOT EXISTS memory_log_no_update BEFORE UPDATE ON memory_log BEGIN SELECT RAISE(ABORT, 'memory_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS memory_log_no_delete BEFORE DELETE ON memory_log BEGIN SELECT RAISE(ABORT, 'memory_log is append-only'); END;
-- REPLACE removes the old row without firing a delete trigger (recursive_triggers is off), so refuse it here.
CREATE TRIGGER IF NOT EXISTS memory_log_no_replace BEFORE INSERT ON memory_log WHEN EXISTS (SELECT 1 FROM memory_log WHERE seq = NEW.seq) BEGIN SELECT RAISE(ABORT, 'memory_log is append-only'); END;
-- The delivered runs that changed a path under an anchor of a node: one row per node and run, so a run counts once.
-- gone: the run took away a file that an anchor names. confirmed: a person said the node is still true after it.
CREATE TABLE IF NOT EXISTS memory_touches (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  gone TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  UNIQUE (node_id, run_id)
);
-- "Already known" of an evaluation, found without reading the whole log.
CREATE INDEX IF NOT EXISTS memory_log_repeat ON memory_log (json_extract(detail, '$.run_id'), json_extract(detail, '$.evaluation')) WHERE action = 'repeat';
-- Suggestions that a person accepted or dismissed, and those whose node was deleted: only the key, never a word of it.
CREATE TABLE IF NOT EXISTS memory_suggestions_done (
  key TEXT PRIMARY KEY,
  at TEXT NOT NULL
);
-- Settings.memory. Kept apart from the settings document, which an older server rewrites without it.
CREATE TABLE IF NOT EXISTS memory_switches (
  scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  PRIMARY KEY (scope, name)
);
-- Settings.change_request_notice, apart from the settings document for the same reason. No row: never set.
CREATE TABLE IF NOT EXISTS change_request_notice (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL
);
-- Settings.new_run_cost_limit_usd, apart from the settings document for the same reason. NULL: switched off. No row: never
-- set.
CREATE TABLE IF NOT EXISTS new_run_cost_limit (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  usd REAL
);
-- Settings.default_agent, apart from the settings document for the same reason. No row: never set.
CREATE TABLE IF NOT EXISTS default_agent (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL
);
-- One row while a person has stopped all automatic delivery.
CREATE TABLE IF NOT EXISTS auto_delivery_stop (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TEXT NOT NULL,
  actor TEXT NOT NULL
);
-- Settings.advice, kept apart for the same reason. The rule '*' is the switch for all rules.
CREATE TABLE IF NOT EXISTS advice_switches (
  rule TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL
);
-- What happened to each suggestion of the advisor. No run text and no person.
CREATE TABLE IF NOT EXISTS advice_log (
  rule TEXT NOT NULL,
  subject TEXT NOT NULL,
  entry TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (rule, subject, entry)
);
-- Settings.projects, apart from the settings document, which an older server rewrites without them. A deleted project
-- keeps its row (deleted_at), so its id is never used again. repos and workspaces are JSON arrays.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  colour TEXT NOT NULL,
  repos TEXT NOT NULL,
  workspaces TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  slot_limit INTEGER,
  default_preset TEXT
);
CREATE TRIGGER IF NOT EXISTS projects_no_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'a project row is kept when the project is deleted'); END;
CREATE TRIGGER IF NOT EXISTS projects_deleted_frozen BEFORE UPDATE ON projects WHEN OLD.deleted_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'a deleted project stays deleted'); END;
CREATE TRIGGER IF NOT EXISTS projects_id_fixed BEFORE UPDATE OF id ON projects WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT, 'the id of a project never changes'); END;
-- Fires for INSERT OR REPLACE and for an upsert too, which would bring a deleted project back.
CREATE TRIGGER IF NOT EXISTS projects_no_reuse BEFORE INSERT ON projects WHEN EXISTS (SELECT 1 FROM projects WHERE id = NEW.id AND deleted_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'the id was used by a deleted project'); END;
-- Settings.presets, apart from the settings document for the same reason. data: a Preset as JSON.
CREATE TABLE IF NOT EXISTS presets (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  data TEXT NOT NULL
);
-- RunPreset.plan, apart from the data of the preset: an older server leaves out a preset whose data holds a field it does
-- not know, and keeps this table as it is.
CREATE TABLE IF NOT EXISTS preset_plans (
  preset_id TEXT PRIMARY KEY
);
-- Append-only, as memory_log. old_value and new_value: the data of the preset before and after; for the action "default" the
-- project and its default preset before and after.
CREATE TABLE IF NOT EXISTS preset_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  preset_id TEXT NOT NULL,
  name TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT
);
CREATE TRIGGER IF NOT EXISTS preset_log_no_update BEFORE UPDATE ON preset_log BEGIN SELECT RAISE(ABORT, 'preset_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS preset_log_no_delete BEFORE DELETE ON preset_log BEGIN SELECT RAISE(ABORT, 'preset_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS preset_log_no_replace BEFORE INSERT ON preset_log WHEN EXISTS (SELECT 1 FROM preset_log WHERE seq = NEW.seq) BEGIN SELECT RAISE(ABORT, 'preset_log is append-only'); END;
`;

// Contentless: the text lives only in memory_nodes, so a delete there and in the index removes it.
const MEMORY_FTS = `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(title, body, anchors, concept, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2')`;

// One row per (kind, state, machine) of the stored runs, for the metrics.
// Who a login belongs to; null: the shared login.
export type Login = { user: { id: string; name: string } | null };

type LoginRow = {
  expires_ms: number;
  user_id: string | null;
  token_hash: string | null;
  name: string | null;
  user_token: string | null;
  disabled_at: string | null;
  shared_login: string | null;
  ui_token: string | null;
};

export type RunCount = { kind: string; state: string; machine_id: string | null; runs: number; cost_usd: number };

// A person (only an HTTP request makes one, see memory-actor.ts) and how the automatic delivery log names them.
export type AutoDeliveryWho = { person: PersonActor; actor: AutoDeliveryActor };

// A save of the settings that would take a project's control away from a repo or workspace that is switched on.
export class LooseningRemovalError extends Error {
  constructor(removals: readonly LooseningRemoval[]) {
    super(looseningText(removals));
  }
}

// A machine as stored. Online state, repos and capacity come from the runner and live in memory only.
export type MachineRecord = {
  id: string;
  labels: string[];
  enabled: boolean;
  draining: boolean;
  // SHA-256 hex of the machine's token. null: enrolled with the shared dev token, so it has none of its own.
  token_hash: string | null;
  // Set by the user: use at most this many slots. null: the runner's capacity counts.
  slot_limit: number | null;
  created_at: string;
};

// Who got the token of a machine, and when.
export type MachineTokenBy = { actor: AccessActor; at: string };

type MachineRow = {
  id: string;
  created_at: string;
  labels: string;
  enabled: number;
  draining: number;
  token_hash: string | null;
  slot_limit: number | null;
};

const toRecord = (row: MachineRow): MachineRecord => ({
  id: row.id,
  labels: JSON.parse(row.labels) as string[],
  enabled: row.enabled === 1,
  draining: row.draining === 1,
  token_hash: row.token_hash,
  slot_limit: row.slot_limit,
  created_at: row.created_at,
});

// Runs stored before priority existed have none.
const readRun = (data: string): Run => {
  const run = { priority: 0, ...(JSON.parse(data) as Partial<Run>) } as Run;
  // The page refuses a whole list for one value it does not know.
  if (!AgentName.optional().safeParse(run.agent).success) delete run.agent;
  return run.preset === undefined ? run : { ...run, preset: runPreset(run) };
};

const presetOf = (id: string, data: string): Preset | undefined => {
  const parsed = Preset.safeParse(parseJson(data));
  return parsed.success && parsed.data.id === id && findPreset(id, undefined) === undefined ? parsed.data : undefined;
};

export type MemoryFilter = {
  status: "active" | "retired" | "all";
  kinds: readonly MemoryKind[];
  // Repo-relative, without a trailing slash.
  path?: string;
  fts?: string;
  // `q` was given and has no word: the list is empty, never "all nodes".
  noTerms?: boolean;
  // A day (UTC): only active nodes with a "needs review" mark, or with a review date before it.
  reviewOn?: string;
  // The nodes that most delivered runs touched come first, also with `fts`.
  mostTouched?: boolean;
  limit: number;
  offset: number;
};

export class MemoryChangedError extends Error {
  constructor() {
    super("the node changed since you read it; reload it and make your change again");
  }
}

export class MemoryLimitError extends Error {
  constructor(limit: number) {
    super(`this repo or workspace already has ${limit} active memory nodes; retire or delete some first`);
  }
}

type MemoryRow = {
  seq: number;
  id: string;
  repo: string | null;
  workspace: string | null;
  kind: string;
  status: string;
  title: string;
  body: string;
  anchors: string;
  concept: string | null;
  source: string;
  text_origin: string;
  supersedes: string | null;
  retired_reason: string | null;
  level: number;
  parent_id: string | null;
  created_at: string;
  updated_at: string;
  review_after: string | null;
  confirmed_at: string | null;
  touched_since: number;
  last_touched_run: string | null;
  gone_run: string | null;
  gone_cause: string | null;
  constraint_check: string | null;
};

// A row of memory_nodes n with the marks no person has confirmed yet.
const OPEN_TOUCH = "FROM memory_touches t WHERE t.node_id = n.id AND t.confirmed = 0";
const MEMORY_COLUMNS = `n.*, (SELECT COUNT(*) ${OPEN_TOUCH}) AS touched_since,
  (SELECT t.run_id ${OPEN_TOUCH} ORDER BY t.seq DESC LIMIT 1) AS last_touched_run,
  (SELECT t.run_id ${OPEN_TOUCH} AND t.gone IS NOT NULL ORDER BY t.seq DESC LIMIT 1) AS gone_run,
  (SELECT t.gone ${OPEN_TOUCH} AND t.gone IS NOT NULL ORDER BY t.seq DESC LIMIT 1) AS gone_cause`;

// How a node was made. key: from a suggestion, with the fields that the person changed.
export type MemoryWay = "remember" | "by_hand" | { key: string; changed: string[] };

export class SuggestionDoneError extends Error {
  constructor() {
    super("this suggestion was already accepted or dismissed");
  }
}

export type MemoryTouch = { scope: MemoryScope; id: string; gone?: "deleted" | "renamed" };

export type MemoryStatsLine = { node_id: string | null; action: string; at: string; run_id: string | null; kind: string | null; way: string | null };

// detail: the decision of an evaluation. items: the number of blockers of a review that was read, or the node ids of a
// memory.served as JSON.
export type MemoryStatsEvent = { type: string; ts: string; stage: string | null; detail: string | null; chars: number | null; items: number | string | null; text: string | null };

type MemoryLogRow = { seq: number; node_id: string | null; repo: string | null; workspace: string | null; action: string; at: string; actor: string; detail: string; user_id?: string | null };

const scopeColumn = (scope: MemoryScope): ["repo" | "workspace", string] => (scope.repo !== undefined ? ["repo", scope.repo] : ["workspace", scope.workspace]);
const nodeScope = (node: MemoryNode): MemoryScope => (node.repo !== undefined ? { repo: node.repo } : { workspace: node.workspace ?? "" });

function toMemoryNode(row: MemoryRow): MemoryNode {
  const node: MemoryNode = {
    id: row.id,
    kind: row.kind as MemoryNode["kind"],
    status: row.status as MemoryNode["status"],
    title: row.title,
    body: row.body,
    anchors: JSON.parse(row.anchors) as MemoryNode["anchors"],
    source: JSON.parse(row.source) as MemoryNode["source"],
    text_origin: row.text_origin as MemoryNode["text_origin"],
    level: row.level,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (row.repo !== null) node.repo = row.repo;
  if (row.workspace !== null) node.workspace = row.workspace;
  if (row.concept !== null) node.concept = row.concept;
  if (row.supersedes !== null) node.supersedes = row.supersedes;
  if (row.retired_reason !== null) node.retired_reason = row.retired_reason;
  if (row.parent_id !== null) node.parent_id = row.parent_id;
  if (row.review_after !== null) node.review_after = row.review_after;
  if (row.confirmed_at !== null) node.confirmed_at = row.confirmed_at;
  if (row.touched_since > 0) node.touched_since = row.touched_since;
  if (row.last_touched_run !== null) node.last_touched_run = row.last_touched_run;
  if (row.gone_run !== null) node.needs_review = { run_id: row.gone_run, cause: row.gone_cause === "renamed" ? "renamed" : "deleted" };
  // A server from before the checks can change the kind and leaves the column.
  if (row.constraint_check !== null && row.kind === "constraint") node.check = JSON.parse(row.constraint_check) as ConstraintCheck;
  return node;
}

// In the column order of the INSERT, from id to constraint_check.
const memoryRowValues = (n: MemoryNode): (string | number | null)[] => [
  n.id,
  n.repo ?? null,
  n.workspace ?? null,
  n.kind,
  n.status,
  n.title,
  n.body,
  JSON.stringify(n.anchors),
  n.concept ?? null,
  JSON.stringify(n.source),
  n.text_origin,
  n.supersedes ?? null,
  n.retired_reason ?? null,
  n.level,
  n.parent_id ?? null,
  n.created_at,
  n.updated_at,
  n.review_after ?? null,
  n.check === undefined ? null : JSON.stringify(n.check),
];

function toMemoryLogEntry(row: MemoryLogRow): MemoryLogEntry {
  const entry: MemoryLogEntry = { seq: row.seq, action: row.action as MemoryAction, at: row.at, actor: row.actor === "orchestrator" ? "orchestrator" : "person", detail: JSON.parse(row.detail) as MemoryLogEntry["detail"] };
  if (row.node_id !== null) entry.node_id = row.node_id;
  if (row.repo !== null) entry.repo = row.repo;
  if (row.workspace !== null) entry.workspace = row.workspace;
  if (row.user_id != null) entry.user = row.user_id;
  return entry;
}

const TS = "json_extract(envelope, '$.ts')";
const TYPE = "json_extract(envelope, '$.event.type')";
const quoted = (list: readonly string[]): string => list.map((x) => `'${x}'`).join(", ");

// The statement of Store.allEventsInWindow, exported so a test can ask SQLite for its plan.
// With `carriedRuns` the run set of `carry` comes in as a list; without it, the statement works the set out itself.
// Named parameters: Node 22 does not bind ?1 style parameters given by position.
export function windowQuery(after: number, limit: number, window: EventsWindow, carriedRuns?: readonly string[]): { sql: string; args: Record<string, string | number> } {
  const args: Record<string, string | number> = { after, limit };
  if (window.since !== undefined) args.since = window.since;
  if (window.until !== undefined) args.until = window.until;
  const since = window.since === undefined ? undefined : "$since";
  const until = window.until === undefined ? undefined : "$until";
  const inWindow = [since && `${TS} >= ${since}`, until && `${TS} <= ${until}`].filter(Boolean).join(" AND ");
  // Without INDEXED BY, SQLite 3.50 (Node 22.18) walks the whole table in cursor order for these two.
  const bounds = [
    since && `cursor >= MAX($after + 1, (SELECT cursor FROM events INDEXED BY events_ts WHERE ${TS} >= ${since} ORDER BY cursor LIMIT 1))`,
    until && `cursor <= (SELECT cursor FROM events INDEXED BY events_ts WHERE ${TS} <= ${until} ORDER BY cursor DESC LIMIT 1)`,
  ].filter(Boolean);
  const carry = window.carry === true && since !== undefined ? since : undefined;
  if (carry !== undefined && carriedRuns !== undefined) args.runs = JSON.stringify(carriedRuns);
  const runs = carry === undefined ? "" : carriedRuns === undefined ? carriedRunsSql(carry, inWindow) : "SELECT value FROM json_each($runs)";
  const cap = "ORDER BY cursor LIMIT $limit";
  const inside = `SELECT cursor, envelope FROM events WHERE ${[since === undefined && "cursor > $after", inWindow, ...bounds].filter(Boolean).join(" AND ")} ${cap}`;
  let sql = inside;
  if (carry !== undefined) {
    sql =
      `SELECT * FROM (${inside}) UNION ALL SELECT * FROM (SELECT cursor, envelope FROM events WHERE cursor > $after AND ${TS} < ${since} AND ${TYPE} IN (${quoted(CARRIED_TYPES)})` +
      ` AND run_id IN (${runs}) ${cap})`;
  }
  return { sql: `SELECT cursor, envelope FROM (${sql}) ORDER BY cursor LIMIT $limit`, args };
}

const carriedRunsSql = (since: string, inWindow: string): string => {
  const active = `SELECT DISTINCT run_id FROM events WHERE ${inWindow}`;
  const open =
    `SELECT e.run_id FROM events e WHERE json_extract(e.envelope, '$.event.type') = 'run.state_changed' AND json_extract(e.envelope, '$.ts') < ${since}` +
    ` AND json_extract(e.envelope, '$.event.state') NOT IN (${quoted([...FINAL_RUN_STATES])})` +
    ` AND e.cursor = (SELECT MAX(l.cursor) FROM events l WHERE l.run_id = e.run_id AND json_extract(l.envelope, '$.event.type') = 'run.state_changed' AND json_extract(l.envelope, '$.ts') < ${since})`;
  return `${active} UNION ${open}`;
};

type CarriedRuns = { upTo: number; runs: Set<string> };
const CARRIED_CACHE_SIZE = 8;
const CARRIED_CATCH_UP_LIMIT = 10_000;

export type EventsWindow = { since?: string; until?: string; carry?: boolean };

const CARRIED_TYPES = ["run.state_changed", "stage.started", "stage.ended", "gate.started", "gates.verdict", "ticket.fetched", "workspace.prepared", "message.user"];

type EventRow = { cursor: number; envelope: string };

// Rejected seqs of a run that are kept as rows before a mark takes their place, and the most a run can have above a gap.
const REJECTED_FOLD = 100;
const MAX_REJECTED = 1000;

export class Store {
  readonly #db: DatabaseSync;
  readonly #contiguous = new Map<string, number>();
  // Rejected rows of the run at or below its contiguous seq.
  readonly #foldable = new Map<string, number>();
  readonly #carried = new Map<string, CarriedRuns>();
  #carriedBuilds = 0;
  readonly #catchUpLimit: number;

  // How often a carried run set was worked out from the whole table; a test reads it.
  get carriedRunsBuilds(): number {
    return this.#carriedBuilds;
  }
  readonly #stmt: {
    insertRun: StatementSync;
    updateRun: StatementSync;
    getRun: StatementSync;
    listRuns: StatementSync;
    insertEvent: StatementSync;
    eventsAfter: StatementSync;
    ticketComments: StatementSync;
    hasSeq: StatementSync;
    maxSeq: StatementSync;
    insertRequest: StatementSync;
    getRequest: StatementSync;
    insertMachine: StatementSync;
    updateMachine: StatementSync;
    getMachine: StatementSync;
    listMachines: StatementSync;
    deleteMachine: StatementSync;
    insertRejected: StatementSync;
    hasRejected: StatementSync;
    countRejected: StatementSync;
    deleteRejected: StatementSync;
    getMark: StatementSync;
    putMark: StatementSync;
    countBetween: StatementSync;
    countRefusal: StatementSync;
    getRefusal: StatementSync;
    allEventsAfter: StatementSync;
    getSettings: StatementSync;
    putSettings: StatementSync;
    getUiToken: StatementSync;
    putUiToken: StatementSync;
    insertLogin: StatementSync;
    getLogin: StatementSync;
    deleteLogin: StatementSync;
    deleteExpiredLogins: StatementSync;
    deleteSharedLogins: StatementSync;
    runCounts: StatementSync;
    lastCursor: StatementSync;
    lastEvent: StatementSync;
    lastRunnerEvent: StatementSync;
  };
  #memoryStatsEvents: StatementSync | undefined;
  #history: StatementSync | undefined;
  #prepared: StatementSync | undefined;
  #deliveredOn: StatementSync | undefined;
  #digest: StatementSync | undefined;
  #denied: StatementSync | undefined;

  readonly schedules: ScheduleTables;
  constructor(path: string, options: { carriedCatchUpLimit?: number; busyTimeoutMs?: number } = {}) {
    this.#catchUpLimit = options.carriedCatchUpLimit ?? CARRIED_CATCH_UP_LIMIT;
    if (path !== ":memory:") prepareDatabaseFiles(path);
    // Another process (a backup, a sqlite3 shell) may hold the lock for a moment. The wait blocks the whole server.
    this.#db = new DatabaseSync(path, { timeout: options.busyTimeoutMs ?? BUSY_TIMEOUT_MS });
    this.schedules = new ScheduleTables(this.#db);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    // Freed space is zeroed, so a deleted memory node leaves no text in the file.
    this.#db.exec("PRAGMA secure_delete = ON;");
    this.#db.exec(SCHEMA);
    try {
      this.#db.exec(MEMORY_FTS);
    } catch (error) {
      const sqlite = (this.#db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
      throw new Error(
        `the SQLite of this Node (${process.version}, SQLite ${sqlite}) cannot make the full-text table of the shared memory; it needs FTS5 with contentless_delete (SQLite 3.43 or later, Node 22.18 or later): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    const columns = this.#db.prepare("PRAGMA table_info(machines)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "slot_limit")) this.#db.exec("ALTER TABLE machines ADD COLUMN slot_limit INTEGER");
    if (!columns.some((column) => column.name === "token_by")) this.#db.exec("ALTER TABLE machines ADD COLUMN token_by TEXT");
    const scopeColumns = this.#db.prepare("PRAGMA table_info(auto_delivery_scopes)").all() as { name: string }[];
    if (!scopeColumns.some((column) => column.name === "binding")) this.#db.exec("ALTER TABLE auto_delivery_scopes ADD COLUMN binding TEXT");
    if (!scopeColumns.some((column) => column.name === "protection")) this.#db.exec("ALTER TABLE auto_delivery_scopes ADD COLUMN protection TEXT");
    const logColumns = this.#db.prepare("PRAGMA table_info(settings_log)").all() as { name: string }[];
    if (!logColumns.some((column) => column.name === "reason")) this.#db.exec("ALTER TABLE settings_log ADD COLUMN reason TEXT");
    const memoryLogColumns = this.#db.prepare("PRAGMA table_info(memory_log)").all() as { name: string }[];
    if (!memoryLogColumns.some((column) => column.name === "user_id")) this.#db.exec("ALTER TABLE memory_log ADD COLUMN user_id TEXT");
    const nodeColumns = this.#db.prepare("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
    for (const name of ["review_after", "confirmed_at", "constraint_check"]) if (!nodeColumns.some((column) => column.name === name)) this.#db.exec(`ALTER TABLE memory_nodes ADD COLUMN ${name} TEXT`);
    if (allowProjectScope(this.#db)) serverLog("info", "the tables of the automatic delivery setting were made again to take projects; every row is kept");
    const projectColumns = this.#db.prepare("PRAGMA table_info(projects)").all() as { name: string }[];
    if (!projectColumns.some((column) => column.name === "slot_limit")) this.#db.exec("ALTER TABLE projects ADD COLUMN slot_limit INTEGER");
    this.#addTokenOfLogins();
    addMcpStartColumns(this.#db);
    if (!projectColumns.some((column) => column.name === "default_preset")) this.#db.exec("ALTER TABLE projects ADD COLUMN default_preset TEXT");
    this.#moveOldDefaultMergeMethod();
    this.#followMembersOfOlderServer();
    this.#stmt = {
      insertRun: this.#db.prepare("INSERT INTO runs (id, created_at, data) VALUES (?, ?, ?)"),
      updateRun: this.#db.prepare(
        // readRun leaves out an agent that this server does not know, and a later save must not lose it.
        `UPDATE runs SET data = CASE WHEN json_extract(?1, '$.agent') IS NULL AND json_extract(data, '$.agent') IS NOT NULL
          THEN json_set(?1, '$.agent', json_extract(data, '$.agent')) ELSE ?1 END WHERE id = ?2`,
      ),
      getRun: this.#db.prepare("SELECT data FROM runs WHERE id = ?"),
      listRuns: this.#db.prepare("SELECT data FROM runs ORDER BY created_at DESC, rowid DESC"),
      insertEvent: this.#db.prepare(
        "INSERT OR IGNORE INTO events (run_id, origin, seq, envelope) VALUES (?, ?, ?, ?)",
      ),
      ticketComments: this.#db.prepare(
        "SELECT cursor, envelope FROM events WHERE run_id = ? AND json_extract(envelope, '$.event.type') = 'ticket.commented' ORDER BY cursor",
      ),
      eventsAfter: this.#db.prepare(
        "SELECT cursor, envelope FROM events WHERE run_id = ? AND cursor > ? ORDER BY cursor",
      ),
      hasSeq: this.#db.prepare("SELECT 1 AS found FROM events WHERE run_id = ? AND origin = ? AND seq = ?"),
      maxSeq: this.#db.prepare("SELECT MAX(seq) AS seq FROM events WHERE run_id = ? AND origin = ?"),
      insertRequest: this.#db.prepare("INSERT INTO run_requests (run_id, request) VALUES (?, ?)"),
      getRequest: this.#db.prepare("SELECT request FROM run_requests WHERE run_id = ?"),
      insertMachine: this.#db.prepare(
        "INSERT INTO machines (id, created_at, labels, enabled, draining, token_hash, slot_limit) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ),
      updateMachine: this.#db.prepare(
        "UPDATE machines SET labels = ?, enabled = ?, draining = ?, token_hash = ?, slot_limit = ? WHERE id = ?",
      ),
      getMachine: this.#db.prepare("SELECT * FROM machines WHERE id = ?"),
      listMachines: this.#db.prepare("SELECT * FROM machines ORDER BY id"),
      deleteMachine: this.#db.prepare("DELETE FROM machines WHERE id = ?"),
      insertRejected: this.#db.prepare("INSERT OR IGNORE INTO rejected_events (run_id, seq, error) VALUES (?, ?, ?)"),
      hasRejected: this.#db.prepare("SELECT 1 AS found FROM rejected_events WHERE run_id = ? AND seq = ?"),
      countRejected: this.#db.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM rejected_events WHERE run_id = ? LIMIT ?)"),
      deleteRejected: this.#db.prepare("DELETE FROM rejected_events WHERE run_id = ? AND seq <= ?"),
      getMark: this.#db.prepare("SELECT seq FROM runner_marks WHERE run_id = ?"),
      countBetween: this.#db.prepare(
        `SELECT (SELECT COUNT(*) FROM events WHERE run_id = ? AND origin = 'runner' AND seq BETWEEN ? AND ?)
              + (SELECT COUNT(*) FROM rejected_events r WHERE run_id = ? AND seq BETWEEN ? AND ?
                   AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.run_id AND e.origin = 'runner' AND e.seq = r.seq)) AS n`,
      ),
      putMark: this.#db.prepare("INSERT INTO runner_marks (run_id, seq) VALUES (?, ?) ON CONFLICT (run_id) DO UPDATE SET seq = excluded.seq"),
      countRefusal: this.#db.prepare(
        `INSERT INTO runner_refusals (run_id, type, count, first_seq, last_seq, first_at, last_at) VALUES (?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT (run_id, type) DO UPDATE SET count = count + 1, last_seq = excluded.last_seq, last_at = excluded.last_at
         RETURNING type, count, first_seq, last_seq, first_at, last_at`,
      ),
      getRefusal: this.#db.prepare("SELECT type, count, first_seq, last_seq, first_at, last_at FROM runner_refusals WHERE run_id = ? AND type = ?"),
      allEventsAfter: this.#db.prepare("SELECT cursor, envelope FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?"),
      getSettings: this.#db.prepare("SELECT data FROM settings WHERE id = 1"),
      putSettings: this.#db.prepare("INSERT INTO settings (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data"),
      getUiToken: this.#db.prepare("SELECT hash FROM ui_token WHERE id = 1"),
      putUiToken: this.#db.prepare(
        "INSERT INTO ui_token (id, hash, created_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at",
      ),
      insertLogin: this.#db.prepare("INSERT INTO logins (hash, expires_ms, user_id, token_hash) VALUES (?, ?, ?, ?)"),
      // One statement, so every part of the answer is of the same moment.
      getLogin: this.#db.prepare(
        `SELECT l.expires_ms, l.user_id, l.token_hash, u.name, u.token_hash AS user_token, u.disabled_at,
          (SELECT value FROM auth_state WHERE key = 'shared_login') AS shared_login, (SELECT hash FROM ui_token WHERE id = 1) AS ui_token
        FROM logins l LEFT JOIN users u ON u.id = l.user_id WHERE l.hash = ?`,
      ),
      deleteLogin: this.#db.prepare("DELETE FROM logins WHERE hash = ?"),
      deleteExpiredLogins: this.#db.prepare("DELETE FROM logins WHERE expires_ms <= ?"),
      deleteSharedLogins: this.#db.prepare("DELETE FROM logins WHERE user_id IS NULL"),
      runCounts: this.#db.prepare(
        `SELECT json_extract(data, '$.kind') AS kind, json_extract(data, '$.state') AS state, json_extract(data, '$.machine_id') AS machine_id,
          COUNT(*) AS runs, TOTAL(json_extract(data, '$.usage.cost_usd_estimate')) AS cost_usd
        FROM runs GROUP BY 1, 2, 3`,
      ),
      lastCursor: this.#db.prepare("SELECT COALESCE(MAX(cursor), 0) AS cursor FROM events"),
      lastEvent: this.#db.prepare("SELECT envelope FROM events WHERE run_id = ? ORDER BY cursor DESC LIMIT 1"),
      lastRunnerEvent: this.#db.prepare("SELECT envelope FROM events WHERE run_id = ? AND origin = 'runner' ORDER BY seq DESC LIMIT 1"),
    };
  }

  close(): void {
    this.#db.close();
  }

  insertRun(run: Run): void {
    this.#stmt.insertRun.run(run.id, run.created_at, JSON.stringify(run));
    if (run.schedule !== undefined) this.schedules.observe(run);
  }

  updateRun(run: Run): void {
    this.#stmt.updateRun.run(JSON.stringify(withoutEndedClaim(run)), run.id);
    if (run.schedule !== undefined) this.schedules.observe(run);
  }

  // The agent of a run that a newer server made. Such a run is readable and gets no new session here.
  unknownAgent(id: string): string | undefined {
    const row = this.#db.prepare("SELECT json_extract(data, '$.agent') AS agent FROM runs WHERE id = ?").get(id) as { agent: unknown } | undefined;
    return row === undefined || row.agent === null || AgentName.safeParse(row.agent).success ? undefined : String(row.agent);
  }

  getRun(id: string): Run | undefined {
    const row = this.#stmt.getRun.get(id) as { data: string } | undefined;
    return row === undefined ? undefined : this.#withClaim(readRun(row.data));
  }

  // The runs that are not final, read without the finished ones.
  activeRuns(): Run[] {
    const rows = this.#db.prepare(`SELECT data FROM runs WHERE ${ACTIVE_RUN}`).all() as { data: string }[];
    return rows.map((row) => this.#withClaim(readRun(row.data)));
  }

  listRuns(): Run[] {
    return (this.#stmt.listRuns.all() as { data: string }[]).map((row) => this.#withClaim(readRun(row.data)));
  }

  // The command that disables a user does not write into runs, so the claim of a disabled user ends here.
  #withClaim(run: Run): Run {
    if (run.claimed_by === undefined || this.#isUser(run.claimed_by.user)) return withoutEndedClaim(run);
    const next = { ...run };
    delete next.claimed_by;
    return next;
  }

  #isUser(id: string): boolean {
    return this.#db.prepare("SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL").get(id) !== undefined;
  }

  // The runs with a stored claim of this user, also when it does not count any more.
  claimsOf(userId: string): string[] {
    return (this.#db.prepare("SELECT id FROM runs WHERE json_extract(data, '$.claimed_by.user') = ?").all(userId) as { id: string }[]).map((row) => row.id);
  }

  // The delivered runs on one repo that have this change request, newest first.
  deliveredOn(prUrl: string): Run[] {
    this.#deliveredOn ??= this.#db.prepare("SELECT data FROM runs WHERE json_extract(data, '$.pr_url') = ? ORDER BY created_at DESC, rowid DESC");
    return (this.#deliveredOn.all(prUrl) as { data: string }[]).map((row) => readRun(row.data)).filter((run) => run.state === "delivered" && run.workspace === undefined);
  }

  // The mark "looked at" of an automatic delivery: only a person sets it, and nothing else on the run changes.
  setLookedAt(run: Run, person: PersonActor, look: DeliveryLook): Run {
    assertPerson(person);
    const marked: Run = { ...run, looked_at: look };
    this.updateRun(marked);
    return marked;
  }

  // The last automatic deliveries of a repo, newest merge first, and how many of all of them no person looked at. A
  // workspace run counts for each repo that brt merged, also when it did not merge all. A run without delivered_by counts
  // when brt merged a change of it all the same.
  automaticDeliveries(repo: string, limit: number): { runs: Run[]; not_looked_at: number } {
    const of = "FROM runs WHERE json_extract(data, '$.delivered_by') = 'auto' AND json_extract(data, '$.repo') = ? AND json_extract(data, '$.workspace') IS NULL";
    const rows = this.#db.prepare(`SELECT data ${of} ORDER BY json_extract(data, '$.merge.at') DESC, rowid DESC LIMIT ?`).all(repo, limit) as { data: string }[];
    const open = this.#db.prepare(`SELECT COUNT(*) AS n ${of} AND json_extract(data, '$.looked_at') IS NULL`).get(repo) as { n: number };
    const several = this.#db
      .prepare(
        `SELECT data FROM runs WHERE json_extract(data, '$.workspace') IS NOT NULL AND (json_extract(data, '$.merge') IS NOT NULL OR json_extract(data, '$.earlier_merge') IS NOT NULL)
         AND EXISTS (SELECT 1 FROM json_each(data, '$.change_requests') AS cr WHERE json_extract(cr.value, '$.repo') = ? AND json_extract(cr.value, '$.merge.state') = 'merged')`,
      )
      .all(repo) as { data: string }[];
    const late = this.#db
      .prepare(
        `SELECT data FROM runs WHERE json_extract(data, '$.repo') = ? AND json_extract(data, '$.delivered_by') IS NULL AND json_extract(data, '$.workspace') IS NULL
         AND (json_extract(data, '$.merge.state') = 'merged' OR json_extract(data, '$.earlier_merge.state') = 'merged')`,
      )
      .all(repo) as { data: string }[];
    const runs = rows.map((row) => readRun(row.data));
    const others = [...late, ...several].map((row) => readRun(row.data));
    if (others.length === 0) return { runs, not_looked_at: open.n };
    const mergedAt = (run: Run): string => brtMergeOf(run, repo)?.merge.at ?? "";
    const all = [...runs, ...others].sort((a, b) => mergedAt(b).localeCompare(mergedAt(a)));
    return { runs: all.slice(0, limit), not_looked_at: open.n + others.filter((run) => run.looked_at === undefined).length };
  }

  // The events the server itself wrote about a run: few, also for a long run.
  orchestratorEvents(runId: string): EventEnvelope[] {
    const rows = this.#db.prepare("SELECT envelope FROM events WHERE run_id = ? AND origin = 'orchestrator' ORDER BY seq").all(runId) as { envelope: string }[];
    return rows.map((row) => JSON.parse(row.envelope) as EventEnvelope);
  }

  // The request a run was created with: the scheduler needs limits, labels and the pinned machine later.
  insertRunRequest(runId: string, request: CreateRunRequest): void {
    this.#stmt.insertRequest.run(runId, JSON.stringify(request));
  }

  getRunRequest(runId: string): CreateRunRequest | undefined {
    const row = this.#stmt.getRequest.get(runId) as { request: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.request) as CreateRunRequest);
  }

  insertMachine(record: MachineRecord): void {
    const { id, created_at, labels, enabled, draining, token_hash, slot_limit } = record;
    this.#stmt.insertMachine.run(id, created_at, JSON.stringify(labels), Number(enabled), Number(draining), token_hash, slot_limit);
  }

  updateMachine(record: MachineRecord): void {
    const { id, labels, enabled, draining, token_hash, slot_limit } = record;
    this.#stmt.updateMachine.run(JSON.stringify(labels), Number(enabled), Number(draining), token_hash, slot_limit, id);
  }

  getMachine(id: string): MachineRecord | undefined {
    const row = this.#stmt.getMachine.get(id) as MachineRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  listMachines(): MachineRecord[] {
    return (this.#stmt.listMachines.all() as MachineRow[]).map(toRecord);
  }

  // With the hash of that token: an older server that makes a new one leaves this column.
  setMachineTokenBy(id: string, actor: AccessActor): void {
    this.#db.prepare("UPDATE machines SET token_by = json_object('hash', token_hash, 'at', ?, 'actor', json(?)) WHERE id = ?").run(new Date().toISOString(), JSON.stringify(actor), id);
  }

  // undefined: not recorded.
  machineTokenBy(id: string): MachineTokenBy | undefined {
    const row = this.#db.prepare("SELECT token_by FROM machines WHERE id = ? AND token_hash = json_extract(token_by, '$.hash')").get(id) as { token_by: string } | undefined;
    if (row === undefined) return undefined;
    const { actor, at } = JSON.parse(row.token_by) as MachineTokenBy;
    return { actor, at };
  }

  // One line of the access log. Call it in the transaction of the change, so that there is no change without its line.
  logAccess(actor: AccessActor, action: AccessAction, target: string, detail: readonly string[] = []): void {
    this.#db.prepare("INSERT INTO access_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)").run(new Date().toISOString(), JSON.stringify(actor), action, target, JSON.stringify(detail));
  }

  // Oldest first.
  accessLog(): AccessLine[] {
    const rows = this.#db.prepare("SELECT * FROM access_log ORDER BY seq").all() as { seq: number; at: string; actor: string; action: AccessAction; target: string; detail: string }[];
    return rows.map((row) => ({ ...row, actor: JSON.parse(row.actor) as AccessActor, detail: JSON.parse(row.detail) as string[] }));
  }

  deleteMachine(id: string): void {
    this.#stmt.deleteMachine.run(id);
  }

  // A runner event that failed validation or was dropped: nothing of it is stored, but its seq no longer holds back the ack.
  // Returns false when the seq was already recorded, or when the run has too many rejected seqs above a gap.
  rejectRunnerSeq(runId: string, seq: number, error: string): boolean {
    if (!this.#canReject(runId, seq)) return false;
    return this.#stmt.insertRejected.run(runId, seq, error).changes > 0;
  }

  // Records the seq as rejected and counts it for its type, in one write. null when the seq was already rejected.
  refuseRunnerType(runId: string, seq: number, type: string, error: string, at: string): RefusedCount | null {
    if (!this.#canReject(runId, seq)) return null;
    return this.#tx(() => {
      if (this.#stmt.insertRejected.run(runId, seq, error).changes === 0) return null;
      return { ...(this.#stmt.countRefusal.get(runId, type, seq, seq, at, at) as RefusedCount) };
    });
  }

  runnerRefusal(runId: string, type: string): RefusedCount | undefined {
    const row = this.#stmt.getRefusal.get(runId, type) as RefusedCount | undefined;
    return row === undefined ? undefined : { ...row };
  }

  // Returns null when (run_id, origin, seq) is already stored.
  appendEvent(envelope: EventEnvelope): StoredEvent | null {
    const result = this.#stmt.insertEvent.run(envelope.run_id, envelope.origin, envelope.seq, JSON.stringify(envelope));
    if (result.changes === 0) return null;
    return { cursor: Number(result.lastInsertRowid), envelope };
  }

  // The ticket.commented events of a run, through a partial index: the other events of the run are not read.
  ticketComments(runId: string): StoredEvent[] {
    return (this.#stmt.ticketComments.all(runId) as EventRow[]).map((row) => ({ cursor: row.cursor, envelope: JSON.parse(row.envelope) as EventEnvelope }));
  }

  // A person asked to stop the run and did not take it back since.
  stopRequested(runId: string): boolean {
    return this.lastStop(runId) !== undefined;
  }

  // That stop, with the person who asked for it.
  lastStop(runId: string): Extract<EventEnvelope["event"], { type: "run.stop_requested" }> | undefined {
    const row = this.#db
      .prepare(
        `SELECT envelope FROM events
         WHERE run_id = ? AND origin = 'orchestrator' AND json_extract(envelope, '$.event.type') = 'run.stop_requested' ORDER BY seq DESC LIMIT 1`,
      )
      .get(runId) as { envelope: string } | undefined;
    const event = row === undefined ? undefined : (JSON.parse(row.envelope) as EventEnvelope).event;
    return event?.type === "run.stop_requested" && event.taken_back !== true ? event : undefined;
  }

  eventsAfter(runId: string, after: number): StoredEvent[] {
    return (this.#stmt.eventsAfter.all(runId, after) as EventRow[]).map((row) => ({
      cursor: row.cursor,
      envelope: JSON.parse(row.envelope) as EventEnvelope,
    }));
  }

  // Events of all runs, in cursor order.
  allEventsAfter(after: number, limit: number): StoredEvent[] {
    return (this.#stmt.allEventsAfter.all(after, limit) as EventRow[]).map((row) => ({
      cursor: row.cursor,
      envelope: JSON.parse(row.envelope) as EventEnvelope,
    }));
  }

  // Events of all runs whose envelope ts is in [since, until], in cursor order. Both bounds are ISO times with
  // milliseconds and are compared as text, so a ts without milliseconds can sort wrongly by less than a second
  // next to a bound. The scan starts at the first cursor with a ts in the window (a late event from a spool has a
  // low cursor and still counts). With `carry`, the events that tell where a run stood (state, stage, gate, title,
  // prompt) come along when they are older than `since`, for every run that has an event in the window and for
  // every run that was not in a final state at `since`.
  allEventsInWindow(after: number, limit: number, window: EventsWindow): StoredEvent[] {
    const carried = window.carry === true && window.since !== undefined ? [...this.#carriedRuns(window.since, window.until)] : undefined;
    const { sql, args } = windowQuery(after, limit, window, carried);
    const rows = this.#db.prepare(sql).all(args) as EventRow[];
    return rows.map((row) => ({ cursor: row.cursor, envelope: JSON.parse(row.envelope) as EventEnvelope }));
  }

  // The run set of `carry` for a window. It is kept between pages and loads, and brought up to date from the events
  // appended since: an event in the window adds its run, and a state change older than `since` (a late event from
  // a spool) can change which runs were open, so that case works the set out again.
  #carriedRuns(since: string, until: string | undefined): Set<string> {
    const key = `${since}|${until ?? ""}`;
    const upTo = (this.#db.prepare("SELECT COALESCE(MAX(cursor), 0) AS m FROM events").get() as { m: number }).m;
    const cached = this.#carried.get(key);
    if (cached !== undefined) {
      this.#carried.delete(key);
      if (cached.upTo === upTo) {
        this.#carried.set(key, cached);
        return cached.runs;
      }
      const fresh =
        upTo - cached.upTo > this.#catchUpLimit
          ? undefined
          : (this.#db.prepare(`SELECT run_id, ${TS} AS ts, ${TYPE} AS type FROM events WHERE cursor > ?`).all(cached.upTo) as { run_id: string; ts: string | null; type: string }[]);
      const stale = fresh === undefined || fresh.some((row) => row.type === "run.state_changed" && row.ts !== null && row.ts < since);
      if (!stale) {
        for (const row of fresh) if (row.ts !== null && row.ts >= since && (until === undefined || row.ts <= until)) cached.runs.add(row.run_id);
        cached.upTo = upTo;
        this.#carried.set(key, cached);
        return cached.runs;
      }
    }
    this.#carriedBuilds += 1;
    const inWindow = `${TS} >= $since${until === undefined ? "" : ` AND ${TS} <= $until`}`;
    const args = until === undefined ? { since } : { since, until };
    const rows = this.#db.prepare(carriedRunsSql("$since", inWindow)).all(args) as { run_id: string }[];
    const entry: CarriedRuns = { upTo, runs: new Set(rows.map((row) => row.run_id)) };
    this.#carried.set(key, entry);
    if (this.#carried.size > CARRIED_CACHE_SIZE) this.#carried.delete(this.#carried.keys().next().value as string);
    return entry.runs;
  }

  startupStepDone(name: string): boolean {
    return this.#db.prepare("SELECT 1 AS found FROM startup_steps WHERE name = ?").get(name) !== undefined;
  }

  markStartupStep(name: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO startup_steps (name, done_at) VALUES (?, ?)").run(name, new Date().toISOString());
  }

  getSettings(): Settings {
    const row = this.#stmt.getSettings.get() as { data: string } | undefined;
    const parsed = row === undefined ? undefined : Settings.safeParse(withoutOwnTables(JSON.parse(row.data)));
    if (parsed !== undefined && !parsed.success) serverLog("warn", "the stored settings are not valid; the defaults are used");
    const settings = parsed?.success === true ? parsed.data : Settings.parse({});
    // A terminal run cannot be started from a template, so such a template is of no use; the next save removes it.
    const dropped = settings.templates.filter((t) => t.kind === "terminal");
    if (dropped.length > 0) serverLog("warn", `the stored templates of kind terminal are left out: ${dropped.map((t) => JSON.stringify(t.name)).join(", ")}`);
    const result: Settings = { ...settings, version: settings.version ?? 0, templates: settings.templates.filter((t) => t.kind !== "terminal") };
    delete result.memory;
    const autoDelivery = this.#autoDelivery();
    if (autoDelivery !== undefined) result.auto_delivery = autoDelivery;
    const switches = this.#db.prepare("SELECT scope, name, enabled FROM memory_switches ORDER BY scope, name").all() as { scope: string; name: string; enabled: number }[];
    if (switches.length > 0) {
      const memory: MemorySettings = { repos: {}, workspaces: {} };
      for (const row of switches) (row.scope === "repo" ? memory.repos : memory.workspaces)[row.name] = { enabled: row.enabled === 1 };
      result.memory = memory;
    }
    const advice = this.#db.prepare("SELECT rule, enabled FROM advice_switches ORDER BY rule").all() as { rule: string; enabled: number }[];
    if (advice.length > 0) {
      const rules = advice.filter((row) => row.rule !== ALL_ADVICE).map((row) => [row.rule, row.enabled === 1] as const);
      result.advice = { enabled: advice.find((row) => row.rule === ALL_ADVICE)?.enabled !== 0, rules: Object.fromEntries(rules) };
    }
    delete result.change_request_notice;
    const notice = this.#db.prepare("SELECT enabled FROM change_request_notice").get() as { enabled: number } | undefined;
    if (notice !== undefined) result.change_request_notice = notice.enabled === 1;
    delete result.new_run_cost_limit_usd;
    const costLimit = this.#db.prepare("SELECT usd FROM new_run_cost_limit").get() as { usd: number | null } | undefined;
    if (costLimit !== undefined) result.new_run_cost_limit_usd = costLimit.usd;
    delete result.default_agent;
    const agent = this.#db.prepare("SELECT name FROM default_agent").get() as { name: string } | undefined;
    const known = AgentName.safeParse(agent?.name);
    if (known.success) result.default_agent = known.data;
    else if (agent !== undefined) serverLog("warn", `the stored default agent ${JSON.stringify(agent.name)} is not known to this server; new runs use ${AGENT_TITLES[DEFAULT_AGENT]}`);
    // Absent until the first project is made; [] once every project is deleted.
    if (this.#db.prepare("SELECT 1 FROM projects LIMIT 1").get() !== undefined) result.projects = this.#projects();
    const presets = this.#presets();
    if (presets.length > 0) result.presets = presets;
    return result;
  }

  // One that cannot be read is left out, so no run can be created with it. Its row stays.
  #presets(): Preset[] {
    const rows = this.#db.prepare("SELECT id, data FROM presets ORDER BY position, id").all() as { id: string; data: string }[];
    const planned = this.#plannedPresets();
    return rows.flatMap((row) => {
      const preset = presetOf(row.id, row.data);
      if (preset === undefined) serverLog("warn", `the stored preset ${JSON.stringify(row.id)} is not valid; it is left out`);
      return preset === undefined ? [] : [planned.has(preset.id) ? { ...preset, plan: true as const } : preset];
    });
  }

  #plannedPresets(): Set<string> {
    return new Set((this.#db.prepare("SELECT preset_id FROM preset_plans").all() as { preset_id: string }[]).map((row) => row.preset_id));
  }

  #putPresets(presets: readonly Preset[]): void {
    const at = new Date().toISOString();
    const rows = new Map((this.#db.prepare("SELECT id, data FROM presets").all() as { id: string; data: string }[]).map((row) => [row.id, row.data]));
    const planned = this.#plannedPresets();
    // What the change log holds: the whole preset.
    const logged = (id: string, data: string): string => (planned.has(id) ? JSON.stringify({ ...(JSON.parse(data) as object), plan: true }) : data);
    const log = this.#db.prepare("INSERT INTO preset_log (at, action, preset_id, name, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)");
    const kept = new Set(presets.map((p) => p.id));
    for (const [id, data] of rows) {
      const old = presetOf(id, data);
      if (kept.has(id) || old === undefined) continue;
      this.#db.prepare("DELETE FROM presets WHERE id = ?").run(id);
      this.#db.prepare("DELETE FROM preset_plans WHERE preset_id = ?").run(id);
      log.run(at, "deleted", id, old.name, logged(id, data), null);
    }
    const upsert = this.#db.prepare("INSERT INTO presets (id, position, data) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET position = excluded.position, data = excluded.data");
    presets.forEach((preset, i) => {
      const { plan, ...values } = Preset.parse(preset);
      const data = JSON.stringify(values);
      const old = rows.get(preset.id);
      upsert.run(preset.id, i, data);
      this.#db.prepare(plan === true ? "INSERT OR IGNORE INTO preset_plans (preset_id) VALUES (?)" : "DELETE FROM preset_plans WHERE preset_id = ?").run(preset.id);
      const before = old === undefined ? null : logged(preset.id, old);
      const now = plan === true ? JSON.stringify({ ...values, plan }) : data;
      if (before !== now) log.run(at, old === undefined ? "added" : "changed", preset.id, preset.name, before, now);
    });
  }

  // Before the new projects and presets are stored. A project that is deleted has no line.
  #logDefaults(projects: readonly Project[], presets: readonly Preset[] | undefined): void {
    const known = [...BUILTIN_PRESETS, ...(presets ?? []), ...this.#presets()];
    const before = new Map(this.#projects().map((p) => [p.id, p.default_preset]));
    const log = this.#db.prepare("INSERT INTO preset_log (at, action, preset_id, name, old_value, new_value) VALUES (?, 'default', ?, ?, ?, ?)");
    for (const p of projects) {
      const old = before.get(p.id);
      const id = p.default_preset ?? old;
      if (old === p.default_preset || id === undefined) continue;
      const nameOf = (preset: string) => known.find((k) => k.id === preset)?.name ?? preset;
      const value = (preset: string | undefined) => (preset === undefined ? null : JSON.stringify({ project: { id: p.id, name: p.name }, preset: { id: preset, name: nameOf(preset) } }));
      log.run(new Date().toISOString(), id, nameOf(id), value(old), value(p.default_preset));
    }
  }

  // Newest first.
  presetLog(options: { before?: number; limit: number }): PresetLogEntry[] {
    const rows = this.#db.prepare("SELECT * FROM preset_log WHERE seq < ? ORDER BY seq DESC LIMIT ?").all(options.before ?? Number.MAX_SAFE_INTEGER, options.limit) as {
      seq: number;
      at: string;
      action: PresetLogEntry["action"];
      preset_id: string;
      name: string;
      old_value: string | null;
      new_value: string | null;
    }[];
    return rows.map(({ old_value, new_value, ...entry }) => {
      if (entry.action === "default") {
        const [from, to] = [old_value, new_value].map((value) => (value === null ? undefined : (JSON.parse(value) as { project: { id: string; name: string }; preset: { id: string; name: string } })));
        return { ...entry, project: (to ?? from)?.project, ...(from === undefined ? {} : { old_default: from.preset }), ...(to === undefined ? {} : { new_default: to.preset }) };
      }
      const old = old_value === null ? undefined : presetOf(entry.preset_id, old_value);
      const next = new_value === null ? undefined : presetOf(entry.preset_id, new_value);
      return { ...entry, ...(old === undefined ? {} : { old }), ...(next === undefined ? {} : { new: next }) };
    });
  }

  #projects(): Project[] {
    const rows = this.#db.prepare("SELECT id, name, colour, repos, workspaces, slot_limit, default_preset FROM projects WHERE deleted_at IS NULL ORDER BY position, id").all() as {
      id: string;
      name: string;
      colour: string;
      repos: string;
      workspaces: string;
      slot_limit: number | null;
      default_preset: string | null;
    }[];
    const strings = (text: string): string[] => {
      const value = parseJson(text);
      return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    };
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      colour: row.colour,
      repos: strings(row.repos),
      workspaces: strings(row.workspaces),
      ...(row.slot_limit !== null && row.slot_limit > 0 ? { slot_limit: row.slot_limit } : {}),
      ...(row.default_preset !== null && row.default_preset !== "" ? { default_preset: row.default_preset } : {}),
    }));
  }

  // The projects of now as the delivery decision reads them. null: a member list cannot be read for sure.
  decisionProjects(): DecisionProject[] | null {
    const projects: DecisionProject[] = [];
    for (const { id, name, deleted, repos, workspaces } of this.#projectRows()) {
      if (deleted) continue;
      if (repos === null || workspaces === null) return null;
      projects.push({ id, name, repos, workspaces });
    }
    return projects;
  }

  // In list order, the deleted ones too, with the members they had.
  #projectRows(): ProjectMembersRow[] {
    const rows = this.#db.prepare("SELECT id, name, repos, workspaces, deleted_at FROM projects ORDER BY position, id").all() as { id: string; name: string; repos: string; workspaces: string; deleted_at: string | null }[];
    return rows.map((row) => ({ id: row.id, name: row.name, deleted: row.deleted_at !== null, repos: memberList(row.repos), workspaces: memberList(row.workspaces) }));
  }

  // The id of every project row, deleted or not.
  usedProjectIds(): Set<string> {
    return new Set((this.#db.prepare("SELECT id FROM projects").all() as { id: string }[]).map((row) => row.id));
  }

  // Never writes auto_delivery: it changes only through the methods below, each with its log line.
  putSettings(settings: Settings, who: AccessWho = BY_SERVER): void {
    const { memory, projects, presets, change_request_notice: notice, advice, new_run_cost_limit_usd: costLimit, default_agent: agent, ...rest } = settings;
    delete rest.auto_delivery;
    this.#tx(() => {
      who.check();
      const before = this.getSettings();
      this.#stmt.putSettings.run(JSON.stringify(rest));
      if (projects !== undefined) {
        this.#logDefaults(projects, presets);
        this.#putProjects(projects);
      }
      if (presets !== undefined) this.#putPresets(presets);
      if (notice !== undefined) this.#db.prepare("INSERT INTO change_request_notice (id, enabled) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled").run(Number(notice));
      if (advice !== undefined) this.#putAdviceSwitches(advice);
      if (costLimit !== undefined) this.#db.prepare("INSERT INTO new_run_cost_limit (id, usd) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET usd = excluded.usd").run(costLimit);
      if (agent !== undefined) this.#db.prepare("INSERT INTO default_agent (id, name) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name").run(agent);
      if (memory !== undefined) {
        this.#db.prepare("DELETE FROM memory_switches").run();
        const insert = this.#db.prepare("INSERT INTO memory_switches (scope, name, enabled) VALUES (?, ?, ?)");
        for (const [name, s] of Object.entries(memory.repos)) insert.run("repo", name, Number(s.enabled));
        for (const [name, s] of Object.entries(memory.workspaces)) insert.run("workspace", name, Number(s.enabled));
      }
      this.logAccess(who.actor, "settings.save", "settings", changedFields(before, this.getSettings()));
    });
  }

  #putAdviceSwitches(advice: AdviceSettings): void {
    this.#db.prepare("DELETE FROM advice_switches").run();
    const insert = this.#db.prepare("INSERT INTO advice_switches (rule, enabled) VALUES (?, ?)");
    insert.run(ALL_ADVICE, Number(advice.enabled));
    for (const [rule, on] of Object.entries(advice.rules)) insert.run(rule, Number(on));
  }

  adviceLog(): AdviceLog {
    const dismissed = this.#db.prepare("SELECT rule, subject, at FROM advice_log WHERE entry = 'dismissed' ORDER BY at DESC, rowid DESC LIMIT ?").all(ADVICE_LIMITS.dismissed) as AdviceLog["dismissed"];
    const counts: AdviceLog["counts"] = {};
    for (const row of this.#db.prepare("SELECT rule, entry, COUNT(*) AS n FROM advice_log GROUP BY rule, entry").all() as { rule: string; entry: string; n: number }[]) {
      const of = (counts[row.rule] ??= { shown: 0, accepted: 0, dismissed: 0, expired: 0 });
      const entry = ADVICE_ENTRIES.find((e) => e === row.entry);
      if (entry !== undefined) of[entry] = row.n;
    }
    return { dismissed: dismissed.map((row) => ({ ...row })), counts };
  }

  // The page sends each entry on its own, so they can arrive in another order: whatever was answered was shown, and an
  // answer takes the place of "expired".
  recordAdvice({ rule, subject, entry }: RecordAdviceRequest): void {
    this.#tx(() => {
      const at = new Date().toISOString();
      const add = this.#db.prepare("INSERT OR IGNORE INTO advice_log (rule, subject, entry, at) VALUES (?, ?, ?, ?)");
      add.run(rule, subject, "shown", at);
      if (entry === "accepted" || entry === "dismissed") this.#db.prepare("DELETE FROM advice_log WHERE rule = ? AND subject = ? AND entry = 'expired'").run(rule, subject);
      if (entry === "expired" && this.#db.prepare("SELECT 1 FROM advice_log WHERE rule = ? AND subject = ? AND entry IN ('accepted', 'dismissed')").get(rule, subject) !== undefined) return;
      add.run(rule, subject, entry, at);
      // The oldest go first. A dismissal that goes lets its suggestion show again.
      this.#db.prepare("DELETE FROM advice_log WHERE rowid IN (SELECT rowid FROM advice_log WHERE entry = 'dismissed' ORDER BY rowid DESC LIMIT -1 OFFSET ?)").run(ADVICE_LIMITS.dismissed);
      this.#db.prepare("DELETE FROM advice_log WHERE rowid IN (SELECT rowid FROM advice_log WHERE entry <> 'dismissed' ORDER BY rowid DESC LIMIT -1 OFFSET ?)").run(ADVICE_LIMITS.entries);
    });
  }

  // The last finished runs created since, newest first, without verify-only runs. The sort is read in code, so a preset
  // that cannot be read counts here as in the digest.
  finishedRuns({ kind, repo, workspace, ticket, review, follow_up }: RunDigestQuery, since: string, limit: number): Run[] {
    const where =
      typeof ticket === "string"
        ? "json_extract(data, '$.ticket.key') = $ticket"
        : ticket !== undefined
          ? "json_extract(data, '$.ticket.number') = $ticket AND json_extract(data, '$.repo') = $name"
          : workspace !== undefined
            ? "json_extract(data, '$.workspace') = $name"
            : "json_extract(data, '$.repo') = $name AND json_extract(data, '$.workspace') IS NULL";
    const name = workspace ?? repo;
    const rows = this.#db
      .prepare(
        `SELECT data FROM runs WHERE created_at >= $since AND json_extract(data, '$.kind') = $kind AND json_extract(data, '$.mode') IS NULL
         AND json_extract(data, '$.state') IN (SELECT value FROM json_each($states)) AND ${where} ORDER BY created_at DESC, id`,
      )
      .iterate({ since, kind, states: JSON.stringify([...FINAL_RUN_STATES]), ...(name === undefined ? {} : { name }), ...(ticket === undefined ? {} : { ticket }) }) as Iterable<{ data: string }>;
    const found: Run[] = [];
    for (const row of rows) {
      const run = JSON.parse(row.data) as Run;
      const sort = runSort(run);
      if ((review ?? sort.review) !== sort.review || (follow_up ?? sort.follow_up) !== sort.follow_up) continue;
      found.push(run);
      if (found.length >= limit) break;
    }
    return found;
  }

  // The orchestrator events that a digest reads (digestRun), in order.
  digestEvents(runId: string): StoredEvent[] {
    this.#digest ??= this.#db.prepare(
      `SELECT cursor, envelope FROM events WHERE run_id = ? AND origin = 'orchestrator'
       AND ${TYPE} IN ('cost_limit.changed', 'run.state_changed', 'gates.verdict', 'evaluation.recorded', 'run.stop_requested') ORDER BY seq`,
    );
    return (this.#digest.all(runId) as EventRow[]).map((row) => ({ cursor: row.cursor, envelope: JSON.parse(row.envelope) as EventEnvelope }));
  }

  // Only the names of the tools and how often: never what was asked.
  deniedTools(runId: string): { tool: string; count: number }[] {
    this.#denied ??= this.#db.prepare(`SELECT json_extract(envelope, '$.event.name') AS tool, COUNT(*) AS count FROM events WHERE run_id = ? AND ${TYPE} = 'policy.denied' GROUP BY tool ORDER BY count DESC, tool`);
    return (this.#denied.all(runId) as { tool: string; count: number }[]).map((row) => ({ ...row }));
  }

  // CROSS JOIN: from the few runs of the window to their states. SQLite would else read the states of every run.
  // `created`: older runs are not read, which keeps a large database fast.
  fetchFailures(since: string, created: string): FetchFailures["machines"] {
    const rows = this.#db
      .prepare(
        `SELECT json_extract(e.envelope, '$.machine_id') AS machine_id, COUNT(DISTINCT e.run_id) AS runs, MAX(json_extract(e.envelope, '$.ts')) AS last_at
         FROM runs r CROSS JOIN events e ON e.run_id = r.id AND json_extract(e.envelope, '$.event.type') = 'run.state_changed'
         WHERE r.created_at >= $created AND json_extract(r.data, '$.updated_at') >= $since AND json_extract(r.data, '$.kind') = 'ticket'
         AND json_extract(e.envelope, '$.event.cause') = 'base_not_fetched' AND json_extract(e.envelope, '$.ts') >= $since AND json_extract(e.envelope, '$.machine_id') IS NOT NULL
         GROUP BY machine_id ORDER BY machine_id`,
      )
      .all({ since, created }) as FetchFailures["machines"];
    return rows.map((row) => ({ ...row }));
  }

  showAdviceAgain({ rule, subject }: AdviceKey): void {
    this.#db.prepare("DELETE FROM advice_log WHERE rule = ? AND subject = ? AND entry = 'dismissed'").run(rule, subject);
  }

  // Projects missing from the list are marked deleted. A deleted id is refused: the save checks it first. A change that
  // can make delivery less strict is refused here, in the transaction that would store it, whoever calls.
  #putProjects(projects: readonly Project[]): void {
    const loosening = this.#looseningRemovals(projects);
    if (loosening.length > 0) throw new LooseningRemovalError(loosening);
    const now = new Date().toISOString();
    const rows = new Map((this.#db.prepare("SELECT id, deleted_at FROM projects").all() as { id: string; deleted_at: string | null }[]).map((row) => [row.id, row.deleted_at]));
    const kept = new Set(projects.map((p) => p.id));
    for (const p of projects) if (rows.has(p.id) && rows.get(p.id) !== null) throw new Error(`the id ${p.id} was used by a deleted project`);
    const remove = this.#db.prepare("UPDATE projects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL");
    for (const [id, deleted] of rows) if (deleted === null && !kept.has(id)) remove.run(now, id);
    const upsert = this.#db.prepare(
      `INSERT INTO projects (id, position, name, colour, repos, workspaces, created_at, slot_limit, default_preset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET position = excluded.position, name = excluded.name, colour = excluded.colour, repos = excluded.repos, workspaces = excluded.workspaces, slot_limit = excluded.slot_limit, default_preset = excluded.default_preset`,
    );
    projects.forEach((p, i) => upsert.run(p.id, i, p.name, p.colour, JSON.stringify(p.repos), JSON.stringify(p.workspaces), now, p.slot_limit ?? null, p.default_preset ?? null));
    for (const [id, deleted] of rows) if (deleted === null) this.#followMembers(now, ORCHESTRATOR_ACTOR, id, projects.find((p) => p.id === id) ?? null, "the project changed in a save of the settings");
  }

  // The members that a new list of projects takes out of a project while automatic delivery is on for them.
  #looseningRemovals(next: readonly Project[]): LooseningRemoval[] {
    const on = this.#db.prepare("SELECT scope, name FROM auto_delivery_scopes WHERE enabled = 1 AND scope IN ('repo', 'workspace') ORDER BY scope, name").all() as { scope: "repo" | "workspace"; name: string }[];
    const removals: LooseningRemoval[] = [];
    for (const row of this.#projectRows()) {
      if (row.deleted) continue;
      const after = next.find((p) => p.id === row.id);
      for (const { scope, name } of on) {
        const list = scope === "repo" ? "repos" : "workspaces";
        // A list that cannot be read may hold it.
        if (row[list]?.includes(name) === false || after?.[list].includes(name) === true) continue;
        removals.push({ project: { id: row.id, name: row.name }, deleted: after === undefined, member: { level: scope, name } });
      }
    }
    return removals;
  }

  // The entry of a project after its members changed: a member that left is no longer bound, so it is not automatic when
  // it comes back; the entry of a deleted project goes. changed_at stays, as the switch does.
  #followMembers(at: string, actor: AutoDeliveryActor, id: string, members: Pick<Project, "repos" | "workspaces"> | null, reason?: string): void {
    const row = this.#db.prepare("SELECT * FROM auto_delivery_scopes WHERE scope = 'project' AND name = ?").get(id) as unknown as AutoDeliveryRow | undefined;
    if (row === undefined) return;
    const binding = bindingOf(row) as ProjectBinding | undefined;
    if (members === null) {
      this.#db.prepare("DELETE FROM auto_delivery_scopes WHERE scope = 'project' AND name = ?").run(id);
      this.#appendSettingsLog(at, actor, "project", id, "enabled", row.enabled === 1, null, reason);
      if (binding !== undefined) this.#appendSettingsLog(at, actor, "project", id, "binding", binding, null, reason);
      return;
    }
    if (binding === undefined) return;
    const kept: ProjectBinding = { repos: binding.repos.filter((r) => members.repos.includes(r)), workspaces: binding.workspaces.filter((w) => members.workspaces.includes(w)) };
    if (JSON.stringify(kept) === JSON.stringify(binding)) return;
    this.#db.prepare("UPDATE auto_delivery_scopes SET binding = ? WHERE scope = 'project' AND name = ?").run(bindingColumn(kept, row.changed_at), id);
    this.#appendSettingsLog(at, actor, "project", id, "binding", binding, kept, reason);
  }

  // An older server changes the members without the entry. A member that is back already when this runs is not seen.
  // The entry of a project it deleted stays: it does not count, see #autoDelivery.
  #followMembersOfOlderServer(): void {
    this.#tx(() => {
      const at = new Date().toISOString();
      for (const { id, deleted, repos, workspaces } of this.#projectRows()) {
        if (deleted || repos === null || workspaces === null) continue;
        this.#followMembers(at, ORCHESTRATOR_ACTOR, id, { repos, workspaces }, "the members had changed when the server started");
      }
    });
  }

  // Takes one member out of a project with a person's confirmation: the list, the binding of the project, the version of
  // the settings and the log lines, in one transaction. `check` sees the settings of now and throws to refuse.
  removeProjectMember(person: PersonActor, actor: AutoDeliveryActor, id: string, member: { repo: string } | { workspace: string }, check: (settings: Settings) => void): void {
    assertPerson(person, actor);
    this.#tx(() => {
      person.check();
      const settings = this.getSettings();
      check(settings);
      const project = settings.projects?.find((p) => p.id === id);
      if (project === undefined) throw new Error(`no project has the id ${id}`);
      const members = "repo" in member ? { repos: project.repos.filter((r) => r !== member.repo), workspaces: project.workspaces } : { repos: project.repos, workspaces: project.workspaces.filter((w) => w !== member.workspace) };
      const at = new Date().toISOString();
      this.#db.prepare("UPDATE projects SET repos = ?, workspaces = ? WHERE id = ?").run(JSON.stringify(members.repos), JSON.stringify(members.workspaces), id);
      this.#appendSettingsLog(at, actor, "project", id, "members", member, null);
      this.logAccess(actor, "project.remove-member", `project ${id}`, ["repo" in member ? `repo ${member.repo}` : `workspace ${member.workspace}`]);
      this.#followMembers(at, actor, id, members);
      this.#raiseSettingsVersion(settings);
    });
  }

  // Deletes a project with a person's confirmation, with its entry, in one transaction.
  deleteProject(person: PersonActor, actor: AutoDeliveryActor, id: string, check: (settings: Settings) => void): void {
    assertPerson(person, actor);
    this.#tx(() => {
      person.check();
      const settings = this.getSettings();
      check(settings);
      const project = settings.projects?.find((p) => p.id === id);
      if (project === undefined) throw new Error(`no project has the id ${id}`);
      const at = new Date().toISOString();
      this.#db.prepare("UPDATE projects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").run(at, id);
      this.#appendSettingsLog(at, actor, "project", id, "deleted", { name: project.name, repos: project.repos, workspaces: project.workspaces }, null);
      this.logAccess(actor, "project.delete", `project ${id}`);
      this.#followMembers(at, actor, id, null);
      this.#raiseSettingsVersion(settings);
    });
  }

  // So a form that was open during the change is stale. Only the version of the document changes.
  #raiseSettingsVersion(settings: Settings): void {
    const row = this.#stmt.getSettings.get() as { data: string } | undefined;
    const document = row === undefined ? {} : (JSON.parse(row.data) as Record<string, unknown>);
    this.#stmt.putSettings.run(JSON.stringify({ ...document, version: (settings.version ?? 0) + 1 }));
  }

  getUiTokenHash(): string | undefined {
    return (this.#stmt.getUiToken.get() as { hash: string } | undefined)?.hash;
  }

  // Hash of the token the server last ran with (stored or from the environment).
  getTokenInUse(): string | undefined {
    return (this.#db.prepare("SELECT value FROM auth_state WHERE key = 'token_in_use'").get() as { value: string } | undefined)?.value;
  }

  #setAuthState(key: string, value: string): void {
    this.#db.prepare("INSERT INTO auth_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // A server that starts with another token than the last time ends every shared login.
  setTokenInUse(hash: string): void {
    this.#tx(() => {
      this.#setAuthState("token_in_use", hash);
      this.#stmt.deleteSharedLogins.run();
    });
  }

  // A new UI token ends every shared login.
  replaceUiTokenHash(hash: string, who: AccessWho): void {
    this.#tx(() => {
      this.logAccess(who.actor, "ui-token", "shared login");
      const old = this.getUiTokenHash();
      this.#stmt.putUiToken.run(hash, new Date().toISOString());
      // Keeps the next start from ending the logins made with the new token.
      const inUse = this.getTokenInUse();
      if (inUse === undefined ? old !== undefined : inUse === old) this.#setAuthState("token_in_use", hash);
      this.#stmt.deleteSharedLogins.run();
    });
  }

  sharedLoginOn(): boolean {
    return (this.#db.prepare("SELECT value FROM auth_state WHERE key = 'shared_login'").get() as { value: string } | undefined)?.value !== "off";
  }

  setSharedLogin(on: boolean): void {
    this.#tx(() => {
      this.#setAuthState("shared_login", on ? "on" : "off");
      this.logAccess(BY_COMMAND.actor, on ? "shared-login.on" : "shared-login.off", "shared login");
      this.#stmt.deleteSharedLogins.run();
    });
  }

  // The logins of this moment were made with the token in use. Only once: a login without a token that comes later is
  // from an older server, which does not know users or a shared login that is off.
  #addTokenOfLogins(): void {
    this.#tx(() => {
      const columns = this.#db.prepare("PRAGMA table_info(logins)").all() as { name: string }[];
      if (columns.some((column) => column.name === "token_hash")) return;
      this.#db.exec("ALTER TABLE logins ADD COLUMN user_id TEXT");
      this.#db.exec("ALTER TABLE logins ADD COLUMN token_hash TEXT");
      this.#db.exec("UPDATE logins SET token_hash = (SELECT value FROM auth_state WHERE key = 'token_in_use')");
    });
  }

  listUsers(): User[] {
    return this.#db.prepare("SELECT id, name, token_at, created_at, disabled_at FROM users ORDER BY created_at, id").all() as User[];
  }

  #user(id: string): User {
    const user = this.listUsers().find((u) => u.id === id);
    if (user === undefined) throw new UserRefusedError("no user has this id");
    return user;
  }

  // The user who may log in with this token.
  userOfToken(hash: string): string | undefined {
    return (this.#db.prepare("SELECT id FROM users WHERE token_hash = ? AND disabled_at IS NULL").get(hash) as { id: string } | undefined)?.id;
  }

  insertUser(id: string, name: string, tokenHash: string): User {
    return this.#tx(() => {
      const users = this.listUsers();
      if (users.some((u) => u.id === id)) throw new UserRefusedError("this id is taken; an id is never used again, also not the one of a disabled user");
      if (users.some((u) => nameKey(u.name) === nameKey(name))) throw new UserRefusedError("another user has this name");
      const at = new Date().toISOString();
      this.#db.prepare("INSERT INTO users (id, name, token_hash, token_at, created_at) VALUES (?, ?, ?, ?, ?)").run(id, name, tokenHash, at, at);
      this.logAccess(BY_COMMAND.actor, "user.add", `user ${id}`);
      return this.#user(id);
    });
  }

  replaceUserToken(id: string, tokenHash: string): User {
    return this.#tx(() => {
      if (this.#user(id).disabled_at !== null) throw new UserRefusedError("this user is disabled and gets no new token; add the person with a new id");
      this.#db.prepare("UPDATE users SET token_hash = ?, token_at = ? WHERE id = ?").run(tokenHash, new Date().toISOString(), id);
      this.logAccess(BY_COMMAND.actor, "user.token", `user ${id}`);
      this.#db.prepare("DELETE FROM logins WHERE user_id = ?").run(id);
      endMcpTokens(this.#db, id);
      return this.#user(id);
    });
  }

  disableUser(id: string): User {
    return this.#tx(() => {
      this.#user(id);
      const { changes } = this.#db.prepare("UPDATE users SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL").run(new Date().toISOString(), id);
      if (changes > 0) this.logAccess(BY_COMMAND.actor, "user.disable", `user ${id}`);
      this.#db.prepare("DELETE FROM logins WHERE user_id = ?").run(id);
      endMcpTokens(this.#db, id);
      return this.#user(id);
    });
  }

  uiTokenAt(): string | undefined {
    return (this.#db.prepare("SELECT created_at FROM ui_token WHERE id = 1").get() as { created_at: string } | undefined)?.created_at;
  }

  // After a restore: ends every login and stops all automatic delivery, as "Stop all" does.
  afterRestore(): void {
    this.#tx(() => {
      this.#db.prepare("DELETE FROM logins").run();
      // The copy can hold a token that was ended after it was made.
      endMcpTokens(this.#db);
      this.schedules.switchAllOff();
      if (this.#db.prepare("SELECT 1 FROM auto_delivery_stop WHERE id = 1").get() === undefined) {
        const at = new Date().toISOString();
        this.#db.prepare("INSERT INTO auto_delivery_stop (id, at, actor) VALUES (1, ?, ?)").run(at, JSON.stringify(ORCHESTRATOR_ACTOR));
        this.#appendSettingsLog(at, ORCHESTRATOR_ACTOR, "stop", null, "stopped", false, true, "the command after-restore");
      }
      this.logAccess(BY_COMMAND.actor, "after-restore", "database");
    });
  }

  liveMcpToken(id: string): McpTokenRow | undefined {
    return liveMcpToken(this.#db, id);
  }

  liveMcpTokensOf(userId: string): McpTokenRow[] {
    return liveMcpTokensOf(this.#db, userId);
  }

  // check: the login of the person, inside the transaction.
  addMcpToken(token: NewMcpToken, limit: number, who: AccessWho): McpTokenRow | "too_many" {
    return this.#tx(() => {
      who.check();
      if (liveMcpTokensOf(this.#db, token.userId).length >= limit) return "too_many";
      insertMcpToken(this.#db, { ...token, createdAt: new Date().toISOString() });
      this.logAccess(who.actor, "mcp-token.add", `token ${token.id}`, [token.name, ...(token.start === undefined ? ["read only"] : [`may start ${token.start.runs_per_hour} runs per hour`])]);
      return liveMcpToken(this.#db, token.id) as McpTokenRow;
    });
  }

  // false: the user has no live token with this id.
  endMcpToken(id: string, userId: string, who: AccessWho): boolean {
    return this.#tx(() => {
      who.check();
      if (!liveMcpTokensOf(this.#db, userId).some((token) => token.id === id)) return false;
      endMcpTokens(this.#db, userId, id);
      this.logAccess(who.actor, "mcp-token.end", `token ${id}`);
      return true;
    });
  }

  mcpStartsInLastHour(id: string, nowMs = Date.now()): number {
    return mcpStartsInLastHour(this.#db, id, nowMs);
  }

  // Only inside a transaction; false: the token has no start left in this hour.
  takeMcpStart(id: string, perHour: number, nowMs = Date.now()): boolean {
    return takeMcpStart(this.#db, id, perHour, nowMs);
  }

  insertLogin(login: { hash: string; expiresMs: number; user: string | null; tokenHash: string }): void {
    this.#stmt.insertLogin.run(login.hash, login.expiresMs, login.user, login.tokenHash);
  }

  // null: the login does not count. A login ends when the token it was made with ends, also when its row is still
  // there. envHash: the shared token from the environment, which the database does not hold.
  // Only reads: a request must not wait for the write lock to learn that its login ended.
  loginOf(hash: string, nowMs: number, envHash: string | null): Login | null {
    const row = this.#stmt.getLogin.get(hash) as LoginRow | undefined;
    if (row === undefined || row.expires_ms <= nowMs || row.token_hash === null) return null;
    if (row.user_id === null) return row.shared_login !== "off" && row.token_hash === (envHash ?? row.ui_token) ? { user: null } : null;
    return row.name !== null && row.disabled_at === null && row.token_hash === row.user_token ? { user: { id: row.user_id, name: row.name } } : null;
  }

  deleteLogin(hash: string): void {
    this.#stmt.deleteLogin.run(hash);
  }

  deleteExpiredLogins(nowMs: number): void {
    this.#stmt.deleteExpiredLogins.run(nowMs);
  }

  // Once per database: adds a row for each machine named by a stored run that has none. The flag stops a later
  // start from adding back a machine that was deleted. Returns the ids added.
  adoptRunMachines(): string[] {
    const flag = "machines_adopted";
    if (this.#db.prepare("SELECT 1 FROM auth_state WHERE key = ?").get(flag) !== undefined) return [];
    const rows = this.#db
      .prepare("SELECT DISTINCT json_extract(data, '$.machine_id') AS id FROM runs WHERE json_extract(data, '$.machine_id') IS NOT NULL")
      .all() as { id: string }[];
    const added: string[] = [];
    this.#db.exec("BEGIN");
    try {
      for (const { id } of rows) {
        if (this.getMachine(id) !== undefined) continue;
        this.insertMachine({ id, labels: [], enabled: true, draining: false, token_hash: null, slot_limit: null, created_at: new Date().toISOString() });
        added.push(id);
      }
      this.#db.prepare("INSERT INTO auth_state (key, value) VALUES (?, '1')").run(flag);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return added;
  }

  runCounts(): RunCount[] {
    return this.#stmt.runCounts.all() as RunCount[];
  }

  // Events are never deleted, so the highest cursor is the number of stored events.
  lastCursor(): number {
    return (this.#stmt.lastCursor.get() as { cursor: number }).cursor;
  }

  // The runner seq is stored or recorded as rejected.
  hasRunnerSeq(runId: string, seq: number): boolean {
    return seq <= this.#settled(runId) || this.#stmt.hasSeq.get(runId, "runner", seq) !== undefined || this.#stmt.hasRejected.get(runId, seq) !== undefined;
  }

  hasRejectedSeq(runId: string, seq: number): boolean {
    if (this.#stmt.hasRejected.get(runId, seq) !== undefined) return true;
    return seq <= this.#settled(runId) && this.#stmt.hasSeq.get(runId, "runner", seq) === undefined;
  }

  #settled(runId: string): number {
    const known = this.#contiguous.get(runId);
    if (known !== undefined) return known;
    const mark = this.#stmt.getMark.get(runId) as { seq: number } | undefined;
    const seq = mark?.seq ?? -1;
    this.#contiguous.set(runId, seq);
    return seq;
  }

  #canReject(runId: string, seq: number): boolean {
    if (seq <= this.#settled(runId)) return false;
    const full = (): boolean => (this.#stmt.countRejected.get(runId, MAX_REJECTED) as { n: number }).n >= MAX_REJECTED;
    if (!full()) return true;
    return seq > this.contiguousRunnerSeq(runId) && !full();
  }

  lastRunnerEvent(runId: string): EventEnvelope | undefined {
    const row = this.#stmt.lastRunnerEvent.get(runId) as { envelope: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.envelope) as EventEnvelope);
  }

  lastEvent(runId: string): EventEnvelope | undefined {
    const row = this.#stmt.lastEvent.get(runId) as { envelope: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.envelope) as EventEnvelope);
  }

  nextSeq(runId: string, origin: EventEnvelope["origin"]): number {
    const row = this.#stmt.maxSeq.get(runId, origin) as { seq: number | null };
    return row.seq === null ? 0 : row.seq + 1;
  }

  // Highest runner seq of the run such that every seq from 0 up to it is stored or rejected; -1 when seq 0 is missing.
  contiguousRunnerSeq(runId: string): number {
    let seq = this.#settled(runId);
    let foldable = this.#foldable.get(runId) ?? 0;
    for (;;) {
      if (this.#stmt.hasSeq.get(runId, "runner", seq + 1) === undefined) {
        if (this.#stmt.hasRejected.get(runId, seq + 1) === undefined) break;
        foldable += 1;
      }
      seq += 1;
    }
    this.#contiguous.set(runId, seq);
    if (foldable >= REJECTED_FOLD) {
      this.#tx(() => {
        this.#stmt.putMark.run(runId, seq);
        this.#stmt.deleteRejected.run(runId, seq);
      });
      foldable = 0;
    }
    if (foldable > 0) this.#foldable.set(runId, foldable);
    else this.#foldable.delete(runId);
    return seq;
  }

  // Whether a runner seq up to `last` is neither stored nor rejected. One count, where contiguousRunnerSeq reads row by row.
  missesRunnerSeqs(runId: string, last: number): boolean {
    const first = this.#settled(runId) + 1;
    return first <= last && this.#countBetween(runId, first, last) < last - first + 1;
  }

  #countBetween(runId: string, first: number, last: number): number {
    return (this.#stmt.countBetween.get(runId, first, last, runId, first, last) as { n: number }).n;
  }

  // The runner can never send a seq up to `last` again, so the missing ones count as settled from now on. null: none is missing.
  loseRunnerSeqs(runId: string, last: number): LostEvents | null {
    const first = this.contiguousRunnerSeq(runId) + 1;
    if (first > last) return null;
    const n = this.#countBetween(runId, first, last);
    this.#stmt.putMark.run(runId, last);
    this.#stmt.deleteRejected.run(runId, last);
    // Read again from the mark: the caller's transaction can still be rolled back.
    this.#contiguous.delete(runId);
    this.#foldable.delete(runId);
    return { count: last - first + 1 - n, first_seq: first, last_seq: last };
  }

  // fn must not send anything: its writes are rolled back when it throws.
  transaction<T>(fn: () => T): T {
    return this.#tx(fn);
  }

  #tx<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLite itself ends the transaction after some errors, such as a full disk.
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #appendMemoryLog(actor: PersonActor, scope: MemoryScope, nodeId: string | null, action: MemoryAction, detail: MemoryLogEntry["detail"]): void {
    assertPerson(actor);
    this.#db
      .prepare("INSERT INTO memory_log (node_id, repo, workspace, action, at, actor, detail, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(nodeId, scope.repo ?? null, scope.workspace ?? null, action, new Date().toISOString(), actor.kind, JSON.stringify(detail), actor.user?.id ?? null);
  }

  #indexMemoryNode(seq: number, node: MemoryNode): void {
    this.#db
      .prepare("INSERT INTO memory_fts (rowid, title, body, anchors, concept) VALUES (?, ?, ?, ?, ?)")
      .run(seq, node.title, node.body, node.anchors.map((a) => [a.path, a.symbol ?? ""].join(" ")).join(" "), node.concept ?? "");
  }

  // The first MEMORY_LIMITS.scopes names of each kind, sorted by name (code point order), so the answer stays small.
  memoryScopes(): MemoryScopes {
    const names = (column: "repo" | "workspace") =>
      (
        this.#db
          .prepare(
            `SELECT ${column} AS name FROM memory_nodes WHERE ${column} IS NOT NULL
             UNION SELECT ${column} FROM memory_log WHERE ${column} IS NOT NULL
             UNION SELECT name FROM memory_switches WHERE scope = ?
             ORDER BY 1 LIMIT ?`,
          )
          .all(column, MEMORY_LIMITS.scopes) as { name: string }[]
      ).map((r) => r.name);
    return { repos: names("repo"), workspaces: names("workspace") };
  }

  countActiveMemoryNodes(scope: MemoryScope): number {
    const [column, value] = scopeColumn(scope);
    return (this.#db.prepare(`SELECT COUNT(*) AS n FROM memory_nodes WHERE ${column} = ? AND status = 'active'`).get(value) as { n: number }).n;
  }

  // The active constraints of the scope that have a check, by id.
  checkedConstraints(scope: MemoryScope): MemoryNode[] {
    const [column, value] = scopeColumn(scope);
    const rows = this.#db.prepare(`SELECT * FROM memory_nodes WHERE ${column} = ? AND status = 'active' AND kind = 'constraint' AND constraint_check IS NOT NULL ORDER BY id`).all(value) as MemoryRow[];
    return rows.map(toMemoryNode);
  }

  // The node only when it belongs to the scope.
  getMemoryNode(scope: MemoryScope, id: string): MemoryNode | undefined {
    const [column, value] = scopeColumn(scope);
    const row = this.#db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memory_nodes n WHERE n.id = ? AND n.${column} = ?`).get(id, value) as MemoryRow | undefined;
    return row === undefined ? undefined : toMemoryNode(row);
  }

  // `fts` is an FTS5 expression built from quoted words (see memory.ts), never the raw search text.
  // ranks: with `fts`, the bm25 value of each node (lower matches better). The index is one table for every scope, so
  // values of two scopes can be compared.
  listMemoryNodes(scope: MemoryScope, filter: MemoryFilter): { nodes: MemoryNode[]; total: number; ranks?: number[] } {
    const [column, value] = scopeColumn(scope);
    const where = [`n.${column} = $scope`];
    const args: Record<string, string | number> = { scope: value };
    if (filter.status !== "all") {
      where.push("n.status = $status");
      args.status = filter.status;
    }
    if (filter.kinds.length > 0) {
      where.push("n.kind IN (SELECT value FROM json_each($kinds))");
      args.kinds = JSON.stringify(filter.kinds);
    }
    if (filter.path !== undefined) {
      // Same path, a file under an anchored folder, or an anchor under the folder asked for.
      where.push(
        "EXISTS (SELECT 1 FROM (SELECT rtrim(json_extract(value, '$.path'), '/') AS ap FROM json_each(n.anchors)) WHERE ap = $path OR substr($path, 1, length(ap) + 1) = ap || '/' OR substr(ap, 1, length($path) + 1) = $path || '/')",
      );
      args.path = filter.path;
    }
    if (filter.reviewOn !== undefined) {
      where.push(`n.status = 'active' AND (n.review_after < $review_on OR EXISTS (SELECT 1 ${OPEN_TOUCH} AND t.gone IS NOT NULL))`);
      args.review_on = filter.reviewOn;
    }
    let from = "memory_nodes n";
    let order = "n.updated_at DESC, n.id";
    let rank = "";
    if (filter.fts !== undefined) {
      from = "memory_fts JOIN memory_nodes n ON n.seq = memory_fts.rowid";
      where.push("memory_fts MATCH $fts");
      rank = ", bm25(memory_fts, 10.0, 1.0, 5.0, 5.0) AS brt_rank";
      order = "brt_rank, n.updated_at DESC, n.id";
      args.fts = filter.fts;
    }
    if (filter.mostTouched === true) order = `touched_since DESC, ${order}`;
    const sqlWhere = where.join(" AND ");
    const total = (this.#db.prepare(`SELECT COUNT(*) AS n FROM ${from} WHERE ${sqlWhere}`).get(args) as { n: number }).n;
    const rows = this.#db
      .prepare(`SELECT ${MEMORY_COLUMNS}${rank} FROM ${from} WHERE ${sqlWhere} ORDER BY ${order} LIMIT $limit OFFSET $offset`)
      .all({ ...args, limit: filter.limit, offset: filter.offset }) as (MemoryRow & { brt_rank?: number })[];
    const out: { nodes: MemoryNode[]; total: number; ranks?: number[] } = { nodes: rows.map(toMemoryNode), total };
    if (filter.fts !== undefined) out.ranks = rows.map((row) => row.brt_rank ?? 0);
    return out;
  }

  // `limit`: refuse when the scope already has this many active nodes. Counted inside the write, so two saves
  // cannot both pass it.
  // `retire`: the active node that this one supersedes; it is retired in the same write and gives its place.
  insertMemoryNode(actor: PersonActor, node: MemoryNode, limit: number, way: MemoryWay = "by_hand", retire?: { id: string; reason: string; updatedAt: string }): void {
    assertPerson(actor);
    const scope = nodeScope(node);
    this.#tx(() => {
      actor.check();
      if (retire !== undefined) {
        const [column, value] = scopeColumn(scope);
        this.#db.prepare(`UPDATE memory_nodes SET status = 'retired', retired_reason = ?, updated_at = ? WHERE id = ? AND ${column} = ?`).run(retire.reason, retire.updatedAt, retire.id, value);
      }
      if (this.countActiveMemoryNodes(scope) >= limit) throw new MemoryLimitError(limit);
      const seq = Number(
        this.#db
          .prepare(
            `INSERT INTO memory_nodes (id, repo, workspace, kind, status, title, body, anchors, concept, source, text_origin, supersedes, retired_reason, level, parent_id, created_at, updated_at, review_after, constraint_check)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(...memoryRowValues(node)).lastInsertRowid,
      );
      this.#indexMemoryNode(seq, node);
      if (typeof way === "object") {
        if (!this.#suggestionDone(way.key)) throw new SuggestionDoneError();
        this.#appendMemoryLog(actor, scope, node.id, "accepted", { kind: node.kind, way: "suggestion", ...way });
      } else this.#appendMemoryLog(actor, scope, node.id, "created", { kind: node.kind, way, ...(node.supersedes === undefined ? {} : { supersedes: node.supersedes }) });
      if (retire !== undefined) this.#appendMemoryLog(actor, scope, retire.id, "retired", { superseded_by: node.id });
    });
  }

  // Every write that replaces or removes node text goes through here. The index is merged so no segment keeps the
  // old words, and the write-ahead log is moved into the file, whose freed space secure_delete has zeroed.
  #dropOldText<T>(write: () => T): T {
    const result = this.#tx(() => {
      const value = write();
      this.#db.prepare("INSERT INTO memory_fts (memory_fts) VALUES ('optimize')").run();
      return value;
    });
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return result;
  }

  // `limit`: refuse when the scope would then have more active nodes. `ifUpdatedAt`: refuse when the node changed
  // since. Both are checked inside the write.
  replaceMemoryNode(
    actor: PersonActor,
    node: MemoryNode,
    action: "edited" | "retired" | "restored",
    detail: MemoryLogEntry["detail"],
    options: { limit?: number; ifUpdatedAt?: string } = {},
  ): void {
    assertPerson(actor);
    const scope = nodeScope(node);
    this.#dropOldText(() => {
      actor.check();
      if (options.limit !== undefined && this.countActiveMemoryNodes(scope) >= options.limit) throw new MemoryLimitError(options.limit);
      const row = this.#db.prepare("SELECT seq, updated_at FROM memory_nodes WHERE id = ?").get(node.id) as { seq: number; updated_at: string } | undefined;
      if (row === undefined) throw new Error(`no memory node ${node.id}`);
      if (options.ifUpdatedAt !== undefined && options.ifUpdatedAt !== row.updated_at) throw new MemoryChangedError();
      const [, repo, workspace, ...rest] = memoryRowValues(node);
      this.#db
        .prepare(
          `UPDATE memory_nodes SET repo = ?, workspace = ?, kind = ?, status = ?, title = ?, body = ?, anchors = ?, concept = ?, source = ?, text_origin = ?,
          supersedes = ?, retired_reason = ?, level = ?, parent_id = ?, created_at = ?, updated_at = ?, review_after = ?, constraint_check = ? WHERE seq = ?`,
        )
        .run(repo ?? null, workspace ?? null, ...rest, row.seq);
      this.#db.prepare("DELETE FROM memory_fts WHERE rowid = ?").run(row.seq);
      this.#indexMemoryNode(row.seq, node);
      this.#appendMemoryLog(actor, scope, node.id, action, detail);
    });
  }

  // The log keeps only id, scope and time. `suggestion`: the key under which the text of the node could be suggested again.
  deleteMemoryNode(actor: PersonActor, scope: MemoryScope, id: string, ifUpdatedAt?: string, suggestion?: string): boolean {
    assertPerson(actor);
    const [column, value] = scopeColumn(scope);
    const row = this.#db.prepare(`SELECT seq, updated_at FROM memory_nodes WHERE id = ? AND ${column} = ?`).get(id, value) as { seq: number; updated_at: string } | undefined;
    if (row === undefined) return false;
    if (ifUpdatedAt !== undefined && ifUpdatedAt !== row.updated_at) throw new MemoryChangedError();
    this.#dropOldText(() => {
      actor.check();
      this.#db.prepare("DELETE FROM memory_fts WHERE rowid = ?").run(row.seq);
      this.#db.prepare("DELETE FROM memory_nodes WHERE seq = ?").run(row.seq);
      this.#db.prepare("DELETE FROM memory_touches WHERE node_id = ?").run(id);
      if (suggestion !== undefined) this.#suggestionDone(suggestion);
      this.#appendMemoryLog(actor, scope, id, "deleted", {});
    });
    return true;
  }

  // false: it was done before.
  #suggestionDone(key: string): boolean {
    return Number(this.#db.prepare("INSERT OR IGNORE INTO memory_suggestions_done (key, at) VALUES (?, ?)").run(key, new Date().toISOString()).changes) > 0;
  }

  dismissMemorySuggestion(actor: PersonActor, key: string): void {
    assertPerson(actor);
    this.#tx(() => {
      actor.check();
      this.#suggestionDone(key);
    });
  }

  memorySuggestionsDone(runId: string): string[] {
    // ":" + 1 is ";": the keys that start with the run id, found in the primary key.
    return (this.#db.prepare("SELECT key FROM memory_suggestions_done WHERE key >= ? AND key < ?").all(`${runId}:`, `${runId};`) as { key: string }[]).map((r) => r.key);
  }

  // The evaluations that a node was made from, or that a person said a node already covers, in any scope, by run.
  rememberedEvaluations(): Map<string, Set<number>> {
    const rows = this.#db
      .prepare(
        `SELECT json_extract(source, '$.run_id') AS run_id, json_extract(source, '$.evaluation') AS evaluation FROM memory_nodes WHERE json_extract(source, '$.evaluation') IS NOT NULL
         UNION SELECT json_extract(detail, '$.run_id'), json_extract(detail, '$.evaluation') FROM memory_log WHERE action = 'repeat'`,
      )
      .all() as { run_id: string; evaluation: number }[];
    const out = new Map<string, Set<number>>();
    for (const { run_id, evaluation } of rows) out.set(run_id, (out.get(run_id) ?? new Set()).add(evaluation));
    return out;
  }

  // The ticket runs with one of these states that ended since, newest first: those on the repo and those of a workspace
  // that cloned it, or those of the workspace.
  endedTicketRuns(scope: MemoryScope, states: readonly RunState[], since: string, limit: number): Run[] {
    const where =
      scope.repo !== undefined
        ? "CASE WHEN json_extract(data, '$.workspace') IS NULL THEN json_extract(data, '$.repo') = $name ELSE EXISTS (SELECT 1 FROM json_each(data, '$.workspace_repos') WHERE value = $name) END"
        : "json_extract(data, '$.workspace') = $name";
    const rows = this.#db
      .prepare(
        `SELECT data FROM runs WHERE json_extract(data, '$.updated_at') >= $since AND json_extract(data, '$.kind') = 'ticket' AND json_extract(data, '$.mode') IS NOT 'verify'
         AND json_extract(data, '$.state') IN (SELECT value FROM json_each($states)) AND ${where} ORDER BY json_extract(data, '$.updated_at') DESC, id LIMIT $limit`,
      )
      .all({ name: scope.repo ?? (scope.workspace as string), since, states: JSON.stringify(states), limit }) as { data: string }[];
    return rows.map((row) => JSON.parse(row.data) as Run);
  }

  // The events of a run that say what was asked, reviewed and decided, in order: a few of its orchestrator events, found in
  // the unique index, and for a workspace run its first workspace.prepared. No event with the output of a tool or a gate,
  // or with a diff, is read.
  historyEvents(run: Pick<Run, "id" | "workspace">): StoredEvent[] {
    this.#history ??= this.#db.prepare(
      `SELECT cursor, envelope FROM events WHERE run_id = ? AND origin = 'orchestrator'
       AND (${TYPE} IN ('stage.started', 'stage.ended', 'review.parsed', 'report.parsed', 'evaluation.recorded') OR json_type(envelope, '$.event.placed') IS NOT NULL) ORDER BY seq`,
    );
    this.#prepared ??= this.#db.prepare(`SELECT cursor, envelope FROM events WHERE run_id = ? AND origin = 'runner' AND ${TYPE} = 'workspace.prepared' ORDER BY seq LIMIT 1`);
    const rows = [...(this.#history.all(run.id) as EventRow[]), ...(run.workspace === undefined ? [] : (this.#prepared.all(run.id) as EventRow[]))];
    return rows.sort((a, b) => a.cursor - b.cursor).map((row) => ({ cursor: row.cursor, envelope: JSON.parse(row.envelope) as EventEnvelope }));
  }

  // The base commit and tree of the last capture of the repo before an event. repo: only for a workspace run.
  captureBefore(runId: string, before: number, repo?: string): { base_sha: string; tree?: string } | undefined {
    const row = this.#db
      .prepare(
        `SELECT json_extract(envelope, '$.event.base_sha') AS base_sha, json_extract(envelope, '$.event.tree') AS tree FROM events
         WHERE run_id = $run AND origin = 'runner' AND cursor < $before AND ${TYPE} = 'diff.captured' AND json_extract(envelope, '$.event.repo') IS $repo ORDER BY seq DESC LIMIT 1`,
      )
      .get({ run: runId, before, repo: repo ?? null }) as { base_sha: string; tree: string | null } | undefined;
    return row === undefined ? undefined : { base_sha: row.base_sha, ...(row.tree === null ? {} : { tree: row.tree }) };
  }

  // The ids of the nodes that name this one in `supersedes`, newest first.
  memorySupersededBy(scope: MemoryScope, id: string, limit: number): string[] {
    const [column, value] = scopeColumn(scope);
    return (this.#db.prepare(`SELECT id FROM memory_nodes WHERE ${column} = ? AND supersedes = ? ORDER BY seq DESC LIMIT ?`).all(value, id, limit) as { id: string }[]).map((r) => r.id);
  }

  activeMemoryAnchors(scope: MemoryScope): { id: string; anchors: MemoryNode["anchors"] }[] {
    const [column, value] = scopeColumn(scope);
    const rows = this.#db.prepare(`SELECT id, anchors FROM memory_nodes WHERE ${column} = ? AND status = 'active' AND anchors <> '[]'`).all(value) as { id: string; anchors: string }[];
    return rows.map((r) => ({ id: r.id, anchors: JSON.parse(r.anchors) as MemoryNode["anchors"] }));
  }

  // Marks computed by the orchestrator, not a change of a node, so no person is needed. All or nothing, also inside the
  // transaction of the caller. A run that already marked a node writes nothing, also after a person confirmed it.
  touchMemoryNodes(runId: string, touches: readonly MemoryTouch[]): void {
    if (touches.length === 0) return;
    const at = new Date().toISOString();
    this.#db.exec("SAVEPOINT memory_touches");
    try {
      for (const { scope, id, gone } of touches) {
        const [column, value] = scopeColumn(scope);
        this.#db
          .prepare(`INSERT OR IGNORE INTO memory_touches (node_id, run_id, at, gone) SELECT id, ?, ?, ? FROM memory_nodes WHERE id = ? AND ${column} = ? AND status = 'active'`)
          .run(runId, at, gone ?? null, id, value);
      }
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK TO memory_touches; RELEASE memory_touches");
      throw error;
    }
    this.#db.exec("RELEASE memory_touches");
  }

  // The rows stay, so a run never counts twice for a node.
  confirmMemoryNode(actor: PersonActor, scope: MemoryScope, id: string, at: string, dropReviewDate: boolean, detail: MemoryLogEntry["detail"]): void {
    assertPerson(actor);
    const [column, value] = scopeColumn(scope);
    this.#tx(() => {
      actor.check();
      this.#db
        .prepare(`UPDATE memory_nodes SET confirmed_at = ?, updated_at = ?, review_after = CASE WHEN ? = 1 THEN NULL ELSE review_after END WHERE id = ? AND ${column} = ?`)
        .run(at, at, Number(dropReviewDate), id, value);
      this.#db.prepare("UPDATE memory_touches SET confirmed = 1 WHERE node_id = ?").run(id);
      this.#appendMemoryLog(actor, scope, id, "confirmed", detail);
    });
  }

  // Whether a person edited, retired or restored the node at this time or later. The index memory_log_changes holds these
  // lines only, so the many `served` lines of a node are not read.
  memoryNodeChangedSince(id: string, at: string): boolean {
    return this.#db.prepare("SELECT 1 FROM memory_log WHERE node_id = ? AND at >= ? AND action IN ('edited', 'retired', 'restored') LIMIT 1").get(id, at) !== undefined;
  }

  // After the save of the settings, which checked the login in its transaction: a check here could only lose the line.
  logMemorySwitch(actor: PersonActor, scope: MemoryScope, on: boolean): void {
    this.#appendMemoryLog(actor, scope, null, on ? "switched_on" : "switched_off", {});
  }

  // The node made from one evaluation of a run, also a retired one.
  memoryNodeOfEvaluation(scope: MemoryScope, runId: string, evaluation: number): MemoryNode | undefined {
    const [column, value] = scopeColumn(scope);
    const row = this.#db
      .prepare(`SELECT ${MEMORY_COLUMNS} FROM memory_nodes n WHERE n.${column} = ? AND json_extract(source, '$.run_id') = ? AND json_extract(source, '$.evaluation') = ?`)
      .get(value, runId, evaluation) as MemoryRow | undefined;
    return row === undefined ? undefined : toMemoryNode(row);
  }

  // One repeat line per node and evaluation: a second call for the same evaluation writes nothing.
  logMemoryRepeat(actor: PersonActor, scope: MemoryScope, nodeId: string, runId: string, evaluation: number): void {
    assertPerson(actor);
    this.#tx(() => {
      actor.check();
      const seen = this.#db
        .prepare("SELECT 1 FROM memory_log WHERE node_id = ? AND action = 'repeat' AND json_extract(detail, '$.run_id') = ? AND json_extract(detail, '$.evaluation') = ?")
        .get(nodeId, runId, evaluation);
      if (seen === undefined) this.#appendMemoryLog(actor, scope, nodeId, "repeat", { run_id: runId, evaluation });
    });
  }

  // The served lines of one node, newest first, and how many there are.
  memoryServedLines(scope: MemoryScope, nodeId: string, limit: number): { lines: MemoryLogEntry[]; total: number } {
    const [column, value] = scopeColumn(scope);
    const where = `${column} = ? AND node_id = ? AND action = 'served'`;
    const rows = this.#db.prepare(`SELECT * FROM memory_log WHERE ${where} ORDER BY seq DESC LIMIT ?`).all(value, nodeId, limit) as MemoryLogRow[];
    const total = (this.#db.prepare(`SELECT COUNT(*) AS n FROM memory_log WHERE ${where}`).get(value, nodeId) as { n: number }).n;
    return { lines: rows.map(toMemoryLogEntry), total };
  }

  // The orchestrator showed the node to a run. One line per node, run, stage and round: a command sent again after a
  // restart writes nothing. Not a change of memory, so no person is needed; the line holds no node text.
  logMemoryServed(scope: MemoryScope, nodeId: string, runId: string, stage: string, round: number | undefined): void {
    this.#tx(() => {
      const seen = this.#db
        .prepare(
          "SELECT 1 FROM memory_log WHERE node_id = ? AND action = 'served' AND json_extract(detail, '$.run_id') = ? AND json_extract(detail, '$.stage') = ? AND json_extract(detail, '$.round') IS ?",
        )
        .get(nodeId, runId, stage, round ?? null);
      if (seen !== undefined) return;
      const detail: MemoryLogEntry["detail"] = { run_id: runId, stage };
      if (round !== undefined) detail.round = round;
      this.#db
        .prepare("INSERT INTO memory_log (node_id, repo, workspace, action, at, actor, detail) VALUES (?, ?, ?, 'served', ?, 'orchestrator', ?)")
        .run(nodeId, scope.repo ?? null, scope.workspace ?? null, new Date().toISOString(), JSON.stringify(detail));
    });
  }

  // The scope of a node that a prompt of the run had, from the served lines; undefined: the run did not get it.
  memoryServedScope(nodeId: string, runId: string): MemoryScope | undefined {
    const row = this.#db
      .prepare("SELECT repo, workspace FROM memory_log WHERE node_id = ? AND action = 'served' AND json_extract(detail, '$.run_id') = ? LIMIT 1")
      .get(nodeId, runId) as { repo: string | null; workspace: string | null } | undefined;
    if (row === undefined) return undefined;
    return row.repo !== null ? { repo: row.repo } : { workspace: row.workspace ?? "" };
  }

  // The mark of a node for one run: its last mark line.
  memoryMark(nodeId: string, runId: string): MemoryMark | null {
    const row = this.#db
      .prepare("SELECT action FROM memory_log WHERE node_id = ? AND action IN ('marked_useful', 'marked_wrong', 'mark_removed') AND json_extract(detail, '$.run_id') = ? ORDER BY seq DESC LIMIT 1")
      .get(nodeId, runId) as { action: string } | undefined;
    return row?.action === "marked_useful" ? "useful" : row?.action === "marked_wrong" ? "wrong" : null;
  }

  // One line per change: setting the mark the node already has writes nothing.
  logMemoryMark(actor: PersonActor, scope: MemoryScope, nodeId: string, runId: string, mark: MemoryMark | null): void {
    assertPerson(actor);
    this.#tx(() => {
      actor.check();
      if (this.memoryMark(nodeId, runId) === mark) return;
      this.#appendMemoryLog(actor, scope, nodeId, mark === null ? "mark_removed" : mark === "useful" ? "marked_useful" : "marked_wrong", { run_id: runId });
    });
  }

  // The reads below are for the numbers of memory-stats.ts. None returns a word of a note, a ticket or a report.
  // Every line of the scope but the served ones and the marks, oldest first.
  memoryStatsLines(scope: MemoryScope): MemoryStatsLine[] {
    const [column, value] = scopeColumn(scope);
    return this.#db
      .prepare(
        `SELECT node_id, action, at, json_extract(detail, '$.run_id') AS run_id, json_extract(detail, '$.kind') AS kind, json_extract(detail, '$.way') AS way
         FROM memory_log WHERE ${column} = ? AND action NOT IN ('served', 'marked_useful', 'marked_wrong', 'mark_removed') ORDER BY seq`,
      )
      .all(value) as MemoryStatsLine[];
  }

  // The marks of every scope, oldest first: a run of a workspace also has marks on notes of its repos.
  memoryStatsMarks(): MemoryStatsLine[] {
    return this.#db
      .prepare(
        `SELECT node_id, action, at, json_extract(detail, '$.run_id') AS run_id, NULL AS kind, NULL AS way
         FROM memory_log WHERE action IN ('marked_useful', 'marked_wrong', 'mark_removed') ORDER BY seq`,
      )
      .all() as MemoryStatsLine[];
  }

  // Every run that got a note of the scope.
  memoryServedRuns(scope: MemoryScope): string[] {
    const [column, value] = scopeColumn(scope);
    const rows = this.#db.prepare(`SELECT DISTINCT json_extract(detail, '$.run_id') AS run_id FROM memory_log WHERE ${column} = ? AND action = 'served'`).all(value) as { run_id: string }[];
    return rows.map((row) => row.run_id);
  }

  // The ticket runs of the scope that do work: a run of a workspace belongs to the workspace, not to one of its repos,
  // and a verify-only run changes nothing.
  memoryStatsRuns(scope: MemoryScope): { id: string; state: RunState; updated_at: string }[] {
    const where = scope.repo !== undefined ? "json_extract(data, '$.repo') = ? AND json_extract(data, '$.workspace') IS NULL" : "json_extract(data, '$.workspace') = ?";
    return this.#db
      .prepare(
        `SELECT id, json_extract(data, '$.state') AS state, json_extract(data, '$.updated_at') AS updated_at
         FROM runs WHERE json_extract(data, '$.kind') = 'ticket' AND json_extract(data, '$.mode') IS NOT 'verify' AND ${where}`,
      )
      .all(scope.repo ?? scope.workspace) as { id: string; state: RunState; updated_at: string }[];
  }

  // The orchestrator events of a run that the numbers count, in order. The unique index on (run_id, origin, seq) skips
  // the events of the runner, which are nearly all of them. `text`: only a report or review that names a node id.
  memoryStatsEvents(runId: string): MemoryStatsEvent[] {
    this.#memoryStatsEvents ??= this.#db.prepare(
      `SELECT type, ts, stage, detail, chars, items, CASE WHEN type IN ('report.parsed', 'review.parsed') AND instr(envelope, 'mem_') > 0 THEN envelope END AS text FROM (
         SELECT seq, envelope, ${TYPE} AS type, ${TS} AS ts, json_extract(envelope, '$.event.stage') AS stage,
           json_extract(envelope, CASE ${TYPE} WHEN 'memory.served' THEN '$.event.via' ELSE '$.event.decision' END) AS detail, json_extract(envelope, '$.event.chars') AS chars,
           CASE ${TYPE} WHEN 'review.parsed' THEN CASE WHEN json_type(envelope, '$.event.review') IS NOT NULL THEN json_array_length(envelope, '$.event.blockers') END
             WHEN 'memory.served' THEN json_extract(envelope, '$.event.node_ids') END AS items
         FROM events WHERE run_id = ? AND origin = 'orchestrator'
       ) WHERE type IN ('stage.started', 'stage.ended', 'gates.verdict', 'evaluation.recorded', 'review.parsed', 'report.parsed', 'memory.served') ORDER BY seq`,
    );
    return this.#memoryStatsEvents.all(runId) as MemoryStatsEvent[];
  }

  // Newest first. `nodeId` keeps the lines of one node; `before` is the seq to page back from.
  // `served: false` leaves out the served lines, which can be many.
  memoryLog(scope: MemoryScope, options: { nodeId?: string; before?: number; limit: number; served?: boolean }): MemoryLogEntry[] {
    const [column, value] = scopeColumn(scope);
    // Named parameters: Node 22 does not bind ?1 style parameters given by position.
    const rows = this.#db
      .prepare(
        `SELECT * FROM memory_log WHERE ${column} = $scope AND ($node IS NULL OR node_id = $node) AND ($before IS NULL OR seq < $before) AND ($served = 1 OR action <> 'served') ORDER BY seq DESC LIMIT $limit`,
      )
      .all({ scope: value, node: options.nodeId ?? null, before: options.before ?? null, limit: options.limit, served: options.served === false ? 0 : 1 }) as MemoryLogRow[];
    return rows.map(toMemoryLogEntry);
  }

  // Unreadable rows are left out, so they read as "a person approves"; an unreadable stop row still stops.
  #autoDelivery(): AutoDeliverySettings | undefined {
    const rows = this.#db.prepare("SELECT * FROM auto_delivery_scopes ORDER BY scope, name").all() as unknown as AutoDeliveryRow[];
    const stop = this.#db.prepare("SELECT at, actor FROM auto_delivery_stop WHERE id = 1").get() as { at: string; actor: string } | undefined;
    if (rows.length === 0 && stop === undefined) return undefined;
    const settings: AutoDeliverySettings = { repos: {}, workspaces: {} };
    const methodLines = this.#lastMergeMethodLines();
    // An older server deletes a project without its entry.
    const projects = new Set(this.#projectRows().flatMap((p) => (p.deleted ? [] : [p.id])));
    for (const row of rows) {
      if (row.scope === "project" && !projects.has(row.name)) continue;
      const entry = autoDeliveryEntry(row);
      if (entry === null) serverLog("warn", `the stored automatic delivery entry of ${row.scope} ${JSON.stringify(row.name)} cannot be read; it counts as off`);
      else if (row.scope === "repo") {
        const repo = entry as AutoDeliveryRepo;
        const byServer = changedByServer(methodLines.get(row.name), repo.merge_method);
        settings.repos[row.name] = byServer === undefined ? repo : { ...repo, merge_method_changed_by_server: byServer };
      } else if (row.scope === "project") (settings.projects ??= {})[row.name] = entry as AutoDeliveryProject;
      else settings.workspaces[row.name] = entry as AutoDeliveryWorkspace;
    }
    if (stop !== undefined) {
      const parsed = AutoDeliveryStop.safeParse({ at: stop.at, by: parseJson(stop.actor) });
      settings.stopped = parsed.success ? parsed.data : { at: new Date(0).toISOString(), by: { login: "unknown" }, unreadable: true };
    }
    return settings;
  }

  // The last merge_method line of each repo (or of one), read once per call: the setting is read again after every change.
  #lastMergeMethodLines(name?: string): Map<string, MergeMethodLine> {
    const rows = this.#db
      .prepare(
        `SELECT l.name, l.at, l.actor, l.old_value, l.new_value, l.reason FROM settings_log AS l
         JOIN (SELECT MAX(seq) AS seq FROM settings_log WHERE scope = 'repo' AND field = 'merge_method' AND ($name IS NULL OR name = $name) GROUP BY name) AS last ON l.seq = last.seq`,
      )
      .all({ name: name ?? null }) as unknown as MergeMethodLine[];
    return new Map(rows.map((row) => [row.name, row]));
  }

  countAutoDeliveryScopes(scope:"repo" | "workspace"): number {
    return (this.#db.prepare("SELECT COUNT(*) AS n FROM auto_delivery_scopes WHERE scope = ?").get(scope) as { n: number }).n;
  }

  // One field of one repo, workspace or project, its binding, its changed_at and changed_by, and one log line per changed
  // value, in one transaction. `check` sees the stored entry inside the transaction and throws to refuse; it returns
  // the binding to store, or nothing to keep the stored one. Returns false when nothing changed.
  setAutoDeliveryField<S extends keyof AutoDeliveryEntries>(
    person: PersonActor,
    actor: AutoDeliveryActor,
    target: { scope: S; name: string },
    field: "enabled" | AutoDeliveryCondition,
    value: unknown,
    check: (stored: AutoDeliveryEntries[S] | undefined) => { binding: Binding | null } | undefined,
  ): boolean {
    assertPerson(person, actor);
    return this.#tx(() => {
      person.check();
      const row = this.#db.prepare("SELECT * FROM auto_delivery_scopes WHERE scope = ? AND name = ?").get(target.scope, target.name) as unknown as AutoDeliveryRow | undefined;
      const stored = row === undefined ? undefined : (autoDeliveryEntry(row) ?? undefined);
      const asked = check(stored as AutoDeliveryEntries[S] | undefined);
      const oldBinding = stored?.binding ?? null;
      const binding = asked === undefined ? oldBinding : asked.binding;
      const old = stored === undefined ? (field === "enabled" ? false : AUTO_DELIVERY_DEFAULTS[field]) : (stored as Record<string, unknown>)[field];
      // Setting the method the server moved a repo to is a person's choice too: it is logged, and the note goes.
      const confirmsServer = field === "merge_method" && stored !== undefined && changedByServer(this.#lastMergeMethodLines(target.name).get(target.name), (stored as AutoDeliveryRepo).merge_method) !== undefined;
      const changed = JSON.stringify(old) !== JSON.stringify(value) || confirmsServer;
      const rebound = JSON.stringify(oldBinding) !== JSON.stringify(binding);
      if (!changed && !rebound) return false;
      const at = stored === undefined ? new Date().toISOString() : laterThan(stored.changed_at);
      const repo = target.scope === "repo" ? { ...AUTO_DELIVERY_DEFAULTS, ...(stored as Partial<AutoDeliveryRepo> | undefined) } : null;
      const next: Record<string, unknown> = { ...repo, enabled: stored?.enabled ?? false, [field]: value };
      this.#db
        .prepare(
          `INSERT INTO auto_delivery_scopes (scope, name, enabled, max_changed_lines, max_files, protected_paths, merge_method, changed_at, changed_by, binding)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (scope, name) DO UPDATE SET enabled = excluded.enabled, max_changed_lines = excluded.max_changed_lines, max_files = excluded.max_files,
             protected_paths = excluded.protected_paths, merge_method = excluded.merge_method, changed_at = excluded.changed_at, changed_by = excluded.changed_by,
             binding = excluded.binding, protection = CASE WHEN excluded.binding IS NULL THEN NULL ELSE protection END`,
        )
        .run(
          target.scope,
          target.name,
          Number(next.enabled === true),
          repo === null ? null : (next.max_changed_lines as number),
          repo === null ? null : (next.max_files as number),
          repo === null ? null : JSON.stringify(next.protected_paths),
          repo === null ? null : (next.merge_method as string),
          at,
          JSON.stringify(actor),
          bindingColumn(binding, at),
        );
      if (changed) this.#appendSettingsLog(at, actor, target.scope, target.name, field, stored === undefined ? null : old, value);
      if (rebound) this.#appendSettingsLog(at, actor, target.scope, target.name, "binding", oldBinding, binding);
      this.logAccess(actor, field === "enabled" ? "auto-delivery.enabled" : "auto-delivery.condition", `${target.scope} ${target.name}`, [field === "enabled" ? (value === true ? "on" : "off") : field]);
      return true;
    });
  }

  // Adds or removes bound machines of a stored entry: its binding, changed_at and changed_by, and one log line, in one
  // transaction. `change` sees the stored entry, throws to refuse, and returns the new binding. Returns false when
  // nothing changed.
  setAutoDeliveryBinding(
    person: PersonActor,
    actor: AutoDeliveryActor,
    target: { scope: "repo" | "workspace"; name: string },
    change: (stored: AutoDeliveryRepo | AutoDeliveryWorkspace | undefined) => Binding,
  ): boolean {
    assertPerson(person, actor);
    return this.#tx(() => {
      person.check();
      const row = this.#db.prepare("SELECT * FROM auto_delivery_scopes WHERE scope = ? AND name = ?").get(target.scope, target.name) as unknown as AutoDeliveryRow | undefined;
      const stored = row === undefined ? undefined : (autoDeliveryEntry(row) ?? undefined);
      const binding = change(stored as AutoDeliveryRepo | AutoDeliveryWorkspace | undefined);
      if (stored === undefined || JSON.stringify(stored.binding ?? null) === JSON.stringify(binding)) return false;
      const at = laterThan(stored.changed_at);
      this.#db
        .prepare("UPDATE auto_delivery_scopes SET binding = ?, changed_at = ?, changed_by = ? WHERE scope = ? AND name = ?")
        .run(bindingColumn(binding, at), at, JSON.stringify(actor), target.scope, target.name);
      this.#appendSettingsLog(at, actor, target.scope, target.name, "binding", stored.binding ?? null, binding);
      this.logAccess(actor, "auto-delivery.binding", `${target.scope} ${target.name}`);
      return true;
    });
  }

  // Stores protection claims of the bound machines of a repo entry that is bound now, one log line per runner answer, in one
  // transaction. A claim of a machine that is not bound as enrolled then, or about another project, is not stored. It
  // is no change of the setting: changed_at and changed_by stay, so the binding (tied to changed_at) stays. Returns
  // the claims that were stored.
  setAutoDeliveryProtection(person: PersonActor, actor: AutoDeliveryActor, name: string, claims: readonly ProtectionClaim[]): ProtectionClaim[] {
    assertPerson(person, actor);
    return this.#tx(() => {
      person.check();
      const row = this.#db.prepare("SELECT * FROM auto_delivery_scopes WHERE scope = 'repo' AND name = ?").get(name) as unknown as AutoDeliveryRow | undefined;
      const binding = row === undefined ? undefined : bindingOf(row);
      if (row === undefined || binding === undefined || row.enabled !== 1) return [];
      const fresh = boundClaims(claims, binding as RepoBinding);
      if (fresh.length === 0) return [];
      const before = claimsOf(row);
      const kept = before.filter((c) => !fresh.some((f) => f.machine_id === c.machine_id));
      this.#db.prepare("UPDATE auto_delivery_scopes SET protection = ? WHERE scope = 'repo' AND name = ?").run(JSON.stringify([...kept, ...fresh]), name);
      const at = new Date().toISOString();
      // A line only when a runner's answer changes the state of its machine, so repeated reads cannot fill the log; a claim
      // the server wrote for a runner that gave none is shown, not logged.
      for (const claim of fresh) {
        const old = before.find((c) => c.machine_id === claim.machine_id && c.enrolled_at === claim.enrolled_at && c.by_server !== true);
        if (claim.by_server === true || old?.state === claim.state) continue;
        this.#appendSettingsLog(at, actor, "repo", name, "protection", old ?? null, claim);
        this.logAccess(actor, "auto-delivery.protection", `repo ${name}`, [`machine ${claim.machine_id}`]);
      }
      return fresh;
    });
  }

  // The last line of the settings log that ends an automatic delivery of the run that was decided before it: the stop,
  // its repo switched off, its machine (as it was enrolled then) taken out of the repo's binding, a project of the run
  // switched off or deleted, or its repo or workspace taken out of one; 0: none. A run that was started for a project has
  // only that one. A workspace run: the same for each of `repos`, and for its workspace.
  lastAutoDeliveryOff(run: Pick<Run, "repo" | "workspace" | "project" | "machine_id">, repos: readonly string[] = [run.repo]): number {
    const row = this.#db
      .prepare(
        `SELECT MAX(seq) AS seq FROM settings_log
         WHERE ${AUTO_DELIVERY_OFF}`,
      )
      .get(offArguments({ ...run, repos }, this.#projectRows())) as { seq: number | null };
    return row.seq ?? 0;
  }

  // Throws unless `person` was made from the login cookie of a request (memory-actor.ts).
  requirePerson(person: PersonActor): void {
    assertPerson(person);
  }

  // The binding a repo had until its automatic delivery was switched off, which removed it: the old value of the last
  // binding line, when nothing was bound after it.
  lastRepoBinding(repo: string): unknown {
    const row = this.#db.prepare("SELECT old_value, new_value FROM settings_log WHERE scope = 'repo' AND name = ? AND field = 'binding' ORDER BY seq DESC LIMIT 1").get(repo) as
      | { old_value: string | null; new_value: string | null }
      | undefined;
    return row?.old_value == null || row.new_value !== "null" ? undefined : parseJson(row.old_value);
  }

  // The server started with automatic delivery off. Without a line, a later start with it on would let a run that was
  // on its way go on as if nobody had stopped it.
  logServerStop(reason: string): void {
    this.#tx(() => {
      const stopped = this.#db.prepare("SELECT 1 FROM auto_delivery_stop WHERE id = 1").get() !== undefined;
      this.#appendSettingsLog(new Date().toISOString(), ORCHESTRATOR_ACTOR, "stop", null, "stopped", stopped, true, reason);
    });
  }

  // Returns false when it was stopped already: nothing is written. Only a login that ended refuses the stop. A login that
  // cannot be read here was valid when the request came, and a line that cannot be written is told in the server log.
  stopAutoDelivery(person: PersonActor, actor: AutoDeliveryActor): boolean {
    assertPerson(person, actor);
    const tolerated = (what: string, act: () => void): void => {
      try {
        act();
      } catch (error) {
        if (error instanceof LoginEndedError || !this.#db.isTransaction) throw error;
        serverLog("error", `Stop all goes on, but ${what}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    return this.#tx(() => {
      tolerated("the login could not be checked again", () => person.check());
      if (this.#db.prepare("SELECT 1 FROM auto_delivery_stop WHERE id = 1").get() !== undefined) return false;
      const at = new Date().toISOString();
      this.#db.prepare("INSERT INTO auto_delivery_stop (id, at, actor) VALUES (1, ?, ?)").run(at, JSON.stringify(actor));
      this.#appendSettingsLog(at, actor, "stop", null, "stopped", false, true);
      tolerated("its line in the access log could not be written", () => this.logAccess(actor, "auto-delivery.stop", "all automatic delivery"));
      return true;
    });
  }

  // `check` gets the stored stop time (undefined: not stopped; "unreadable": a row that cannot be read) and throws to refuse.
  releaseAutoDelivery(person: PersonActor, actor: AutoDeliveryActor, check: (stoppedAt: string | undefined) => void): void {
    assertPerson(person, actor);
    this.#tx(() => {
      person.check();
      const row = this.#db.prepare("SELECT at, actor FROM auto_delivery_stop WHERE id = 1").get() as { at: string; actor: string } | undefined;
      const readable = row !== undefined && AutoDeliveryStop.safeParse({ at: row.at, by: parseJson(row.actor) }).success;
      check(row === undefined ? undefined : readable ? row.at : AUTO_DELIVERY_UNREADABLE_STOP);
      this.#db.prepare("DELETE FROM auto_delivery_stop WHERE id = 1").run();
      this.#appendSettingsLog(new Date().toISOString(), actor, "stop", null, "stopped", true, false);
      this.logAccess(actor, "auto-delivery.release", "all automatic delivery");
    });
  }

  #appendSettingsLog(at: string, actor: AutoDeliveryActor, scope: SettingsLogScope, name: string | null, field: SettingsLogField, old: unknown, value: unknown, reason?: string): void {
    this.#db
      .prepare("INSERT INTO settings_log (at, actor, scope, name, field, old_value, new_value, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(at, JSON.stringify(actor), scope, name, field, JSON.stringify(old), JSON.stringify(value), reason ?? null);
  }

  // A repo row that holds the old default merge method and has no log line for merge_method got it from a switch-on
  // or another change, not from a person's choice: it moves to the new default, with one log line of the orchestrator.
  // Only merge_method changes: changed_at stays, so the binding (tied to changed_at) and the switch stay as they were.
  // A person who picked the old default while the row held it left no line, so that choice moves too; the line and the
  // Settings section say so. Once moved, the row has a merge_method line, so a second start finds nothing.
  #moveOldDefaultMergeMethod(): void {
    this.#tx(() => {
      const rows = this.#db
        .prepare(
          "SELECT name FROM auto_delivery_scopes AS s WHERE scope = 'repo' AND merge_method = ? AND NOT EXISTS (SELECT 1 FROM settings_log AS l WHERE l.scope = 'repo' AND l.name = s.name AND l.field = 'merge_method') ORDER BY name",
        )
        .all(OLD_DEFAULT_MERGE_METHOD) as { name: string }[];
      const at = new Date().toISOString();
      for (const { name } of rows) {
        this.#db.prepare("UPDATE auto_delivery_scopes SET merge_method = ? WHERE scope = 'repo' AND name = ?").run(AUTO_DELIVERY_DEFAULTS.merge_method, name);
        this.#appendSettingsLog(at, ORCHESTRATOR_ACTOR, "repo", name, "merge_method", OLD_DEFAULT_MERGE_METHOD, AUTO_DELIVERY_DEFAULTS.merge_method, MERGE_DEFAULT_CHANGED);
        serverLog("info", `automatic delivery: the merge method of repo ${JSON.stringify(name)} changed from ${OLD_DEFAULT_MERGE_METHOD} to ${AUTO_DELIVERY_DEFAULTS.merge_method}: the default changed and no person had chosen it in the log`);
      }
    });
  }

  // Newest first. `scope` alone keeps one kind of line; with `name` one repo or workspace.
  settingsLog(options: { scope?: SettingsLogScope; name?: string; before?: number; limit: number }): SettingsLogEntry[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM settings_log WHERE ($scope IS NULL OR scope = $scope) AND ($name IS NULL OR name = $name) AND ($before IS NULL OR seq < $before) ORDER BY seq DESC LIMIT $limit`,
      )
      .all({ scope: options.scope ?? null, name: options.name ?? null, before: options.before ?? null, limit: options.limit }) as unknown as SettingsLogRow[];
    return rows.map((row) => {
      const actor = AutoDeliveryActor.safeParse(parseJson(row.actor));
      const entry: SettingsLogEntry = {
        seq: row.seq,
        at: row.at,
        actor: actor.success ? actor.data : { login: "unknown" },
        scope: row.scope as SettingsLogScope,
        field: row.field as SettingsLogField,
        old_value: row.old_value === null ? null : parseJson(row.old_value),
        new_value: row.new_value === null ? null : parseJson(row.new_value),
      };
      if (row.name !== null) entry.name = row.name;
      if (typeof row.reason === "string") entry.reason = row.reason;
      return entry;
    });
  }
}

// The names of the fields whose value a save changed. Automatic delivery has its own lines.
function changedFields(before: Settings, after: Settings): string[] {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])] as (keyof Settings)[];
  return names.filter((name) => name !== "version" && name !== "auto_delivery" && JSON.stringify(before[name]) !== JSON.stringify(after[name])).sort();
}

type ProjectMembersRow = { id: string; name: string; deleted: boolean; repos: string[] | null; workspaces: string[] | null };

function memberList(text: string): string[] | null {
  const value = parseJson(text);
  return Array.isArray(value) && value.every((v): v is string => typeof v === "string") ? value : null;
}

type AutoDeliveryRow = {
  scope: "repo" | "workspace" | "project";
  name: string;
  enabled: number;
  max_changed_lines: number | null;
  max_files: number | null;
  protected_paths: string | null;
  merge_method: string | null;
  changed_at: string;
  changed_by: string;
  // Absent in a row read before the column was added on start.
  binding?: string | null;
  // The protection claims (JSON list), one per machine; absent as binding is.
  protection?: string | null;
};

type Binding = RepoBinding | WorkspaceBinding | ProjectBinding;
type AutoDeliveryEntries = { repo: AutoDeliveryRepo; workspace: AutoDeliveryWorkspace; project: AutoDeliveryProject };
type AutoDeliveryEntry = AutoDeliveryEntries[keyof AutoDeliveryEntries];
const BINDING_OF = { repo: RepoBinding, workspace: WorkspaceBinding, project: ProjectBinding } as const;

const bindingColumn = (binding: Binding | null, at: string): string | null => (binding === null ? null : JSON.stringify({ ...binding, at }));

// The stored binding, only when it was written with the row's last change and reads as a binding of its scope.
function bindingOf(row: AutoDeliveryRow): Binding | undefined {
  if (row.binding === null || row.binding === undefined) return undefined;
  const data = parseJson(row.binding);
  if (typeof data !== "object" || data === null || (data as { at?: unknown }).at !== row.changed_at) return undefined;
  const { at, ...binding } = data as Record<string, unknown>;
  void at;
  const parsed = BINDING_OF[row.scope].safeParse(binding);
  return parsed.success ? parsed.data : undefined;
}

type SettingsLogRow = { seq: number; at: string; actor: string; scope: string; name: string | null; field: string; old_value: string | null; new_value: string | null; reason?: string | null };

type MergeMethodLine = { name: string; at: string; actor: string; old_value: string | null; new_value: string | null; reason: string | null };

// The note on an entry whose method the orchestrator changed: only while its line is the last one and the row still
// holds the value it wrote.
function changedByServer(line: MergeMethodLine | undefined, current: string): AutoDeliveryRepo["merge_method_changed_by_server"] {
  if (line === undefined || AutoDeliveryActor.safeParse(parseJson(line.actor)).data?.login !== ORCHESTRATOR_ACTOR.login) return undefined;
  const from = MergeMethod.safeParse(parseJson(line.old_value ?? "null"));
  if (!from.success || parseJson(line.new_value ?? "null") !== current) return undefined;
  return { at: line.at, from: from.data, reason: line.reason ?? "" };
}

const BUSY_TIMEOUT_MS = 2000;

// The low byte of the extended result code of SQLite; undefined for any other error.
function sqliteCode(error: unknown): number | undefined {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== "ERR_SQLITE_ERROR") return undefined;
  return ((error as { errcode?: number }).errcode ?? 0) & 0xff;
}

// SQLITE_BUSY or SQLITE_LOCKED.
export function isDatabaseBusy(error: unknown): boolean {
  const code = sqliteCode(error);
  return code === 5 || code === 6;
}

// NOMEM, IOERR, FULL, CANTOPEN and PROTOCOL.
const PASSING_CODES: readonly (number | undefined)[] = [7, 10, 13, 14, 15];

// The same write can work later. A constraint, a size or a type fails each time.
export function isTemporaryError(error: unknown): boolean {
  return isDatabaseBusy(error) || PASSING_CODES.includes(sqliteCode(error));
}

const MERGE_DEFAULT_CHANGED = `the default merge method changed from ${OLD_DEFAULT_MERGE_METHOD} to ${AUTO_DELIVERY_DEFAULTS.merge_method}, and no person had chosen this repo's method in the log; a person who chose ${OLD_DEFAULT_MERGE_METHOD} before must choose it again`;

// The document never holds auto_delivery, projects, presets, the default cost limit or the default agent; one written there by hand must not make the whole document
// unreadable, and only the tables count.
function withoutOwnTables(data: unknown): unknown {
  if (typeof data !== "object" || data === null || !("auto_delivery" in data || "projects" in data || "presets" in data || "advice" in data || "new_run_cost_limit_usd" in data || "default_agent" in data || "templates" in data)) return data;
  const { auto_delivery, projects, presets, advice, new_run_cost_limit_usd, default_agent, ...rest } = data as Record<string, unknown>;
  void auto_delivery;
  void projects;
  void presets;
  void advice;
  void new_run_cost_limit_usd;
  void default_agent;
  // A template of a newer server can name an agent that this one does not know.
  if (Array.isArray(rest.templates)) rest.templates = rest.templates.map(withoutUnknownAgent);
  return rest;
}

function withoutUnknownAgent(template: unknown): unknown {
  if (typeof template !== "object" || template === null || !("agent" in template) || AgentName.safeParse(template.agent).success) return template;
  // Its model is one of that agent, and Claude would get it.
  const { agent, model, ...rest } = template as typeof template & { model?: unknown };
  void agent;
  void model;
  return rest;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Every stored claim that can be read; one that cannot is left out, so it counts as no claim.
function claimsOf(row: AutoDeliveryRow): ProtectionClaim[] {
  const data = row.protection === null || row.protection === undefined ? [] : parseJson(row.protection);
  return Array.isArray(data) ? data.flatMap((item) => { const parsed = ProtectionClaim.safeParse(item); return parsed.success ? [parsed.data] : []; }) : [];
}

function autoDeliveryEntry(row: AutoDeliveryRow): AutoDeliveryEntry | null {
  const binding = bindingOf(row);
  const protection = row.scope === "repo" && binding !== undefined ? boundClaims(claimsOf(row), binding as RepoBinding) : [];
  const common = { enabled: row.enabled === 1, changed_at: row.changed_at, changed_by: parseJson(row.changed_by), ...(binding === undefined ? {} : { binding }) };
  const parsed =
    row.scope === "repo"
      ? AutoDeliveryRepo.safeParse({
          ...common,
          max_changed_lines: row.max_changed_lines,
          max_files: row.max_files,
          protected_paths: row.protected_paths === null ? undefined : parseJson(row.protected_paths),
          merge_method: row.merge_method,
          ...(protection.length === 0 ? {} : { protection }),
        })
      : (row.scope === "project" ? AutoDeliveryProject : AutoDeliveryWorkspace).safeParse(common);
  return parsed.success ? parsed.data : null;
}

// Always later than the last change, so if_changed_at sees every change.
const laterThan = (last: string): string => new Date(Math.max(Date.now(), Date.parse(last) + 1)).toISOString();
