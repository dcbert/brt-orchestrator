import { isMemoryTool } from "@brt/protocol";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MAX_WORD_LENGTH, READ_ONLY_COMMANDS, decideShellCommand, toolsHint, wildcardProblem, type ShellPaths } from "./read-only-shell.ts";
import { GIT_ENV, RIPGREP_CONFIG } from "../workspace/workspace.ts";

export const POLICY_MESSAGE = "brt runner policy";

// An allowlist, so a tool added by a newer Claude Code, a plugin or an MCP server is denied until reviewed.
// Bash is not here: it is allowed only for the commands that read-only-shell.ts accepts, or in the session sandbox.
const ALLOWED_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "ToolSearch",
  "Agent",
  "Task",
  "TaskOutput",
  "TaskStop",
  "ListAgents",
  "SendMessage",
  "Skill",
  "TodoWrite",
  "AskUserQuestion",
  "ReportFindings",
  "EnterPlanMode",
  "ExitPlanMode",
]);

// The input fields that name a path to read, for each tool that reads. A missing path means the cwd.
const READ_TOOLS: Readonly<Record<string, readonly string[]>> = {
  Read: ["file_path"],
  Glob: ["path", "pattern"],
  Grep: ["path"],
  LS: ["path"],
};

// The input field that holds the target file of each tool that writes.
export const WRITE_TOOLS: Readonly<Record<string, string>> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

export type ToolDecision = { allow: true } | { allow: false; reason: string };

export interface PathInfo {
  symlink: boolean;
  directory: boolean;
  links: number;
}

// The file system as the policy sees it. Tests may pass their own.
export interface PathProbe {
  lstat(path: string): PathInfo | null;
  realpath(path: string): string | null;
  // Where a symlink points, as it is stored.
  readlink(path: string): string | null;
  // The entries of a directory. `directory` is false for a symlink to a directory.
  readdir(path: string): { name: string; directory: boolean }[] | null;
}

// Lower case, as `name` in decideWrite is compared.
const CLONE_INSTRUCTIONS = ["agents.md", "claude.md", "claude.local.md"];
// Loaded from any folder a session reads in (NESTED_INSTRUCTIONS in guard.ts), so refused at any depth.
const ANY_DEPTH_INSTRUCTIONS = ["claude.md", "claude.local.md"];

export interface PolicyContext {
  // Real path of the run workspace. null: the session may not write anywhere.
  workspace: string | null;
  // The session's cwd; relative paths resolve against it.
  cwd: string;
  // Where the shell of the Bash tool is now, as the hook reports it. A command with `cd` (a gate command can
  // hold one) moves it, and the paths of the next commands are relative to it. Unset: the session's cwd.
  shell_cwd?: string;
  // The ripgrep config file of the session's environment (see ripgrepConfig). Unset: rg has no such config.
  ripgrep_config?: string;
  // Real paths inside the workspace that must not be written (the copied kit files).
  protected: readonly string[];
  // Workspace runs: real paths of the clones inside the workspace. A write must land inside one of them.
  clones?: readonly string[];
  // Real paths that must not be written, nor anything below them: the nested .claude entries and instruction files
  // that existed when the session started, and the files that such an entry links to.
  denied?: readonly string[];
  // Commands Bash may run as they are, besides the read-only ones (the gate commands of the repo).
  allowed_commands?: readonly string[];
  // The session has the memory tools: exactly these two MCP tools are allowed (MEMORY_TOOLS).
  memory_tools?: boolean;
  // Bash runs in the session sandbox, which is then the boundary for what a command writes, reads and reaches,
  // so any command is allowed. Set only when that sandbox is on.
  sandboxed_shell?: boolean;
  // The read-only shell also runs git add, git restore and git stash (an implement session).
  git_index?: boolean;
  // Real paths of the top folders of the clones of the run. `git -C` of the read-only shell may name one of them,
  // nothing else.
  git_clones?: readonly string[];
  // Real paths the session may read below (Read, Glob, Grep, LS and the paths in Bash). Unset: anywhere, but Bash
  // stays below the cwd.
  read_roots?: readonly string[];
  // The names of the tools the session has (the `tools` of its init message). Unset: not known. A denial names
  // another tool only when it is here: Claude Code builds that search through Bash have no Grep and no Glob.
  tools?: readonly string[] | undefined;
  // Whether git ignores a path relative to the workspace; "error" when git could not tell. Unset: not checked.
  ignored?: (relativePath: string) => boolean | "error";
  probe?: PathProbe;
}

