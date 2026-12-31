import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { GatesFile, type GateResult, type GateSpec, type RepoGates, type RepoSandbox } from "@brt/protocol";
import { childrenOf, limitSandboxed } from "../sandbox/command-limit.ts";
import { withoutInheritedGit } from "../forge/git-env.ts";
import { WALK_INCOMPLETE, claudePaths, claudeState, ensureClaudeFolder, isMarker, isUnreadable, removeInside, type Removal } from "../workspace/guard.ts";
import { parseJunit } from "./junit.ts";
import { sandboxEnv, type GateSandbox, type ResolvedSandbox, type SandboxBound, type SandboxRequest } from "../sandbox/sandbox.ts";
import { sandboxHints, sandboxProbe } from "../sandbox/sandbox-hints.ts";
import { HOOK_MANAGER_ENV } from "./hook-managers.ts";
import { HIDDEN_CREDENTIALS } from "../forge/adapters.ts";
import { forgeFreeDir, withSafeGitConfig, withoutForgeCredentials } from "../workspace/workspace.ts";

export const OUTPUT_TAIL = 8_000;
const KILL_GRACE_MS = 2_000;

export function gatesFilePath(workspaceRoot: string): string {
  return join(workspaceRoot, "agent-docs", "gates.json");
}

// null: the file does not exist. Throws when it exists and is not a valid GatesFile.
export function readGatesFile(workspaceRoot: string): GatesFile | null {
  const path = gatesFilePath(workspaceRoot);
  if (!existsSync(path)) return null;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const parsed = GatesFile.safeParse(json);
  if (!parsed.success) throw new Error(`${path} is not valid: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

// The entry of a repo in gates.json, refused when the gate sandbox refuses its sandbox settings. null: no entry.
export function repoGatesEntry(workspaceRoot: string, repo: string, sandbox: ResolvedSandbox | null): { gates: RepoGates | null } | { error: string } {
  let gates: RepoGates | null;
  try {
    const file = readGatesFile(workspaceRoot);
    gates = file !== null && Object.hasOwn(file, repo) ? (file[repo] ?? null) : null;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  if (gates?.sandbox && sandbox?.gates) {
    const refused = sandbox.gates.check(gates.sandbox);
    if (refused.length > 0) return { error: `the sandbox settings of repo "${repo}" in ${gatesFilePath(workspaceRoot)} are refused: ${refused.join("; ")}` };
  }
  return { gates };
}

// The hash a gate round reports for the repo's entry (gates.finished.gates_hash): the same entry gives the same hash
// whatever the order of its keys.
export function gatesHash(gates: RepoGates): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  };
  return createHash("sha256").update(JSON.stringify(canonical(gates))).digest("hex");
}

// Commands a session may run with Bash: the gates that run at the repo root.
export const sessionGateCommands = (gates: RepoGates | null): string[] =>
  (gates?.gates ?? []).filter((gate) => gate.cwd === undefined).map((gate) => gate.cmd.trim());

export const MIN_BASH_TIMEOUT_MS = 120_000;
export const MAX_BASH_TIMEOUT_MS = 3_600_000;

// Bash timeout of a session: the largest gate timeout, never below the Claude Code default and never above the cap.
// null without gates: Claude Code keeps its own default and maximum.
export function sessionBashTimeoutMs(gates: RepoGates | null): number | null {
  if (!gates || gates.gates.length === 0) return null;
  const longest = Math.max(...gates.gates.map((gate) => gate.timeout_ms));
  return Math.min(MAX_BASH_TIMEOUT_MS, Math.max(MIN_BASH_TIMEOUT_MS, longest));
}

// The directory `rel` names inside the clone, or an error when it is missing or leaves the clone.
export function resolveInside(clone: string, rel: string | undefined): { dir: string } | { error: string } {
  if (rel === undefined || rel === "" || rel === ".") return { dir: clone };
  if (isAbsolute(rel)) return { error: `cwd ${rel} must be relative to the repo root` };
  const target = join(clone, rel);
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    return { error: `cwd ${rel} does not exist in the run workspace` };
  }
  const path = relative(clone, real);
  if (path !== "" && (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))) {
    return { error: `cwd ${rel} resolves to ${real}, outside the run workspace ${clone}` };
  }
  return { dir: real };
}

export interface ShellResult {
  exit_code: number | null;
  duration_ms: number;
  output_tail: string;
  // Set when the command did not run to an exit code.
  error?: string;
}

export interface ShellOptions {
  cmd: string;
  cwd: string;
  env?: Record<string, string>;
  // The environment that env is added to. Default: the runner's own, without inherited git variables.
  base_env?: Record<string, string | undefined>;
  timeout_ms: number;
  signal?: AbortSignal;
  // bwrap and its options: the command runs inside, with the environment cut to sandboxEnv.
  sandbox?: { bin: string; args: string[] };
}

// Runs `bash -c cmd` in its own process group, keeps the last OUTPUT_TAIL characters of stdout and stderr
// together, and kills the whole group on timeout or abort (and after exit, so nothing it started lingers).
export function runShell(options: ShellOptions): Promise<ShellResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let tail = "";
    let error: string | undefined;
    let settled = false;
    const add = (chunk: string) => {
      tail = (tail + chunk).slice(-OUTPUT_TAIL);
    };
    const base = options.base_env ?? withoutInheritedGit(process.env, "runner");
    const bash = ["bash", "-c", options.cmd];
    const [file, ...args] = options.sandbox ? [options.sandbox.bin, ...options.sandbox.args, ...bash] : bash;
    const child = spawn(file as string, args, {
      cwd: options.cwd,
      env: withSafeGitConfig({ ...(options.sandbox ? sandboxEnv(base) : base), ...options.env }),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };
    let hardKill: NodeJS.Timeout | null = null;
    // The first process inside the sandbox. bwrap dies at once when it is killed, while the namespace and its mounts
    // live on until this process is gone, and the next command of the run could not mount the same overlay.
    let inner: number[] = [];
    const stop = (why: string) => {
      if (error !== undefined) return;
      error = why;
      if (options.sandbox && child.pid !== undefined) inner = childrenOf(child.pid);
      killGroup("SIGTERM");
      hardKill = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
    };
    const onTimeout = () => stop(`timed out after ${options.timeout_ms} ms`);
    const cancelLimit = limitSandboxed(options.sandbox ? child.pid : undefined, options.timeout_ms, onTimeout);
    const onAbort = () => stop(String(options.signal?.reason ?? "aborted"));
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8").on("data", add);
    child.stderr.setEncoding("utf8").on("data", add);
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cancelLimit();
      if (hardKill) clearTimeout(hardKill);
      options.signal?.removeEventListener("abort", onAbort);
      const result: ShellResult = { exit_code: error === undefined ? exitCode : null, duration_ms: Date.now() - started, output_tail: tail };
      if (error !== undefined) result.error = error;
      void waitGone(inner, SANDBOX_GONE_MS).then(() => resolve(result));
    };
    child.on("error", (err) => {
      error ??= `could not start ${file}: ${err.message}`;
      finish(null);
    });
    child.on("exit", (code) => {
      killGroup("SIGKILL");
      // A process that left the group can keep the pipes open; do not wait for it.
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, KILL_GRACE_MS).unref();
    });
    child.on("close", (code) => finish(code));
  });
}

const SANDBOX_GONE_MS = 5_000;

// Resolves when none of the processes is left (gone, or a zombie whose namespace is already released), or after limitMs.
export async function waitGone(pids: readonly number[], limitMs: number): Promise<void> {
  const alive = (pid: number) => {
    try {
      return !/^\d+ \(.*\) Z /s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  const until = Date.now() + limitMs;
  while (pids.some(alive) && Date.now() < until) await new Promise((done) => setTimeout(done, 20));
}

export interface GateContext {
  clone: string;
  // <run_dir>/out/<round>/<gate_id> is created empty for each gate.
  out_root: string;
  round: number;
  // Default: the directory above out_root.
  run_dir?: string;
  signal?: AbortSignal;
  sandbox?: GateSandbox | null;
  // Inside the sandbox only: whether the gate may use the network.
  network?: boolean;
  // Inside the sandbox only: the worker's own switch (BRT_SANDBOX_GATE_NET), to name the setting in a hint.
  worker_network?: boolean;
  // Inside the sandbox only: more read-only paths of the clone, relative to it.
  protect?: string[];
  // Inside the sandbox only: the home folders that the repo's entry of gates.json opens.
  repo_sandbox?: RepoSandbox;
  // Inside the sandbox only: told what the sandbox bound of repo_sandbox for the gate.
  bound?: SandboxBound;
}

export async function runGate(gate: GateSpec, ctx: GateContext): Promise<GateResult> {
  const base = { gate_id: gate.id, round: ctx.round, required: gate.required };
  const cwd = resolveInside(ctx.clone, gate.cwd);
  if ("error" in cwd) return { ...base, status: "error", exit_code: null, duration_ms: 0, output_tail: "", error: cwd.error };
  // The record of an older run can hold such an id. The folder below would be one that other gates use.
  if (gate.id === "." || gate.id === "..") return { ...base, status: "error", exit_code: null, duration_ms: 0, output_tail: "", error: `a gate cannot have the id "${gate.id}"` };
  const out = join(ctx.out_root, String(ctx.round), gate.id);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const runDir = ctx.run_dir ?? dirname(ctx.out_root);
  const options: ShellOptions = {
    cmd: gate.cmd,
    cwd: cwd.dir,
    // Hook managers would write into .git, which is read-only or guarded.
    env: { ...HOOK_MANAGER_ENV, BRT_OUT: out, CI: "1" },
    base_env: gateEnv(process.env, runDir, Boolean(ctx.sandbox)),
    timeout_ms: gate.timeout_ms,
  };
  if (ctx.signal) options.signal = ctx.signal;
  let request: SandboxRequest | null = null;
  if (ctx.sandbox) {
    request = { run_dir: runDir, clone: ctx.clone, cwd: cwd.dir, out, network: ctx.network ?? true, protect: ctx.protect ?? [] };
    if (ctx.repo_sandbox) request.repo = ctx.repo_sandbox;
    options.sandbox = { bin: ctx.sandbox.bin, args: ctx.sandbox.args(request, ctx.bound) };
  }
  const run = await runShell(options);
  const result = readResult(gate, base, run, out);
  if (ctx.sandbox && request && result.status !== "passed" && !ctx.signal?.aborted) {
    // A hint is evidence only: whatever goes wrong while it is made, the gate's result stays as it is.
    try {
      const hints = await sandboxHints(run.output_tail, {
        sandbox: ctx.sandbox,
        request,
        network: request.network,
        worker_network: ctx.worker_network ?? true,
        probe: sandboxProbe(ctx.sandbox, request),
      });
      if (hints.length > 0) result.sandbox_hints = hints;
    } catch {
      // No hints.
    }
  }
  return result;
}

// The shell's codes for a command it could not start. A script that exits with one itself cannot be told apart.
const NOT_STARTED: Record<number, string> = { 126: "not executable", 127: "command not found" };

function readResult(gate: GateSpec, base: Pick<GateResult, "gate_id" | "round" | "required">, run: ShellResult, out: string): GateResult {
  const result: GateResult = {
    ...base,
    status: run.error !== undefined ? "error" : run.exit_code === 0 ? "passed" : "failed",
    exit_code: run.exit_code,
    duration_ms: run.duration_ms,
    output_tail: run.output_tail,
  };
  if (run.error !== undefined) {
    result.error = run.error;
    return result;
  }
  // A junit gate is left to its report: without one it is an error already.
  const why = gate.parser === "junit" || run.exit_code === null ? undefined : NOT_STARTED[run.exit_code];
  if (why !== undefined) {
    result.status = "error";
    result.error = `the command ended with exit code ${run.exit_code} (${why}), so the gate did not run`;
    return result;
  }
  if (gate.parser === "junit") {
    const file = join(out, "junit.xml");
    if (!existsSync(file)) {
      result.status = "error";
      result.error = "the gate wrote no $BRT_OUT/junit.xml";
      return result;
    }
    try {
      const summary = parseJunit(readFileSync(file, "utf8"));
      result.failing_tests = summary.failing;
      result.tests_total = summary.total;
      result.tests_passed = summary.passed;
    } catch (err) {
      result.status = "error";
      result.error = `$BRT_OUT/junit.xml could not be read: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return result;
}

export interface RoundGuard {
  claude: Record<string, string>;
  // The .claude folders below the top level, for the sandbox to bind read-only.
  protect: string[];
  // The walk for .claude folders stopped at its limit.
  incomplete: boolean;
  // Why the top-level .claude could not be made.
  error?: string;
}

// Taken right before a setup or gate round. The sandbox binds .claude read-only, so it must exist.
export function roundGuard(clone: string, sandbox: ResolvedSandbox | null): RoundGuard {
  let error: string | undefined;
  if (sandbox?.gates) {
    try {
      ensureClaudeFolder(clone);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  const claude = claudeState(clone);
  const guard: RoundGuard = { claude, protect: claudePaths(claude).filter((rel) => rel.includes("/")), incomplete: WALK_INCOMPLETE in claude };
  if (error !== undefined) guard.error = error;
  return guard;
}

// After a setup or gate round: a .claude folder or .mcp.json that the round created is removed; changed lists, sorted,
// what the round changed of those that existed and what could not be removed.
export function closeRound(clone: string, guard: RoundGuard, removal: Removal): { removed: string[]; changed: string[] } {
  const after = claudeState(clone);
  const removed: string[] = [];
  const changed: string[] = [];
  for (const rel of Object.keys(after)) {
    if (rel in guard.claude && !isUnreadable(rel)) continue;
    if (!isMarker(rel) && removeInside(clone, rel, removal)) removed.push(rel);
    else changed.push(rel);
  }
  for (const [rel, hash] of Object.entries(guard.claude)) if (after[rel] !== hash) changed.push(rel);
  return { removed, changed: changed.sort() };
}

export interface StepPlace {
  clone: string;
  run_dir: string;
  sandbox: ResolvedSandbox | null;
  // From roundGuard.
  protect: string[];
  // The repo's entry of gates.json.
  repo_sandbox?: RepoSandbox | undefined;
  signal?: AbortSignal;
  // More variable names for setup steps (BRT_SETUP_ENV, from parseSetupEnvNames).
  setup_env?: readonly string[];
}

// Folders that only make sense outside the gate sandbox: inside it /tmp is private, the home folder is a fresh one
// with the tool caches bound, and the rest of the filesystem is read-only.
const OUTSIDE_SANDBOX_ENV = ["TMPDIR", "XDG_CACHE_HOME", "npm_config_cache", "NPM_CONFIG_CACHE", "YARN_CACHE_FOLDER", "PIP_CACHE_DIR", "UV_CACHE_DIR"];

/**
 * The environment of a setup step, with or without the gate sandbox: the list of sandboxEnv, so no runner token,
 * Claude login, forge token or cloud key, and an empty config folder for the forge and tracker CLIs. Outside the
 * sandbox the folders of OUTSIDE_SANDBOX_ENV stay too.
 */
export function setupEnv(env: Record<string, string | undefined>, runDir: string, sandboxed: boolean): Record<string, string | undefined> {
  const out = sandboxEnv(withoutInheritedGit(env, "session"));
  // It names a program to run for a password.
  delete out.SSH_ASKPASS;
  if (!sandboxed) for (const name of OUTSIDE_SANDBOX_ENV) if (env[name] !== undefined) out[name] = env[name];
  const dir = forgeFreeDir(runDir);
  mkdirSync(dir, { recursive: true });
  for (const name of HIDDEN_CREDENTIALS.config_dirs) out[name] = dir;
  return out;
}

/**
 * The environment of a gate command, with or without the gate sandbox: withoutForgeCredentials (no forge login, no
 * git credentials, empty CLI config folders) cut to the list of sandboxEnv, as for a setup step. Outside the sandbox
 * the folders of OUTSIDE_SANDBOX_ENV stay too. No operator list adds names: gates run code a session wrote.
 */
export function gateEnv(env: Record<string, string | undefined>, runDir: string, sandboxed: boolean): Record<string, string | undefined> {
  const out = sandboxEnv(withoutForgeCredentials(env, runDir));
  if (!sandboxed) for (const name of OUTSIDE_SANDBOX_ENV) if (env[name] !== undefined) out[name] = env[name];
  return out;
}

const SETUP_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SETUP_ENV_REFUSED = new Set([
  "BRT_RUNNER_TOKEN",
  "BRT_HOOK_SECRET",
  "SSH_AUTH_SOCK",
  "SSH_ASKPASS",
  ...HIDDEN_CREDENTIALS.token_vars,
  ...HIDDEN_CREDENTIALS.config_dirs,
  ...Object.keys(HIDDEN_CREDENTIALS.set_vars),
]);
const SETUP_ENV_REFUSED_PREFIXES = ["CLAUDE_CODE_", "ANTHROPIC_", "GIT_", ...HIDDEN_CREDENTIALS.env_prefixes];

/**
 * BRT_SETUP_ENV: comma-separated names that setup steps get from the runner's environment, with and without the
 * gate sandbox. The runner's and Claude Code's secrets are refused; GIT_* has its own allowlist (git-env.ts), and
 * the CLI config folders stay the empty ones. The warnings carry names only.
 */
export function parseSetupEnvNames(value: string | undefined): { names: string[]; warnings: string[] } {
  const names: string[] = [];
  const invalid: string[] = [];
  const refused: string[] = [];
  for (const raw of (value ?? "").split(",")) {
    const name = raw.trim();
    if (name === "") continue;
    if (!SETUP_ENV_NAME.test(name)) invalid.push(name);
    else if (SETUP_ENV_REFUSED.has(name) || SETUP_ENV_REFUSED_PREFIXES.some((prefix) => name.startsWith(prefix))) refused.push(name);
    else if (!names.includes(name)) names.push(name);
  }
  const warnings: string[] = [];
  if (invalid.length > 0) warnings.push(`BRT_SETUP_ENV names that are not variable names (A-Z, 0-9, _) are ignored: ${invalid.length} entr${invalid.length === 1 ? "y" : "ies"}`);
  if (refused.length > 0) warnings.push(`BRT_SETUP_ENV never passes these names to setup steps: ${refused.join(", ")}`);
  return { names, warnings };
}

// Names of BRT_SETUP_ENV that only the env file sets: setup steps get the runner's process environment only.
export function setupEnvOnlyInFile(names: readonly string[], processEnv: Record<string, string | undefined>, fileEnv: Record<string, string | undefined>): string[] {
  return names.filter((name) => processEnv[name] === undefined && fileEnv[name] !== undefined);
}

// A setup step: with the network, in the gate sandbox when the worker has one, in the environment of setupEnv.
export function setupShell(step: RepoGates["setup"][number], cwd: string, place: StepPlace): ShellOptions {
  const gates = place.sandbox?.gates;
  // Neither CI nor the names of BRT_SETUP_ENV are in the list of sandboxEnv, so they go with what the runner adds.
  const passed: Record<string, string> = {};
  for (const name of ["CI", ...(place.setup_env ?? [])]) {
    const value = process.env[name];
    if (value !== undefined) passed[name] = value;
  }
  const shell: ShellOptions = {
    cmd: step.cmd,
    cwd,
    timeout_ms: step.timeout_ms,
    env: { ...passed, ...HOOK_MANAGER_ENV },
    base_env: setupEnv(process.env, place.run_dir, Boolean(gates)),
  };
  if (place.signal) shell.signal = place.signal;
  if (gates) {
    const request: SandboxRequest = { run_dir: place.run_dir, clone: place.clone, cwd, network: true, protect: place.protect };
    if (place.repo_sandbox) request.repo = place.repo_sandbox;
    shell.sandbox = { bin: gates.bin, args: gates.args(request) };
  }
  return shell;
}

export function gateContext(place: StepPlace, round: number): GateContext {
  const workerNetwork = place.sandbox?.gate_network ?? true;
  const context: GateContext = {
    clone: place.clone,
    out_root: join(place.run_dir, "out"),
    run_dir: place.run_dir,
    round,
    sandbox: place.sandbox?.gates ?? null,
    // The worker's switch is the limit: a repo can only turn the network off.
    network: workerNetwork && place.repo_sandbox?.network !== false,
    worker_network: workerNetwork,
    protect: place.protect,
  };
  if (place.signal) context.signal = place.signal;
  if (place.repo_sandbox) context.repo_sandbox = place.repo_sandbox;
  return context;
}
