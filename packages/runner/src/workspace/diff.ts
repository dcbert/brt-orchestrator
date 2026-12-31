import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { DiffFile, Event } from "@brt/protocol";
import { gitLinks } from "./guard.ts";
import { plainPath } from "./repo-content.ts";
import { GIT_ENV, appendGitConfig, filtersOff, git } from "./workspace.ts";

export const MAX_PATCH = 400_000;
const DIFF_TIMEOUT_MS = 120_000;
// No external diff drivers or text filters of the repo or the user's config: they would run code.
// The safe git config hides submodule changes from diffs; the view of a change must show them.
export const DIFF_FLAGS = ["-M", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
const BLOB_READ_CAP = 4 * 1024 * 1024;
// Bytes per line assumed for a binary blob too large to read.
const BYTES_PER_LINE = 40;
export const MAX_WALK_DEPTH = 64;
export const MAX_WALK_ENTRIES = 1_000_000;

type DiffCaptured = Extract<Event, { type: "diff.captured" }>;

// git output cut at `limit` characters; the process is killed once that many arrived.
function gitCapped(args: string[], cwd: string, limit: number): Promise<{ text: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", ...args], { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    let truncated = false;
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), DIFF_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (truncated) return;
      text += chunk;
      if (text.length > limit) {
        text = text.slice(0, limit);
        truncated = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 || truncated) resolve({ text, truncated });
      else reject(new Error(`git ${args[0]}: ${stderr.trim() || `exit code ${code}`}`));
    });
  });
}

const STATUS: Record<string, DiffFile["status"]> = { A: "added", C: "added", D: "deleted", M: "modified", T: "modified", R: "renamed" };

type Entry = { status: DiffFile["status"]; path: string; old_path: string };

function parseNameStatus(nameStatus: string): Entry[] {
  const names = nameStatus.split("\0");
  const entries: Entry[] = [];
  for (let i = 0; i < names.length - 1; ) {
    const code = names[i] as string;
    const letter = code[0] ?? "";
    if (letter === "R" || letter === "C") {
      entries.push({ status: STATUS[letter] as DiffFile["status"], path: names[i + 2] ?? "", old_path: names[i + 1] ?? "" });
      i += 3;
    } else {
      const path = names[i + 1] ?? "";
      entries.push({ status: STATUS[letter] ?? "modified", path, old_path: path });
      i += 2;
    }
  }
  return entries;
}

// `git diff -z --name-status` and `-z --numstat` list the same files in the same order.
export function parseDiffLists(nameStatus: string, numstat: string): DiffFile[] {
  const entries = parseNameStatus(nameStatus).map(({ status, path, old_path }) => (status === "renamed" ? { status, path, old_path } : { status, path }));
  const counts: { added: number; removed: number; binary: boolean }[] = [];
  const nums = numstat.split("\0");
  for (let i = 0; i < nums.length - 1; ) {
    const [added = "", removed = "", path = ""] = (nums[i] as string).split("\t");
    const binary = added === "-" && removed === "-";
    counts.push({ added: binary ? 0 : Number(added) || 0, removed: binary ? 0 : Number(removed) || 0, binary });
    // A rename has an empty path here, followed by the old and the new path.
    i += path === "" ? 3 : 1;
  }
  return entries.map((entry, index) => ({ ...entry, ...(counts[index] ?? { added: 0, removed: 0, binary: false }) }));
}

export const MAX_CHANGED_DURING = 200;

// Refuses the capture of a round, with a message for the human as it is.
export class CaptureRefusedError extends Error {}

export class NestedRepositoryError extends CaptureRefusedError {}

/**
 * Paths named .git (any case) below the clone's root, and the HEAD of each directory below it that also holds
 * objects and refs (the layout of a bare repository), not following symlinks. A nested repository brings its own
 * config and hooks, and git add -A would record it as a gitlink instead of its files. Ignored directories are
 * walked too: a repository can hide there.
 */
