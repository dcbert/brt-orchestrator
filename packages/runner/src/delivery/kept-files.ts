import { closeSync, constants, lstatSync, lutimesSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The files of kept changes are removed some days after they were made. Each has a record beside it with that date, so a
// restart or another setting does not shorten a time that the page of a run already shows.

const DAY = 86_400_000;
// No file was kept before this day: an earlier time comes from a clock that was not set, and is not believed.
const EARLIEST = Date.UTC(2026, 11, 1);
const PATCH_START = /^From [0-9a-f]{40,64} Mon Sep 17 00:00:00 2001\n/;

const recordFile = (patch: string): string => `${patch}.json`;

const lstat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

interface Dates {
  made_at: number;
  expires_at: number;
  // The first sweep that found the date passed.
  due_since: number | null;
}

function writeRecord(patch: string, { made_at, expires_at, due_since }: Dates): string {
  const iso = (time: number): string => new Date(time).toISOString();
  const path = recordFile(patch);
  const part = `${path}.part`;
  rmSync(part, { force: true });
  writeFileSync(part, `${JSON.stringify({ made_at: iso(made_at), expires_at: iso(expires_at), ...(due_since === null ? {} : { due_since: iso(due_since) }) })}\n`, { mode: 0o600, flag: "wx" });
  renameSync(part, path);
  return iso(expires_at);
}

const newRecord = (now: number, days: number): Dates => ({ made_at: now, expires_at: now + days * DAY, due_since: null });

// Only a date as this file writes it.
function time(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value ? parsed : null;
}

// null: no record, or one that cannot be believed.
function readRecord(patch: string): Dates | null {
  try {
    const stat = lstat(recordFile(patch));
    if (!stat?.isFile() || stat.size > 1024) return null;
    const read = JSON.parse(readFileSync(recordFile(patch), "utf8")) as { [key: string]: unknown };
    const made_at = time(read.made_at);
    const expires_at = time(read.expires_at);
    if (made_at === null || expires_at === null || made_at < EARLIEST || expires_at <= made_at) return null;
    return { made_at, expires_at, due_since: time(read.due_since) };
  } catch {
    return null;
  }
}

/** For a file that is about to be put at `patch`. undefined: it gets no date. */
export function recordExpiry(patch: string, days: number | null, now = Date.now()): string | undefined {
  if (days !== null && now >= EARLIEST) return writeRecord(patch, newRecord(now, days));
  // A record of an earlier try would give this file its date.
  if (lstat(recordFile(patch))?.isFile()) rmSync(recordFile(patch));
  return undefined;
}

// A file that a crash cut short holds only a part of `start`, or nothing.
function beginsAs(path: string, start: string): boolean {
  const read = head(path);
  return read.startsWith(start) || start.startsWith(read);
}

function head(path: string): string {
  const start = Buffer.alloc(100);
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return start.toString("latin1", 0, readSync(file, start, 0, start.length, 0));
  } finally {
    closeSync(file);
  }
}

function sweepFile(patch: string, days: number, now: number): void {
  const beside = lstat(recordFile(patch));
  // Not a file of BRT: neither it nor the file beside it is touched.
  if (beside !== undefined && !beside.isFile()) return;
  const stat = lstat(patch);
  if (stat === undefined) {
    if (readRecord(patch) !== null) rmSync(recordFile(patch));
    return;
  }
  if (!stat.isFile() || !PATCH_START.test(head(patch))) return;
  const record = readRecord(patch);
  // A file of an older version, a record that cannot be believed, or one from a time when the file was not made (the
  // clock was wrong): the time of the file starts now.
  if (record === null || Math.abs(record.made_at - stat.mtimeMs) > 2 * DAY) {
    // The clock is behind the file, for example before the time sync: a date from now would end too early.
    if (stat.mtimeMs - now > 2 * DAY) return;
    lutimesSync(patch, new Date(now), new Date(now));
    return void writeRecord(patch, newRecord(now, days));
  }
  if (now < record.expires_at) {
    if (record.due_since !== null) writeRecord(patch, { ...record, due_since: null });
    return;
  }
  // Removed only a day after it was first found due: one sweep with a clock far ahead removes nothing.
  const since = record.due_since;
  if (since === null || since > now || since < record.expires_at) return void writeRecord(patch, { ...record, due_since: now });
  if (now - since < DAY) return;
  rmSync(patch);
  rmSync(recordFile(patch));
}

// What a crash left while a file or its record was written.
function sweepPart(path: string, now: number): void {
  const stat = lstat(path);
  if (!stat?.isFile() || now - stat.mtimeMs <= DAY) return;
  if (beginsAs(path, path.endsWith(".json.part") ? '{"made_at":' : "From ")) rmSync(path);
}

export function sweepKept(stateDir: string, days: number | null, warn: (message: string) => void, now = Date.now()): void {
  if (days === null || now < EARLIEST) return;
  const folder = join(stateDir, "kept");
  const failed = (what: string, error: unknown): void => warn(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  try {
    if (!lstat(folder)?.isDirectory()) return;
    const names = readdirSync(folder);
    for (const name of names.filter((n) => /\.patch(\.json)?\.part$/.test(n))) {
      try {
        sweepPart(join(folder, name), now);
      } catch (error) {
        failed(`the leftover ${name} could not be removed`, error);
      }
    }
    for (const name of new Set(names.flatMap((n) => /^(.+\.patch)(\.json)?$/.exec(n)?.[1] ?? []))) {
      try {
        sweepFile(join(folder, name), days, now);
      } catch (error) {
        failed(`the kept change ${name} could not be removed`, error);
      }
    }
  } catch (error) {
    failed("the kept changes could not be read", error);
  }
}
