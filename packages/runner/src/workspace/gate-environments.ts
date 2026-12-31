import { createHash } from "node:crypto";
import { constants, lstatSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { lstat, open, readFile, readdir, readlink } from "node:fs/promises";
import { join, posix } from "node:path";
import type { EnvironmentNote } from "@brt/protocol";
import { removeInside, type Removal } from "./guard.ts";

// The Python environments that the gates of a run made stay in its clone. Their files are compared between the end of
// one gate round and the start of the next one, so what the gates themselves write there never counts.

export const ENVIRONMENT_LIMITS = { files: 100_000, ms: 30_000 };
export type EnvironmentLimits = typeof ENVIRONMENT_LIMITS;
const SHOWN_FILES = 10;
const HASHED_AT_ONCE = 32;
const CHUNK = 1024 * 1024;
export const COMPILED = /(^|\/)__pycache__\/[^/]+\.pyc$/;

// What a file was: mode, size, inode, change time, and what it holds (a hash, or the target of a link).
type FileState = [mode: number, size: number, ino: number, ctime: number, holds: string];
type Files = Record<string, FileState>;
type Refused = NonNullable<EnvironmentNote["not_compared"]>;
// Per folder its files, or why they could not be read.
export type EnvironmentStates = Record<string, Files | Refused>;

class LimitError extends Error {}

const sameEntry = (a: FileState, stat: Stats) => a[0] === stat.mode && a[1] === stat.size && a[2] === stat.ino && a[3] === stat.ctimeMs;

async function contentOf(path: string, stat: Stats, until: number): Promise<string> {
  if (stat.isSymbolicLink()) return `-> ${await readlink(path)}`;
  if (!stat.isFile()) return "special";
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK, stat.size + 1));
    for (;;) {
      if (Date.now() > until) throw new LimitError();
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return hash.digest("base64");
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}

// `known`: an earlier state. A file with the same change time as there is not read again: a command cannot set that time.
async function filesOf(root: string, known: Files, until: number, limits: EnvironmentLimits): Promise<Files> {
  const files: Files = Object.create(null) as Files;
  const toRead: [string, Stats][] = [];
  let count = 0;
  const top = await lstat(root);
  const folders = top.isDirectory() ? [""] : [];
  if (!top.isDirectory()) toRead.push(["", top]);
  for (let dir = folders.pop(); dir !== undefined; dir = folders.pop()) {
    if (Date.now() > until) throw new LimitError();
    const names = (await readdir(join(root, dir), { withFileTypes: true })).flatMap((entry) => {
      const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (!entry.isDirectory()) return [rel];
      folders.push(rel);
      return [];
    });
    count += names.length;
    if (count > limits.files) throw new LimitError();
    const stats = await Promise.all(names.map((rel) => lstat(join(root, rel))));
    names.forEach((rel, i) => {
      const stat = stats[i] as Stats;
      const before = known[rel];
      if (before !== undefined && sameEntry(before, stat)) files[rel] = before;
      else toRead.push([rel, stat]);
    });
  }
  for (let i = 0; i < toRead.length; i += HASHED_AT_ONCE) {
    const batch = toRead.slice(i, i + HASHED_AT_ONCE);
    const holds = await Promise.all(batch.map(([rel, stat]) => contentOf(join(root, rel), stat, until)));
    batch.forEach(([rel, stat], n) => (files[rel] = [stat.mode, stat.size, stat.ino, stat.ctimeMs, holds[n] as string]));
  }
  return files;
}

const known = (state: EnvironmentStates[string] | undefined): Files => (typeof state === "object" ? state : {});
const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

async function readState(root: string, before: EnvironmentStates[string] | undefined, until: number, limits: EnvironmentLimits): Promise<Files | Refused> {
  try {
    return await filesOf(root, known(before), until, limits);
  } catch (err) {
    return err instanceof LimitError ? "too_large" : "unreadable";
  }
}

// Read after the gates of a round. A folder that is not there has no state.
export async function environmentStates(clone: string, folders: readonly string[], earlier: EnvironmentStates, limits = ENVIRONMENT_LIMITS): Promise<EnvironmentStates> {
  const until = Date.now() + limits.ms;
  const out: EnvironmentStates = {};
  for (const folder of folders) if (isThere(join(clone, folder))) out[folder] = await readState(join(clone, folder), earlier[folder], until, limits);
  return out;
}

const changedFiles = (before: Files, now: Files): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(now)])]
    .filter((rel) => {
      const a = before[rel];
      const b = now[rel];
      return a === undefined || b === undefined || a[0] !== b[0] || a[1] !== b[1] || a[4] !== b[4];
    })
    .sort();

// The files of `root` that are not as in `before`; `there`: they still exist.
export async function changedSinceState(root: string, before: Files, until: number, limits: EnvironmentLimits): Promise<{ rel: string; there: boolean }[] | Refused> {
  const now = await readState(root, before, until, limits);
  return typeof now === "string" ? now : changedFiles(before, now).map((rel) => ({ rel, there: now[rel] !== undefined }));
}

const RECORD = /\.dist-info\/RECORD$/;
const MAX_RECORD = 20 * 1024 * 1024;
// What Python or a gate can run. Logs and work folders of a tool (.tox/py/log, .tox/py/tmp) are not.
const RUNS = /(\.(py|pth|so|pyd|egg-link)|(^|\/)(bin|Scripts)\/[^/]+|(^|\/)pyvenv\.cfg)$/;
const WORK = /(^|\/)tmp\/|\.dist-info\//;

