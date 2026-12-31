import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { SANDBOX_MASKS } from "./workspace.ts";

/**
 * Files in a clone that make git or Claude Code run a command when the runner (outside any sandbox) works in the
 * clone again: git config (filters, credential helpers, ssh command), hooks and attributes in .git; settings,
 * hooks, agents and skills in .claude and the MCP config. Setup and gate commands must not change them.
 */
export const GIT_GUARDED = [
  ".git/config",
  ".git/config.worktree",
  ".git/commondir",
  ".git/hooks",
  ".git/info/attributes",
  ".git/info/exclude",
  ".git/info/sparse-checkout",
  ".git/objects/info/alternates",
  // A replace ref changes what a commit holds, so a diff against the base could hide files; grafts and shallow
  // change its parents. The runner's git ignores replace refs (GIT_NO_REPLACE_OBJECTS); a change still means a
  // command tried.
  ".git/info/grafts",
  ".git/shallow",
  ".git/refs/replace",
];
// Sessions may never write these (policy.ts); a change means a command did.
export const SETTINGS_GUARDED = [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"];
// Workspace runs: the instructions of a clone, which Claude Code loads when a later session reads in that clone.
export const INSTRUCTIONS_GUARDED = ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"];

const MAX_ENTRIES = 5_000;
const MAX_DEPTH = 16;
const MAX_BYTES = 32 * 1024 * 1024;

// While collectLimits runs: which limit of a walk or a snapshot was hit. The checks stay synchronous, so a module
// variable is enough.
let limitsHit: Set<string> | null = null;
export const HASH_ENTRIES_LIMIT = `a guarded path has more than ${MAX_ENTRIES} entries, so it counts as changed`;
export const HASH_BYTES_LIMIT = `a guarded path holds more than ${MAX_BYTES / 1024 / 1024} MiB of files, so it counts as changed`;
export const HASH_DEPTH_LIMIT = `a guarded path has folders more than ${MAX_DEPTH} levels deep, so it counts as changed`;
export const isHashLimit = (limit: string): boolean => limit === HASH_ENTRIES_LIMIT || limit === HASH_BYTES_LIMIT || limit === HASH_DEPTH_LIMIT;
// For a message that says what changed: the hash limits among `limits`, which make a path count as changed.
export function limitNote(limits: readonly string[]): string {
  const over = limits.filter(isHashLimit);
  return over.length > 0 ? ` (${over.join("; ")})` : "";
}

// A limit hit inside a nested collectLimits is also a limit of the outer one.
export function collectLimits<T>(check: () => T): { result: T; limits: string[] } {
  const outer = limitsHit;
  const hit = new Set<string>();
  limitsHit = hit;
  try {
    return { result: check(), limits: [...hit].sort() };
  } finally {
    limitsHit = outer;
    for (const limit of hit) outer?.add(limit);
  }
}

interface Budget {
  entries: number;
  bytes: number;
  // A limit was hit while the current path was described.
  over: boolean;
}

const newBudget = (): Budget => ({ entries: 0, bytes: 0, over: false });

function overLimit(budget: Budget, limit: string): void {
  budget.over = true;
  limitsHit?.add(limit);
}

// The real paths of the link targets of one guarded path: those being described now (a link back into one is a
// loop) and those described completely (described once is enough). A target is done only when nothing stopped it.
interface Links {
  following: Set<string>;
  done: Set<string>;
  leftOut?: string | undefined;
}

const CHUNK = 64 * 1024;

// The sha256 of a regular file, read with the budget as the bound: a link can lead to a file that never ends
// (/proc/self/pagemap) or to a FIFO. null: past the budget.
function hashFile(path: string, follow: boolean, budget: Budget): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW));
  } catch {
    return "unreadable";
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return `not a regular file ${info.mode.toString(8)}`;
    if (budget.bytes + info.size > MAX_BYTES) return null;
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(CHUNK);
    for (;;) {
      if (budget.bytes > MAX_BYTES) return null;
      const read = readSync(fd, chunk, 0, CHUNK, null);
      if (read === 0) return hash.digest("hex");
      budget.bytes += read;
      if (budget.bytes > MAX_BYTES) return null;
      hash.update(chunk.subarray(0, read));
    }
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

function describe(path: string, name: string, budget: Budget, depth: number, out: string[], follow: boolean, links: Links): void {
  if (budget.entries++ > MAX_ENTRIES) {
    out.push(`! too many entries`);
    overLimit(budget, HASH_ENTRIES_LIMIT);
    return;
  }
  let info: Stats;
  try {
    info = follow ? statSync(path) : lstatSync(path);
  } catch {
    out.push(`- ${name}`);
    return;
  }
  if (!follow && info.isSymbolicLink()) {
    let target = "";
    try {
      target = readlinkSync(path);
    } catch {
      // Gone meanwhile.
    }
    out.push(`L ${name} -> ${target}`);
    // Claude Code and git read through the link, at any depth, so what it points at counts too: a link into a
    // writable cache outside the clone is checked like a folder of the clone.
    let real: string | undefined;
    try {
      real = realpathSync(path);
    } catch {
      // Dangling: describe says so.
    }
    if (real !== undefined && (links.following.has(real) || links.done.has(real))) {
      out.push(`! seen ${name}@`);
      return;
    }
    if (real !== undefined) links.following.add(real);
    describe(path, `${name}@`, budget, depth, out, true, links);
    if (real === undefined) return;
    links.following.delete(real);
    if (!budget.over) links.done.add(real);
    return;
  }
  if (info.isDirectory()) {
    out.push(`D ${name}`);
    let names: string[] = [];
    try {
      names = readdirSync(path).sort();
    } catch {
      out.push(`! unreadable ${name}`);
    }
    if (depth >= MAX_DEPTH && names.length > 0) {
      overLimit(budget, HASH_DEPTH_LIMIT);
      return;
    }
    for (const child of names) if (`${name}/${child}` !== links.leftOut) describe(join(path, child), `${name}/${child}`, budget, depth + 1, out, false, links);
    return;
  }
  // The session sandbox leaves an empty file where it kept a missing name read-only (.git/config.worktree). For git
  // an empty one of these files says what a missing one says.
  if (info.isFile() && info.size === 0 && depth === 0 && !follow) {
    out.push(`- ${name}`);
    return;
  }
  if (info.isFile()) {
    const digest = hashFile(path, follow, budget);
    if (digest === null) {
      overLimit(budget, HASH_BYTES_LIMIT);
      return;
    }
    out.push(`F ${name} ${info.size} ${digest} ${(info.mode & 0o7777).toString(8)}`);
    return;
  }
  out.push(`O ${name} ${info.mode.toString(8)}`);
}

const OVER_LIMIT = "over a limit of the check ";

/**
 * One hash per guarded path: names, kinds, link targets, what each link points at, and contents. A path at the top
 * of the clone (the top-level .claude, .mcp.json) has a budget of its own; the deeper paths share one, and the deeper
 * instruction files share another, so that many new ones (a package install) cannot push a .claude that existed
 * past its budget. A path that goes past its budget is not known completely, so its hash differs in every
 * snapshot: it counts as changed.
 */
export function snapshot(clone: string, paths: readonly string[], leftOut?: string): Record<string, string> {
  const result: Record<string, string> = {};
  const deeper = newBudget();
  const instructions = newBudget();
  for (const rel of paths) {
    const name = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
    const budget = !rel.includes("/") ? newBudget() : NESTED_INSTRUCTIONS.includes(name) ? instructions : deeper;
    budget.over = false;
    const lines: string[] = [];
    describe(join(clone, rel), rel, budget, 0, lines, false, { following: new Set(), done: new Set(), leftOut });
    result[rel] = budget.over ? `${OVER_LIMIT}${randomUUID()}` : createHash("sha256").update(lines.join("\n")).digest("hex");
  }
  return result;
}

export function changedPaths(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys({ ...before, ...after })
    .filter((key) => before[key] !== after[key])
    .sort();
}

const MAX_GIT_ENTRIES = 200_000;
export const gitLinksLimit = (limit: number): string => `.git (more than ${limit} entries, not all checked)`;

/**
 * Entries of the clone's .git that would lead a write of the runner's own git (outside every sandbox) to a file
 * outside the clone: any link (git follows one at an object folder, a reflog or an index it writes), and a file
 * with a second hard link outside objects/ (git appends to a reflog in place). A general shell can make both. Loose
 * objects are never written in place, and a clone made with --local hard-links them, so they may have several links.
 * Paths relative to the clone.
 */
export function gitLinks(clone: string, limit = MAX_GIT_ENTRIES): string[] {
  const found: string[] = [];
  const stack = [".git"];
  let entries = 0;
  if (lstatSync(join(clone, ".git"), { throwIfNoEntry: false })?.isSymbolicLink()) return [".git"];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    let list;
    try {
      list = readdirSync(join(clone, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of list) {
      // What is beyond the limit is not known, so the clone is not trusted.
      if (++entries > limit) return [...found.sort(), gitLinksLimit(limit)];
      const child = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) found.push(child);
      else if (entry.isDirectory()) {
        if (child !== ".git/objects/pack") stack.push(child);
      } else if (!child.startsWith(".git/objects/") && (lstatSync(join(clone, child), { throwIfNoEntry: false })?.nlink ?? 1) > 1) found.push(child);
    }
  }
  return found.sort();
}

export const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

// The names that BRT protects in every folder of a run, and those that Claude Code adds in the working folder.
const PROTECTED_NAMES: ReadonlySet<string> = new Set([".git", ".mcp.json", ...INSTRUCTIONS_GUARDED]);
const PROTECTED_AT_ROOT: ReadonlySet<string> = new Set([...PROTECTED_NAMES, ...SANDBOX_MASKS]);

/**
 * The session sandbox puts an empty file with mode 444 in place of each missing name that a command may not make, and
 * takes it away after the command. A command that is ended with its session leaves them: the guard then reads them as
 * new files, and an empty settings.json stops the next session. This lists such files in `folders` (relative to root, ""
 * is root itself) and in the .claude of each, relative to root. Only names that a session cannot write, so an empty file
 * that an agent made is never in the list. No link is followed on the way. A file of the repo can look the same, so the
 * caller compares with the list from before the session.
 */
export function sandboxLeftovers(root: string, folders: readonly string[]): string[] {
  const found = new Set<string>();
  const isFolder = (rel: string): boolean => {
    const parts = rel === "" ? [] : rel.split("/");
    return [root, ...parts.map((_, index) => join(root, ...parts.slice(0, index + 1)))].every((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true);
  };
  const look = (rel: string, wanted: (name: string) => boolean): void => {
    if (!isFolder(rel)) return;
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (!entry.isFile() || !wanted(entry.name)) continue;
      const info = lstatSync(join(root, rel, entry.name), { throwIfNoEntry: false });
      if (info?.isFile() && info.size === 0 && (info.mode & 0o7777) === 0o444) found.add(rel === "" ? entry.name : `${rel}/${entry.name}`);
    }
  };
  for (const folder of folders) {
    look(folder, (name) => (folder === "" ? PROTECTED_AT_ROOT : PROTECTED_NAMES).has(name));
    look(folder === "" ? ".claude" : `${folder}/.claude`, () => true);
  }
  return [...found].sort();
}

// The sandbox binds .claude read-only, which needs a folder there. An empty folder never shows in a git diff.
export function ensureClaudeFolder(clone: string): void {
  if (!exists(join(clone, ".claude"))) mkdirSync(join(clone, ".claude"));
}

// Above this many entries the walk for .claude folders stops; the state then records that it is incomplete.
export const MAX_CLAUDE_WALK = 1_000_000;
// The entries behind linked folders that lead out of the clone, together (a link to / would else take seconds).
export const MAX_LINKED_WALK = 50_000;
const WALK_STOPPED = "(the walk stopped at its limit";
export const WALK_INCOMPLETE = `${WALK_STOPPED})`;
// The same key for the walk of one clone of a workspace run, `rel` being its path below ws/.
export const walkIncompleteIn = (rel: string): string => `${WALK_STOPPED} in ${rel})`;
// The key of a folder below the clone that the walk could not list. It counts as a change in every check, also when
// it was there before: what it holds is not known. The same for a linked folder that leads out of the clone and
// holds more than the walk looks at; the key names the link in the clone, never the place it leads to.
const UNREADABLE = "(a folder the runner cannot list: ";
const LINKED_TOO_LARGE = "(a linked folder with too many entries to check: ";
export const unreadableKey = (rel: string): string => `${UNREADABLE}${rel})`;
export const linkedTooLargeKey = (rel: string): string => `${LINKED_TOO_LARGE}${rel})`;
const unknownPrefix = (key: string): string | undefined => [UNREADABLE, LINKED_TOO_LARGE].find((prefix) => key.startsWith(prefix));
export const isUnreadable = (key: string): boolean => unknownPrefix(key) !== undefined;
// A key of the state of a clone at `prefix` below ws/, as a key of the state of the workspace run.
export function keyBelow(prefix: string, key: string): string {
  if (key === WALK_INCOMPLETE) return walkIncompleteIn(prefix);
  const known = unknownPrefix(key);
  if (known === undefined) return `${prefix}/${key}`;
  const rel = key.slice(known.length, -1);
  return `${known}${rel === "." ? prefix : `${prefix}/${rel}`})`;
}
// Keys of a state that name no path.
export const isMarker = (key: string): boolean => key.startsWith(WALK_STOPPED) || isUnreadable(key);

// Instruction files that Claude Code loads from a folder below its cwd when a session reads a file in it or below it
// (measured with Claude Code 2.1.346, with the Read tool and with cat in Bash). AGENTS.md there is not loaded.
export const NESTED_INSTRUCTIONS = ["claude.md", "claude.local.md"];

/**
 * Every entry named .claude (any case, any depth; folder, file or link) below the clone, and every CLAUDE.md and
 * CLAUDE.local.md (any case) in a folder below the clone's root, relative to it, with the path through the link where
 * it lies behind a linked folder. Does not look into .git or into a .claude folder.
 * A linked folder is walked when it leads to a folder that the walk would not reach otherwise (outside the clone, or
 * in a .git): Claude Code reads through the link. What lies behind such links has a smaller budget
 * (`linkedLimit` entries together); past it the walk stops at once and `linked_too_large` names the link in the clone.
 * node_modules is walked too: a package's .claude folder and instructions are loaded by Claude Code like any other
 * (about 15 ms for 21,000 entries).
 */
export function findClaude(
  clone: string,
  limit = MAX_CLAUDE_WALK,
  linkedLimit = MAX_LINKED_WALK,
): { paths: string[]; complete: boolean; unreadable: string[]; linked_too_large?: string } {
  const paths: string[] = [];
  const unreadable: string[] = [];
  // `link`: the followed link in the clone that the folder lies behind.
  const stack: { rel: string; link?: string }[] = [{ rel: "" }];
  let entries = 0;
  let linkedEntries = 0;
  let realClone = clone;
  try {
    realClone = realpathSync(clone);
  } catch {
    // The listing below says what is wrong.
  }
  const followed = new Set<string>();
  const walkedAnyway = (real: string): boolean => {
    const rel = relative(realClone, real);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    return !rel.split(sep).some((part) => part.toLowerCase() === ".git");
  };
  const linkedFolder = (path: string): boolean => {
    let real: string;
    try {
      real = realpathSync(path);
      if (!statSync(real).isDirectory()) return false;
    } catch {
      return false;
    }
    if (walkedAnyway(real) || followed.has(real)) return false;
    followed.add(real);
    return true;
  };
  while (stack.length > 0) {
    const { rel, link } = stack.pop() as { rel: string; link?: string };
    let list;
    try {
      list = readdirSync(join(clone, rel), { withFileTypes: true });
    } catch (err) {
      // Gone or replaced meanwhile is no hiding place; a folder that cannot be listed could hold a .claude.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") unreadable.push(rel === "" ? "." : rel);
      continue;
    }
    if (link !== undefined && (linkedEntries += list.length) > linkedLimit) {
      return { paths: paths.sort(), complete: false, unreadable: unreadable.sort(), linked_too_large: link };
    }
    for (const entry of list) {
      if (++entries > limit) {
        limitsHit?.add(WALK_INCOMPLETE);
        return { paths: paths.sort(), complete: false, unreadable: unreadable.sort() };
      }
      const lower = entry.name.toLowerCase();
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (lower === ".claude" || (rel !== "" && NESTED_INSTRUCTIONS.includes(lower))) paths.push(child);
      else if (lower === ".git") continue;
      else if (entry.isDirectory()) stack.push(link === undefined ? { rel: child } : { rel: child, link });
      else if (entry.isSymbolicLink() && linkedFolder(join(clone, child))) stack.push({ rel: child, link: link ?? child });
    }
  }
  return { paths: paths.sort(), complete: true, unreadable: unreadable.sort() };
}

// Hash per .claude entry and per .mcp.json that exists now; a key for an incomplete walk.
export function claudeState(clone: string, limit = MAX_CLAUDE_WALK, linkedLimit = MAX_LINKED_WALK): Record<string, string> {
  const found = findClaude(clone, limit, linkedLimit);
  const paths = exists(join(clone, ".mcp.json")) ? [...found.paths, ".mcp.json"] : found.paths;
  const state = snapshot(clone, paths);
  if (!found.complete) state[WALK_INCOMPLETE] = "";
  for (const rel of found.unreadable) state[unreadableKey(rel)] = "";
  if (found.linked_too_large !== undefined) state[linkedTooLargeKey(found.linked_too_large)] = "";
  return state;
}

// The part of claudeState below the top level: the nested .claude folders. The top-level .claude is checked apart:
// by the round guard across a round, and between rounds by topClaudeHash on a worker without the session sandbox.
export const nestedClaude = (state: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(state).filter(([rel]) => rel.includes("/") || isMarker(rel)));

// `paths` and, for each one that is a link, the file or folder inside `root` that it leads to: Claude Code reads that
// in its place, so it must stay as read-only as the link.
export function withLinkTargets(root: string, paths: readonly string[]): string[] {
  const out = new Set(paths);
  for (const path of paths) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    try {
      const real = realpathSync.native(path);
      if (real.startsWith(`${root}${sep}`)) out.add(real);
    } catch {
      // A link that leads nowhere has nothing to protect.
    }
  }
  return [...out];
}