export const nodeProbe: PathProbe = {
  lstat(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat ? { symlink: stat.isSymbolicLink(), directory: stat.isDirectory(), links: stat.nlink } : null;
  },
  realpath(path) {
    try {
      return realpathSync.native(path);
    } catch {
      return null;
    }
  },
  readlink(path) {
    try {
      return readlinkSync(path);
    } catch {
      return null;
    }
  },
  readdir(path) {
    try {
      return readdirSync(path, { withFileTypes: true }).map((entry) => ({ name: entry.name, directory: entry.isDirectory() }));
    } catch {
      return null;
    }
  },
};

const CHECK_IGNORE_TIMEOUT_MS = 5_000;

// git check-ignore exits 0 when the path is ignored, 1 when it is not. A tracked path is never ignored: git add
// -A stages it like any other.
export function gitIgnores(clone: string): (relativePath: string) => boolean | "error" {
  return (relativePath) => {
    try {
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "check-ignore", "-q", "--", relativePath], {
        cwd: clone,
        env: GIT_ENV,
        stdio: "ignore",
        timeout: CHECK_IGNORE_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      return true;
    } catch (err) {
      return (err as { status?: unknown }).status === 1 ? false : "error";
    }
  };
}

export const READ_ONLY_CONTEXT: PolicyContext = { workspace: null, cwd: "/", protected: [] };

const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

export type ResolvedPath = { path: string; existing: PathInfo | null } | { error: string };

// Resolves a path the way the OS will when the file is written: segment by segment, following every symlink
// that exists, so "link/../x" goes where the link points. Below a missing directory nothing can be a link,
// so those segments are plain text.
export function resolveTarget(raw: string, cwd: string, probe: PathProbe): ResolvedPath {
  const absolute = isAbsolute(raw) ? raw : join(cwd, raw);
  let current = "/";
  let exists = true;
  let info: PathInfo | null = probe.lstat("/");
  for (const segment of absolute.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      // Going back up from a missing directory can reach existing ones again, and their links count.
      current = dirname(current);
      info = probe.lstat(current);
      exists = info !== null;
      continue;
    }
    const next = join(current, segment);
    if (!exists) {
      current = next;
      continue;
    }
    const stat = probe.lstat(next);
    if (!stat) {
      exists = false;
      info = null;
      current = next;
      continue;
    }
    if (stat.symlink) {
      const real = probe.realpath(next);
      if (!real) return { error: `${next} is a symlink whose target does not exist` };
      current = real;
      info = probe.lstat(real);
      continue;
    }
    current = next;
    info = stat;
  }
  return { path: current, existing: exists ? info : null };
}