export function findNestedGit(clone: string): string[] {
  const found: string[] = [];
  let seen = 0;
  const walk = (rel: string, depth: number) => {
    if (depth > MAX_WALK_DEPTH) {
      throw new CaptureRefusedError(`the workspace is deeper than ${MAX_WALK_DEPTH} directories at ${rel}; the round cannot be captured`);
    }
    let entries;
    try {
      entries = readdirSync(rel ? join(clone, rel) : clone, { withFileTypes: true });
    } catch {
      return;
    }
    seen += entries.length;
    if (seen > MAX_WALK_ENTRIES) {
      throw new CaptureRefusedError(`the workspace holds more than ${MAX_WALK_ENTRIES} files and directories; the round cannot be captured`);
    }
    if (rel) {
      const names = new Map(entries.map((entry) => [entry.name.toLowerCase(), entry.name]));
      const head = names.get("head");
      if (head && names.has("objects") && names.has("refs")) found.push(`${rel}/${head}`);
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name.toLowerCase() === ".git") {
        if (rel) found.push(path);
        continue;
      }
      if (entry.isDirectory()) walk(path, depth + 1);
    }
  };
  walk("", 0);
  return found.sort();
}

// Lines of a blob, for a file git calls binary: newlines, plus one for a last line without one.
async function blobLines(clone: string, spec: string): Promise<number> {
  const size = Number((await git(["cat-file", "-s", spec], { cwd: clone })).trim());
  if (!size) return 0;
  if (size > BLOB_READ_CAP) return Math.ceil(size / BYTES_PER_LINE);
  const text = await git(["cat-file", "blob", spec], { cwd: clone });
  let lines = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines++;
  return text.endsWith("\n") ? lines : lines + 1;
}

// Attributes under which a checkout writes other bytes than the blob holds, and git add the reverse. The view does
// not need diff or binary here: it reads tree objects with --text, --no-textconv and --no-ext-diff.
const CONVERTING = new Set(["text", "eol", "crlf", "ident", "working-tree-encoding", "filter"]);
const MAX_NAMED = 10;
const NUL = Buffer.from([0]);

const named = (paths: string[]): string =>
  paths.length > MAX_NAMED ? `${paths.slice(0, MAX_NAMED).join(", ")} and ${paths.length - MAX_NAMED} more` : paths.join(", ");