/**
 * The hash of the top-level .claude of a clone, with the walk and the budget of snapshot. A missing folder and an
 * empty one give the same value: the runner makes an empty one before a round when the gate sandbox is on.
 */
export function topClaudeHash(clone: string): string {
  const path = join(clone, ".claude");
  const info = lstatSync(path, { throwIfNoEntry: false });
  try {
    if (!info || (info.isDirectory() && readdirSync(path).length === 0)) return "";
  } catch {
    // Not listable: the snapshot says so.
  }
  return snapshot(clone, [".claude"])[".claude"] as string;
}

// The paths of the .claude entries in a state, without the keys that name no path.
export const claudePaths = (state: Record<string, string>): string[] => Object.keys(state).filter((rel) => !isMarker(rel));

export const quarantineDir = (stateDir: string): string => join(stateDir, "quarantine");

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY;
const fdPath = (fd: number, name: string): string => `/proc/self/fd/${fd}/${name}`;

// Where a removal starts and where it puts what it removes.
export interface Removal {
  // The run directory, by its real path from the run record. No command of the run can write in it outside the
  // clones (and ws/ of a workspace run), so the walk can start there.
  run_dir: string;
  // quarantineDir of the runner's state folder.
  quarantine: string;
}

/**
 * Removes the entry `rel` (from findClaude or .mcp.json) of the clone. A command can swap a folder on the way, the
 * clone itself included, with a link while the runner works. So the way is opened one folder at a time from the run
 * directory, each without following a link and on the run directory's file system, and the entry is renamed out of
 * the last opened folder (through its file descriptor) into a new folder of `quarantine`. That folder is in the
 * runner's private state folder, which no sandbox can see; the entry is deleted only there. It must be on the same
 * file system: the runner does not copy. false: not removed (the clone is not in the run directory, a link or
 * another file system on the way, gone), or not completely (what is left stays in the quarantine folder until the
 * next sweep).
 */