function decideWrite(toolName: string, toolInput: unknown, ctx: PolicyContext): ToolDecision {
  const deny = (why: string): ToolDecision => ({ allow: false, reason: `${POLICY_MESSAGE}: ${toolName} ${why}` });
  if (!ctx.workspace) return deny("is denied: this session has no run workspace");
  const field = WRITE_TOOLS[toolName] as string;
  const raw = (toolInput as Record<string, unknown> | null | undefined)?.[field];
  if (typeof raw !== "string" || raw === "") return deny(`is denied: ${field} is missing`);
  if (raw.length > MAX_WORD_LENGTH) return deny(`is denied: ${field} is longer than ${MAX_WORD_LENGTH} characters`);
  const resolved = resolveTarget(raw, ctx.cwd, ctx.probe ?? nodeProbe);
  if ("error" in resolved) return deny(`is denied: ${resolved.error}`);
  const target = resolved.path;
  if (target === ctx.workspace || !within(ctx.workspace, target)) {
    return deny(`may write only inside the run workspace ${ctx.workspace}; ${raw} resolves to ${target}`);
  }
  if (ctx.clones && !ctx.clones.some((clone) => target !== clone && within(clone, target))) {
    return deny(`may write only inside a clone of the run workspace; ${raw} resolves to ${target}`);
  }
  const segments = relative(ctx.workspace, target).split(sep);
  // At any depth, and compared without case (on a case-insensitive file system .GIT is the same directory): a
  // nested .git directory or gitdir file makes a repository whose config git would read and run.
  if (segments.some((segment) => segment.toLowerCase() === ".git")) return deny(`is denied: ${target} is a .git directory or file, or inside one`);
  const name = (segments.at(-1) ?? "").toLowerCase();
  if (name === ".gitmodules") return deny(`is denied: ${target} declares submodules`);
  if (ctx.protected.includes(target)) return deny(`is denied: ${target} is a kit file copied by the runner`);
  // Workspace runs: the review session starts in the root of the workspace, and Claude Code loads the instructions of
  // a clone when the session reads in it, so a session may not leave instructions there for the next one.
  // The path as written counts too: the clone may have such a file as a link to another file of the clone.
  const written = resolve(ctx.cwd, raw);
  const instructions = (path: string): boolean => ctx.clones?.some((clone) => dirname(path) === clone) === true && CLONE_INSTRUCTIONS.includes(basename(path).toLowerCase());
  const probe = ctx.probe ?? nodeProbe;
  // And the file such a link points to, which Claude Code reads in its place.
  const linkedTo = (ctx.clones ?? []).some((clone) =>
    ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"].some((doc) => probe.lstat(join(clone, doc))?.symlink === true && probe.realpath(join(clone, doc)) === target),
  );
  if (instructions(target) || instructions(written) || linkedTo) {
    return deny(`is denied: ${instructions(written) ? written : target} holds instructions that Claude Code loads in a later session of this run`);
  }
  // Claude Code loads these from every folder a session reads in, also in a later session of this run.
  const nestedInstructions = [target, written].find((path) => ANY_DEPTH_INSTRUCTIONS.includes(basename(path).toLowerCase()));
  if (nestedInstructions !== undefined) {
    return deny(`is denied: ${nestedInstructions} holds instructions that Claude Code loads when a session reads in its folder; the run may not write such a file`);
  }
  const denied = ctx.denied?.find((path) => target === path || within(path, target));
  if (denied !== undefined) return deny(`is denied: ${target} is ${denied === target ? "" : "inside "}${denied}, which Claude Code loads in a later session of this run`);
  // Claude Code runs the hooks of settings, skills and agents (also in nested .claude folders) outside every
  // sandbox; a later session or the next round would load what a session wrote here.
  if (segments.some((segment) => segment.toLowerCase() === ".claude")) {
    return deny(`is denied: the run may not change Claude Code configuration (.claude); ${target} is inside one`);
  }
  if (name === ".mcp.json") return deny(`is denied: ${target} is a Claude Code settings file`);
  const ignored = ctx.ignored?.(segments.join("/"));
  if (ignored === "error") return deny(`is denied: git could not tell whether ${target} is ignored`);
  if (ignored) return deny(`is denied: ${target} is ignored by git, so it would not be part of the change that is judged and delivered`);
  if (resolved.existing?.directory) return deny(`is denied: ${target} is a directory`);
  // A second hard link would carry the write to a file outside the workspace.
  if (resolved.existing && resolved.existing.links > 1) return deny(`is denied: ${target} has more than one hard link`);
  return { allow: true };
}

// What these hold depends on the process that looks: /proc/self and /dev/fd are other files for the command
// than for the runner, and /proc shows the environment of every process of the user.
const SYSTEM_DIRS = ["/proc", "/sys", "/dev"];
const MAX_LINKS = 40;