// A git call whose input and output are bytes: file names that are not UTF-8 must reach git as they are.
export function gitBytes(args: string[], cwd: string, options: { env?: Record<string, string>; config?: readonly (readonly [string, string])[]; input?: Buffer; timeoutMs?: number } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const env = appendGitConfig({ ...GIT_ENV, ...options.env }, options.config ?? []);
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? DIFF_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`git ${args.find((arg) => !arg.startsWith("-")) ?? ""}: ${stderr.trim() || `exit code ${code}`}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? Buffer.alloc(0));
  });
}

function splitNul(bytes: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let at = bytes.indexOf(0); at !== -1; at = bytes.indexOf(0, start)) {
    parts.push(bytes.subarray(start, at));
    start = at + 1;
  }
  return parts;
}

// `key` is the name as latin1: one character per byte, so two names are equal exactly when their bytes are.
type TreeFile = { oid: string; path: Buffer; key: string };

async function regularFiles(clone: string, treeish: string): Promise<TreeFile[]> {
  const files: TreeFile[] = [];
  for (const record of splitNul(await gitBytes(["ls-tree", "-r", "-z", treeish], clone))) {
    const tab = record.indexOf(9);
    const [mode, type, oid] = record.subarray(0, tab).toString("latin1").split(" ");
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || oid === undefined) continue;
    const path = record.subarray(tab + 1);
    files.push({ oid, path, key: path.toString("latin1") });
  }
  return files;
}

/**
 * The converting attributes of each file, as `git check-attr -a` gives them: with macros expanded, from the
 * .gitattributes files of `source` (of the work tree and the index without it), info/attributes and
 * core.attributesFile. -a leaves out what is unspecified, so a value "unspecified" is the name of a driver.
 */
async function attributesOf(clone: string, files: TreeFile[], source?: string): Promise<Map<string, Map<string, string>>> {
  const found = new Map<string, Map<string, string>>();
  if (files.length === 0) return found;
  const args = ["check-attr", ...(source === undefined ? [] : [`--source=${source}`]), "-a", "-z", "--stdin"];
  const fields = splitNul(await gitBytes(args, clone, { input: Buffer.concat(files.flatMap((file) => [file.path, NUL])) }));
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const name = (fields[i + 1] as Buffer).toString("utf8");
    if (!CONVERTING.has(name)) continue;
    const key = (fields[i] as Buffer).toString("latin1");
    const attributes = found.get(key) ?? new Map<string, string>();
    attributes.set(name, (fields[i + 2] as Buffer).toString("utf8"));
    found.set(key, attributes);
  }
  return found;
}

// The files with a converting attribute in any of the given attribute sources, and the filter driver each names.
async function convertingFiles(clone: string, files: TreeFile[], sources: (string | undefined)[], drivers: ReadonlySet<string>): Promise<{ file: TreeFile; filter: string | null }[]> {
  const views = await Promise.all(sources.map((source) => attributesOf(clone, files, source)));
  const out: { file: TreeFile; filter: string | null }[] = [];
  for (const file of files) {
    let converts = false;
    let filter: string | null = null;
    for (const view of views) {
      for (const [name, value] of view.get(file.key) ?? []) {
        // "unset" is also what -filter gives; it names a driver only when the config defines one by that name.
        if (value === "unset" && !(name === "filter" && drivers.has("unset"))) continue;
        converts = true;
        if (name === "filter") filter = value;
      }
    }
    if (converts) out.push({ file, filter });
  }
  return out;
}

const driverNames = (config: readonly (readonly [string, string])[]): Set<string> =>
  new Set(config.filter(([key]) => key.startsWith("filter.") && key.endsWith(".clean")).map(([key]) => key.slice("filter.".length, -".clean".length)));

const inside = (dir: string, path: Buffer): Buffer => Buffer.concat([Buffer.from(`${dir}/`), path]);

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function hashFile(path: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

async function sameBytes(a: Buffer, b: Buffer): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([lstat(a), lstat(b)]);
    if (!left.isFile() || !right.isFile() || left.size !== right.size) return false;
    const [one, two] = await Promise.all([hashFile(a), hashFile(b)]);
    return one === two;
  } catch {
    return false;
  }
}

/**
 * The files whose bytes in the workspace differ from what a checkout of `tree` writes for them: each is checked out
 * with the attributes of `tree` and the drivers off into a folder of its own below `scratch`, and compared.
 */
async function differFromCheckout(clone: string, tree: string, files: TreeFile[], config: readonly (readonly [string, string])[], scratch: string): Promise<TreeFile[]> {
  if (files.length === 0) return [];
  let dir: string;
  try {
    dir = mkdtempSync(join(scratch, "brt-checkout-"));
  } catch (err) {
    throw new CaptureRefusedError(`the converted copy for the byte check could not be written: ${errorMessage(err)}`);
  }
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const out = join(dir, "out");
    const input = Buffer.concat(files.flatMap((file) => [file.path, NUL]));
    try {
      await gitBytes(["read-tree", tree], clone, { env });
      await gitBytes([`--attr-source=${tree}`, "checkout-index", "-z", "--stdin", `--prefix=${out}/`], clone, { env, config, input });
    } catch (err) {
      throw new CaptureRefusedError(`the converted copy for the byte check could not be written: ${errorMessage(err)}`);
    }
    const differ: TreeFile[] = [];
    for (const file of files) if (!(await sameBytes(inside(clone, file.path), inside(out, file.path)))) differ.push(file);
    return differ;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const shown = (files: TreeFile[]): string[] => files.map((file) => file.path.toString("utf8")).sort();

/**
 * Refuses a tree that does not hold what the gates ran against: a checkout of it would write other bytes for a file
 * than the workspace holds. Only files with a converting attribute can differ; the attributes are taken from the
 * work tree (what git add read), the base and the tree, so deleting a .gitattributes does not hide a conversion.
 * The runner runs no filter (filtersOff), so a changed file with a filter attribute (git-lfs) would hold the raw
 * content where the base holds what the filter makes; that is refused too. git expands macros itself.
 */
async function refuseConvertedContent(clone: string, baseSha: string, tree: string, config: readonly (readonly [string, string])[]): Promise<void> {
  const files = await regularFiles(clone, tree);
  const atBase = new Map((await regularFiles(clone, baseSha)).map((file) => [file.key, file.oid]));
  const converting = await convertingFiles(clone, files, [undefined, baseSha, tree], driverNames(config));
  const filtered = converting.filter(({ file, filter }) => filter !== null && atBase.get(file.key) !== file.oid);
  if (filtered.length > 0) {
    const drivers = [...new Set(filtered.map(({ filter }) => filter))].join(", ");
    throw new CaptureRefusedError(
      `the change edits ${named(shown(filtered.map(({ file }) => file)))}, which the filter attribute (${drivers}) converts; the runner runs no filter, so the round cannot be captured`,
    );
  }
  const gitDir = (await git(["rev-parse", "--absolute-git-dir"], { cwd: clone })).trim();
  const differ = await differFromCheckout(clone, tree, converting.map(({ file }) => file), config, gitDir);
  if (differ.length > 0) {
    throw new CaptureRefusedError(
      `a checkout of the captured tree would write other bytes for ${named(shown(differ))} than the workspace holds (a .gitattributes rule converts them); the round cannot be captured`,
    );
  }
}

const gitlinks = (lsOutput: string): Set<string> => {
  const paths = new Set<string>();
  for (const line of lsOutput.split("\0")) {
    const match = /^160000 [^\t]*\t(.*)$/s.exec(line);
    if (match) paths.add(match[1] as string);
  }
  return paths;
};


const stagedPaths = (lsOutput: string): string[] =>
  lsOutput
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice(line.indexOf("\t") + 1));

const parents = (path: string): string[] => {
  const out: string[] = [];
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) out.push(path.slice(0, at));
  return out;
};

// The paths of `paths` that the ignore rules of the clone exclude (.gitignore files, info/exclude, core.excludesFile).
// check-ignore reads each line as a pathspec: the "./" prefix keeps a name like ":(top)x" or ":" a plain path.
export function ignoredPaths(clone: string, paths: string[], env: Record<string, string> = {}): Promise<Set<string>> {
  if (paths.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "check-ignore", "-z", "--stdin"], { cwd: clone, env: { ...GIT_ENV, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), DIFF_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // Exit code 1: none of the paths is ignored.
      if (code === 0 || code === 1) resolve(new Set(out.split("\0").flatMap((line) => (line.startsWith("./") ? [line.slice(2)] : []))));
      else reject(new Error(`git check-ignore: ${stderr.trim() || `exit code ${code}`}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(paths.map((path) => `./${path}\0`).join(""));
  });
}

