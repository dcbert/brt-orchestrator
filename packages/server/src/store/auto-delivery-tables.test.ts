import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sourceFile } from "@brt/testkit/sources";
import { allowProjectScope } from "./auto-delivery-tables.ts";
import { Store } from "./store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DISK = { timeout: 60_000 };
const AT = "2026-12-20T10:00:00.000Z";
const ADA = '{"login":"0a1b2c3d","name":"Ada"}';

// The two tables as the server before the project level made them: the first columns, the ones added later by ALTER
// TABLE, the triggers, and rows of every kind. The log has a gap in seq and a number above its last row.
function oldDatabase(): string {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-tables-"));
  dirs.push(dir);
  const path = join(dir, "db.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE auto_delivery_scopes (
  scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  max_changed_lines INTEGER,
  max_files INTEGER,
  protected_paths TEXT,
  merge_method TEXT,
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  PRIMARY KEY (scope, name)
);
CREATE TABLE settings_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('repo', 'workspace', 'stop')),
  name TEXT,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT
);
CREATE TRIGGER settings_log_no_update BEFORE UPDATE ON settings_log BEGIN SELECT RAISE(ABORT, 'settings_log is append-only'); END;
CREATE TRIGGER settings_log_no_delete BEFORE DELETE ON settings_log BEGIN SELECT RAISE(ABORT, 'settings_log is append-only'); END;
CREATE TRIGGER settings_log_no_replace BEFORE INSERT ON settings_log WHEN EXISTS (SELECT 1 FROM settings_log WHERE seq = NEW.seq) BEGIN SELECT RAISE(ABORT, 'settings_log is append-only'); END;
ALTER TABLE auto_delivery_scopes ADD COLUMN binding TEXT;
ALTER TABLE auto_delivery_scopes ADD COLUMN protection TEXT;
ALTER TABLE settings_log ADD COLUMN reason TEXT;`);
  const binding = JSON.stringify({ project: { forge: "github", host: "github.com", path: "acme/solar" }, machines: [{ id: "m1", enrolled_at: AT }], at: AT });
  const entry = db.prepare("INSERT INTO auto_delivery_scopes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  entry.run("repo", "solar", 1, 300, 7, '["docs/**"]', "merge", AT, ADA, binding, "[]");
  entry.run("repo", "web", 0, 400, 15, "[]", "merge", AT, ADA, null, null);
  entry.run("workspace", "ws", 1, null, null, null, null, AT, ADA, JSON.stringify({ machines: [{ id: "m1", enrolled_at: AT }], at: AT }), null);
  const line = db.prepare("INSERT INTO settings_log (seq, at, actor, scope, name, field, old_value, new_value, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  line.run(1, AT, ADA, "repo", "solar", "enabled", null, "true", null);
  line.run(2, AT, ADA, "stop", null, "stopped", "false", "true", null);
  line.run(5, AT, ADA, "workspace", "ws", "enabled", null, "true", "a “reason”\nwith two lines");
  db.exec("UPDATE sqlite_sequence SET seq = 9 WHERE name = 'settings_log'");
  db.close();
  return path;
}

const TABLES = ["auto_delivery_scopes", "settings_log"] as const;

function read(path: string) {
  const db = new DatabaseSync(path);
  const all = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
  const state = {
    rows: Object.fromEntries(TABLES.map((t) => [t, all(`SELECT * FROM ${t} ORDER BY rowid`)])),
    columns: Object.fromEntries(TABLES.map((t) => [t, all(`PRAGMA table_info(${t})`)])),
    triggers: all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'settings_log' ORDER BY name"),
    indexes: all("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'auto_delivery_scopes'"),
    last: all("SELECT seq FROM sqlite_sequence WHERE name = 'settings_log'"),
    tables: all("SELECT name, sql FROM sqlite_master WHERE name LIKE 'auto_delivery_scopes%' OR name LIKE 'settings_log%' AND type = 'table' ORDER BY name"),
  };
  db.close();
  return state;
}

function expectAppendOnly(path: string): void {
  const db = new DatabaseSync(path);
  expect(() => db.exec("UPDATE settings_log SET actor = 'x' WHERE seq = 1")).toThrow(/append-only/);
  expect(() => db.exec("DELETE FROM settings_log WHERE seq = 1")).toThrow(/append-only/);
  expect(() => db.exec(`INSERT OR REPLACE INTO settings_log (seq, at, actor, scope, field) VALUES (1, '${AT}', 'x', 'stop', 'stopped')`)).toThrow(/append-only/);
  db.close();
}

const takesProjects = (path: string): boolean => {
  const db = new DatabaseSync(path);
  db.exec("BEGIN");
  try {
    db.exec(`INSERT INTO auto_delivery_scopes (scope, name, enabled, changed_at, changed_by) VALUES ('project', 'p', 0, '${AT}', '{}')`);
    db.exec(`INSERT INTO settings_log (at, actor, scope, name, field) VALUES ('${AT}', '{}', 'project', 'p', 'enabled')`);
    return true;
  } catch {
    return false;
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
};

describe("the tables of an older server", () => {
  it("are made again to take projects, with every row, seq, column, index and trigger, once", DISK, () => {
    const path = oldDatabase();
    const before = read(path);
    expect(takesProjects(path)).toBe(false);
    new Store(path).close();
    const after = read(path);
    expect(after.rows).toEqual(before.rows);
    expect(after.columns).toEqual(before.columns);
    expect(after.triggers).toEqual(before.triggers.map((t) => ({ ...t })));
    expect(after.triggers).toHaveLength(3);
    expect(after.indexes).toHaveLength(before.indexes.length);
    // The next line does not take a number that was used before.
    expect(after.last).toEqual([{ seq: 9 }]);
    expect(after.tables.map((t) => t.name).filter((n) => String(n).endsWith("_next"))).toEqual([]);
    expect(takesProjects(path)).toBe(true);
    expectAppendOnly(path);

    const file = new DatabaseSync(path);
    const version = () => (file.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
    const first = version();
    new Store(path).close();
    expect(version()).toBe(first);
    file.close();
    expect(read(path)).toEqual(after);
  });

  it("reads the same setting and log through the store as the rows say", DISK, () => {
    const store = new Store(oldDatabase());
    expect(store.getSettings().auto_delivery).toMatchObject({ repos: { solar: { enabled: true, max_changed_lines: 300, binding: { machines: [{ id: "m1" }] } }, web: { enabled: false } }, workspaces: { ws: { enabled: true, binding: { machines: [{ id: "m1" }] } } } });
    expect(store.settingsLog({ limit: 10 }).map((e) => e.seq)).toEqual([5, 2, 1]);
    store.close();
  });

  it.each(["auto_delivery_scopes copied", "auto_delivery_scopes dropped", "auto_delivery_scopes renamed", "settings_log copied", "settings_log dropped", "settings_log renamed", "triggers made"])(
    "stay as they were, triggers too, when the server is killed after “%s”, and the next start does the whole step",
    DISK,
    (step) => {
      const path = oldDatabase();
      const before = read(path);
      const script = join(path, "..", "kill.ts");
      writeFileSync(
        script,
        `import { DatabaseSync } from "node:sqlite";