// Resolves a path the way the OS will when the file is read, one symlink at a time, so a path that only passes
// through a system directory is seen too. A missing part is taken as plain text.
export function resolveRead(raw: string, cwd: string, probe: PathProbe): { path: string; exists: boolean } | { error: string } {
  const pending = (isAbsolute(raw) ? raw : `${cwd}/${raw}`).split("/");
  let current = "/";
  let missing = false;
  let links = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      current = dirname(current);
      missing = probe.lstat(current) === null;
      continue;
    }
    const next = join(current, segment);
    if (SYSTEM_DIRS.includes(next)) return { error: `${raw} is in ${next} or goes through it` };
    const stat = missing ? null : probe.lstat(next);
    if (!stat) {
      missing = true;
      current = next;
    } else if (stat.symlink) {
      if ((links += 1) > MAX_LINKS) return { error: `${raw} has too many symlinks` };
      const target = probe.readlink(next);
      if (target === null) return { error: `${next} is a symlink that cannot be read` };
      if (isAbsolute(target)) current = "/";
      pending.unshift(...target.split("/"));
    } else {
      current = next;
    }
  }
  return { path: current, exists: !missing };
}

type Readable = { ok: true; exists: boolean } | { ok: false; why: string; exists: boolean };

const readableIn = (ctx: PolicyContext, cwd: string = ctx.cwd) => (raw: string): Readable => {
  if (!ctx.read_roots) return { ok: true, exists: true };
  if (raw.startsWith("~")) return { ok: false, why: `${raw} is in a home directory`, exists: true };
  let resolved: ReturnType<typeof resolveRead>;
  try {
    resolved = resolveRead(raw, cwd, ctx.probe ?? nodeProbe);
  } catch (err) {
    return { ok: false, why: `${raw} could not be resolved: ${err instanceof Error ? err.message : String(err)}`, exists: true };
  }
  if ("error" in resolved) return { ok: false, why: resolved.error, exists: true };
  const { path, exists } = resolved;
  if (ctx.read_roots.some((root) => within(root, path))) return { ok: true, exists };
  return { ok: false, why: `${raw} resolves to ${path}`, exists };
};

// What reads files when git cannot: the tools the session has, else the programs of the shell.
const otherReaders = (ctx: PolicyContext): string => toolsHint(ctx.tools) ?? "ls, head and grep";

// The config keys of git that name a file whose lines git can print: in an error (blame.ignoreRevsFile,
// core.attributesFile) or as author names (mailmap.file).
const GIT_FILE_KEYS = ["blame.ignorerevsfile", "core.attributesfile", "mailmap.file"];
const OPTIONAL_PATH = ":(optional)";

// A relative value is a file of the repo, and there it can be a link that leads out. An absolute value is a
// file the runner's user chose, like the config itself. An empty value does not switch a key off for sure
// (git blame sorts the values), so the file is checked instead.
function gitConfigProblem(ctx: PolicyContext, cwd: string): string | undefined {
  let listed: string;
  try {
    listed = execFileSync("git", ["config", "--list", "-z"], { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: CHECK_IGNORE_TIMEOUT_MS, killSignal: "SIGKILL" });
  } catch {
    return `the git config could not be read here, so git cannot be checked; use ${otherReaders(ctx)}`;
  }
  for (const entry of listed.split("\0")) {
    const split = entry.indexOf("\n");
    const key = (split < 0 ? entry : entry.slice(0, split)).toLowerCase();
    const written = split < 0 ? "" : entry.slice(split + 1);
    if (!GIT_FILE_KEYS.includes(key)) continue;
    // git reads ":(optional)path" as the path. Any other ":(" form is one this check does not know.
    const value = written.startsWith(OPTIONAL_PATH) ? written.slice(OPTIONAL_PATH.length) : written;
    if (value.startsWith(":(")) return `the git config key ${key} has the value ${written}, a form that cannot be checked; use ${otherReaders(ctx)} instead of git`;
    if (value === "" || isAbsolute(value) || value.startsWith("~")) continue;
    if ([cwd, ctx.cwd].some((base) => !readableIn(ctx, base)(value).ok)) {
      return `the git config key ${key} names the file ${value}, which leads out of the run directory here, and git would print lines of it; use ${otherReaders(ctx)} instead of git`;
    }
  }
  return undefined;
}

