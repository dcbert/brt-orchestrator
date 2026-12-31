// The part of deploy/database.sh that runs inside the orchestrator container, next to the database of BRT_DB.
//   backup       the database files as a tar on stdout
//   check        is the tar on stdin a database that can be restored
//   stage <id>   unpack the tar of stdin beside the database, check it and run after-restore on that copy
//   swap <id>    put the staged copy in the place of the database, as one rename
//   state <id>   did the swap happen: unchanged, partly, swapped or unknown
//   clean <id>   remove the staged copy
// A restore is stage and then swap, each started by the script. So a stage that goes on after its client is gone
// never touches the database.
import { spawnSync, type StdioOptions } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const database = process.env.BRT_DB || "/data/orchestrator.sqlite";
const folder = dirname(database);
const name = basename(database);
const SIDE = ["-wal", "-shm", "-journal"] as const;

class Refused extends Error {}

function tar(args: string[], stdio: StdioOptions): void {
  if (spawnSync("tar", args, { stdio }).status !== 0) throw new Refused("tar failed, see its message above");
}

// An archive that was cut between two files unpacks without an error, but it has lost its end blocks.
function spool(file: string): void {
  const out = openSync(file, "wx", 0o600);
  const chunk = Buffer.alloc(1 << 20);
  for (;;) {
    let size;
    try {
      size = readSync(0, chunk);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") continue;
      throw error;
    }
    if (size === 0) break;
    for (let at = 0; at < size; ) at += writeSync(out, chunk, at, size - at);
  }
  closeSync(out);
  const end = Buffer.alloc(1024);
  const fd = openSync(file, "r");
  const length = fstatSync(fd).size;
  const whole = length >= end.length && readSync(fd, end, 0, end.length, length - end.length) === end.length && end.every((byte) => byte === 0);
  closeSync(fd);
  if (!whole) throw new Refused(length === 0 ? "the backup is empty" : "the backup is cut off: the end of the archive is missing");
}

// Everything that is in the -wal file goes into the main file, and the -wal file goes away.
function oneFile(db: DatabaseSync): void {
  if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") throw Object.assign(new Error("database is locked"), { errcode: 5 });
}