// Per file that an installer put there, the hash it wrote down. "": listed without one.
async function installerHashes(root: string, files: Files): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const record of Object.keys(files).filter((rel) => RECORD.test(rel))) {
    const [, size, , , holds] = files[record] as FileState;
    if (holds.startsWith("-> ") || size > MAX_RECORD) continue;
    const base = posix.dirname(posix.dirname(record));
    for (const line of (await readFile(join(root, record), "utf8")).split(/\r?\n/)) {
      const [, quoted, plain, hash] = /^(?:"((?:[^"]|"")*)"|([^,]*)),(?:sha256=)?([^,]*),/.exec(line) ?? [];
      const path = quoted?.replaceAll('""', '"') ?? plain;
      if (path) out.set(posix.normalize(posix.isAbsolute(path) ? posix.relative(root, path) : posix.join(base, path)), hash ?? "");
    }
  }
  return out;
}

/**
 * What changed in an environment while the gates of a round ran, and is not a normal install. The gates run the code of
 * the session, but they may also install: pip and uv write down the hash of each file, so a file with that hash is
 * fine, and so is one that is gone and in no list. `before`: undefined when the gates made the environment just now.
 */
async function writtenByGates(root: string, before: Files | undefined, now: Files): Promise<string[]> {
  const changed = changedFiles(before ?? {}, now).filter((rel) => !COMPILED.test(rel));
  if (changed.length === 0) return [];
  const hashes = await installerHashes(root, now);
  return changed.filter((rel) => {
    const file = now[rel];
    const listed = hashes.get(rel);
    if (file === undefined) return listed !== undefined;
    if (listed !== undefined) return listed !== "" && listed !== file[4].replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    return before !== undefined && RUNS.test(rel) && !WORK.test(rel);
  });
}

// Read after the gates of a round. `earlier`: the states after the round before.
export async function notesAfterGates(clone: string, earlier: EnvironmentStates, now: EnvironmentStates, notes: readonly EnvironmentNote[]): Promise<EnvironmentNote[]> {
  const out = new Map(notes.map((note) => [note.folder, note]));
  for (const [folder, files] of Object.entries(now)) {
    const before = earlier[folder];
    if (typeof files === "string" || typeof before === "string") continue;
    const written = await writtenByGates(join(clone, folder), before, files);
    if (written.length > 0) out.set(folder, noteOf(folder, written, out.get(folder)));
  }
  return [...out.values()];
}

function noteOf(folder: string, files: readonly string[], earlier: EnvironmentNote | undefined): EnvironmentNote {
  const all = [...new Set([...(earlier?.files ?? []), ...files])];
  return { folder, files: all.slice(0, SHOWN_FILES), ...(all.length > SHOWN_FILES || earlier?.more === true ? { more: true as const } : {}), ...(earlier?.not_compared === undefined ? {} : { not_compared: earlier.not_compared }) };
}

/**
 * Compares the environments with `states`, before the gates of a round use them. `notes`: what earlier rounds found. It
 * stays, because the gates still use the changed files, until the folder is gone and the gates make a new one.
 * Python writes compiled files (__pycache__) whenever a session runs something. They are removed and not named: Python
 * makes them again from the source, so nothing that a session put there is used.
 */
export async function compareEnvironments(
  clone: string,
  folders: readonly string[],
  states: EnvironmentStates,
  notes: readonly EnvironmentNote[],
  removal: Removal,
  limits = ENVIRONMENT_LIMITS,
): Promise<EnvironmentNote[]> {
  const until = Date.now() + limits.ms;
  const out: EnvironmentNote[] = [];
  for (const folder of folders) {
    const root = join(clone, folder);
    if (!isThere(root)) continue;
    const earlier = notes.find((note) => note.folder === folder);
    const refuse = (why: Refused) => out.push({ ...(earlier ?? { folder, files: [] }), not_compared: why });
    const before = states[folder];
    if (before === undefined) refuse("no_state");
    else if (typeof before === "string") refuse(before);
    else {
      const now = await readState(root, before, until, limits);
      if (typeof now === "string") {
        refuse(now);
        continue;
      }
      const changed = changedFiles(before, now);
      const compiled = changed.filter((rel) => COMPILED.test(rel));
      const kept = new Set<string>();
      for (const dir of new Set(compiled.filter((rel) => now[rel] !== undefined).map((rel) => rel.slice(0, rel.lastIndexOf("/"))))) if (!removeInside(clone, `${folder}/${dir}`, removal)) kept.add(dir);
      const named = changed.filter((rel) => !COMPILED.test(rel) || kept.has(rel.slice(0, rel.lastIndexOf("/"))));
      if (named.length > 0 || earlier !== undefined) out.push(noteOf(folder, named, earlier));
    }
  }
  return out;
}

export function readEnvironmentStates(file: string): EnvironmentStates {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as EnvironmentStates;
  } catch {
    return {};
  }
}

export function writeEnvironmentStates(file: string, states: EnvironmentStates): void {
  try {
    writeFileSync(`${file}.new`, JSON.stringify(states), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  } catch (err) {
    // An older state would name what the gates of this round wrote.
    rmSync(file, { force: true });
    throw err;
  }
}