// "changed": the file of the run exists with other content (a gate command can write it), and rg would load it.
function ripgrepState(ctx: PolicyContext): ShellPaths["ripgrep"] {
  if (!ctx.ripgrep_config) return "none";
  try {
    return readFileSync(ctx.ripgrep_config, "utf8") === RIPGREP_CONFIG ? "quiet" : "changed";
  } catch (err) {
    return (err as { code?: unknown }).code === "ENOENT" ? "none" : "changed";
  }
}

// The paths of a Bash command, seen from the directory the shell is in. Without read roots the old rule of the
// shell stays: no absolute path, and a relative one may not leave the session's cwd.
function shellPaths(ctx: PolicyContext, cwd: string): ShellPaths {
  const probe = ctx.probe ?? nodeProbe;
  const confined: PolicyContext = ctx.read_roots ? ctx : { ...ctx, read_roots: [probe.realpath(ctx.cwd) ?? ctx.cwd] };
  const readable = readableIn(confined, cwd);
  return {
    readable: (path) => (ctx.read_roots !== undefined || !isAbsolute(path)) && readable(path).ok,
    exists: (path) => readable(path).exists,
    entries(directory) {
      try {
        const resolved = resolveRead(directory, cwd, probe);
        return "error" in resolved ? null : probe.readdir(resolved.path);
      } catch {
        return null;
      }
    },
    ripgrep: ripgrepState(ctx),
    gitConfigProblem: () => gitConfigProblem(confined, cwd),
    tools: ctx.tools,
    clone(path) {
      if (!ctx.git_clones?.length || !readable(path).ok) return null;
      let resolved: ReturnType<typeof resolveRead>;
      try {
        resolved = resolveRead(path, cwd, probe);
      } catch {
        return null;
      }
      if ("error" in resolved || !resolved.exists || probe.lstat(resolved.path)?.directory !== true) return null;
      const real = probe.realpath(resolved.path);
      if (real === null || !ctx.git_clones.includes(real)) return null;
      return shellPaths(ctx, real);
    },
  };
}

// The directory the paths of a Bash command are relative to, or why the command cannot be checked.
function shellCwd(ctx: PolicyContext): { cwd: string } | { error: string } {
  if (ctx.shell_cwd === undefined || ctx.shell_cwd === ctx.cwd) return { cwd: ctx.cwd };
  const probe = ctx.probe ?? nodeProbe;
  const home = probe.realpath(ctx.cwd) ?? ctx.cwd;
  let resolved: ReturnType<typeof resolveRead>;
  try {
    resolved = resolveRead(ctx.shell_cwd, ctx.cwd, probe);
  } catch {
    resolved = { error: "unreadable" };
  }
  if ("error" in resolved || !within(home, resolved.path)) {
    const tools = toolsHint(ctx.tools);
    return { error: `the shell is in ${ctx.shell_cwd}, outside the directory of the session ${ctx.cwd}, so its paths cannot be checked${tools === null ? "" : `; use ${tools} with absolute paths`}` };
  }
  return { cwd: resolved.path };
}