export function removeInside(clone: string, rel: string, removal: Removal): boolean {
  const below = relative(removal.run_dir, clone);
  if (below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below)) return false;
  const parts = [...(below === "" ? [] : below.split(sep)), ...rel.split("/")];
  if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes(sep) || part.includes("/"))) return false;
  const name = parts.pop() as string;
  const quarantine = removal.quarantine;
  const fds: number[] = [];
  try {
    let dir = openSync(removal.run_dir, DIR_FLAGS);
    fds.push(dir);
    const dev = fstatSync(dir).dev;
    for (const part of parts) {
      dir = openSync(fdPath(dir, part), DIR_FLAGS | constants.O_NOFOLLOW);
      fds.push(dir);
      if (fstatSync(dir).dev !== dev) return false;
    }
    if (!lstatSync(fdPath(dir, name), { throwIfNoEntry: false })) return false;
    mkdirSync(quarantine, { recursive: true, mode: 0o700 });
    const held = mkdtempSync(join(quarantine, "removing-"));
    try {
      renameSync(fdPath(dir, name), join(held, "entry"));
    } catch {
      rmSync(held, { recursive: true, force: true });
      return false;
    }
    rmSync(held, { recursive: true, force: true });
    return true;
  } catch {
    // A folder on the way that is a link or gone, or a folder without write permission inside the entry.
    return false;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}