import { allowProjectScope } from ${JSON.stringify(pathToFileURL(sourceFile("server", "auto-delivery-tables.ts")).href)};
allowProjectScope(new DatabaseSync(${JSON.stringify(path)}), (step) => { if (step === ${JSON.stringify(step)}) process.kill(process.pid, "SIGKILL"); });
`,
      );
      expect(spawnSync(process.execPath, [script]).signal).toBe("SIGKILL");
      expect(read(path)).toEqual(before);
      expectAppendOnly(path);
      new Store(path).close();
      expect(read(path).rows).toEqual(before.rows);
      expect(takesProjects(path)).toBe(true);
      expectAppendOnly(path);
    },
  );

  it("a step that fails is rolled back on the open connection, and the next try does the whole step", DISK, () => {
    const path = oldDatabase();
    const before = read(path);
    const db = new DatabaseSync(path);
    const failing = (step: string) => {
      if (step === "settings_log dropped") throw new Error("disk full");
    };
    expect(() => allowProjectScope(db, failing)).toThrow("disk full");
    expect(db.isTransaction).toBe(false);
    expect(read(path)).toEqual(before);
    expect(allowProjectScope(db)).toBe(true);
    db.close();
    expect(read(path).rows).toEqual(before.rows);
    expect(takesProjects(path)).toBe(true);
    expectAppendOnly(path);
  });

  it("a new database has the same columns, and the rebuild copies every one of them", DISK, () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-tables-"));
    dirs.push(dir);
    const fresh = join(dir, "db.sqlite");
    new Store(fresh).close();
    const old = oldDatabase();
    new Store(old).close();
    expect(read(fresh).columns).toEqual(read(old).columns);
    expect(takesProjects(fresh)).toBe(true);
    expectAppendOnly(old);
  });
});
