import { execFile, spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { REDACT_INPUT, redactStart, type RemoteBranch } from "@brt/protocol";
import { HIDDEN_CREDENTIALS } from "../forge/adapters.ts";
import { withoutInheritedGh } from "../forge/gh-env.ts";
import { withoutInheritedGit } from "../forge/git-env.ts";
import { asciiLower, declaredSkills, frontMatterName, parseFrontMatter, type DeclaredSkill, type DeclaredSkills } from "./skills.ts";

export const DEFAULT_FETCH_TIMEOUT_MS = 60_000;
export const DEFAULT_WORKSPACE_TTL_DAYS = 7;
const GIT_TIMEOUT_MS = 120_000;
const SKILLS_DIR = ".claude/skills";
const KIT_DIRS = [".claude/agents", SKILLS_DIR];
const KIT_DOCS = ["AGENTS.md", "CLAUDE.md"];

export type Log = (level: "info" | "warn" | "error", message: string, runId?: string) => void;

export type SkillSource = "kit" | "declared_global" | "declared_repo";

// A skill folder that the runner put into the run.
export interface CopiedSkill {
  name: string;
  source: SkillSource;
  // Real path of the skill folder in the run.
  dir: string;
  // Workspace runs: the alias of the clone that holds it. Absent: the folder where the session starts.
  repo?: string;
}

// A skill of the kit that the run did not get, because a source that wins has one of the same name.
export interface SkippedSkill {
  name: string;
  source: SkillSource;
  repo?: string;
  reason: string;
}

export interface PreparedWorkspace {
  // Real path of the clone. The session runs and may write here.
  path: string;
  // Real path of the run directory above the clone.
  run_dir: string;
  repo: string;
  base_ref: string;
  base_sha: string;
  // See ClonedBase.
  default_branch: string;
  fetched: boolean;
  // Set when the fetch failed and the base is the source's local copy of the branch.
  fetch_error?: string;
  // See ClonedBase.
  base_date?: string;
  // Copied kit files: absolute paths inside the clone first, then the documents in the run directory.
  kit_files: string[];
  // The skill folders among the kit files, and the skills of the kit that lost to one of the same name.
  skills?: CopiedSkill[];
  skipped_skills?: SkippedSkill[];
  // The local branch created at the base commit, when one was asked for. Otherwise HEAD is detached.
  branch?: string;
  // Set when a branch was asked for: that branch on origin (see checkRemoteBranch).
  remote_branch?: RemoteBranch;
}

export interface PrepareOptions {
  branch?: string;
  // true: a base that could not be fetched from origin stops the prepare with a BaseNotFetchedError instead of
  // starting from the source's local copy of it.
  require_fetched_base?: boolean;
  // One-repo runs: the alias of the repo in workflow.env, for the skills declared for it.
  alias?: string;
  // With `branch`: when that branch is on origin and could be fetched, the local branch starts at it, and the base is
  // origin/<branch> (remote_branch.continued).
  from_remote_branch?: boolean;
  // No remote is called: the base is the source's own copy of the default branch. The source may then have no origin;
  // the clone gets none either.
  local?: boolean;
  // The source may have no origin; one that has an origin is fetched as always.
  allow_no_origin?: boolean;
  // Aborted: the git call at work is killed, no further one starts, and the prepare removes its run directory and throws.
  signal?: AbortSignal | undefined;
}

export interface UnfetchedBase {
  // The alias of the repo in a workspace run.
  repo?: string;
  base_ref: string;
  error: string;
}

export class BaseNotFetchedError extends Error {
  readonly failures: UnfetchedBase[];
  constructor(failures: UnfetchedBase[]) {
    super(failures.map((f) => `could not fetch ${f.base_ref}${f.repo === undefined ? "" : ` of repo ${f.repo}`} (${f.error})`).join("; "));
    this.name = "BaseNotFetchedError";
    this.failures = failures;
  }
}

// Workspace runs: the folder of the run directory that holds the kit files and the clones. Sessions start there.
export const WS_DIR = "ws";

// One repo of a workspace run, as the runner planned it from its own workflow.env.
export interface WorkspaceRepoSpec {
  alias: string;
  // The source checkout.
  source: string;
  // Where the clone goes below ws/: the path of the repo in the workspace folder, else its alias. "/" between segments.
  rel: string;
}

interface ClonedBase {
  // YYYY-MM-DD of the base commit; set when nothing was fetched on purpose.
  base_date?: string;
  base_ref: string;
  base_sha: string;
  // The default branch of origin, the target of the change request. base_ref is origin/<it> unless the run continues
  // a branch on origin.
  default_branch: string;
  fetched: boolean;
  fetch_error?: string;
  remote_branch?: RemoteBranch;
}

export interface PreparedRepoClone extends ClonedBase {
  alias: string;
  rel: string;
  // Real path of the clone.
  path: string;
}

export interface PreparedWorkspaceRun {
  // Real path of ws/.
  path: string;
  run_dir: string;
  // In the order of the specs.
  repos: PreparedRepoClone[];
  // Absolute paths of the kit files at the root of ws/, then of the declared skills copied into the clones.
  kit_files: string[];
  // The skill folders among the kit files, and the skills of the kit that lost to one of the same name.
  skills?: CopiedSkill[];
  skipped_skills?: SkippedSkill[];
}

interface SourceInfo {
  source: string;
  // null: the source has no origin.
  cleanUrl: string | null;
  login: OriginLogin | null;
  remoteRefs: string | null;
  branch: string;
}

// A path below ws/: one or more segments, each one safe for a path.
/**
 * Removes a folder of the runner's own run directory. A command can leave a folder without write or list permission
 * (a cache made read-only, a chmod 0); the runner owns the files, so it gives itself the rights back and tries again.
 * Links are not followed. Throws when the folder still cannot be removed.
 */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    return;
  } catch {
    // Retried below with the rights given back.
  }
  const stack = [path];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info?.isDirectory()) continue;
    try {
      chmodSync(dir, (info.mode & 0o7777) | 0o700);
    } catch {
      // Not ours: the removal below says so.
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) stack.push(join(dir, name));
  }
  rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}

// The same without blocking: a large tree (node_modules) takes most of a second. With the rights given back first when
// something in it cannot be removed.
export async function removeTreeAsync(path: string): Promise<void> {
  const remove = () => rm(path, { recursive: true, force: true, maxRetries: 3 });
  try {
    return await remove();
  } catch {
    // Retried below.
  }
  const open = async (dir: string): Promise<void> => {
    const info = await lstat(dir).catch(() => null);
    if (!info?.isDirectory()) return;
    await chmod(dir, (info.mode & 0o7777) | 0o700).catch(() => {});
    for (const name of await readdir(dir).catch(() => [])) await open(join(dir, name));
  };
  await open(path);
  await remove();
}

export function checkRelPath(rel: string): string | null {
  const segments = rel.split("/");
  for (const segment of segments) {
    const bad = checkPathSegment("repo path segment", segment);
    if (bad) return bad;
  }
  return null;
}

// A name that becomes one path segment: no separator, no "..", nothing hidden or empty.
export function checkPathSegment(kind: string, value: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)) return `${kind} "${value}" is not safe for a path (allowed: letters, digits, . _ -)`;
  if (value.includes("..")) return `${kind} "${value}" is not safe for a path (contains "..")`;
  return null;
}