// Above this many ignored entries or files of ignored folders checked, or this many hidden files found in such folders,
// the rest is not checked against the rules of the base.
export const MAX_IGNORED_ENTRIES = 100_000;
export const MAX_IGNORED_FILES = 10_000;
const PATHSPECS_PER_CALL = 200;
const CHECK_BATCH = 5_000;

const listIgnored = async (clone: string, env: Record<string, string>, extra: string[], paths: string[] = []): Promise<string[]> =>
  (await git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", ...extra, "--", ...paths], { cwd: clone, env: { ...env, GIT_LITERAL_PATHSPECS: "1" } }))
    .split("\0")
    .filter(Boolean);

// Folders first: a folder stands for all its files, so a long list of single files does not push it past the limit.
const foldersFirst = (paths: string[]): string[] => [...paths.filter((p) => p.endsWith("/")).sort(), ...paths.filter((p) => !p.endsWith("/")).sort()];

/**
 * The paths that git ignores in the workspace now and that the ignore rules of the base commit and of the runner
 * (info/exclude, core.excludesFile) would not ignore: a new or changed .gitignore hides them from the diff, while the
 * gates see them. A .gitignore that holds `*` ignores itself too, so the diff does not even show the rule. The rules
 * of the base are asked in a folder under `scratch` that holds only the .gitignore files of the base and an empty
 * stand-in for each path. git lists a fully ignored folder as one entry; one that the base does not ignore as a folder
 * is checked file by file, because a rule such as `*.o` ignores its files and not the folder. `complete` is false when
 * the list was too long to check or could not be made. `leaveOut`: folders that are not listed.
 */
export async function newlyIgnored(
  clone: string,
  baseSha: string,
  env: Record<string, string>,
  scratch: string,
  limits = { entries: MAX_IGNORED_ENTRIES, files: MAX_IGNORED_FILES },
  leaveOut: readonly string[] = [],
): Promise<{ paths: string[]; complete: boolean }> {
  let complete = true;
  const wanted = (rel: string): boolean => !leaveOut.some((folder) => rel.startsWith(`${folder}/`));
  const work = mkdtempSync(join(scratch, "brt-rules-"));
  const inside = (rel: string): string => {
    const path = resolve(work, rel);
    if (!path.startsWith(`${work}/`)) throw new Error(`the path ${JSON.stringify(rel)} is not inside the scratch folder`);
    return path;
  };
  const unplaced = new Set<string>();
  const place = (rel: string): void => {
    try {
      const path = inside(rel);
      if (rel.endsWith("/")) mkdirSync(path, { recursive: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        if (lstatSync(path, { throwIfNoEntry: false }) === undefined) writeFileSync(path, "", { flag: "wx" });
      }
    } catch {
      unplaced.add(rel);
    }
  };
  const gitEnv = { ...env, GIT_DIR: join(clone, ".git"), GIT_WORK_TREE: work };
  try {
    let listed = (await listIgnored(clone, env, ["--directory"])).filter(wanted);
    if (listed.length === 0) return { paths: [], complete: true };
    const tree = await git(["ls-tree", "-r", "-z", baseSha], { cwd: clone });
    for (const line of tree.split("\0")) {
      const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (!match || !(match[3] === ".gitignore" || match[3]?.endsWith("/.gitignore"))) continue;
      const path = inside(match[3] as string);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, await git(["cat-file", "blob", match[2] as string], { cwd: clone }));
    }
    if (listed.length > limits.entries) complete = false;
    listed = foldersFirst(listed).slice(0, limits.entries);
    for (const rel of listed) place(rel);
    const atBase = await ignoredPaths(work, listed, gitEnv);
    const found = listed.filter((rel) => !atBase.has(rel) && !rel.endsWith("/"));
    const folders = listed.filter((rel) => !atBase.has(rel) && rel.endsWith("/"));
    // Files that the base rules ignore too are dropped batch by batch, so a gate's build output does not count.
    const seen = new Set<string>();
    const hidden: string[] = [];
    let checked = 0;
    expand: for (let i = 0; i < folders.length; i += PATHSPECS_PER_CALL) {
      const files = foldersFirst((await listIgnored(clone, env, [], folders.slice(i, i + PATHSPECS_PER_CALL))).filter((rel) => !seen.has(rel) && wanted(rel)));
      for (const rel of files) seen.add(rel);
      for (let at = 0; at < files.length; at += CHECK_BATCH) {
        if (checked >= limits.entries) {
          complete = false;
          break expand;
        }
        const batch = files.slice(at, Math.min(at + CHECK_BATCH, at + limits.entries - checked));
        checked += batch.length;
        for (const rel of batch) place(rel);
        const atBaseToo = await ignoredPaths(work, batch, gitEnv);
        hidden.push(...batch.filter((rel) => !atBaseToo.has(rel)));
        if (hidden.length > limits.files) {
          complete = false;
          break expand;
        }
      }
    }
    found.push(...hidden.slice(0, limits.files));
    return { paths: [...new Set([...found, ...unplaced])].sort(), complete };
  } catch {
    return { paths: [...unplaced].sort(), complete: false };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The nested repositories that block the capture: every one found, except a .git directory or bare layout in a
 * folder that git ignores and that holds no staged path (packages in node_modules ship such folders). What makes
 * an accepted one harmless is that no git call of the runner runs inside it: git add -A does not enter an ignored
 * folder, so its repository never reaches the tree. Its own content (commondir, alternates, core.worktree) can still
 * point anywhere. A .git file or link blocks the capture also when it is ignored: it is not a package's own folder.
 */
async function blockingRepositories(clone: string, found: string[], staged: string[], links: Set<string>, env: Record<string, string>): Promise<Set<string>> {
  const tracked = new Set<string>();
  for (const path of staged) {
    tracked.add(path);
    for (const parent of parents(path)) tracked.add(parent);
  }
  const blocking = new Set<string>();
  const candidates = new Set<string>();
  for (const path of found) {
    const dir = path.slice(0, path.lastIndexOf("/"));
    const name = path.slice(path.lastIndexOf("/") + 1);
    const plainDir = name.toLowerCase() !== ".git" || lstatSync(join(clone, path), { throwIfNoEntry: false })?.isDirectory() === true;
    if (!plainDir || tracked.has(dir) || [dir, ...parents(dir)].some((at) => links.has(at))) blocking.add(dir);
    else candidates.add(dir);
  }
  const ignored = await ignoredPaths(clone, [...candidates], env);
  for (const dir of candidates) if (!ignored.has(dir)) blocking.add(dir);
  return blocking;
}

// Files in the folder of a submodule: git add -A does not see them, so they would reach the gates and not the tree.
function filledSubmoduleFolders(clone: string, links: Set<string>): string[] {
  const filled: string[] = [];
  for (const path of links) {
    let stat;
    try {
      stat = lstatSync(join(clone, path));
    } catch (err) {
      // A parent that is gone or is now a file: git add -A records that like any other change.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      filled.push(path);
      continue;
    }
    if (!stat.isDirectory()) continue;
    try {
      if (readdirSync(join(clone, path)).length > 0) filled.push(path);
    } catch {
      filled.push(path);
    }
  }
  return filled.sort();
}

// The ids of the objects that a diff from the base to `tree` reads: the base commit, both root trees, and on both
// sides each tree and blob of a changed path. Gitlinks name no object of the clone.
async function diffObjects(clone: string, baseSha: string, tree: string): Promise<string[]> {
  const baseTree = (await git(["rev-parse", `${baseSha}^{tree}`], { cwd: clone })).trim();
  const ids = new Set([baseSha, baseTree, tree]);
  const raw = await git(["diff-tree", "-r", "-t", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", baseTree, tree], { cwd: clone });
  for (const field of raw.split("\0")) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) /.exec(field);
    if (!match) continue;
    for (const [mode, id] of [[match[1], match[3]], [match[2], match[4]]] as [string, string][]) {
      if (mode !== "160000" && mode !== "000000" && !/^0+$/.test(id)) ids.add(id);
    }
  }
  return [...ids];
}

/**
 * The first of `ids` whose content in the object store does not hash to its id, or that is missing; null when all
 * match. git trusts the name of an object file and does not check its content when it reads it, and a session with
 * the general shell can write loose objects: one planted under the id of a file of the change, of the base or of a
 * tree would show the human other content than the clone holds.
 */
export function mismatchedObject(clone: string, ids: readonly string[], env: Record<string, string> = {}): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "cat-file", "--batch"], { cwd: clone, env: { ...GIT_ENV, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), DIFF_TIMEOUT_MS);
    let pending: Buffer = Buffer.alloc(0);
    let current: { id: string; hash: Hash; left: number } | null = null;
    let bad: string | null = null;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        if (current) {
          const take = Math.min(current.left, pending.length);
          current.hash.update(pending.subarray(0, take));
          current.left -= take;
          pending = pending.subarray(take);
          // The content is followed by a line feed.
          if (current.left > 0 || pending.length === 0) return;
          pending = pending.subarray(1);
          if (current.hash.digest("hex") !== current.id) bad ??= current.id;
          current = null;
          continue;
        }
        const end = pending.indexOf(10);
        if (end < 0) return;
        const [id = "", type = "", size = ""] = pending.subarray(0, end).toString("utf8").split(" ");
        pending = pending.subarray(end + 1);
        if (type === "missing" || !/^\d+$/.test(size)) bad ??= id;
        else current = { id, hash: createHash(id.length === 64 ? "sha256" : "sha1").update(`${type} ${size}\0`), left: Number(size) };
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(bad);
      else reject(new Error(`git cat-file: ${stderr.trim() || `exit code ${code}`}`));
    });
    child.stdin.end(`${ids.join("\n")}\n`);
  });
}

