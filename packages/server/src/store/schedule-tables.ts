import type { DatabaseSync } from "node:sqlite";
import { holdsSlot, RunState, SCHEDULE_LIMITS, type AutoDeliveryActor, type Run, type ScheduleHistoryEntry, type ScheduleInput } from "@brt/protocol";
import { isTerminal } from "../runs/run-state.ts";

const quoted = (states: readonly string[]): string => states.map((state) => `'${state}'`).join(", ");
export const ACTIVE_RUN = `json_extract(data, '$.state') NOT IN (${quoted(RunState.options.filter(isTerminal))})`;
const WORKING = quoted(RunState.options.filter(holdsSlot));

// The cost of a scheduled run is kept by quarter of an hour: every time zone starts its day at one of them.
const COST_STEP_MS = 15 * 60_000;

export const SCHEDULE_TABLES = `
CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL, next_at TEXT);
CREATE TABLE IF NOT EXISTS schedule_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, schedule_id TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS schedule_history_of ON schedule_history (schedule_id, seq);
CREATE TABLE IF NOT EXISTS schedule_runs (schedule_id TEXT NOT NULL, repo TEXT NOT NULL, ticket INTEGER NOT NULL, run_id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (schedule_id, repo, ticket));
CREATE TABLE IF NOT EXISTS schedule_costs (run_id TEXT NOT NULL, at INTEGER NOT NULL, total REAL NOT NULL, PRIMARY KEY (run_id, at));
CREATE TABLE IF NOT EXISTS schedules_deleted (id TEXT PRIMARY KEY, repo TEXT NOT NULL, label TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_active ON runs (id) WHERE ${ACTIVE_RUN};`;

// next_at is a column of its own, so that taking a due time is one compare-and-set.
export type StoredSchedule = ScheduleInput & {
  id: string;
  rev: number;
  next_at: string | null;
  // The last time that was taken: a clock that goes back does not bring it again.
  last_due_at?: string;
  // Who saved or switched it on last. It runs for this person.
  owner: AutoDeliveryActor;
  // The tracker whose tickets it lists on this repo; no kind: no list of this repo worked yet. Absent: a schedule
  // saved before this was stored.
  tracker?: { repo: string; kind?: TrackerKind };
  // The reason that was last sent to the webhook, so it is sent once.
  told?: string;
};

// numbers: GitHub issues. keys: Jira tickets.
export type TrackerKind = "numbers" | "keys";