// True when child is strictly below parent. Both must already be real, normalised paths.
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep);
}

// origin/HEAD of the source wins, then main, then master. Without any of them, main is tried on the remote.
export function pickDefaultBranch(originHead: string | null, remoteBranches: ReadonlySet<string>): string {
  const head = originHead?.replace(/^refs\/remotes\/origin\//, "");
  if (head && head !== originHead) return head;
  if (remoteBranches.has("main")) return "main";
  if (remoteBranches.has("master")) return "master";
  return "main";
}

// Kit files to copy: every file under the kit dirs that the repo does not track and that does not exist yet.
export function planKitCopy(kitFiles: readonly string[], tracked: ReadonlySet<string>, existing: ReadonlySet<string>): string[] {
  return kitFiles.filter((file) => !tracked.has(file) && !existing.has(file));
}

// One gitignore line that matches exactly this path from the repo root. git drops spaces at the end of a line unless
// a backslash is before each of them.
export function excludeLine(repoPath: string): string {
  return `/${repoPath.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`).replace(/ +$/, (spaces) => "\\ ".repeat(spaces.length))}`;
}

const MAX_OWN_SKILLS = 500;
const MAX_OWN_SKILL_MD = 64 * 1024;

// The name that the SKILL.md of a repo's own skill gives itself, read without following a link. Claude Code can
// know a skill by that name and not by its folder. undefined: none, or not readable as a plain small file.
export function ownSkillName(skillDir: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(join(skillDir, "SKILL.md"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const data = Buffer.alloc(Math.min(info.size, MAX_OWN_SKILL_MD));
    const read = readSync(fd, data, 0, data.length, 0);
    const text = data.subarray(0, read).toString("utf8");
    const front = parseFrontMatter(text);
    if (!("problem" in front)) return frontMatterName(front);
    // Not the strict form: take any line of the block that sets a name, so a collision is not missed.
    const loose = /^[ \t]*["']?name["']?[ \t]*:[ \t]*(.+?)[ \t]*$/m.exec(text.split(/^---[ \t]*$/m)[1] ?? "");
    return loose ? (loose[1] as string).replace(/^["']|["']$/g, "") : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

// Replaces each line that is only "@file" by that file, one level deep. Claude Code treats an import above
// the repo as external and skips it in a session that cannot ask for approval.
export function inlineImports(text: string, read: (name: string) => string | null): string {
  return text
    .split("\n")
    .map((line) => {
      const name = /^@([\w.-]+)\s*$/.exec(line)?.[1];
      if (!name || name.includes("..")) return line;
      const content = read(name);
      return content === null ? line : content.replace(/\n$/, "");
    })
    .join("\n");
}

export interface RunDirEntry {
  name: string;
  mtimeMs: number;
}

export function selectExpired(entries: readonly RunDirEntry[], live: ReadonlySet<string>, ttlMs: number, now: number): string[] {
  return entries.filter((entry) => !live.has(entry.name) && now - entry.mtimeMs > ttlMs).map((entry) => entry.name);
}

export interface GitOptions {
  cwd: string;
  timeoutMs?: number;
  // Added to GIT_ENV.
  env?: Record<string, string>;
  // Config for this call only, after SAFE_GIT_CONFIG.
  config?: readonly (readonly [string, string])[];
  // Replaced in the error text of a failed call.
  secrets?: readonly string[];
  // Aborted: git and the helpers it started are killed, and the call fails.
  signal?: AbortSignal | undefined;
}

// Config from the environment wins over every config file, so a nested repository or a planted config cannot
// make git run a command (fsmonitor, hooks) or step into a submodule with its own config. diff.external is
// not here: an empty value makes every git diff fail, and the clone's own .git/config is not writable by a session.
export const SAFE_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["diff.ignoreSubmodules", "all"],
  ["submodule.recurse", "false"],
  ["status.submoduleSummary", "false"],
  ["protocol.ext.allow", "never"],
  // A directory with HEAD, objects and refs is a repository to git, with a config of its own.
  ["safe.bareRepository", "explicit"],
];

// Appends entries after any GIT_CONFIG_* entries already in env; later entries win.
export function appendGitConfig(env: Record<string, string | undefined>, entries: readonly (readonly [string, string])[]): Record<string, string | undefined> {
  const count = Number(env.GIT_CONFIG_COUNT);
  const start = Number.isInteger(count) && count > 0 ? count : 0;
  const out = { ...env };
  entries.forEach(([key, value], index) => {
    out[`GIT_CONFIG_KEY_${start + index}`] = key;
    out[`GIT_CONFIG_VALUE_${start + index}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(start + entries.length);
  return out;
}

// GIT_NO_REPLACE_OBJECTS: a planted refs/replace entry could swap the base commit, and a diff against it
// would hide files from the review.
// GIT_CONFIG_PARAMETERS is removed here too: it would win over the appended entries.
export function withSafeGitConfig(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const rest = { ...env };
  delete rest.GIT_CONFIG_PARAMETERS;
  return { ...appendGitConfig(rest, SAFE_GIT_CONFIG), GIT_NO_REPLACE_OBJECTS: "1" };
}

export const forgeFreeDir = (runDir: string): string => join(runDir, "no-forge");

// ripgrep prints each line of an ignore file (.ignore, .rgignore, .gitignore) that it cannot read as a pattern,
// and such a file can be a link that leads out of the run directory.
export const RIPGREP_CONFIG = "--no-ignore-messages\n";

/**
 * Writes the ripgrep config of a run and returns its path, or null when it cannot be written. The file is in the
 * run directory, beside the clone: the file tools of a session write only inside the clone. It also takes the
 * place of a config of the runner's user, which could hold --follow or --pre.
 */
export function ripgrepConfig(runDir: string): string | null {
  const file = join(runDir, "ripgreprc");
  try {
    if (!existsSync(file) || readFileSync(file, "utf8") !== RIPGREP_CONFIG) {
      rmSync(file, { force: true });
      writeFileSync(file, RIPGREP_CONFIG, { mode: 0o444 });
    }
    return file;
  } catch {
    return null;
  }
}

// What Claude Code's session sandbox puts in the clone while a command runs, where nothing is: character devices and
// empty files and folders that keep the name read-only (measured with Claude Code 2.1.346). git add -A, git add .
// and git stash -u stop at the first one ("can only add regular files").
// A session cannot write in .claude at all, and Claude Code keeps an empty folder of its own there (.cc-writes).
// .mcp.json and the instruction files at the root are in the runner's own denyWrite and get the same entries where they are missing.
export const SANDBOX_MASKS = [".bash_profile", ".bashrc", ".gitconfig", ".gitmodules", ".idea", ".profile", ".ripgreprc", ".vscode", ".zprofile", ".zshrc", ".claude/", ".mcp.json", "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"];
const SESSION_EXCLUDES = `${SANDBOX_MASKS.map((name) => `/${name}`).join("\n")}\n`;

/**
 * The environment of a sandboxed session: its git ignores the entries of SANDBOX_MASKS that are not tracked. The
 * file is in the run directory, which the session can read but not write. It takes the place of the user's own
 * excludes file, which the session sandbox hides anyway. The runner's own git does not use it.
 */
