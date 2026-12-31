import type { DatabaseSync } from "node:sqlite";

// The two tables of the automatic delivery setting, for a new database and for the rebuild of an older one. They are
// apart from the settings document, which PUT /api/settings and an older server rewrite.

// The conditions are NULL for a workspace and a project; the name of a project is its id. The columns binding and
// protection hold JSON. binding has the changed_at of the change that wrote it and counts only while that is the
// row's changed_at, so a change by an older server, which does not know the column, leaves the entry not bound.
const SCOPES_COLUMNS = `(
  scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace', 'project')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  max_changed_lines INTEGER,
  max_files INTEGER,
  protected_paths TEXT,
  merge_method TEXT,
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  binding TEXT,
  protection TEXT,
  PRIMARY KEY (scope, name)
)`;

// Every change of the automatic delivery setting. Values are JSON.
const LOG_COLUMNS = `(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace', 'stop', 'project')),
  name TEXT,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  reason TEXT
)`;

const LOG_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS settings_log_no_update BEFORE UPDATE ON settings_log BEGIN SELECT RAISE(ABORT, 'settings_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settings_log_no_delete BEFORE DELETE ON settings_log BEGIN SELECT RAISE(ABORT, 'settings_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settings_log_no_replace BEFORE INSERT ON settings_log WHEN EXISTS (SELECT 1 FROM settings_log WHERE seq = NEW.seq) BEGIN SELECT RAISE(ABORT, 'settings_log is append-only'); END;
`;

export const AUTO_DELIVERY_TABLES = `
CREATE TABLE IF NOT EXISTS auto_delivery_scopes ${SCOPES_COLUMNS};
CREATE TABLE IF NOT EXISTS settings_log ${LOG_COLUMNS};
${LOG_TRIGGERS}`;

// The lines of settings_log that end an automatic delivery of a run that was decided before them; see
// Store.lastAutoDeliveryOff. offArguments gives the values.
export const AUTO_DELIVERY_OFF = `(
  (scope = 'stop' AND field = 'stopped' AND new_value = 'true')
    OR (((scope = 'repo' AND name IN (SELECT value FROM json_each($repos))) OR (scope = 'workspace' AND name = $workspace)) AND field = 'enabled' AND new_value = 'false')
    OR (((scope = 'repo' AND name IN (SELECT value FROM json_each($repos))) OR (scope = 'workspace' AND name = $workspace)) AND field = 'binding' AND EXISTS (
      SELECT 1 FROM json_each(old_value, '$.machines') AS o WHERE json_extract(o.value, '$.id') = $machine AND NOT EXISTS (
        SELECT 1 FROM json_each(new_value, '$.machines') AS n
        WHERE json_extract(n.value, '$.id') = $machine AND json_extract(n.value, '$.enrolled_at') = json_extract(o.value, '$.enrolled_at'))))
    OR (scope = 'project' AND name IN (SELECT value FROM json_each($ids)) AND (field = 'deleted' OR (field = 'enabled' AND new_value = 'false')))
    OR (scope = 'project' AND field = 'members' AND ($project IS NULL OR name = $project) AND old_value IN (SELECT value FROM json_each($members)))
)`;

// repos of the run: those of a workspace run; absent: its one repo. repos and workspaces of a project null: the list cannot
// be read, so the project may hold the run.
export function offArguments(
  run: { repo: string; repos?: readonly string[]; workspace?: string | undefined; project?: string | undefined; machine_id: string | null },
  projects: readonly { id: string; repos: string[] | null; workspaces: string[] | null }[],
): Record<string, string | null> {
  const { repo, repos = [repo], workspace, project } = run;
  const holds = (list: string[] | null, name: string | undefined) => name !== undefined && (list === null || list.includes(name));
  const ids = projects.filter((p) => (project !== undefined ? p.id === project : repos.some((name) => holds(p.repos, name)) || holds(p.workspaces, workspace)));
  return {
    repos: JSON.stringify(repos),
    workspace: workspace ?? null,
    machine: run.machine_id,
    ids: JSON.stringify(ids.map((p) => p.id)),
    project: project ?? null,
    members: JSON.stringify([...repos.map((name) => JSON.stringify({ repo: name })), ...(workspace === undefined ? [] : [JSON.stringify({ workspace })])]),
  };
}

const namesIn = (columns: string): string[] => [...columns.matchAll(/^ {2}([a-z_]+) (?:TEXT|INTEGER)/gm)].map((m) => m[1] as string);

/**
 * SQLite cannot change a CHECK in place, so a database whose tables do not take the scope `project` gets both tables
 * made again, with every row and every seq, in one transaction: a crash leaves the old tables with their triggers.
 * Returns false when there was nothing to do. onStep is for a test that stops the process in the middle.
 */
export function allowProjectScope(db: DatabaseSync, onStep: (step: string) => void = () => {}): boolean {
  const old = (table: string): boolean => !(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql.includes("'project'");
  if (!old("auto_delivery_scopes") && !old("settings_log")) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [table, columns] of [["auto_delivery_scopes", SCOPES_COLUMNS], ["settings_log", LOG_COLUMNS]] as const) {
      // Asked again inside the transaction: another process may have done it since.
      if (!old(table)) continue;
      const names = namesIn(columns).join(", ");
      const last = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table) as { seq: number } | undefined;
      db.exec(`CREATE TABLE ${table}_next ${columns}`);
      db.exec(`INSERT INTO ${table}_next (${names}) SELECT ${names} FROM ${table} ORDER BY rowid`);
      onStep(`${table} copied`);
      // Its triggers go with it. They do not fire for a DROP TABLE.
      db.exec(`DROP TABLE ${table}`);
      onStep(`${table} dropped`);
      db.exec(`ALTER TABLE ${table}_next RENAME TO ${table}`);
      if (last !== undefined) {
        db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(table);
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(table, last.seq);
      }
      onStep(`${table} renamed`);
    }
    db.exec(LOG_TRIGGERS);
    onStep("triggers made");
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
  return true;
}
