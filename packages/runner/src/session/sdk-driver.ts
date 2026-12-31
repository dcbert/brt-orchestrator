import { query, type CanUseTool, type HookCallback, type Options, type Query, type SandboxSettings, type SDKUserMessage, type Settings } from "@anthropic-ai/claude-agent-sdk";
import { MEMORY_SERVER } from "@brt/protocol";
import { POLICY_DENIED, RESUMED, RESUME_FAILED, type BashCall, type DriverMessage, type DriverSession, type PolicyDeniedMessage, type SessionDriver, type StartSessionOptions } from "@brt/testkit";
import { randomBytes, type UUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, renameSync, rmSync, writeSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { memoryServer } from "./memory-tools.ts";
import { POLICY_MESSAGE, WRITE_TOOLS, decideTool, gitIgnores, nodeProbe, type PolicyContext } from "./policy.ts";
import { HOME_SECRETS, databaseHiding, type SandboxContext } from "../sandbox/sandbox.ts";
import { ripgrepConfig, withReadOnlyShell, withSafeGitConfig, withSessionExcludes, withoutForgeCredentials } from "../workspace/workspace.ts";
import { foldersBetween, gitIgnoresIn } from "../workspace/workspace-paths.ts";

export class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  push(text: string, uuid?: string): void {
    if (this.closed) throw new Error("session input is closed");
    const message: SDKUserMessage = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
    if (uuid) message.uuid = uuid as UUID;
    this.items.push(message);
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.waiter = resolve));
    }
  }
}

// SDK messages and the policy's own denials, in the order they reached this process.
class OutputQueue implements AsyncIterable<DriverMessage> {
  private items: DriverMessage[] = [];
  private waiter: (() => void) | null = null;
  private done = false;
  private error: Error | null = null;

  push(message: DriverMessage): void {
    if (this.done) return;
    this.items.push(message);
    this.wake();
  }

  end(error?: Error): void {
    this.done = true;
    this.error = error ?? null;
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<DriverMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.done) {
        if (this.error) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => (this.waiter = resolve));
    }
  }
}

type Denial = Pick<PolicyDeniedMessage, "name" | "reason" | "tool_use_id" | "agent_id" | "session_id">;
type Deny = (denial: Denial) => void;

const withAgent = (denial: Denial, agentId: string | undefined): Denial =>
  agentId ? { ...denial, agent_id: agentId } : denial;

export const AUTONOMOUS_ANSWER = "Choose your recommended option and record it as an open decision.";

// Nobody watches a session, so every question gets the same answer, in the shape AskUserQuestion reads.
export function answerQuestions(input: Record<string, unknown>): Record<string, unknown> {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const answers: Record<string, string> = {};
  for (const item of questions) {
    const question = (item as { question?: unknown } | null)?.question;
    if (typeof question === "string") answers[question] = AUTONOMOUS_ANSWER;
  }
  return { ...input, answers };
}

// canUseTool fires only when a prompt would be shown. The hook below has already answered for every tool,
// so this is the second barrier and gives the same answer.
export const answerPrompt =
  (ctx: PolicyContext, deny: Deny): CanUseTool =>
  async (toolName, input, options) => {
    const decision = decideTool(toolName, input, ctx);
    if (decision.allow && toolName === "AskUserQuestion") return { behavior: "allow", updatedInput: answerQuestions(input) };
    if (decision.allow) return { behavior: "allow", updatedInput: input };
    deny(withAgent({ name: toolName, reason: decision.reason, tool_use_id: options.toolUseID }, options.agentID));
    return { behavior: "deny", message: decision.reason };
  };

const preToolUse =
  (ctx: PolicyContext, deny: Deny): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const decision = decideTool(input.tool_name, input.tool_input, { ...ctx, shell_cwd: input.cwd });
    if (decision.allow) {
      // Without an explicit allow, an accepted Bash command or write would still ask for permission.
      if (input.tool_name !== "Bash" && !Object.hasOwn(WRITE_TOOLS, input.tool_name)) return {};
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
    }
    deny(
      withAgent(
        { name: input.tool_name, reason: decision.reason, tool_use_id: input.tool_use_id, session_id: input.session_id },
        input.agent_id,
      ),
    );
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: decision.reason,
      },
    };
  };

const SKILL_SHELL_DENIED = `${POLICY_MESSAGE}: skill shell commands are denied`;