export function withSessionExcludes(env: Record<string, string | undefined>, runDir: string | null): Record<string, string | undefined> {
  if (!runDir) return env;
  const file = join(runDir, "session-excludes");
  try {
    if (!existsSync(file) || readFileSync(file, "utf8") !== SESSION_EXCLUDES) {
      rmSync(file, { force: true });
      writeFileSync(file, SESSION_EXCLUDES, { mode: 0o444 });
    }
  } catch {
    return env;
  }
  return appendGitConfig(env, [["core.excludesFile", file]]);
}

/**
 * The environment of a session, for the programs of its read-only shell: rg with the run's config or with none,
 * and without POSIXLY_CORRECT, with which the GNU programs read a word after the first file name as a file name
 * and not as an option.
 */
export function withReadOnlyShell(env: Record<string, string | undefined>, runDir: string | null): Record<string, string | undefined> {
  const out = Object.fromEntries(Object.entries(env).filter(([name]) => name !== "POSIXLY_CORRECT" && name !== "RIPGREP_CONFIG_PATH"));
  const config = runDir ? ripgrepConfig(runDir) : null;
  if (config) out.RIPGREP_CONFIG_PATH = config;
  return out;
}

/**
 * The environment of a session or a gate command: no token of a forge or tracker CLI, those CLIs with an empty
 * config folder, no D-Bus session bus (the OS keyring where they may keep a login), and git that cannot ask for
 * or look up a credential. Code a session writes runs as the runner's user, so this only makes a credential
 * harder to reach; it is not a boundary. HOME stays: Claude Code needs its own login.
 */
export function withoutForgeCredentials(env: Record<string, string | undefined>, runDir: string | null): Record<string, string | undefined> {
  const drop = new Set([...HIDDEN_CREDENTIALS.token_vars, "SSH_AUTH_SOCK", "BRT_RUNNER_TOKEN", "BRT_HOOK_SECRET"]);
  const out = Object.fromEntries(
    Object.entries(withoutInheritedGit(env, "session")).filter(([name]) => !drop.has(name) && !HIDDEN_CREDENTIALS.env_prefixes.some((prefix) => name.startsWith(prefix))),
  );
  if (runDir) {
    const dir = forgeFreeDir(runDir);
    mkdirSync(dir, { recursive: true });
    for (const name of HIDDEN_CREDENTIALS.config_dirs) out[name] = dir;
  }
  Object.assign(out, HIDDEN_CREDENTIALS.set_vars);
  out.GIT_TERMINAL_PROMPT = "0";
  out.GIT_ASKPASS = "/bin/false";
  out.SSH_ASKPASS = "/bin/false";
  out.GIT_SSH_COMMAND = "/bin/false";
  // An empty value clears the list of credential helpers read so far.
  return appendGitConfig(out, [["credential.helper", ""]]);
}

/**
 * After a call that logged in, git sends the login to every credential helper to store it, and after a refused
 * login it asks them to erase it: a login in a URL would go into the user's store, and a good stored login could
 * be deleted. These entries replace the helper list with one helper that only reads: for "get" it runs
 * `git credential fill` with the config entries before them (so with the user's helpers), and it ignores
 * "store" and "erase". useHttpPath hands the path to that inner call, which matches a helper scoped to a path
 * and then drops the path again unless the user's config keeps it. The login goes over stdout only.
 */
export function withReadOnlyCredentials(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const count = Number(env.GIT_CONFIG_COUNT);
  const before = Number.isInteger(count) && count > 0 ? count : 0;
  return appendGitConfig(env, [
    ["credential.useHttpPath", "true"],
    ["credential.helper", ""],
    ["credential.helper", `!f() { test "$1" = get || exit 0; GIT_CONFIG_COUNT=${before} git credential fill; }; f`],
  ]);
}

// No prompts (a fetch without credentials must fail, not wait), no optional locks in the user's checkout,
// no hooks of the user's global config in the clone, and no writes to the user's credential helpers.
export function runnerGitEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return withReadOnlyCredentials(
    withSafeGitConfig({ ...withoutInheritedGh(withoutInheritedGit(env, "runner")), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" }),
  );
}

export const GIT_ENV = runnerGitEnv(process.env);

const CROSS_DEVICE_ERROR = /[Ii]nvalid cross-device link|[Ff]ailed to create link|\bEXDEV\b/;

// LC_ALL=C keeps the git text in English, so the match below works. A hard link cannot cross file systems, so git fails there. Retry with copies, in a clean target folder, for that error only.
export async function cloneLocal(source: string, clone: string, cwd: string, run: typeof git = git, signal?: AbortSignal): Promise<void> {
  try {
    await run(["clone", "--quiet", "--local", "--no-checkout", source, clone], { cwd, env: { LC_ALL: "C" }, signal });
  } catch (err) {
    if (!CROSS_DEVICE_ERROR.test(err instanceof Error ? err.message : String(err))) throw err;
    rmSync(clone, { recursive: true, force: true });
    await run(["clone", "--quiet", "--local", "--no-hardlinks", "--no-checkout", source, clone], { cwd, env: { LC_ALL: "C" }, signal });
  }
}

// Stands before what the server of the remote printed, as its hooks do when they refuse a push. It is not git's own text,
// so nothing is read from it.
export const REMOTE_TEXT = " Text of the remote: ";

function remoteText(stderr: string, secrets: readonly string[] = []): string {
  let text = stderr
    .split("\n")
    .flatMap((line) => (line.startsWith("remote:") ? [line.slice("remote:".length).trim()] : []))
    .filter((line) => line !== "")
    .join(" / ");
  for (const secret of secrets) text = text.replaceAll(secret, "***");
  if (text === "") return "";
  const head = redactStart(hideUrlLogins(text));
  const plain = head.text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
  return `${REMOTE_TEXT}"${head.cut || plain.length > 500 ? `${plain.slice(0, 499)}…` : plain}"`;
}

export function git(args: string[], options: GitOptions): Promise<string> {
  const base = options.env ? { ...GIT_ENV, ...options.env } : GIT_ENV;
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(`git ${args[0]}: not run, the work was stopped`));
    const argv = ["-c", "core.hooksPath=/dev/null", ...args];
    const exec = { cwd: options.cwd, env: options.config?.length ? appendGitConfig(base, options.config) : base, timeout: options.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
    const done = (err: (Error & { killed?: boolean }) | null, stdout: string, stderr: string): void => {
      if (err) {
        const lines = String(stderr).trim().split("\n").filter((line) => !line.startsWith("hint:"));
        let detail = hideUrlLogins(lines.slice(-3).join(" ").trim() || err.message);
        for (const secret of options.secrets ?? []) detail = detail.replaceAll(secret, "***");
        // A hook can print as much as it likes, and the detail is redacted again further on.
        if (detail.length > REDACT_INPUT) detail = `${redactStart(detail).text}…`;
        if (args[0] === "push") detail += remoteText(String(stderr), options.secrets);
        reject(new Error(err.killed ? `git ${args[0]} timed out after ${options.timeoutMs ?? GIT_TIMEOUT_MS} ms` : `git ${args[0]}: ${detail}`));
      } else resolve(String(stdout));
    };
    if (signal === undefined) execFile("git", argv, { ...exec, killSignal: "SIGKILL" }, (err, stdout, stderr) => done(err as (Error & { killed?: boolean }) | null, stdout, stderr));
    else gitGroup(argv, { ...exec, signal }, done);
  });
}