// An index of its own for a capture, beside the clone's index. It starts from `tree` without the stat data, so git
// add -A reads every file: an index that a session wrote can hold flags (assume-unchanged, skip-worktree), stat data
// that hides a change, or entries of ignored files.
export async function freshIndex(clone: string, tree: string, dir?: string): Promise<{ path: string; real: string; env: Record<string, string>; remove: string }> {
  // Not --git-path index: it follows a link there, which can lead out of the clone.
  const gitDir = (await git(["rev-parse", "--absolute-git-dir"], { cwd: clone })).trim();
  // A folder of its own with a name nobody can guess: git follows a link at the path of an index it writes, and a
  // session can write in .git.
  const remove = mkdtempSync(join(dir ?? gitDir, "brt-index-"));
  const path = join(remove, "index");
  const env = { GIT_INDEX_FILE: path };
  try {
    await git(["read-tree", tree], { cwd: clone, env });
  } catch (err) {
    rmSync(remove, { recursive: true, force: true });
    throw err;
  }
  return { path, real: join(gitDir, "index"), env, remove };
}

// Stages every change in an index built from the base and describes it against the base commit, with the tree id of
// what was staged. The clone's index then holds that tree.
// Takes `paths` (relative to the clone) out of an index. git add -A stages a kit file when a .gitignore of the repo
// takes it back from info/exclude ("!/.claude/"); the runner copied these files, so they are never part of a change.
const UNSTAGE_BATCH = 200;
async function unstage(clone: string, paths: readonly string[], env: Record<string, string>): Promise<void> {
  for (let i = 0; i < paths.length; i += UNSTAGE_BATCH) {
    await git(["rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...paths.slice(i, i + UNSTAGE_BATCH)], { cwd: clone, env: { ...env, GIT_LITERAL_PATHSPECS: "1" } });
  }
}

/**
 * Why no change of the clone could be captured as it is now, before anything is staged: a nested repository, or files
 * in the folder of a submodule. null: nothing found. Changes nothing in the clone.
 */
export async function captureProblem(clone: string, baseSha: string): Promise<string | null> {
  const found = findNestedGit(clone);
  const index = await freshIndex(clone, baseSha);
  try {
    await refuseRepositories(clone, found, index.env);
    return null;
  } catch (err) {
    if (err instanceof CaptureRefusedError) return err.message;
    throw err;
  } finally {
    rmSync(index.remove, { recursive: true, force: true });
  }
}

const nestedError = (nested: Iterable<string>) => new NestedRepositoryError(`the workspace holds a nested git repository at ${[...nested].sort().map(plainPath).join(", ")}; the round cannot be captured`);

async function refuseRepositories(clone: string, found: string[], env: Record<string, string>): Promise<void> {
  const staged = await git(["ls-files", "-s", "-z"], { cwd: clone, env });
  const submodules = gitlinks(staged);
  const nested = await blockingRepositories(clone, found, stagedPaths(staged), submodules, env);
  if (nested.size > 0) throw nestedError(nested);
  const filled = filledSubmoduleFolders(clone, submodules);
  if (filled.length > 0) {
    throw new CaptureRefusedError(`the workspace has files in the folder of the submodule ${filled.map(plainPath).join(", ")}; git does not record them, so the round cannot be captured`);
  }
}

// `keepOut`: files that the runner put into the clone (kit files), relative to it; they are never staged. `compared`:
// ignored folders that were compared in another way, so they are not in `ignored`.
export async function captureDiff(clone: string, baseSha: string, round: number, keepOut: readonly string[] = [], compared: readonly string[] = []): Promise<DiffCaptured> {
  const found = findNestedGit(clone);
  const links = gitLinks(clone);
  if (links.length > 0) throw new CaptureRefusedError(`${links.join(", ")} in the clone can lead a write of git out of the clone; the round cannot be captured`);
  const config = await filtersOff(clone);
  const index = await freshIndex(clone, baseSha);
  let tree: string;
  let hidden: { paths: string[]; complete: boolean };
  try {
    await refuseRepositories(clone, found, index.env);
    await git(["add", "-A"], { cwd: clone, env: index.env, config });
    await unstage(clone, keepOut, index.env);
    const nested = new Set<string>();
    const atBase = gitlinks(await git(["ls-tree", "-r", "-z", baseSha], { cwd: clone }));
    for (const path of gitlinks(await git(["ls-files", "-s", "-z"], { cwd: clone, env: index.env }))) if (!atBase.has(path)) nested.add(path);
    if (nested.size > 0) throw nestedError(nested);
    tree = (await git(["write-tree"], { cwd: clone, env: index.env, config })).trim();
    hidden = await newlyIgnored(clone, baseSha, index.env, index.remove, undefined, compared);
    renameSync(index.path, index.real);
  } finally {
    rmSync(index.remove, { recursive: true, force: true });
  }
  const bad = await mismatchedObject(clone, await diffObjects(clone, baseSha, tree));
  if (bad !== null) throw new CaptureRefusedError(`the object ${bad} in the clone does not hold what its id says; the round cannot be captured`);
  // Tree objects from here on: they cannot change after write-tree, the index and the working tree can.
  const nameStatus = await git(["diff", ...DIFF_FLAGS, "-z", "--name-status", baseSha, tree, "--"], { cwd: clone });
  const entries = parseNameStatus(nameStatus);
  await refuseConvertedContent(clone, baseSha, tree, config);
  const numstat = await git(["diff", ...DIFF_FLAGS, "-z", "--numstat", baseSha, tree, "--"], { cwd: clone });
  const files = parseDiffLists(nameStatus, numstat);
  for (const [index, file] of files.entries()) {
    if (!file.binary) continue;
    // The size check of the orchestrator counts lines; a binary file would otherwise count as 0.
    const entry = entries[index] as Entry;
    file.added = file.status === "deleted" ? 0 : await blobLines(clone, `${tree}:${entry.path}`);
    file.removed = file.status === "added" ? 0 : await blobLines(clone, `${baseSha}:${entry.old_path}`);
  }
  // --text: a file with a NUL byte or a binary attribute shows its content, not "Binary files differ".
  const patch = await gitCapped(["diff", ...DIFF_FLAGS, "--text", baseSha, tree, "--"], clone, MAX_PATCH);
  const captured: DiffCaptured = { type: "diff.captured", round, base_sha: baseSha, files, patch: patch.text, truncated: patch.truncated, tree };
  return Object.assign(captured, hiddenFields(hidden));
}

export function hiddenFields(hidden: { paths: string[]; complete: boolean }): Pick<DiffCaptured, "ignored" | "ignored_incomplete"> {
  return {
    ...(hidden.paths.length > 0 ? { ignored: hidden.paths.slice(0, MAX_CHANGED_DURING) } : {}),
    ...(!hidden.complete || hidden.paths.length > MAX_CHANGED_DURING ? { ignored_incomplete: true as const } : {}),
  };
}

// Paths whose content in the workspace now differs from `tree`. Stages into an index of its own in `scratchDir`,
// so the clone's own index keeps the captured tree.
export async function changedSince(clone: string, tree: string, scratchDir: string, keepOut: readonly string[] = []): Promise<string[]> {
  const config = await filtersOff(clone);
  const index = await freshIndex(clone, tree, scratchDir);
  try {
    await git(["add", "-A"], { cwd: clone, env: index.env, config });
    await unstage(clone, keepOut, index.env);
    const now = (await git(["write-tree"], { cwd: clone, env: index.env, config })).trim();
    const filled = filledSubmoduleFolders(clone, gitlinks(await git(["ls-tree", "-r", "-z", tree], { cwd: clone })));
    // Bytes that git add converts back to the same blob: a gate changed them all the same.
    const converting = await convertingFiles(clone, await regularFiles(clone, tree), [undefined, tree], driverNames(config));
    const converted = shown(await differFromCheckout(clone, tree, converting.map(({ file }) => file), config, scratchDir));
    if (now === tree) return [...new Set([...filled, ...converted])].sort().slice(0, MAX_CHANGED_DURING);
    const names = await git(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--name-only", "-z", tree, now, "--"], { cwd: clone });
    return [...new Set([...names.split("\0").filter(Boolean), ...filled, ...converted])].sort().slice(0, MAX_CHANGED_DURING);
  } finally {
    rmSync(index.remove, { recursive: true, force: true });
  }
}