// The tool_use_id of a skill shell command names no tool call, so the denial carries none.
const preSkillShellCommand =
  (deny: Deny): HookCallback =>
  async (input) => {
    if (input.hook_event_name === "PreSkillShellCommand") {
      deny(withAgent({ name: input.tool_name, reason: SKILL_SHELL_DENIED, session_id: input.session_id }, input.agent_id));
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreSkillShellCommand",
        permissionDecision: "deny",
        permissionDecisionReason: SKILL_SHELL_DENIED,
      },
    };
  };

// Claude Code waits for this hook before the session goes on. Its stop answer ends the session only for a main-thread
// call that did not fail, so the caller of after_bash must end the session itself too.
export const postBash =
  (check: (call: BashCall) => string | null): HookCallback =>
  async (input) => {
    const response = input.hook_event_name === "PostToolUse" ? input.tool_response : undefined;
    const backgrounded = typeof response === "object" && response !== null && "backgroundTaskId" in response && Boolean(response.backgroundTaskId);
    let reason: string | null;
    try {
      reason = check({ backgrounded });
    } catch (err) {
      reason = `the check of the protected files failed: ${String(err)}`;
    }
    return reason === null ? {} : { continue: false, stopReason: reason, decision: "block", reason };
  };

// Claude Code keeps the session's transcript and the long tool outputs it asks the model to Read here.
export function claudeProjectDir(cwd: string, env: Record<string, string | undefined> = process.env): string {
  const config = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(config, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
}

// sandboxed: Bash runs in the session sandbox.
export function policyContext(options: StartSessionOptions, sandboxed = false): PolicyContext {
  const clones = options.workspace?.clones;
  const ctx: PolicyContext = options.workspace
    ? {
        workspace: options.workspace.root,
        cwd: options.cwd,
        protected: options.workspace.protected,
        ignored: clones ? gitIgnoresIn(options.workspace.root, clones) : gitIgnores(options.workspace.root),
      }
    : { workspace: null, cwd: options.cwd, protected: [] };
  if (clones) ctx.clones = clones;
  if (options.deny_write?.length) ctx.denied = [...new Set(options.deny_write.map((path) => nodeProbe.realpath(path) ?? path))];
  if (options.allowed_commands?.length) ctx.allowed_commands = options.allowed_commands;
  if (options.git_clones?.length) ctx.git_clones = options.git_clones.map((path) => nodeProbe.realpath(path) ?? path);
  if (options.general_shell === true && options.workspace) {
    if (sandboxed) ctx.sandboxed_shell = true;
    else ctx.git_index = true;
  }
  if (options.memory) ctx.memory_tools = true;
  const projectDir = claudeProjectDir(options.cwd);
  ctx.read_roots = [options.run_dir ?? options.workspace?.root ?? options.cwd, nodeProbe.realpath(projectDir) ?? projectDir];
  const ripgrep = options.run_dir ? ripgrepConfig(options.run_dir) : null;
  if (ripgrep) ctx.ripgrep_config = ripgrep;
  return ctx;
}

// The entries of .git that git add, git restore and git stash write: the index (and the temporary indexes of git
// stash, made beside it), new loose objects, refs/stash, the reflogs, and ORIG_HEAD and AUTO_MERGE.
const GIT_WRITABLE = new Set(["index", "objects", "refs", "logs", "ORIG_HEAD", "AUTO_MERGE"]);
const MAX_REF_DEPTH = 16;
const isRealDir = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * What a general shell may write in the clone's .git. Every other entry that exists is read-only: config, hooks,
 * HEAD, packed-refs, info, objects/pack, objects/info, refs/tags, refs/remotes and the files of refs/heads. Each
 * writable folder is listed too, so the sandbox binds it on its own and a command cannot move it away and put
 * another one in its place. The folders of refs/heads stay writable because git stash moves HEAD to the commit it
 * is on: git takes the lock of the branch and then sees that nothing changes. A commit, a moved or deleted branch
 * and git config fail. A new name directly in .git, or a new branch, can be made: the guard of the git files sees
 * the names that matter, and the runner works with commit ids, not with these refs. The capture of a round does not trust the index or the
 * loose objects (diff.ts). When a loose object cannot be made a file of the clone alone, .git stays read-only.
 */
export function gitWrites(gitDir: string): { allow: string[]; deny: string[] } {
  const all = { allow: [] as string[], deny: [gitDir] };
  if (!isRealDir(gitDir) || !["objects", "refs", "refs/heads"].every((rel) => isRealDir(join(gitDir, rel)))) return all;
  if (!unshareLooseObjects(join(gitDir, "objects"))) return all;
  const allow: string[] = [];
  const deny: string[] = [];
  for (const name of readdirSafe(gitDir)) {
    if (!GIT_WRITABLE.has(name)) deny.push(join(gitDir, name));
    else if (name !== "index" && isRealDir(join(gitDir, name))) allow.push(join(gitDir, name));
  }
  deny.push(...["pack", "info"].map((name) => join(gitDir, "objects", name)).filter((path) => lstatSync(path, { throwIfNoEntry: false })));
  for (const name of readdirSafe(join(gitDir, "refs"))) if (name !== "heads" && name !== "stash") deny.push(join(gitDir, "refs", name));
  const walk = (dir: string, depth: number): void => {
    allow.push(dir);
    for (const entry of readdirEntries(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < MAX_REF_DEPTH) walk(path, depth + 1);
      else deny.push(path);
    }
  };
  walk(join(gitDir, "refs", "heads"), 0);
  return { allow, deny };
}

/**
 * The runner clones with --local, so a loose object of the clone can be a hard link to the same file in the
 * user's checkout; a command that writes into it would change that checkout. Each such file is replaced by a copy.
 * false: one could not be replaced.
 */
export function unshareLooseObjects(objects: string): boolean {
  for (const dir of readdirSafe(objects)) {
    if (!/^[0-9a-f]{2}$/.test(dir)) continue;
    // A link here would lead the copy out of the clone; git does not follow one either way.
    if (!isRealDir(join(objects, dir))) return false;
    for (const entry of readdirEntries(join(objects, dir))) {
      const path = join(objects, dir, entry.name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isFile() || info.nlink < 2) continue;
      if (!copyAside(path)) return false;
    }
  }
  return true;
}

// Replaces the regular file `path` by a copy of it. A command of a session can write in that folder, so neither
// end of the copy follows a link: the source is opened with O_NOFOLLOW and checked to be a regular file, and the
// copy gets a name nobody can guess, made with O_EXCL.
function copyAside(path: string): boolean {
  const copy = `${path}.brt-${randomBytes(12).toString("hex")}`;
  let source: number | null = null;
  let target: number | null = null;
  let made = false;
  try {
    source = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(source);
    if (!info.isFile()) return false;
    target = openSync(copy, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, info.mode & 0o777);
    made = true;
    const buffer = Buffer.alloc(64 * 1024);
    for (let read = readSync(source, buffer); read > 0; read = readSync(source, buffer)) writeSync(target, buffer, 0, read);
    closeSync(target);
    target = null;
    renameSync(copy, path);
    return true;
  } catch {
    if (made) rmSync(copy, { force: true });
    return false;
  } finally {
    if (source !== null) closeSync(source);
    if (target !== null) closeSync(target);
  }
}

/**
 * Claude Code's own sandbox for the Bash tool: writes only in the session folder (the clone), Claude Code's temp
 * folder and BRT_OUT; no reads of the home folder (except the tool folders), of the runner's state folder or of
 * other runs. It is a layer on top of the PreToolUse policy, and the only boundary for the general shell of an
 * implement session. With enabled and failIfUnavailable, a session whose sandbox cannot start fails instead of
 * running unsandboxed.
 */
export function sessionSandbox(options: StartSessionOptions, ctx: SandboxContext): SandboxSettings {
  const home = ctx.home;
  const claudeNames = readdirSafe(home).filter((name) => name.startsWith(".claude"));
  const denyRead = [...new Set([...HOME_SECRETS, ".claude.json", ...claudeNames])].map((rel) => join(home, rel));
  denyRead.push(ctx.state_dir, ...(ctx.workspace_dirs ?? []).filter((dir) => dir !== ""));
  // The home folder as a whole, and the runtime folder with the sockets and keyrings of the desktop session.
  denyRead.push(home, ...(ctx.hidden_dirs ?? []).filter((dir) => dir !== ""));
  if (ctx.env_file) denyRead.push(ctx.env_file);
  // A Docker secret stays mounted at /run/secrets for the life of the container, mode 0444. The gate sandbox
  // hides /run. The session sandbox does not, and an implement session may run any command. Deny the directory.
  denyRead.push("/run/secrets");
  const out = options.env?.BRT_OUT;
  const tools = [...new Set([...(ctx.home_read ?? []), ...(options.home_read ?? [])])].map((rel) => join(home, rel)).filter((dir) => !denyRead.includes(dir));
  const database = databaseHiding(ctx, tools);
  denyRead.push(...(database.dir ? [database.dir] : database.files));
  const filesystem: NonNullable<SandboxSettings["filesystem"]> = { denyRead, allowRead: [options.run_dir ?? options.workspace?.root ?? options.cwd, ...tools] };
  const clones = options.workspace?.clones ?? [];
  // A command must not leave git config, Claude Code settings, an MCP config or a changed kit file for the runner
  // or the next session.
  const git = options.general_shell === true && options.workspace ? gitWrites(join(options.cwd, ".git")) : { allow: [], deny: [join(options.cwd, ".git")] };
  if (out || clones.length > 0 || git.allow.length > 0) filesystem.allowWrite = [...(out ? [out] : []), ...clones, ...git.allow];
  if (options.shell_home) filesystem.allowWrite = [...(filesystem.allowWrite ?? []), options.shell_home.dir];
  filesystem.denyWrite = [...git.deny, ...[".claude", ".mcp.json"].map((name) => join(options.cwd, name)), ...(options.workspace?.protected ?? [])];
  if (options.deny_write) filesystem.denyWrite.push(...options.deny_write);
  // One-repo runs: Claude Code loads the instructions at the root of the clone in every later session.
  if (clones.length === 0 && options.workspace) filesystem.denyWrite.push(...["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"].map((name) => join(options.cwd, name)));
  if (clones.length > 0) {
    // Claude Code keeps its cwd (the root of the workspace) writable, so the kit documents there are named here; any
    // other new entry at the root stops the run at the next check of the runner.
    filesystem.denyWrite.push(...["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"].map((name) => join(options.cwd, name)));
    // A folder between the root and a clone is also where Claude Code looks for instructions and settings.
    for (const folder of foldersBetween(clones.map((clone) => relative(options.cwd, clone)))) {
      filesystem.denyWrite.push(...["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".claude", ".mcp.json", ".git"].map((name) => join(options.cwd, folder, name)));
    }
    for (const clone of clones) filesystem.denyWrite.push(...[".git", ".claude", ".mcp.json", "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"].map((name) => join(clone, name)));
  }
  return { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, filesystem };
}

// Variables of Claude Code that change or turn off its sandbox, or the settings and shell it uses. With
// CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 a command could write outside the run. SRT_* belong to the sandbox runtime.
export const SANDBOX_WEAKENING_ENV = [
  "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
  "CLAUDE_CODE_SANDBOX_LEAVE_DENIES_TO_SRT_WIN",
  "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS",
  "CLAUDE_CODE_MANAGED_SETTINGS_PATH",
  "CLAUDE_CODE_SHELL",
  "CLAUDE_CODE_SHELL_PREFIX",
  "CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT",
  "CLAUDE_CODE_SHELL_HANDOVER_KEY",
  "CLAUDE_CODE_SHELL_HANDOVER_PATH",
];

/**
 * Claude Code applies the env block of the user, project and local settings files over the environment it was
 * started with. The flag settings (the SDK's settings option) outrank those files, so the runner's value of these
 * names goes there too. A name the runner does not set gets an empty value, which Claude Code reads as not set.
 */
export const PINNED_SESSION_ENV = ["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "RIPGREP_CONFIG_PATH", "CLAUDE_ENV_FILE", ...SANDBOX_WEAKENING_ENV];

// The runner's user (or the machine's administrator) may set other names in the user or managed settings, for
// example the API and the login, but not these: an empty value does not undo them (POSIXLY_CORRECT counts when it is
// set at all, git reads GIT_CONFIG_KEY_<n> of any n), or they make the shell, Claude Code or a program it starts run
// another file.
const REFUSED_USER_ENV = (name: string): boolean =>
  ["SRT_", "GIT_", "LD_", "BASH_FUNC_"].some((prefix) => name.startsWith(prefix)) || ["POSIXLY_CORRECT", "BASH_ENV", "ENV", "SHELL", "CLAUDE_ENV_FILE", "NODE_OPTIONS"].includes(name);

/**
 * Commands that Claude Code runs itself, outside the session sandbox, when a settings file names them (measured: a
 * repo's apiKeyHelper, and awsAuthRefresh, awsCredentialExport, gcpAuthRefresh and otelHeadersHelper when the worker
 * uses Bedrock, Vertex or telemetry). The flag settings outrank the user, project and local files, so the driver sets
 * each of them there: to the value of the user settings when the session loads them, else to an empty value, which
 * Claude Code reads as not set.
 */
export const PINNED_HELPERS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "otelHeadersHelper", "proxyAuthHelper", "customHeadersHelper"] as const;

// Keys of a repo's settings that run a command or load a plugin, and that the flag settings were not seen to turn off
// (Claude Code did not run them in a run session, so an override could not be measured). A session refuses them.
const REFUSED_REPO_KEYS = ["statusLine", "subagentStatusLine", "fileSuggestion", "processWrapper", "policyHelper", "proxyAuthHelper", "customHeadersHelper", "enabledPlugins", "extraKnownMarketplaces", "additionalMarketplaces", "pluginConfigs"];

export const MANAGED_SETTINGS_FILE = "/etc/claude-code/managed-settings.json";

type SettingsSource = "managed" | "user" | "project" | "local";

export function settingsFiles(sdk: Options, managed = MANAGED_SETTINGS_FILE): { source: SettingsSource; file: string }[] {
  const cwd = sdk.cwd ?? process.cwd();
  const home = sdk.env?.HOME || homedir();
  const config = sdk.env?.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const files: Record<"user" | "project" | "local", string> = {
    user: join(config, "settings.json"),
    project: join(cwd, ".claude", "settings.json"),
    local: join(cwd, ".claude", "settings.local.json"),
  };
  const sources = (sdk.settingSources ?? ["user", "project", "local"]).filter((source): source is "user" | "project" | "local" => source in files);
  return [{ source: "managed", file: managed }, ...sources.map((source) => ({ source, file: files[source] }))];
}

export const MAX_SETTINGS_FILE_BYTES = 1024 * 1024;

/**
 * The text of a settings file, null when it does not exist, or why it is refused. Only a regular file up to
 * MAX_SETTINGS_FILE_BYTES is read: a link to /dev/zero would fill the runner's memory and a FIFO would block it.
 * followLinks false: the file and its .claude folder may not be links (a repo has no reason to link them).
 */
export function readSettingsFile(file: string, followLinks: boolean): string | null | { refused: string } {
  let fd: number;
  try {
    if (!followLinks && lstatSync(dirname(file), { throwIfNoEntry: false })?.isSymbolicLink()) return { refused: "is in a folder that is a link" };
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (followLinks ? 0 : constants.O_NOFOLLOW));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "ELOOP") return { refused: "is a link" };
    return { refused: `cannot be read: ${code ?? String(err)}` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { refused: "is not a regular file" };
    if (stat.size > MAX_SETTINGS_FILE_BYTES) return { refused: `is larger than ${MAX_SETTINGS_FILE_BYTES} bytes` };
    const buffer = Buffer.alloc(MAX_SETTINGS_FILE_BYTES + 1);
    let length = 0;
    for (let n = 1; n > 0 && length < buffer.length; length += n) n = readSync(fd, buffer, length, buffer.length - length, null);
    if (length > MAX_SETTINGS_FILE_BYTES) return { refused: `is larger than ${MAX_SETTINGS_FILE_BYTES} bytes` };
    return buffer.toString("utf8", 0, length);
  } catch (err) {
    return { refused: `cannot be read: ${(err as NodeJS.ErrnoException).code ?? String(err)}` };
  } finally {
    closeSync(fd);
  }
}

/**
 * What the settings files of a session ask for. refused: the reason not to start the session. A repo has no need to
 * set the environment of a session, so the project and local files may set no env name at all, nor a key of
 * REFUSED_REPO_KEYS. A file that exists but cannot be read as JSON also stops the session: Claude Code may read it in a
 * way this check does not. helpers: the PINNED_HELPERS that the user settings set, for the flag settings.
 */
export function settingsFilesCheck(sdk: Options, managed = MANAGED_SETTINGS_FILE): { refused: string | null; helpers: Partial<Record<(typeof PINNED_HELPERS)[number], string>> } {
  const helpers: Partial<Record<(typeof PINNED_HELPERS)[number], string>> = {};
  for (const { source, file } of settingsFiles(sdk, managed)) {
    const repo = source === "project" || source === "local";
    const read = readSettingsFile(file, !repo);
    if (read === null) continue;
    if (typeof read !== "string") return { refused: `the settings file ${file} ${read.refused}`, helpers };
    let settings: unknown;
    try {
      settings = JSON.parse(read.replace(/^\uFEFF/, ""));
    } catch (err) {
      // The parser's message quotes the file, which can hold a secret.
      const at = /at position (\d+)/.exec(String(err))?.[1];
      return { refused: `the settings file ${file} is not valid JSON${at === undefined ? "" : ` (at position ${at})`}, so the runner cannot check it`, helpers };
    }
    if (typeof settings !== "object" || settings === null) continue;
    const keys = settings as Record<string, unknown>;
    if (repo) {
      const set = REFUSED_REPO_KEYS.filter((key) => Object.hasOwn(keys, key));
      if (set.length > 0) {
        return { refused: `the settings file ${file} sets ${set.join(", ")}; a repo may not set ${set.length > 1 ? "these keys" : "this key"}, because Claude Code would run ${set.length > 1 ? "them" : "it"} outside the session sandbox`, helpers };
      }
    }
    if (source === "user") for (const key of PINNED_HELPERS) if (typeof keys[key] === "string") helpers[key] = keys[key];
    const env = keys.env;
    if (typeof env !== "object" || env === null) continue;
    const names = Object.keys(env).filter((name) => repo || REFUSED_USER_ENV(name));
    if (names.length > 0) {
      const why = repo ? "a repo may not set the environment of a session" : `the runner does not start a session with ${names.length > 1 ? "these variables" : "this variable"} from a settings file`;
      return { refused: `the settings file ${file} sets ${names.join(", ")} in its env block; ${why}`, helpers };
    }
  }
  return { refused: null, helpers };
}

export const settingsEnvRefusal = (sdk: Options, managed = MANAGED_SETTINGS_FILE): string | null => settingsFilesCheck(sdk, managed).refused;

const LOGIN_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

// The names, never the values, of the login variables that the commands of a sandboxed session can read.
export function sessionLoginWarning(env: Record<string, string | undefined>, sessions: boolean): string | null {
  const set = LOGIN_VARS.filter((name) => env[name]);
  if (!sessions || set.length === 0) return null;
  return `the login of Claude Code comes from ${set.join(", ")}. This is no error. To know: a command that an agent runs in a session can read ${set.length > 1 ? "these variables" : "this variable"}; it cannot read a login that is stored in ~/.claude`;
}

// The tool names of the init message of a session, or undefined when the message does not list them.
export function sessionTools(message: unknown): string[] | undefined {
  const init = message as { type?: unknown; subtype?: unknown; tools?: unknown } | null;
  if (init?.type !== "system" || init.subtype !== "init" || !Array.isArray(init.tools)) return undefined;
  return init.tools.filter((name): name is string => typeof name === "string");
}

// Without options.workspace the session is read-only; with it, it may also write inside that workspace.
// tools: the tool names of the session once its init message came; the denial reasons name only those.
export function sessionOptions(options: StartSessionOptions, deny: Deny = () => {}, sandbox: SandboxContext | null = null, tools: () => readonly string[] | undefined = () => undefined): Options {
  const ctx = policyContext(options, sandbox !== null);
  // Read at each tool call: the hooks get the context before the session reports its tools.
  Object.defineProperty(ctx, "tools", { get: tools, enumerable: true });
  const sdk: Options = {
    cwd: options.cwd,
    permissionMode: "default",
    canUseTool: answerPrompt(ctx, deny),
    hooks: {
      PreToolUse: [{ hooks: [preToolUse(ctx, deny)], onFailure: "block" }],
      PreSkillShellCommand: [{ hooks: [preSkillShellCommand(deny)], onFailure: "block" }],
    },
  };
  if (options.after_bash) {
    const check = [{ matcher: "Bash", hooks: [postBash(options.after_bash)] }];
    sdk.hooks = { ...sdk.hooks, PostToolUse: check, PostToolUseFailure: check };
  }
  if (options.model) sdk.model = options.model;
  if (options.limits.max_turns) sdk.maxTurns = options.limits.max_turns;
  if (options.limits.max_cost_usd) sdk.maxBudgetUsd = options.limits.max_cost_usd;
  // The SDK replaces the whole environment when env is set. Every git the session runs gets the safe config.
  // The last step drops what would change the programs of the read-only shell, also from options.env.
  sdk.env = withReadOnlyShell(withSafeGitConfig({ ...withoutForgeCredentials(process.env, options.run_dir ?? null), ...options.env }), options.run_dir ?? null);
  // A Bash call over its timeout would go on in the background, after the check that follows the call; this way it
  // is killed. Subagents then run in the foreground too.
  sdk.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  // Set after options.env. The maximum of Claude Code is never lower than the default, so both get the same value.
  if (options.bash_timeout_ms) {
    sdk.env.BASH_DEFAULT_TIMEOUT_MS = String(options.bash_timeout_ms);
    sdk.env.BASH_MAX_TIMEOUT_MS = String(options.bash_timeout_ms);
  }
  if (sandbox) {
    sdk.env = withSessionExcludes(sdk.env, options.run_dir ?? null);
    sdk.sandbox = sessionSandbox(options, sandbox);
    for (const name of Object.keys(sdk.env)) if (SANDBOX_WEAKENING_ENV.includes(name) || name.startsWith("SRT_")) Reflect.deleteProperty(sdk.env, name);
  }
  delete sdk.env.CLAUDE_ENV_FILE;
  if (sandbox && options.shell_home) sdk.env.CLAUDE_ENV_FILE = options.shell_home.env_file;
  const env = sdk.env;
  // disableAllHooks turns off the hooks of every settings file, of skills and of plugins (measured: a repo's hooks and
  // the hooks in a skill's front matter ran outside the session sandbox); the runner's own hooks are SDK callbacks and
  // still run. strictMcpConfig: Claude Code starts the MCP servers of a repo's .mcp.json outside the sandbox, also
  // without an approval in the settings (measured), and the policy denies their tools anyway. The memory server below runs in
  // this process and is not one of them.
  sdk.settings = {
    env: Object.fromEntries(PINNED_SESSION_ENV.map((name) => [name, env[name] ?? ""])),
    disableAllHooks: true,
    ...Object.fromEntries(PINNED_HELPERS.map((key) => [key, ""])),
  };
  sdk.strictMcpConfig = true;
  if (options.memory) sdk.mcpServers = { [MEMORY_SERVER]: memoryServer(options.memory) };
  // The settings of the runner's user could widen the sandbox (excludedCommands, allowWrite, allowedDomains,
  // Unix sockets) or add hooks; with a general shell the sandbox is the only boundary.
  if (ctx.sandboxed_shell) sdk.settingSources = ["project", "local"];
  return sdk;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readdirEntries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// How long Claude Code may take to say what a resumed conversation carries over.
const RESUME_TIMEOUT_MS = 30_000;
const NO_ANSWER = "Claude Code ended without an answer";

// The query of a session, and a second one without the conversation when the first cannot be resumed.
function runQuery(options: StartSessionOptions, sdk: Options, out: OutputQueue, stderr: string[], seen: (message: unknown) => void): DriverSession {
  // Sent after the start of the session: a second query gets them again.
  const sent: [string, string | undefined][] = [];
  let input = new InputQueue();
  let q: Query;
  // The prompt is in the input of the query.
  let prompted = false;
  // A person or the runner stopped the turn: that is no failed resume.
  let stopped = false;

  const open = (resume: string | null): Query => {
    input = new InputQueue();
    prompted = false;
    q = query({
      prompt: input,
      options: { ...sdk, ...(resume === null ? {} : { resume, forkSession: true }), stderr: (data) => void stderr.push(data) },
    });
    return q;
  };
  const prompt = (text: string): void => {
    input.push(text, options.prompt_uuid);
    for (const [later, uuid] of sent) input.push(later, uuid);
    prompted = true;
  };
  const push = (message: unknown): void => {
    seen(message);
    out.push(message as DriverMessage);
  };
  const fail = (err: unknown): void => {
    const tail = stderr.join("").trim().split("\n").slice(-5).join("\n");
    out.end(new Error(tail ? `${String(err)}\n${tail}` : String(err), { cause: err }));
  };
  const fresh = async (): Promise<void> => {
    try {
      const current = open(null);
      prompt(options.prompt);
      for await (const message of current) push(message);
      out.end();
    } catch (err) {
      fail(err);
    }
  };

  // What the resumed query says is held until the model answered. A string: why it did not, and nothing of it went out.
  const read = async (current: Query): Promise<string | null> => {
    const held: unknown[] = [];
    let answered = false;
    try {
      for await (const message of current) {
        if (answered) {
          push(message);
          continue;
        }
        held.push(message);
        const { type, is_error, subtype, errors, result, error } = message as unknown as DriverMessage;
        if (!stopped && type === "result" && is_error === true && subtype !== "error_max_budget_usd") {
          return String((errors as unknown[] | undefined)?.[0] ?? result ?? subtype);
        }
        if ((type === "assistant" && error === undefined) || type === "result") {
          answered = true;
          held.forEach(push);
        }
      }
    } catch (err) {
      if (!answered && !stopped) return String(err);
      fail(err);
      return null;
    }
    if (!answered) {
      if (!stopped) return NO_ANSWER;
      held.forEach(push);
    }
    out.end();
    return null;
  };

  const resumed = async (session_id: string, text: string): Promise<string | null> => {
    const current = open(session_id);
    const reading = read(current);
    let timer: NodeJS.Timeout | undefined;
    let failure: string | null = null;
    try {
      const usage = await Promise.race([
        current.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("Claude Code did not answer in time")), RESUME_TIMEOUT_MS))),
      ]);
      const carried: unknown = usage.session?.total_cost_usd;
      if (typeof carried !== "number" || !Number.isFinite(carried) || carried < 0) throw new Error("Claude Code did not say what the conversation cost so far");
      out.push({ type: RESUMED, total_cost_usd: carried, modelUsage: usage.session.model_usage });
      prompt(text);
    } catch (err) {
      failure = String(err);
      current.close();
    } finally {
      clearTimeout(timer);
    }
    const why = await reading;
    // The query this closed itself has nothing more to say than the failure that closed it.
    if (why === NO_ANSWER && failure !== null) return failure;
    return why ?? (stopped ? null : failure);
  };

  if (options.resume === undefined) void fresh();
  else {
    void resumed(options.resume.session_id, options.resume.prompt).then((why) => {
      if (why === null) return;
      q.close();
      if (stopped) return out.end();
      stderr.length = 0;
      out.push({ type: RESUME_FAILED, reason: why });
      void fresh();
    });
  }
  return {
    messages: out,
    send: (text, uuid) => {
      sent.push([text, uuid]);
      // Before the prompt is in, the text only waits in `sent`, behind it.
      if (prompted) input.push(text, uuid);
    },
    interrupt: async () => {
      stopped = true;
      await q.interrupt();
    },
    stop: async () => {
      stopped = true;
      input.close();
      q.close();
    },
  };
}