// As execFile, with git in a process group of its own. The helpers of git (index-pack, remote-https) can still write
// after git itself is dead, so an abort and a timeout kill the whole group. execFile cannot do that.
function gitGroup(
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; timeout: number; maxBuffer: number; signal: AbortSignal },
  done: (err: (Error & { killed?: boolean }) | null, stdout: string, stderr: string) => void,
): void {
  const child = spawn("git", args, { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const out = { stdout: "", stderr: "" };
  let failure: (Error & { killed?: boolean }) | null = null;
  const kill = (why: string, killed = false): void => {
    failure ??= Object.assign(new Error(why), { killed });
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group ended by itself.
    }
    child.stdout.destroy();
    child.stderr.destroy();
  };
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8").on("data", (text: string) => {
      out[name] += text;
      if (out[name].length > options.maxBuffer) kill(`${name} is longer than ${options.maxBuffer} characters`);
    });
  }
  const timer = setTimeout(() => kill("timed out", true), options.timeout);
  const onAbort = (): void => kill("the work was stopped");
  options.signal.addEventListener("abort", onAbort, { once: true });
  child.on("error", (err) => (failure ??= err));
  child.on("close", (code, killedBy) => {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onAbort);
    done(failure ?? (code === 0 ? null : new Error(`git ended with ${killedBy ?? `exit code ${code}`}`)), out.stdout, out.stderr);
  });
}

/**
 * Config for a git call that writes or reads file content in a clone (add, checkout): every filter driver that a
 * config file names (the user's global config can name one, such as lfs) gets empty commands, so no filter runs on
 * content that a session wrote. Line endings are not converted by config either; a .gitattributes rule still can,
 * and the capture checks that. An empty filter command makes git pass the content as it is.
 */
export async function filtersOff(cwd: string, signal?: AbortSignal): Promise<[string, string][]> {
  const keys = await git(["config", "--list", "--name-only", "-z"], { cwd, signal });
  const names = new Set<string>();
  for (const key of keys.split("\0")) {
    if (!key.toLowerCase().startsWith("filter.")) continue;
    const last = key.lastIndexOf(".");
    if (last > "filter.".length) names.add(key.slice("filter.".length, last));
  }
  const config: [string, string][] = [
    ["core.autocrlf", "false"],
    ["core.safecrlf", "false"],
  ];
  for (const name of [...names].sort()) {
    for (const variable of ["clean", "smudge", "process"]) config.push([`filter.${name}.${variable}`, ""]);
    config.push([`filter.${name}.required`, "false"]);
  }
  return config;
}

const gitOrNull = (args: string[], options: GitOptions): Promise<string | null> => git(args, options).then((out) => out.trim(), () => null);

export interface RemoteUrlParts {
  // The URL without a password, and without a user name too unless the scheme is ssh.
  url: string;
  // As written in the URL, still percent-encoded.
  username?: string;
  password?: string;
}

const UNREADABLE_URL =
  'the "origin" URL of the source checkout has a form the runner cannot clean of a login (the part before the first "/" has an "@" with a second "@", a "?", a "#", a backslash or a space, or the URL is a "helper::" form); change the URL in the source checkout';

/**
 * ssh keeps its user name: it is part of the address ("git@host") and not a secret. A local path and the
 * scp form ("git@host:path") have no place for a password and stay as they are, and so does a URL with no
 * "@" before its first "/": an "@" in the path is not a login. Throws, without the URL in the message, when
 * a login could stay in the result.
 */
