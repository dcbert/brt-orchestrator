import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "@brt/protocol";
import { removeInside, type Removal } from "./guard.ts";
import { freshIndex, hiddenFields, newlyIgnored } from "./diff.ts";

type DiffCaptured = Extract<Event, { type: "diff.captured" }>;
type Hidden = Pick<DiffCaptured, "ignored" | "ignored_incomplete">;

const MAX_ENTRIES = 200_000;
const MAX_FOLDERS = 50;
const NOT_WALKED: ReadonlySet<string> = new Set([".git", "node_modules"]);

// A tool that makes such a file (pytest, mypy, ruff, tox) hides its whole folder with it, so no part of a change is in there.
function hidesItself(folder: string): boolean {
  const path = join(folder, ".gitignore");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4096) return false;
    const rules = readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "" && !line.startsWith("#"));
    return rules.length === 1 && rules[0] === "*";
  } catch {
    return false;
  }
}

// Every folder below `root`. null: too many entries, so what the gates make cannot be told apart.
export function foldersIn(root: string, limit = MAX_ENTRIES): Set<string> | null {
  const found = new Set<string>();
  const open = [""];
  let seen = 0;
  for (let rel = open.pop(); rel !== undefined; rel = open.pop()) {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    seen += entries.length;
    if (seen > limit) return null;
    for (const entry of entries) {
      if (!entry.isDirectory() || NOT_WALKED.has(entry.name)) continue;
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      found.add(path);
      open.push(path);
    }
  }
  return found;
}

// The environment of Python (venv) or of tox and nox. It stays: the gates use it, and making it again takes minutes and
// the network. gate-environments.ts compares it.
function isEnvironment(folder: string): boolean {
  const has = (dir: string) => lstatSync(join(dir, "pyvenv.cfg"), { throwIfNoEntry: false }) !== undefined;
  try {
    return has(folder) || readdirSync(folder, { withFileTypes: true }).some((entry) => entry.isDirectory() && has(join(folder, entry.name)));
  } catch {
    return true;
  }
}

/**
 * The folders that the gates of the baseline made on the base commit, before any agent worked, and that hide themselves.
 * The gates can make them again at any time. `before`: foldersIn from right before those gates.
 */
export function gateCaches(root: string, before: ReadonlySet<string> | null): string[] {
  const after = before === null ? null : foldersIn(root);
  if (before === null || after === null) return [];
  return [...after].filter((rel) => !before.has(rel) && hidesItself(join(root, rel)) && !isEnvironment(join(root, rel))).sort().slice(0, MAX_FOLDERS);
}

// The environments that the gates of the baseline made. A folder of tox or nox stands for the environments in it.
export function gateEnvironments(root: string, before: ReadonlySet<string> | null): string[] {
  const after = before === null ? null : foldersIn(root);
  if (before === null || after === null) return [];
  const found = new Set<string>();
  for (const rel of after) {
    if (before.has(rel) || lstatSync(join(root, rel, "pyvenv.cfg"), { throwIfNoEntry: false }) === undefined) continue;
    const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    found.add(parent !== "" && !before.has(parent) && hidesItself(join(root, parent)) ? parent : rel);
  }
  const inside = (rel: string) => [...found].some((other) => rel.startsWith(`${other}/`));
  return [...found].filter((rel) => !inside(rel)).sort().slice(0, MAX_FOLDERS);
}

// The state of the files of a folder. The change time (ctime) counts, because a command cannot set it as it likes.
function stateOf(folder: string): string {
  const hash = createHash("sha256");
  const open = [folder];
  try {
    for (let dir = open.pop(); dir !== undefined; dir = open.pop()) {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) open.push(path);
        const stat = lstatSync(path);
        hash.update(`${JSON.stringify(path)} ${stat.ino} ${stat.size} ${stat.ctimeMs}\n`);
      }
    }
    return hash.digest("hex");
  } catch {
    return "absent";
  }
}

// Read after the gates of a round, so that the next round can say whether the files changed since.
export const cacheStates = (clone: string, caches: readonly string[] | undefined): Record<string, string> =>
  Object.fromEntries((caches ?? []).map((rel) => [rel, stateOf(join(clone, rel))]));

/**
 * A session can write into such a folder too, and nobody would see it. So it is not only left out of the warning: it is
 * removed before the gates run. `hidden`: what new ignore rules hide after that. `changed`: the removed folders whose
 * files changed after the gates of the last round. undefined: nothing was removed.
 */
export async function withoutGateCaches(
  clone: string,
  captured: DiffCaptured,
  caches: readonly string[] | undefined,
  states: Readonly<Record<string, string>> | undefined,
  removal: Removal,
  compared: readonly string[] = [],
): Promise<{ hidden: Hidden; removed: string[]; changed: string[] } | undefined> {
  if (captured.tree === undefined || (captured.ignored === undefined && captured.ignored_incomplete !== true)) return undefined;
  const hides = (rel: string) => captured.ignored_incomplete === true || captured.ignored?.some((path) => path.startsWith(`${rel}/`)) === true;
  const changed: string[] = [];
  const removed = (caches ?? []).filter((rel) => {
    if (!hides(rel) || !hidesItself(join(clone, rel))) return false;
    const state = stateOf(join(clone, rel));
    if (!removeInside(clone, rel, removal)) return false;
    if (states?.[rel] !== undefined && states[rel] !== state) changed.push(rel);
    return true;
  });
  if (removed.length === 0) return undefined;
  const index = await freshIndex(clone, captured.tree, removal.run_dir);
  try {
    return { hidden: hiddenFields(await newlyIgnored(clone, captured.base_sha, index.env, index.remove, undefined, compared)), removed, changed };
  } finally {
    rmSync(index.remove, { recursive: true, force: true });
  }
}