// Unpacks the tar of stdin into `into` and gives the path of a checked database in one file.
function unpack(into: string): string {
  const archive = join(into, "backup.tar");
  spool(archive);
  const files = join(into, "files");
  mkdirSync(files);
  tar(["-C", files, "-xf", archive], ["ignore", "inherit", "inherit"]);
  // Before anything opens them: SQLite would follow a link to a file outside the backup.
  for (const entry of readdirSync(files)) {
    if (!lstatSync(join(files, entry)).isFile()) throw new Refused(`the backup holds ${entry}, which is not a regular file`);
  }
  const file = join(files, name);
  if (!existsSync(file)) throw new Refused(`the backup has no ${name}`);
  try {
    const db = new DatabaseSync(file);
    try {
      const result = db.prepare("PRAGMA integrity_check").all();
      if (result.length !== 1 || result[0]?.integrity_check !== "ok") throw new Refused("SQLite finds the database of the backup damaged");
      const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('runs', 'events')").get();
      if (tables?.n !== 2) throw new Refused("the database of the backup is not one of this server");
      oneFile(db);
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused(`SQLite cannot read the database of the backup: ${(error as Error).message}`);
  }
  chmodSync(file, 0o600);
  return file;
}

const main = fileURLToPath(new URL("../packages/server/src/main.ts", import.meta.url));

// The staged copy gets everything after-restore does before it can be the database. So an interrupted restore never
// leaves old logins or old delivery switches in place.
function stage(id: string): void {
  for (const entry of readdirSync(folder)) {
    if (entry.startsWith("restore-")) rmSync(join(folder, entry), { recursive: true, force: true });
  }
  const into = join(folder, `restore-${id}`);
  mkdirSync(into, { mode: 0o700 });
  try {
    const file = unpack(into);
    const after = spawnSync(process.execPath, [main, "after-restore"], { env: { ...process.env, BRT_DB: file }, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
    if (after.status !== 0) throw new Refused("after-restore failed on the copy of the backup");
    const db = new DatabaseSync(file);
    try {
      oneFile(db);
    } finally {
      db.close();
    }
    writeFileSync(join(into, "report.txt"), after.stdout.replaceAll(file, database));
  } catch (error) {
    rmSync(into, { recursive: true, force: true });
    throw error;
  }
}

// Holds the database for this process alone, until the connection closes. null: it cannot be read, so there is nothing
// to hold and its files are kept as they are.
function hold(): DatabaseSync | null {
  if (!existsSync(database)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(database);
    db.exec("PRAGMA busy_timeout = 2000");
    oneFile(db);
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db?.close();
    // SQLITE_BUSY and SQLITE_LOCKED, with their extended codes.
    if ([5, 6].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff)) throw new Refused("a server is using the database. Stop it and restore again");
    return null;
  }
}

const asideOf = (id: string): string | undefined => readdirSync(folder).find((entry) => entry.startsWith("before-restore-") && entry.endsWith(`_${id}`));

// The staged copy takes the place of the database, which stays in a folder beside it. The rename is the last step.
function swap(id: string): void {
  const into = join(folder, `restore-${id}`);
  const file = join(into, "files", name);
  if (!existsSync(file)) throw new Refused("there is no staged copy to put in place");
  const aside = join(folder, `before-restore-${new Date().toISOString().replaceAll(":", "-")}_${id}`);
  mkdirSync(aside, { mode: 0o700 });
  // Copied before anything opens the database: SQLite can delete a -wal file that it cannot use.
  const sides = SIDE.filter((end) => existsSync(database + end));
  let db: DatabaseSync | null = null;
  try {
    for (const end of sides) copyFileSync(database + end, join(aside, name + end));
    db = hold();
    for (const end of sides) {
      // Readable: all of it is in the main file now. Not readable: the old files must not sit beside the new one.
      if (db) rmSync(join(aside, name + end), { force: true });
      else rmSync(database + end, { force: true });
    }
    if (existsSync(database)) linkSync(database, join(aside, name));
    renameSync(file, database);
  } catch (error) {
    for (const end of sides) {
      if (!existsSync(database + end) && existsSync(join(aside, name + end))) copyFileSync(join(aside, name + end), database + end);
    }
    rmSync(aside, { recursive: true, force: true });
    db?.close();
    throw error;
  }
  process.stdout.write(readFileSync(join(into, "report.txt"), "utf8"));
  console.log(`the database is restored. The one from before is in ${aside}`);
  db?.close();
}

function state(id: string): string {
  const into = join(folder, `restore-${id}`);
  if (!existsSync(into)) return "unknown";
  if (!existsSync(join(into, "files", name))) return "swapped";
  const aside = asideOf(id);
  return aside !== undefined && SIDE.some((end) => existsSync(join(folder, aside, name + end)) && !existsSync(database + end)) ? "partly" : "unchanged";
}

function check(): void {
  // In the container, not in the volume: an interrupted check leaves nothing behind.
  const into = mkdtempSync(join(tmpdir(), "check-"));
  try {
    unpack(into);
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
}

const [action, id = ""] = process.argv.slice(2);
const idGiven = /^[0-9-]+$/.test(id);
try {
  if (action === "backup") {
    if (!existsSync(database)) throw new Refused(`there is no database at ${database}`);
    tar(["-C", folder, "-cf", "-", ...["", ...SIDE].map((end) => name + end).filter((file) => existsSync(join(folder, file)))], ["ignore", "inherit", "inherit"]);
  } else if (action === "check") {
    check();
  } else if (action === "stage" && idGiven) {
    stage(id);
  } else if (action === "swap" && idGiven) {
    swap(id);
  } else if (action === "state" && idGiven) {
    console.log(state(id));
  } else if (action === "clean" && idGiven) {
    rmSync(join(folder, `restore-${id}`), { recursive: true, force: true });
  } else {
    throw new Refused("usage: database.ts backup|check|stage <id>|swap <id>|state <id>|clean <id>");
  }
} catch (error) {
  console.error(error instanceof Refused ? `refused: ${error.message}` : error);
  process.exitCode = 1;
}