export function splitRemoteUrl(url: string): RemoteUrlParts {
  if (/^[A-Za-z0-9][A-Za-z0-9+.-]*::/.test(url)) throw new Error(UNREADABLE_URL);
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(.*)$/s.exec(url);
  if (!match) return { url };
  const [, scheme = "", authority = "", path = ""] = match;
  const at = authority.indexOf("@");
  if (at < 0) {
    // "https://user:pass/word@host/r.git": a password with a "/" that was not encoded.
    if (path.includes("@") && /:(?!\d*$)[^\]]*$/.test(authority)) throw new Error(UNREADABLE_URL);
    return { url };
  }
  // eslint-disable-next-line no-control-regex
  if (authority.indexOf("@", at + 1) >= 0 || /[?#\\\x00-\x20\x7f]/.test(authority)) throw new Error(UNREADABLE_URL);
  const userinfo = authority.slice(0, at);
  const colon = userinfo.indexOf(":");
  const username = colon < 0 ? userinfo : userinfo.slice(0, colon);
  const keepUser = /^(ssh|git\+ssh|ssh\+git)$/i.test(scheme) && username !== "";
  const parts: RemoteUrlParts = { url: `${scheme}://${keepUser ? `${username}@` : ""}${authority.slice(at + 1)}${path}` };
  if (username !== "") parts.username = username;
  if (colon >= 0) parts.password = userinfo.slice(colon + 1);
  return parts;
}

function decodeUrlBytes(text: string): Buffer {
  const bytes: number[] = [];
  const raw = Buffer.from(text, "utf8");
  for (let i = 0; i < raw.length; i += 1) {
    const hex = raw[i] === 0x25 ? raw.subarray(i + 1, i + 3).toString("latin1") : "";
    const value = /^[0-9A-Fa-f]{2}$/.test(hex) ? parseInt(hex, 16) : 0;
    if (value > 0) {
      bytes.push(value);
      i += 2;
    } else bytes.push(raw[i] ?? 0);
  }
  return Buffer.from(bytes);
}

// As git decodes a URL part: each valid %XX alone, anything else stays as it is.
export const decodeUrlPart = (text: string): string => decodeUrlBytes(text).toString("utf8");

// As git writes a user name into its own messages: every byte but letters, digits and - . _ ~ as %XX.
export function gitUrlEncode(bytes: Buffer): string {
  let out = "";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9._~-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

// The login part of any URL in a text: "scheme://<login>@" becomes "scheme://***@".
export const hideUrlLogins = (text: string): string => text.replace(/:\/\/[^/@\s'"]*@/g, "://***@");

// What a git call of the runner needs to log in to origin the way the source checkout does.
export interface OriginLogin {
  config: (readonly [string, string])[];
  // Texts that must not leave git() in an error message.
  secrets: string[];
}

const MIN_BARE_SECRET = 8;

/**
 * For an http(s) origin URL with a login: a rewrite rule that gives the clone's URL its login back, for one git
 * call. git then sends exactly what it sends in the source checkout. The rule lives in the environment of that
 * call and matches only that URL; nothing is written into the clone. null when the URL carries no login.
 */
export function originLoginOf(originUrl: string): OriginLogin | null {
  const parts = splitRemoteUrl(originUrl);
  if (!/^https?:\/\//i.test(parts.url) || (parts.username === undefined && parts.password === undefined)) return null;
  const secrets = new Set<string>();
  const forms = (text: string) => [text, decodeUrlPart(text), encodeURIComponent(decodeUrlPart(text)), gitUrlEncode(decodeUrlBytes(text))];
  for (const form of forms(parts.password ?? "")) if (form !== "") secrets.add(form);
  for (const form of forms(parts.username ?? "")) {
    if (form === "") continue;
    secrets.add(`${form}@`);
    // Often the token itself; a short name is left alone so that it is not cut out of every other word.
    if (form.length >= MIN_BARE_SECRET) secrets.add(form);
  }
  // git 2.46.0 through 2.48 (Debian 13 ships 2.47.3) treats an empty user name as no login and sends ":",
  // so the password in the URL is never sent. http.<url>.proactiveAuth=basic makes that git put the user
  // name and the password from the URL on the request instead. The key matches only this URL. git before
  // 2.46 ignores it. From git 2.49 the password is sent either way (610cbc1dfb introduced it, 3306edb380 fixed it).
  const config: [string, string][] = [[`url.${originUrl}.insteadOf`, parts.url]];
  if (parts.username === undefined && parts.password) config.push([`http.${parts.url}.proactiveAuth`, "basic"]);
  return {
    config,
    secrets: [...secrets].sort((a, b) => b.length - a.length),
  };
}

// Read from the source checkout each time it is needed, so the secret is in no file of the run.
export async function originLogin(sourcePath: string): Promise<OriginLogin | null> {
  const originUrl = await gitOrNull(["config", "--get", "remote.origin.url"], { cwd: sourcePath });
  return originUrl ? originLoginOf(originUrl) : null;
}

function listFiles(root: string, dir: string, depth = 0): string[] {
  const abs = join(root, dir);
  if (depth > 8 || !existsSync(abs)) return [];
  const out: string[] = [];
  for (const name of readdirSync(abs).sort()) {
    const rel = `${dir}/${name}`;
    const stat = statSync(join(root, rel), { throwIfNoEntry: false });
    if (stat?.isDirectory()) out.push(...listFiles(root, rel, depth + 1));
    else if (stat?.isFile()) out.push(rel);
  }
  return out;
}

// Run directories of the doctor. The sweep leaves them alone for a day, since the doctor does not touch them while it runs.
export const DOCTOR_RUN_PREFIX = "doctor-";
const DOCTOR_KEEP_MS = 86_400_000;

/**
 * Looks for `branch` on the origin of a clone. When it is there, it is fetched to origin/<branch>, so a session can
 * read it; the local branch of the run stays at the base, which must be checked out. Never throws: a check that fails
 * says why in `error`.
 */
export async function checkRemoteBranch(clone: string, branch: string, login: OriginLogin | null, timeoutMs: number, signal?: AbortSignal): Promise<RemoteBranch> {
  const ref = `refs/heads/${branch}`;
  let listed: string;
  try {
    listed = await git(["ls-remote", "--heads", "origin", ref], { cwd: clone, timeoutMs, signal, ...login });
  } catch (err) {
    return { found: false, error: `could not look for ${branch} on origin: ${err instanceof Error ? err.message : String(err)}` };
  }
  const sha = listed
    .split("\n")
    .map((line) => line.split("\t"))
    .find(([, name]) => name === ref)?.[0];
  if (!sha) return { found: false };
  const found: RemoteBranch = { found: true, sha, fetched: false };
  try {
    await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `+${ref}:refs/remotes/origin/${branch}`], { cwd: clone, timeoutMs, signal, ...login });
    found.fetched = true;
  } catch (err) {
    found.error = `${branch} is on origin but could not be fetched: ${err instanceof Error ? err.message : String(err)}`;
    return found;
  }
  // HEAD is the base here. When the branch is in its history, the push of the delivery moves the branch forward.
  const mergeBase = await git(["merge-base", `refs/remotes/origin/${branch}`, "HEAD"], { cwd: clone, signal }).then((out) => out.trim(), () => null);
  if (mergeBase !== null) found.fast_forward = mergeBase === sha;
  const ahead = await git(["rev-list", "--count", `HEAD..refs/remotes/origin/${branch}`], { cwd: clone, signal }).then((out) => Number(out.trim()), () => NaN);
  if (Number.isSafeInteger(ahead) && ahead >= 0) found.ahead = ahead;
  return found;
}

export interface WorkspaceManagerOptions {
  state_dir: string;
  // The folder whose .claude/agents, .claude/skills, AGENTS.md and CLAUDE.md go into each run. null: none.
  kit_root: string | null;
  // The folder whose agent-docs/skills.json declares more skills. Absent or null: none.
  skills_root?: string | null;
  fetch_timeout_ms?: number;
  log: Log;
  // Told the run folder after it was removed (the runner closes the run's socket of the gate proxy).
  on_removed?: (runDir: string) => void;
}

export interface WorkspaceManager {
  readonly runs_dir: string;
  // The clone's origin is the source's origin URL without its user name and password (see splitRemoteUrl).
  prepare(runId: string, sourcePath: string, options?: PrepareOptions): Promise<PreparedWorkspace>;
  // Workspace runs: ws/ with the kit files at its root and one clone per repo, each on options.branch.
  prepareRun(runId: string, repos: readonly WorkspaceRepoSpec[], options?: PrepareOptions): Promise<PreparedWorkspaceRun>;
  // A clean clone of the source's default branch as it is on origin now, with `branch` checked out at it. It fails when
  // origin cannot be read. The source is only read.
  // local: as PrepareOptions.local.
  checkout(sourcePath: string, clone: string, branch: string, signal?: AbortSignal, local?: boolean): Promise<ClonedBase & { login: OriginLogin | null }>;
  // Removes the run directory. Returns false when there was nothing to remove or it was refused.
  remove(runId: string, why: string): boolean;
  // The same, without blocking the runner while the files go.
  removeAsync(runId: string, why: string): Promise<boolean>;
  // Marks a run as used now, so the retention clock starts when its session ends.
  touch(runId: string): void;
  sweep(live: ReadonlySet<string>, ttlMs: number, now?: number): string[];
}

// Reads the source checkout only. Throws when no run can start from it.
export async function inspectSource(source: string, signal?: AbortSignal, local?: boolean): Promise<SourceInfo> {
  const top = await gitOrNull(["rev-parse", "--show-toplevel"], { cwd: source, signal });
  if (top === null || realpathSync(top) !== source) throw new Error(`${source} is not the top of a git checkout`);
  const originUrl = await gitOrNull(["config", "--get", "remote.origin.url"], { cwd: source, signal });
  if (!originUrl) {
    if (local !== true) throw new Error(`${source} has no "origin" remote, so add it back with "git remote add origin <url>". Without it only a typed task works there, and a prompt run only on a repo that REPOS names local/...`);
    const heads = new Set(((await gitOrNull(["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], { cwd: source, signal })) ?? "").split("\n").filter(Boolean));
    const current = await gitOrNull(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: source, signal });
    const own = ["main", "master"].find((name) => heads.has(name)) ?? current;
    if (own === null) throw new Error(`${source} has no branch main or master, and no branch is checked out`);
    return { source, cleanUrl: null, login: null, remoteRefs: null, branch: own };
  }
  const cleanUrl = splitRemoteUrl(originUrl).url;
  const login = originLoginOf(originUrl);
  const originHead = await gitOrNull(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: source, signal });
  const remoteRefs = await gitOrNull(["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"], { cwd: source, signal });
  const branch = pickDefaultBranch(originHead, new Set((remoteRefs ?? "").split("\n").filter(Boolean)));
  return { source, cleanUrl, login, remoteRefs, branch };
}

// The commit that a run starts from, as the source checkout knows it now.
export async function sourceBase(source: string, signal?: AbortSignal): Promise<string> {
  const { cleanUrl, branch } = await inspectSource(realpathSync(source), signal, true);
  return `${cleanUrl === null ? "refs/heads" : "refs/remotes/origin"}/${branch}`;
}

export function createWorkspaceManager(options: WorkspaceManagerOptions): WorkspaceManager {
  const runsDir = join(options.state_dir, "runs");
  mkdirSync(runsDir, { recursive: true });
  const realRuns = realpathSync(runsDir);
  const fetchTimeout = options.fetch_timeout_ms ?? DEFAULT_FETCH_TIMEOUT_MS;

  // The run directory, or null with the reason when it would not be a direct child of the runs dir.
  function runDirOf(runId: string): { dir: string } | { error: string } {
    const bad = checkPathSegment("run id", runId);
    if (bad) return { error: bad };
    const dir = join(realRuns, runId);
    if (dirname(dir) !== realRuns) return { error: `run directory ${dir} is not inside ${realRuns}` };
    return { dir };
  }

  async function prepare(runId: string, sourcePath: string, prepareOptions: PrepareOptions = {}): Promise<PreparedWorkspace> {
    const runDir = runDirOf(runId);
    if ("error" in runDir) throw new Error(runDir.error);
    if (!existsSync(sourcePath)) throw new Error(`repo path ${sourcePath} does not exist`);
    const source = realpathSync(sourcePath);
    const repoName = basename(source);
    const badRepo = checkPathSegment("repo directory name", repoName);
    if (badRepo) throw new Error(badRepo);
    if (existsSync(runDir.dir)) throw new Error(`run directory ${runDir.dir} already exists`);

    const info = await inspectSource(source, prepareOptions.signal, prepareOptions.local === true || prepareOptions.allow_no_origin === true);
    const declared = declaredSkills(options.skills_root ?? null, prepareOptions.alias === undefined ? [] : [prepareOptions.alias]);
    mkdirSync(runDir.dir);
    const clone = join(runDir.dir, repoName);
    try {
      const base = await cloneSource(info, clone, runDir.dir, prepareOptions);
      const kit = await copyKit(runDir.dir, clone, [...(declared.repos.get(prepareOptions.alias ?? "") ?? []), ...declared.global], prepareOptions.signal);
      const prepared: PreparedWorkspace = {
        path: realpathSync(clone),
        run_dir: runDir.dir,
        repo: repoName,
        ...base,
        kit_files: kit.files,
        skills: kit.skills,
        skipped_skills: kit.skipped,
      };
      if (prepareOptions.branch) prepared.branch = prepareOptions.branch;
      return prepared;
    } catch (err) {
      remove(runId, "its workspace could not be prepared");
      throw err;
    }
  }

  async function cloneSource(info: SourceInfo, clone: string, cwd: string, prepareOptions: PrepareOptions): Promise<ClonedBase> {
    const newBranch = prepareOptions.branch;
    const { source, cleanUrl, login, remoteRefs, branch } = info;
    const signal = prepareOptions.signal;
    const baseRef = cleanUrl === null ? branch : `origin/${branch}`;
    if (newBranch === branch) throw new Error(`the run branch ${newBranch} is the default branch of origin`);
    // --local hard-links the object files; it never writes into the source.
    await cloneLocal(source, clone, cwd, git, signal);
    if (cleanUrl === null) return cloneUnaddressed(clone, branch, newBranch, signal);
    // The clone maps the user's local branches to origin/*. Drop them and take the source's view of origin instead.
    const mapped = await git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin", "refs/heads"], { cwd: clone, signal });
    for (const ref of mapped.split("\n").filter(Boolean)) await git(["update-ref", "--no-deref", "-d", ref], { cwd: clone, signal });
    if (remoteRefs) {
      await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", source, "+refs/remotes/origin/*:refs/remotes/origin/*"], { cwd: clone, signal });
    }
    await git(["remote", "set-url", "origin", cleanUrl], { cwd: clone, signal });

    let fetched = true;
    let fetchError: string | undefined;
    try {
      if (prepareOptions.local === true) fetched = false;
      else {
        await git(["fetch", "--quiet", "--no-write-fetch-head", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
          cwd: clone,
          timeoutMs: fetchTimeout,
          signal,
          ...login,
        });
      }
    } catch (err) {
      fetched = false;
      fetchError = err instanceof Error ? err.message : String(err);
    }
    if (!fetched && prepareOptions.require_fetched_base) throw new BaseNotFetchedError([{ base_ref: baseRef, error: fetchError ?? "unknown error" }]);
    const sha = await gitOrNull(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`], { cwd: clone, signal });
    if (!sha) throw new Error(`no base: ${baseRef} could not be fetched (${fetchError ?? "unknown"}) and the source has no local copy of it`);
    const config = await filtersOff(clone, signal);
    if (newBranch) await git(["checkout", "--quiet", "--no-track", "-b", newBranch, sha], { cwd: clone, config, signal });
    else await git(["checkout", "--quiet", "--detach", sha], { cwd: clone, config, signal });
    await git(["remote", "set-head", "origin", branch], { cwd: clone, signal }).catch(() => "");
    const base: ClonedBase = { base_ref: baseRef, base_sha: sha, default_branch: branch, fetched };
    if (fetchError !== undefined) base.fetch_error = fetchError;
    const date = prepareOptions.local === true ? await commitDate(clone, sha, signal) : undefined;
    if (date !== undefined) base.base_date = date;
    // A second call to an origin that just failed would only wait for the same timeout again.
    if (newBranch && prepareOptions.local !== true) base.remote_branch = fetched ? await checkRemoteBranch(clone, newBranch, login, fetchTimeout, signal) : { found: false, error: `not checked: origin not reachable (the fetch of ${baseRef} failed)` };
    const remote = base.remote_branch;
    if (newBranch && prepareOptions.from_remote_branch && remote?.found === true && remote.fetched === true && remote.sha !== undefined) {
      await git(["checkout", "--quiet", "--no-track", "-B", newBranch, remote.sha], { cwd: clone, config, signal });
      base.base_ref = `origin/${newBranch}`;
      base.base_sha = remote.sha;
      remote.continued = true;
    }
    return base;
  }

  // A source without an origin: its own default branch, and no remote in the clone, so nothing can push into the source.
  async function cloneUnaddressed(clone: string, branch: string, newBranch: string | undefined, signal?: AbortSignal): Promise<ClonedBase> {
    const sha = await gitOrNull(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`], { cwd: clone, signal });
    if (!sha) throw new Error(`no base: the source has no commit on ${branch}`);
    const config = await filtersOff(clone, signal);
    if (newBranch) await git(["checkout", "--quiet", "--no-track", "-b", newBranch, sha], { cwd: clone, config, signal });
    else await git(["checkout", "--quiet", "--detach", sha], { cwd: clone, config, signal });
    await git(["remote", "remove", "origin"], { cwd: clone, signal });
    const local = await git(["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: clone, signal });
    for (const ref of local.split("\n").filter((name) => name !== "" && name !== `refs/heads/${newBranch}`)) await git(["update-ref", "--no-deref", "-d", ref], { cwd: clone, signal });
    const date = await commitDate(clone, sha, signal);
    return { base_ref: branch, base_sha: sha, default_branch: branch, fetched: false, ...(date === undefined ? {} : { base_date: date }) };
  }

  // undefined instead of anything that is not a plain date: the field is optional, and the event must not be refused for it.
  const commitDate = async (cwd: string, sha: string, signal?: AbortSignal): Promise<string | undefined> => {
    // log.showSignature of the user would put the text of gpg before the date.
    const date = (await gitOrNull(["show", "-s", "--no-show-signature", "--format=%cs", sha], { cwd, signal }))?.trim();
    return date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
  };

  async function checkout(sourcePath: string, clone: string, branch: string, signal?: AbortSignal, local?: boolean): Promise<ClonedBase & { login: OriginLogin | null }> {
    const info = await inspectSource(realpathSync(sourcePath), signal, local);
    return { ...(await cloneSource(info, clone, dirname(clone), { branch, require_fetched_base: local !== true, signal, ...(local === true ? { local } : {}) })), login: info.login };
  }

  async function prepareRun(runId: string, specs: readonly WorkspaceRepoSpec[], prepareOptions: PrepareOptions = {}): Promise<PreparedWorkspaceRun> {
    const runDir = runDirOf(runId);
    if ("error" in runDir) throw new Error(runDir.error);
    if (specs.length === 0) throw new Error("the workspace has no repos");
    const sources: { spec: WorkspaceRepoSpec; info: SourceInfo }[] = [];
    for (const spec of specs) {
      const bad = checkPathSegment("repo alias", spec.alias) ?? checkRelPath(spec.rel);
      if (bad) throw new Error(`repo "${spec.alias}": ${bad}`);
      if (!existsSync(spec.source)) throw new Error(`repo "${spec.alias}": path ${spec.source} does not exist`);
      try {
        sources.push({ spec, info: await inspectSource(realpathSync(spec.source), prepareOptions.signal) });
      } catch (err) {
        throw new Error(`repo "${spec.alias}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    }
    if (existsSync(runDir.dir)) throw new Error(`run directory ${runDir.dir} already exists`);
    const declared = declaredSkills(options.skills_root ?? null, specs.map((spec) => spec.alias));
    mkdirSync(runDir.dir);
    const ws = join(runDir.dir, WS_DIR);
    try {
      mkdirSync(ws);
      const repos: PreparedRepoClone[] = [];
      const unfetched: UnfetchedBase[] = [];
      for (const { spec, info } of sources) {
        const clone = join(ws, ...spec.rel.split("/"));
        try {
          mkdirSync(dirname(clone), { recursive: true });
          if (linkOnPath(ws, relative(ws, dirname(clone))) || existsSync(clone)) throw new Error(`${clone} is not a new folder inside ${ws}`);
          const base = await cloneSource(info, clone, ws, prepareOptions);
          repos.push({ alias: spec.alias, rel: spec.rel, path: realpathSync(clone), ...base });
        } catch (err) {
          prepareOptions.signal?.throwIfAborted();
          if (err instanceof BaseNotFetchedError) {
            unfetched.push(...err.failures.map((failure) => ({ ...failure, repo: spec.alias })));
            continue;
          }
          throw new Error(`repo "${spec.alias}" could not be cloned: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      }
      if (unfetched.length > 0) throw new BaseNotFetchedError(unfetched);
      const kit = await copyKitToRoot(ws, declared, prepareOptions.signal);
      for (const repo of repos) {
        const own = await copySkills(repo.path, declared.repos.get(repo.alias) ?? [], [], repo.alias, prepareOptions.signal);
        kit.files.push(...own.files);
        kit.skills.push(...own.skills);
        kit.skipped.push(...own.skipped);
      }
      return { path: realpathSync(ws), run_dir: runDir.dir, repos, kit_files: kit.files, skills: kit.skills, skipped_skills: kit.skipped };
    } catch (err) {
      remove(runId, "its workspace could not be prepared");
      throw err;
    }
  }

  interface KitCopy {
    files: string[];
    skills: CopiedSkill[];
    skipped: SkippedSkill[];
  }

  // The skills of the kit's own .claude/skills: one entry per folder there, with its files as paths below the kit.
  function kitSkills(root: string): Map<string, string[]> {
    const skills = new Map<string, string[]>();
    for (const file of listFiles(root, SKILLS_DIR)) {
      const rest = file.slice(SKILLS_DIR.length + 1);
      if (!rest.includes("/")) continue;
      const name = rest.slice(0, rest.indexOf("/"));
      skills.set(name, [...(skills.get(name) ?? []), file]);
    }
    return skills;
  }

  /**
   * Puts skills into .claude/skills of `folder` (a clone, or ws/ of a workspace run), a whole skill or nothing. The
   * order is the precedence: a skill that `folder` already has wins (the repo's own), then the declared ones in the
   * order given, then those of the kit's .claude/skills. Names are compared without letter case.
   */
  async function copySkills(folder: string, declared: readonly DeclaredSkill[], kitNames: readonly string[], repo?: string, signal?: AbortSignal): Promise<KitCopy> {
    const out: KitCopy = { files: [], skills: [], skipped: [] };
    const root = options.kit_root;
    const fromKit = root && kitNames.length > 0 ? kitSkills(root) : new Map<string, string[]>();
    const wanted: { name: string; source: SkillSource }[] = [...declared.map(({ name, source }) => ({ name, source })), ...kitNames.map((name) => ({ name, source: "kit" as const }))];
    if (wanted.length === 0) return out;
    const where = repo === undefined ? {} : { repo };
    const skillsDir = join(folder, SKILLS_DIR);
    // A repo can track .claude (or a directory in it) as a symlink; a copy through it would land outside the clone.
    const blocked = linkOnPath(folder, dirname(SKILLS_DIR)) || (lstatSync(skillsDir, { throwIfNoEntry: false })?.isDirectory() === false);
    if (blocked) {
      for (const skill of wanted) out.skipped.push({ ...skill, ...where, reason: `${SKILLS_DIR} of the repo is not a plain folder` });
      return out;
    }
    const taken = new Map<string, string>();
    const isClone = lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined;
    if (isClone) {
      for (const path of (await git(["ls-files", "-z", "--", SKILLS_DIR], { cwd: folder, signal })).split("\0").filter(Boolean)) {
        const name = path.slice(SKILLS_DIR.length + 1).split("/")[0] as string;
        taken.set(asciiLower(name), "the repo has its own skill of this name");
      }
    }
    if (existsSync(skillsDir)) {
      const own = readdirSync(skillsDir).sort();
      for (const name of own) taken.set(asciiLower(name), "the repo has its own skill of this name");
      for (const name of own.slice(0, MAX_OWN_SKILLS)) {
        const named = ownSkillName(join(skillsDir, name));
        if (named !== undefined && !taken.has(asciiLower(named))) taken.set(asciiLower(named), `the repo's own skill in ${SKILLS_DIR}/${name} has this name in its SKILL.md`);
      }
    }
    const excludes: string[] = [];
    const sourceText: Record<SkillSource, string> = { kit: `${SKILLS_DIR} of the kit`, declared_global: "the global list of skills.json", declared_repo: "the repo's list of skills.json" };
    const place = (skill: { name: string; source: SkillSource }, write: (dir: string) => string[]): void => {
      const reason = taken.get(asciiLower(skill.name));
      if (reason !== undefined) {
        out.skipped.push({ ...skill, ...where, reason });
        return;
      }
      taken.set(asciiLower(skill.name), `a skill of this name comes from ${sourceText[skill.source]}`);
      const dir = join(skillsDir, skill.name);
      mkdirSync(dir, { recursive: true });
      for (const rel of write(dir)) {
        out.files.push(join(dir, rel));
        excludes.push(excludeLine(`${SKILLS_DIR}/${skill.name}/${rel}`));
      }
      out.skills.push({ ...skill, ...where, dir });
    };
    for (const skill of declared) {
      place({ name: skill.name, source: skill.source }, (dir) =>
        skill.files.map((file) => {
          mkdirSync(dirname(join(dir, file.rel)), { recursive: true });
          writeFileSync(join(dir, file.rel), file.data, { flag: "wx", mode: file.mode | 0o600 });
          return file.rel;
        }),
      );
    }
    for (const name of kitNames) {
      place({ name, source: "kit" }, (dir) =>
        (fromKit.get(name) ?? []).map((file) => {
          const rel = file.slice(SKILLS_DIR.length + name.length + 2);
          mkdirSync(dirname(join(dir, rel)), { recursive: true });
          copyFileSync(join(root as string, file), join(dir, rel), constants.COPYFILE_EXCL);
          return rel;
        }),
      );
    }
    if (isClone) addExcludes(folder, excludes);
    return out;
  }

  function addExcludes(clone: string, excludes: readonly string[]): void {
    if (excludes.length === 0) return;
    const exclude = join(clone, ".git", "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `\n# brt runner: kit files copied from ${options.kit_root ?? options.skills_root}\n${excludes.join("\n")}\n`);
  }

  // The kit files that are not part of a skill folder: the agents, and a file right in .claude/skills.
  const looseKitFiles = (root: string): string[] => KIT_DIRS.flatMap((dir) => listFiles(root, dir)).filter((file) => !file.startsWith(`${SKILLS_DIR}/`) || !file.slice(SKILLS_DIR.length + 1).includes("/"));

  function writeKitDocs(root: string, into: string): string[] {
    const copied: string[] = [];
    const readKit = (name: string) => (statSync(join(root, name), { throwIfNoEntry: false })?.isFile() ? readFileSync(join(root, name), "utf8") : null);
    for (const doc of KIT_DOCS) {
      const text = readKit(doc);
      if (text === null) continue;
      writeFileSync(join(into, doc), doc === "CLAUDE.md" ? inlineImports(text, readKit) : text);
      copied.push(join(into, doc));
    }
    return copied;
  }

  // Workspace runs: the kit files and the global declared skills go to the root of ws/, where the session starts.
  async function copyKitToRoot(ws: string, declared: DeclaredSkills, signal?: AbortSignal): Promise<KitCopy> {
    const root = options.kit_root;
    const out: KitCopy = { files: [], skills: [], skipped: [] };
    for (const file of root ? looseKitFiles(root) : []) {
      const target = join(ws, file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root as string, file), target, constants.COPYFILE_EXCL);
      out.files.push(target);
    }
    const skills = await copySkills(ws, declared.global, root ? [...kitSkills(root).keys()] : [], undefined, signal);
    out.files.push(...skills.files);
    out.skills.push(...skills.skills);
    out.skipped.push(...skills.skipped);
    if (root) out.files.push(...writeKitDocs(root, ws));
    return out;
  }

  function linkOnPath(base: string, relativeDir: string): boolean {
    let current = base;
    for (const segment of relativeDir.split(sep).filter(Boolean)) {
      current = join(current, segment);
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (info === undefined) return false;
      if (!info.isDirectory()) return true;
    }
    return false;
  }

  async function copyKit(runDir: string, clone: string, declared: readonly DeclaredSkill[], signal?: AbortSignal): Promise<KitCopy> {
    const root = options.kit_root;
    const out: KitCopy = { files: [], skills: [], skipped: [] };
    if (root) {
      const kitFiles = looseKitFiles(root);
      const tracked = new Set((await git(["ls-files", "-z", "--", ".claude"], { cwd: clone, signal })).split("\0").filter(Boolean));
      const existing = new Set(kitFiles.filter((file) => lstatSync(join(clone, file), { throwIfNoEntry: false }) !== undefined));
      const excludes: string[] = [];
      for (const file of planKitCopy(kitFiles, tracked, existing)) {
        const target = join(clone, file);
        // A repo can track .claude (or a directory in it) as a symlink; a copy through it would land outside the clone.
        if (linkOnPath(clone, dirname(file))) continue;
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(root, file), target, constants.COPYFILE_EXCL);
        out.files.push(target);
        excludes.push(excludeLine(file));
      }
      addExcludes(clone, excludes);
    }
    const skills = await copySkills(clone, declared, root ? [...kitSkills(root).keys()] : [], undefined, signal);
    out.files.push(...skills.files);
    out.skills.push(...skills.skills);
    out.skipped.push(...skills.skipped);
    // Claude Code reads CLAUDE.md from the parent directories of its cwd, so these sit above the clone.
    if (root) out.files.push(...writeKitDocs(root, runDir));
    return out;
  }

  // The run directory when it may be removed; says in the log that it goes.
  function removable(runId: string, why: string): string | null {
    const runDir = runDirOf(runId);
    if ("error" in runDir) {
      options.log("error", `not removing run ${runId}: ${runDir.error}`, runId);
      return null;
    }
    const stat = lstatSync(runDir.dir, { throwIfNoEntry: false });
    if (!stat) return null;
    // A symlink here would resolve somewhere else; rmSync would only unlink it, but refuse it anyway.
    if (!stat.isDirectory() || !isInside(realRuns, realpathSync(runDir.dir))) {
      options.log("error", `not removing ${runDir.dir}: it is not a directory inside ${realRuns}`, runId);
      return null;
    }
    options.log("info", `removing run directory ${runDir.dir} (${why})`, runId);
    return runDir.dir;
  }

  function remove(runId: string, why: string): boolean {
    const dir = removable(runId, why);
    if (dir === null) return false;
    removeTree(dir);
    options.on_removed?.(dir);
    return true;
  }

  async function removeAsync(runId: string, why: string): Promise<boolean> {
    const dir = removable(runId, why);
    if (dir === null) return false;
    await removeTreeAsync(dir);
    options.on_removed?.(dir);
    return true;
  }

  function touch(runId: string): void {
    const runDir = runDirOf(runId);
    if ("error" in runDir || !existsSync(runDir.dir)) return;
    const now = new Date();
    utimesSync(runDir.dir, now, now);
  }

  function sweep(live: ReadonlySet<string>, ttlMs: number, now = Date.now()): string[] {
    const entries: RunDirEntry[] = [];
    for (const name of readdirSync(realRuns)) {
      const stat = lstatSync(join(realRuns, name), { throwIfNoEntry: false });
      if (stat && !(name.startsWith(DOCTOR_RUN_PREFIX) && now - stat.mtimeMs < DOCTOR_KEEP_MS)) entries.push({ name, mtimeMs: stat.mtimeMs });
    }
    const removed: string[] = [];
    for (const name of selectExpired(entries, live, ttlMs, now)) {
      const days = Math.floor(ttlMs / 86_400_000);
      if (remove(name, `older than ${days > 0 ? `${days} days` : `${ttlMs} ms`} with no live session`)) removed.push(name);
    }
    return removed;
  }

  return { runs_dir: realRuns, prepare, prepareRun, checkout, remove, removeAsync, touch, sweep };
}