export class ScheduleTables {
  readonly #db: DatabaseSync;
  // The clock of the schedules.
  clock: () => number = () => Date.now();

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  list(): StoredSchedule[] {
    return (this.#db.prepare("SELECT data, next_at FROM schedules ORDER BY rowid").all() as { data: string; next_at: string | null }[]).map(read);
  }

  get(id: string): StoredSchedule | undefined {
    const row = this.#db.prepare("SELECT data, next_at FROM schedules WHERE id = ?").get(id) as { data: string; next_at: string | null } | undefined;
    return row === undefined ? undefined : read(row);
  }

  put(schedule: StoredSchedule): void {
    const { next_at, ...data } = schedule;
    this.#db.prepare("INSERT INTO schedules (id, data, next_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, next_at = excluded.next_at").run(schedule.id, JSON.stringify(data), next_at);
  }

  // false: another timer took this due time.
  takeDue(id: string, due: string, next: string): boolean {
    return Number(this.#db.prepare("UPDATE schedules SET next_at = ? WHERE id = ? AND next_at = ?").run(next, id, due).changes) === 1;
  }

  // The tickets and their runs stay: what they cost today still counts for the repo and label.
  remove(id: string): void {
    const gone = this.get(id);
    if (gone !== undefined) this.#db.prepare("INSERT OR REPLACE INTO schedules_deleted (id, repo, label) VALUES (?, ?, ?)").run(id, gone.repo, gone.label);
    for (const table of ["schedule_history"]) this.#db.prepare(`DELETE FROM ${table} WHERE schedule_id = ?`).run(id);
    this.#db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
  }

  addHistory(id: string, entry: ScheduleHistoryEntry): number {
    const { lastInsertRowid } = this.#db.prepare("INSERT INTO schedule_history (schedule_id, data) VALUES (?, ?)").run(id, JSON.stringify(entry));
    this.#db.prepare("DELETE FROM schedule_history WHERE schedule_id = ? AND seq NOT IN (SELECT seq FROM schedule_history WHERE schedule_id = ? ORDER BY seq DESC LIMIT ?)").run(id, id, SCHEDULE_LIMITS.historyKept);
    return Number(lastInsertRowid);
  }

  entry(seq: number): ScheduleHistoryEntry | undefined {
    const row = this.#db.prepare("SELECT data FROM schedule_history WHERE seq = ?").get(seq) as { data: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.data) as ScheduleHistoryEntry);
  }

  setEntry(seq: number, entry: ScheduleHistoryEntry): void {
    this.#db.prepare("UPDATE schedule_history SET data = ? WHERE seq = ?").run(JSON.stringify(entry), seq);
  }

  // Newest first.
  history(id: string, limit: number): ScheduleHistoryEntry[] {
    return (this.#db.prepare("SELECT data FROM schedule_history WHERE schedule_id = ? ORDER BY seq DESC LIMIT ?").all(id, limit) as { data: string }[]).map((row) => JSON.parse(row.data) as ScheduleHistoryEntry);
  }

  // The checks that a server left open when it stopped.
  openChecks(): { id: string; seq: number; entry: ScheduleHistoryEntry }[] {
    const rows = this.#db.prepare(`SELECT seq, schedule_id, data FROM schedule_history WHERE json_extract(data, '$.outcome') = 'checking'`).all() as { seq: number; schedule_id: string; data: string }[];
    return rows.map((row) => ({ id: row.schedule_id, seq: row.seq, entry: JSON.parse(row.data) as ScheduleHistoryEntry }));
  }

  // A ticket is its issue number, or its key (PROJ-123), which the column keeps as text.
  // false: this schedule already started a run for the ticket.
  takeTicket(id: string, repo: string, ticket: number | string, runId: string, at: string): boolean {
    return Number(this.#db.prepare("INSERT OR IGNORE INTO schedule_runs (schedule_id, repo, ticket, run_id, at) VALUES (?, ?, ?, ?, ?)").run(id, repo, ticket, runId, at).changes) === 1;
  }

  // A key names one ticket in every repo, and BRT changes no status in Jira: what any schedule that still exists
  // started counts. An issue number counts for this schedule and repo.
  takenTickets(id: string, repo: string): Set<number | string> {
    const rows = this.#db
      .prepare("SELECT ticket FROM schedule_runs WHERE (schedule_id = ? AND repo = ?) OR (typeof(ticket) = 'text' AND schedule_id IN (SELECT id FROM schedules))")
      .all(id, repo) as { ticket: number | string }[];
    return new Set(rows.map((row) => row.ticket));
  }

  // The tracker of the newest ticket that this schedule started on the repo: issue numbers or keys.
  trackerOf(id: string, repo: string): TrackerKind | undefined {
    const row = this.#db.prepare("SELECT typeof(ticket) AS type FROM schedule_runs WHERE schedule_id = ? AND repo = ? ORDER BY at DESC, rowid DESC LIMIT 1").get(id, repo) as { type: string } | undefined;
    return row === undefined ? undefined : row.type === "text" ? "keys" : "numbers";
  }

  // A check of the history read a list and found nothing new.
  foundNothingNew(id: string): boolean {
    return this.#db.prepare("SELECT 1 FROM schedule_history WHERE schedule_id = ? AND json_extract(data, '$.outcome') = 'nothing_new' LIMIT 1").get(id) !== undefined;
  }

  observe(run: Run): void {
    const at = Math.floor(this.clock() / COST_STEP_MS) * COST_STEP_MS;
    this.#db.prepare("INSERT INTO schedule_costs (run_id, at, total) VALUES (?, ?, ?) ON CONFLICT (run_id, at) DO UPDATE SET total = excluded.total").run(run.id, at, run.usage?.cost_usd_estimate ?? 0);
  }

  // The runs that can count against today: those at work, and those that changed since `since`. Also of deleted
  // schedules with the same repo and label.
  spending(schedule: { id: string; repo: string; label: string }, since: number): string[] {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT s.run_id FROM schedule_runs s JOIN runs r ON r.id = s.run_id
         WHERE (s.schedule_id = ? OR s.schedule_id IN (SELECT id FROM schedules_deleted WHERE repo = ? AND lower(label) = lower(?)))
         AND (json_extract(r.data, '$.state') IN (${WORKING}) OR EXISTS (SELECT 1 FROM schedule_costs c WHERE c.run_id = s.run_id AND c.at >= ?))`,
      )
      .all(schedule.id, schedule.repo, schedule.label, since) as { run_id: string }[];
    return rows.map((row) => row.run_id);
  }

  // The runs of this schedule that wait in their plan step, oldest first.
  plansWaiting(id: string): string[] {
    const rows = this.#db
      .prepare(`SELECT s.run_id FROM schedule_runs s JOIN runs r ON r.id = s.run_id WHERE s.schedule_id = ? AND json_extract(r.data, '$.state') = 'needs_input' ORDER BY s.at, s.rowid`)
      .all(id) as { run_id: string }[];
    return rows.map((row) => row.run_id);
  }

  // Newest first.
  costs(runId: string): { at: number; total: number }[] {
    return this.#db.prepare("SELECT at, total FROM schedule_costs WHERE run_id = ? ORDER BY at DESC").all(runId) as { at: number; total: number }[];
  }

  // After a restore: the copy does not know which tickets ran since it was made.
  switchAllOff(): void {
    for (const schedule of this.list()) {
      if (schedule.enabled) this.put({ ...schedule, enabled: false, rev: schedule.rev + 1, next_at: null });
    }
  }
}

const read = ({ data, next_at }: { data: string; next_at: string | null }): StoredSchedule => ({ ...(JSON.parse(data) as Omit<StoredSchedule, "next_at">), next_at });