// sandbox: turn on Claude Code's sandbox for every session, built from this context. null: off.
export function createSdkDriver(sandbox: SandboxContext | null = null): SessionDriver {
  return {
    start(options: StartSessionOptions): DriverSession {
      const stderr: string[] = [];
      const out = new OutputQueue();
      const denied = new Set<string>();
      const deny: Deny = (denial) => {
        // The hook and canUseTool give the same answer; one event per tool call is enough.
        if (denial.tool_use_id !== undefined) {
          if (denied.has(denial.tool_use_id)) return;
          denied.add(denial.tool_use_id);
        }
        out.push({ type: POLICY_DENIED, ...denial });
      };
      let tools: string[] | undefined;
      const sdk = sessionOptions(options, deny, sandbox, () => tools);
      const { refused, helpers } = settingsFilesCheck(sdk);
      if (refused !== null) {
        out.end(new Error(refused));
        return { messages: out, send: () => {}, interrupt: async () => {}, stop: async () => {} };
      }
      if (Object.keys(helpers).length > 0) {
        sdk.settings = { ...(sdk.settings as Settings), ...helpers };
        // On the command line other local users could read the helper commands in the process list.
        sdk.settingsDelivery = "initialize";
      }
      return runQuery(options, sdk, out, stderr, (message) => void (tools = sessionTools(message) ?? tools));
    },
  };
}
