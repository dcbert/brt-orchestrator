import { existsSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { EVENT_WRITERS, ORCHESTRATOR_ACTOR, PROTOCOL_VERSION, type EventEnvelope } from "@brt/protocol";
import { z } from "zod";
import { AUTO_DELIVERY_OFF, offArguments } from "../store/auto-delivery-tables.ts";

// Reads what delivery-numbers.ts counts from a database file, without the Store: that one changes the file when it
// opens it. A message of this error is for the person who ran the command.
export class UnreadableDatabase extends Error {}

// Only what the numbers need, and loose: a run of a newer server must still be readable.
const StoredRun = z.object({
  id: z.string(),
  kind: z.string(),
  mode: z.string().optional(),
  repo: z.string(),
  project: z.string().optional(),
  machine_id: z.string().nullable(),
  workspace: z.string().optional(),
  state: z.string(),
  ticket: z.object({ number: z.number().optional(), key: z.string().optional() }).optional(),
  ticket_title: z.string().optional(),
  // The last word of the forge about the change request; no event has it.
  pr_state: z.string().optional(),
  // What the server made of the last revert, with the words of the forge that no event has. Any word, so that a new one is
  // still counted; another shape is as no reading.
  revert: z
    .object({
      state: z.string(),
      attempt: z.number(),
      merged_by: z.string().optional(),
      merged_at: z.string().optional(),
      code: z.string().optional(),
      failed_step: z.string().optional(),
      pr_state: z.string().optional(),
      pr_checked_at: z.string().optional(),
    })
    .optional()
    .catch(undefined),
  usage: z.object({ cost_usd_estimate: z.number().nonnegative().optional(), incomplete: z.boolean().optional() }).optional(),
});
export type StoredRun = z.infer<typeof StoredRun> & { created_at: string };

// A line of the settings log that ended the automatic deliveries on their way. what: "stopped", "enabled", "binding",
// "members" or "deleted", the field of the line.
export type OffLine = { seq: number; at: string; scope: string; what: string; by_server: boolean };

export type StoredRuns = {
  // The time of the newest event the server itself stored in the file, of any run.
  newest_event: string | undefined;
  // Every run of the repo, and every workspace run known to include it, oldest first.
  runs: { run: StoredRun; events: EventEnvelope[]; off: OffLine[] }[];
  // Runs whose record cannot be read, by the time they were created.
  unreadable: string[];
  // Per run id: the event types this version does not know, with their number.
  unknown_types: Map<string, Map<string, number>>;
};

// No prompt, answer, diff or gate output is among them.
const COUNTED_TYPES = [
  "stage.started",
  "stage.ended",
  "run.state_changed",
  "delivery.decided",
  "evaluation.recorded",
  "decision.answered",
  "run.stop_requested",
  "delivery.finished",
  "merge.requested",
  "merge.finished",
  "base_merge.requested",
  "base.merged",
  "revert.requested",
  "revert.held",
  "revert.finished",
] as const satisfies readonly (keyof typeof EVENT_WRITERS)[];

const COLUMNS = { runs: ["id", "created_at", "data"], events: ["cursor", "run_id", "origin", "envelope"] };

export function readRuns(path: string, repo: string): StoredRuns {
  return withDatabase(path, (db) => {
    checkLayout(db);
    const rows = db
      .prepare(
        `SELECT id, created_at, data FROM runs WHERE json_extract(data, '$.repo') = $repo
           OR (json_extract(data, '$.workspace') IS NOT NULL AND (EXISTS (SELECT 1 FROM json_each(data, '$.workspace_repos') WHERE value = $repo) OR EXISTS (SELECT 1 FROM json_each(data, '$.picked_repos') WHERE value = $repo)))
         ORDER BY created_at, rowid`,
      )
      .all({ repo }) as { id: string; created_at: string; data: string }[];
    if (rows.length === 0) {
      const known = db.prepare("SELECT DISTINCT json_extract(data, '$.repo') AS repo FROM runs ORDER BY 1").all() as { repo: string | null }[];
      const names = known.flatMap((row) => (row.repo === null ? [] : [row.repo]));
      throw new UnreadableDatabase(`the file has no run of the repo ${repo}; it has runs of: ${names.length === 0 ? "no repo" : names.join(", ")}`);
    }
    const types = db.prepare("SELECT json_extract(envelope, '$.event.type') AS type, json_extract(envelope, '$.v') AS v, COUNT(*) AS n FROM events WHERE run_id = ? GROUP BY 1, 2");
    const events = db.prepare(`SELECT envelope FROM events WHERE run_id = ? AND json_extract(envelope, '$.event.type') IN (${COUNTED_TYPES.map((type) => `'${type}'`).join(", ")}) ORDER BY cursor`);
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((table) => table.name));
    // A file of an older server has no such tables: nothing was delivered automatically then.
    const projects = tables.has("projects") ? (db.prepare("SELECT id, repos, workspaces FROM projects").all() as { id: string; repos: string; workspaces: string }[]).map((p) => ({ id: p.id, repos: names(p.repos), workspaces: names(p.workspaces) })) : [];
    const off = tables.has("settings_log") ? db.prepare(`SELECT seq, at, scope, field AS what, actor = '${JSON.stringify(ORCHESTRATOR_ACTOR)}' AS by_server FROM settings_log WHERE ${AUTO_DELIVERY_OFF} ORDER BY seq`) : undefined;
    const newest = db.prepare("SELECT json_extract(envelope, '$.ts') AS ts FROM events WHERE origin = 'orchestrator' ORDER BY cursor DESC LIMIT 1").get() as { ts: string } | undefined;
    const out: StoredRuns = { newest_event: newest?.ts, runs: [], unreadable: [], unknown_types: new Map() };
    for (const row of rows) {
      const parsed = StoredRun.safeParse(JSON.parse(row.data));
      if (!parsed.success) {
        out.unreadable.push(row.created_at);
        continue;
      }
      const unknown = new Map<string, number>();
      for (const { type, v, n } of types.all(row.id) as { type: string | null; v: number | null; n: number }[]) {
        if (v !== PROTOCOL_VERSION) throw new UnreadableDatabase(`the file has events of protocol version ${v ?? "unknown"}; this command knows only version ${PROTOCOL_VERSION}. Use the command of the BRT version that wrote the file`);
        const name = type ?? "no type";
        if (!Object.hasOwn(EVENT_WRITERS, name)) unknown.set(name, n);
      }
      if (unknown.size > 0) out.unknown_types.set(row.id, unknown);
      out.runs.push({
        run: { ...parsed.data, created_at: row.created_at },
        events: (events.all(row.id) as { envelope: string }[]).map((e) => JSON.parse(e.envelope) as EventEnvelope),
        off: ((off?.all(offArguments(parsed.data, projects)) ?? []) as (Omit<OffLine, "by_server"> & { by_server: number })[]).map((line) => ({ ...line, by_server: line.by_server === 1 })),
      });
    }
    return out;
  });
}