function decideRead(toolName: string, toolInput: unknown, ctx: PolicyContext): ToolDecision {
  if (!ctx.read_roots) return { allow: true };
  const input = (toolInput ?? {}) as Record<string, unknown>;
  for (const field of READ_TOOLS[toolName] as readonly string[]) {
    const raw = input[field];
    if (raw === undefined || raw === null || raw === "") continue;
    if (typeof raw !== "string") return { allow: false, reason: `${POLICY_MESSAGE}: ${toolName} is denied: ${field} is not a string` };
    if (raw.length > MAX_WORD_LENGTH) return { allow: false, reason: `${POLICY_MESSAGE}: ${toolName} is denied: ${field} is longer than ${MAX_WORD_LENGTH} characters` };
    let path = raw;
    if (field === "pattern") {
      // A pattern is relative to path unless it is absolute; its part before the first wildcard is the directory.
      if (raw.split("/").includes("..")) return { allow: false, reason: `${POLICY_MESSAGE}: ${toolName} is denied: the pattern ${raw} has a ".." segment` };
      // The part before the first wildcard is where the search starts, and a link there is followed.
      const fixed = raw.slice(0, raw.search(/[*?[{]|$/));
      if (raw.startsWith("/") || raw.startsWith("~")) path = fixed || "/";
      else path = typeof input.path === "string" && input.path !== "" ? `${input.path}/${fixed}` : fixed || ".";
      // A link that a wildcard can match on the way to a deeper segment.
      const whole = raw.startsWith("/") || typeof input.path !== "string" || input.path === "" ? raw : `${input.path}/${raw}`;
      const behind = raw.startsWith("~") ? undefined : wildcardProblem(whole, shellPaths(ctx, ctx.cwd), true);
      if (behind) return { allow: false, reason: `${POLICY_MESSAGE}: ${toolName} is denied: ${behind}` };
    }
    const readable = readableIn(ctx)(path);
    if (!readable.ok) {
      return {
        allow: false,
        reason: `${POLICY_MESSAGE}: ${toolName} may read only inside the run directory ${ctx.read_roots[0] ?? ""}; ${readable.why}`,
      };
    }
  }
  return { allow: true };
}

// WebFetch and WebSearch are not on the list: together with Read they would let a session send file content out.
export function decideTool(toolName: string, toolInput?: unknown, ctx: PolicyContext = READ_ONLY_CONTEXT): ToolDecision {
  if (toolName === "Agent" || toolName === "Task") {
    // "worktree" writes a git worktree into the checkout; "remote" runs where these rules do not apply.
    const input = toolInput as { isolation?: unknown; run_in_background?: unknown } | null | undefined;
    if (input?.isolation !== undefined && input.isolation !== null) {
      return { allow: false, reason: `${POLICY_MESSAGE}: ${toolName} with isolation is denied` };
    }
    // It would go on working after the turn ends, while the gates run.
    if (input?.run_in_background === true) return { allow: false, reason: `${POLICY_MESSAGE}: ${toolName} with run_in_background is denied` };
  }
  if (Object.hasOwn(READ_TOOLS, toolName)) return decideRead(toolName, toolInput, ctx);
  if (ALLOWED_TOOLS.has(toolName)) return { allow: true };
  if (ctx.memory_tools === true && isMemoryTool(toolName)) return { allow: true };
  if (Object.hasOwn(WRITE_TOOLS, toolName)) return decideWrite(toolName, toolInput, ctx);
  if (toolName === "Bash") {
    const command = (toolInput as { command?: unknown } | null | undefined)?.command;
    if (typeof command !== "string") return { allow: false, reason: `${POLICY_MESSAGE}: Bash without a command is denied` };
    // It would outlive the turn and could change files while the gates run.
    if ((toolInput as { run_in_background?: unknown }).run_in_background === true) {
      return { allow: false, reason: `${POLICY_MESSAGE}: Bash with run_in_background is denied` };
    }
    if (ctx.sandboxed_shell) {
      if ((toolInput as { dangerouslyDisableSandbox?: unknown }).dangerouslyDisableSandbox === true) {
        return { allow: false, reason: `${POLICY_MESSAGE}: Bash with dangerouslyDisableSandbox is denied; every command runs in the sandbox` };
      }
      return { allow: true };
    }
    if (ctx.allowed_commands?.includes(command.trim())) return { allow: true };
    const at = shellCwd(ctx);
    if ("error" in at) return { allow: false, reason: `${POLICY_MESSAGE}: Bash is denied: ${at.error}` };
    const shell = decideShellCommand(command, shellPaths(ctx, at.cwd), { git_index: ctx.git_index === true });
    if (shell.allow) return { allow: true };
    const index = ctx.git_index ? "; and git add, git restore and git stash" : "";
    return {
      allow: false,
      reason: `${POLICY_MESSAGE}: Bash runs only read-only commands${index}; ${shell.reason}. Allowed: ${READ_ONLY_COMMANDS.join(", ")}, joined with | or &&`,
    };
  }
  return { allow: false, reason: `${POLICY_MESSAGE}: ${toolName} is denied` };
}