// null: the list cannot be read.
function names(json: string): string[] | null {
  try {
    return z.array(z.string()).safeParse(JSON.parse(json)).data ?? null;
  } catch {
    return null;
  }
}

function checkLayout(db: DatabaseSync): void {
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (user_version !== 0) throw new UnreadableDatabase(`the file has the database version ${user_version}, which this command does not know. Use the command of the BRT version that wrote the file`);
  for (const [table, needed] of Object.entries(COLUMNS)) {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name));
    const missing = needed.filter((column) => !columns.has(column));
    if (missing.length > 0) throw new UnreadableDatabase(`the file is not a database this command can read: the table ${table} has no ${missing.join(", ")}`);
  }
}

/**
 * Opens the file read-only and leaves nothing beside it. A read-only connection to a file in WAL mode still makes a
 * -wal and a -shm file when there are none, and they stay. So without a -wal file the file is opened as immutable,
 * which makes none, and is refused when it changed in the meantime. With both files (a running server, or one that
 * crashed) they are used as they are: only the lock table in -shm changes, as with every reader.
 */
export function withDatabase<T>(given: string, read: (db: DatabaseSync) => T): T {
  if (!existsSync(given)) throw new UnreadableDatabase(`there is no file ${given}`);
  const path = realpathSync(given);
  const seen = (): string => {
    const { ino, size, mtimeNs } = statSync(path, { bigint: true });
    return `${ino}:${size}:${mtimeNs}`;
  };
  const wal = (): boolean => existsSync(`${path}-wal`) && (existsSync(`${path}-shm`) || statSync(`${path}-wal`).size > 0);
  const before = seen();
  const live = wal();
  if (live && !existsSync(`${path}-shm`)) {
    throw new UnreadableDatabase("a -wal file is beside the file, and no -shm file: this is an incomplete copy. Copy the file while the server is stopped, or with sqlite3 FILE \"VACUUM INTO 'COPY'\"");
  }
  if (existsSync(`${path}-journal`)) throw new UnreadableDatabase("a -journal file is beside the file: another program was changing it. Open it once with the program that wrote it, then try again");
  const url = pathToFileURL(path);
  if (!live) url.searchParams.set("immutable", "1");
  let result: T;
  try {
    const db = new DatabaseSync(url, { readOnly: true, timeout: 5000 });
    try {
      db.exec("BEGIN");
      result = read(db);
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof UnreadableDatabase) throw error;
    throw new UnreadableDatabase(`the file cannot be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!live && (wal() || seen() !== before)) throw new UnreadableDatabase("a server opened or changed the file while it was read, so the numbers may be wrong. Run the command again");
  return result;
}
