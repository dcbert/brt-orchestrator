import { join } from "node:path";
import { branchPrefix, type GateResult, type RepoGates, type SandboxHint, type SandboxOpened, type SandboxSetting } from "@brt/protocol";
import { closeRound, gateContext, repoGatesEntry, resolveInside, roundGuard, runGate, runShell, setupShell, type RoundGuard, type StepPlace } from "../gates/gates.ts";
import { GIT_GUARDED, SETTINGS_GUARDED, changedPaths, quarantineDir, snapshot } from "../workspace/guard.ts";
import type { RepoMap } from "../workspace/repos.ts";
import { describeSandboxOpened, repoSandboxOpened, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import { captureProblem } from "../workspace/diff.ts";
import { missingContent, missingContentTexts } from "../workspace/repo-content.ts";
import { isKnownTool, notFoundTool, onPath, toolsHelp } from "./worker-tools.ts";
import { terminalText } from "./terminal-text.ts";
import { DEFAULT_FETCH_TIMEOUT_MS, DOCTOR_RUN_PREFIX, createWorkspaceManager, git } from "../workspace/workspace.ts";

// Shaped like the branch of a ticket run: a gate can read the branch name.
export const DOCTOR_BRANCH = `${branchPrefix("feat")}/DOCTOR-0`;

export const doctorRunId = (): string => `${DOCTOR_RUN_PREFIX}${Date.now().toString(36)}-${process.pid}`;

// For a second signal: the doctor does not wait for its commands to end.
export function removeDoctorRun(stateDir: string, runId: string, why: string): boolean {
  return createWorkspaceManager({ state_dir: stateDir, kit_root: null, log: () => {} }).remove(runId, why);
}

export interface DoctorOptions {
  repo: string;
  repos: RepoMap;
  // Tried in place of the entry of gates.json.
  entry?: RepoGates;
  // The folder with agent-docs/gates.json.
  workspace_root: string | null;
  kit_root: string | null;
  state_dir: string;
  sandbox: ResolvedSandbox | null;
  // Names of BRT_SETUP_ENV, as for a run.
  setup_env?: readonly string[];
  fetch_timeout_ms?: number;
  signal?: AbortSignal;
  // Default: doctor-<time>-<pid>.
  run_id?: string;
  // What the doctor does now, for the terminal.
  progress?: (message: string) => void;
  // Told the run folder after it was removed, as for a run (the runner closes its socket of the gate proxy).
  on_removed?: (runDir: string) => void;
}

export interface DoctorSetupResult {
  cmd: string;
  ok: boolean;
  exit_code: number | null;
  duration_ms: number;
  output_tail: string;
  error?: string;
  // The cause in one line, where the output of the command hides it.
  hint?: string;
}

export interface DoctorReport {
  repo: string;
  // Setup worked and every required gate passed.
  ok: boolean;
  // Why the doctor stopped before or between the steps.
  error?: string;
  gate_sandbox: boolean;
  gate_network: boolean;
  // What the repo's entry in gates.json changes in the gate sandbox.
  opened?: SandboxOpened;
  // Folders of gates.json that the gate sandbox refuses at the time of the commands, so it does not bind them.
  not_opened: string[];
  notes: string[];
  workspace?: { run_dir: string; clone: string; base_ref: string; base_sha: string; fetched: boolean; fetch_error?: string };
  setup: DoctorSetupResult[];
  gates: GateResult[];
  // Why a run could not record its change after this setup and these gates.
  not_captured?: string;
  // The cause in one line, by gate id.
  gate_hints?: Record<string, string>;
  // A program of a known language that a command did not find and that the worker does not have.
  missing_tool?: string;
  // The run directory removed at the end; null when none was made or it could not be removed.
  removed: string | null;
}

/**
 * Prepares a run workspace from the repo's checkout, runs its setup and its gates as round 0 of a ticket run (same
 * gates.json check, same sandbox, same environment, same hints), and removes the workspace. No server, no session,
 * no forge or tracker call.
 */
export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const { repo, sandbox } = options;
  const progress = options.progress ?? (() => {});
  const report: DoctorReport = {
    repo,
    ok: false,
    gate_sandbox: sandbox?.gates != null,
    gate_network: sandbox?.gate_network ?? true,
    not_opened: [],
    notes: [],
    setup: [],
    gates: [],
    removed: null,
  };
  const stop = (error: string): DoctorReport => {
    report.error = error;
    return report;
  };
  const hintFor = (cmd: string, output: string): string | null => {
    const tool = notFoundTool(output);
    if (tool === null || onPath(tool)) return venvHint(output) ?? missingLockfileHint(cmd, output);
    if (isKnownTool(tool)) report.missing_tool = tool;
    return `cause: this worker has no ${tool}. ${isKnownTool(tool) ? toolsHelp([tool]) : "Install it in a setup step, or on the worker."}`;
  };
  const source = options.repos.get(repo);
  if (source === undefined) {
    const known = [...options.repos.keys()];
    return stop(`unknown repo "${repo}"; this worker has ${known.length > 0 ? known.join(", ") : "no repos (BRT_REPOS or REPOS of agent-docs/workflow.env)"}`);
  }
  if (!options.workspace_root) return stop("no workspace root (BRT_WORKSPACE_ROOT with agent-docs/gates.json)");
  const entry = options.entry === undefined ? repoGatesEntry(options.workspace_root, repo, sandbox) : { gates: options.entry };
  if ("error" in entry) return stop(entry.error);
  const gates = entry.gates;
  if (gates === null) return stop(`repo "${repo}" has no entry in ${options.workspace_root}/agent-docs/gates.json; a run would have no setup and no gates`);
  const opened = sandbox?.gates ? repoSandboxOpened(gates.sandbox, sandbox.gate_network) : undefined;
  if (opened !== undefined) report.opened = opened;

  const runId = options.run_id ?? doctorRunId();
  const workspaces = createWorkspaceManager({
    state_dir: options.state_dir,
    kit_root: options.kit_root,
    fetch_timeout_ms: options.fetch_timeout_ms ?? DEFAULT_FETCH_TIMEOUT_MS,
    log: (level, message) => {
      if (level !== "info") report.notes.push(message);
    },
    ...(options.on_removed ? { on_removed: options.on_removed } : {}),
  });
  try {
    progress(`cloning ${source} into a new run directory under ${workspaces.runs_dir}`);
    let prepared;
    try {
      const origin = await git(["config", "--get", "remote.origin.url"], { cwd: source }).catch(() => "");
      prepared = await workspaces.prepare(runId, source, { branch: DOCTOR_BRANCH, signal: options.signal, ...(origin.trim() === "" ? { local: true } : {}) });
    } catch (err) {
      return stop(`the run workspace could not be prepared: ${err instanceof Error ? err.message : String(err)}`);
    }
    report.workspace = { run_dir: prepared.run_dir, clone: prepared.path, base_ref: prepared.base_ref, base_sha: prepared.base_sha, fetched: prepared.fetched };
    if (prepared.fetch_error !== undefined) report.workspace.fetch_error = prepared.fetch_error;
    try {
      report.notes.push(...missingContentTexts(await missingContent(prepared.path, prepared.base_sha, options.signal)));
    } catch (err) {
      if (options.signal?.aborted) return stop("stopped");
      report.notes.push(`could not look for submodules and Git LFS files: ${err instanceof Error ? err.message : String(err)}`);
    }
    // A run that cannot record its change stops after the agent worked, so this fails the check.
    const uncaptured = async (what: string): Promise<string | null> => {
      const problem = await captureProblem(prepared.path, prepared.base_sha);
      if (problem === null) return null;
      report.not_captured = problem;
      return `${what} leaves files with which a run cannot record its change, so every run would stop: ${problem}`;
    };
    const place = (protect: string[]): StepPlace => {
      const result: StepPlace = { clone: prepared.path, run_dir: prepared.run_dir, sandbox, protect, repo_sandbox: gates.sandbox, setup_env: options.setup_env ?? [] };
      if (options.signal) result.signal = options.signal;
      return result;
    };
    const beforeRound = () => {
      if (gates.sandbox && sandbox?.gates) {
        for (const refused of sandbox.gates.check(gates.sandbox)) if (!report.not_opened.includes(refused)) report.not_opened.push(refused);
      }
      const guard = roundGuard(prepared.path, sandbox);
      if (guard.error !== undefined) report.notes.push(`could not make ${prepared.path}/.claude: ${guard.error}`);
      if (guard.incomplete) report.notes.push("the clone has too many files to look for every .claude folder in it; some are not checked");
      return guard;
    };
    const gitGuard = snapshot(prepared.path, GIT_GUARDED);
    const settingsGuard = snapshot(prepared.path, SETTINGS_GUARDED);
    // A run checks the same after each round, removes what is new and stops on a change.
    const afterRound = (guard: RoundGuard, what: string): string | null => {
      const { removed, changed } = closeRound(prepared.path, guard, { run_dir: prepared.run_dir, quarantine: quarantineDir(options.state_dir) });
      for (const rel of removed) report.notes.push(`${what} created ${rel} in the clone; it was removed, as a run removes it`);
      changed.push(...changedPaths(gitGuard, snapshot(prepared.path, GIT_GUARDED)), ...changedPaths(settingsGuard, snapshot(prepared.path, SETTINGS_GUARDED)));
      return changed.length > 0 ? `${what} changed ${[...new Set(changed)].join(", ")} in the clone; a run stops there` : null;
    };
    const aborted = () => options.signal?.aborted === true;

    const setupGuard = beforeRound();
    for (const [index, step] of gates.setup.entries()) {
      if (aborted()) return stop("stopped");
      progress(`setup step ${index + 1} of ${gates.setup.length}: ${step.cmd}`);
      const cwd = resolveInside(prepared.path, step.cwd);
      if ("error" in cwd) {
        report.setup.push({ cmd: step.cmd, ok: false, exit_code: null, duration_ms: 0, output_tail: "", error: cwd.error });
        return stop(`setup step ${index + 1} failed; a run would stop here, so no gate ran`);
      }
      const result = await runShell(setupShell(step, cwd.dir, place(setupGuard.protect)));
      const ok = result.error === undefined && result.exit_code === 0;
      const done: DoctorSetupResult = { cmd: step.cmd, ok, exit_code: result.exit_code, duration_ms: result.duration_ms, output_tail: result.output_tail };
      if (result.error !== undefined) done.error = result.error;
      if (!ok) {
        const hint = hintFor(step.cmd, result.output_tail);
        if (hint !== null) done.hint = hint;
      }
      report.setup.push(done);
      if (!ok) return stop(`setup step ${index + 1} failed; a run would stop here, so no gate ran`);
    }
    const setupChanged = afterRound(setupGuard, "the setup");
    if (setupChanged !== null) return stop(setupChanged);
    const setupLeft = await uncaptured("the setup");
    if (setupLeft !== null) return stop(setupLeft);

    const gateGuard = beforeRound();
    for (const gate of gates.gates) {
      if (aborted()) return stop("stopped");
      progress(`gate ${gate.id}: ${gate.cmd}`);
      const result = await runGate(gate, gateContext(place(gateGuard.protect), 0));
      report.gates.push(result);
      const hint = result.status === "passed" ? null : hintFor(gate.cmd, result.output_tail);
      if (hint !== null) report.gate_hints = { ...report.gate_hints, [gate.id]: hint };
    }
    if (aborted()) return stop("stopped");
    const gatesChanged = afterRound(gateGuard, "the gates");
    if (gatesChanged !== null) return stop(gatesChanged);
    const gatesLeft = await uncaptured("a gate");
    if (gatesLeft !== null) return stop(gatesLeft);
    report.ok = report.gates.every((result) => !result.required || result.status === "passed");
    return report;
  } finally {
    if (await workspaces.removeAsync(runId, "the doctor is done")) report.removed = join(workspaces.runs_dir, runId);
  }
}

// Debian has the module in a package of its own.
const venvHint = (output: string): string | null => (output.includes("ensurepip is not available") ? "cause: this worker has python3 without its venv module. Install the package python3-venv too." : null);

// npm ci ends a long help text with no lockfile, and a person reads only the end of the output.
function missingLockfileHint(cmd: string, output: string): string | null {
  // npm also says EUSAGE for a lockfile that does not match package.json, so only its sentence counts.
  if (!/\bnpm ci\b/.test(cmd) || !output.includes("command can only install with an existing")) return null;
  return "cause: npm ci found no package-lock.json for its folder. Commit it (npm install writes it), or use npm install --no-package-lock in this setup command.";
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function tail(text: string, lines = 30): string[] {
  const all = terminalText(text).replace(/\n$/, "").split("\n");
  if (all.length === 1 && all[0] === "") return [];
  return all.slice(-lines);
}

function settingText(setting: SandboxSetting): string {
  if (setting.where === "worker") return `set ${setting.name}=${setting.value} in the runner's environment`;
  if (setting.name === "sandbox.network") return `set ${setting.name} to ${setting.value} (or remove it) in this repo's entry of agent-docs/gates.json`;
  if (setting.move_from !== undefined) return `move "${setting.value}" from ${setting.move_from} to ${setting.name} in this repo's entry of agent-docs/gates.json`;
  return `add "${setting.value}" to ${setting.name} in this repo's entry of agent-docs/gates.json`;
}

function hintLines(hint: SandboxHint): string[] {
  const what =
    hint.kind === "no_network"
      ? "the gate ran without the network"
      : hint.certainty === "rule"
        ? "the gate sandbox always hides this folder"
        : hint.certainty === "guess"
          ? `guess from the error text only: ${hint.kind === "hidden" ? "missing" : "read-only"}`
          : hint.kind === "hidden"
            ? "checked: it exists on the worker and is missing in the gate sandbox"
            : "checked: it is writable on the worker and read-only in the gate sandbox";
  const lines = [`- ${hint.target !== undefined ? `${hint.target}: ` : ""}${what}`];
  for (const setting of hint.settings) lines.push(`  would allow it: ${settingText(setting)}`);
  if (hint.settings.length === 0 && hint.no_setting) lines.push(`  no setting: ${hint.no_setting}`);
  return lines;
}

const indent = (lines: string[], by = "    "): string[] => lines.map((line) => `${by}${line}`);

// Plain text for a terminal.
export function formatDoctorReport(report: DoctorReport): string {
  const out: string[] = [];
  out.push(`repo ${report.repo}`);
  out.push(
    report.gate_sandbox
      ? `gate sandbox: on, gate network ${report.gate_network ? "on" : "off (BRT_SANDBOX_GATE_NET=0)"}`
      : "gate sandbox: off on this worker, so setup and gates run without it (as a run here does)",
  );
  if (report.opened) out.push(`gates.json opens: ${describeSandboxOpened(report.opened)}`);
  for (const refused of report.not_opened) out.push(`gates.json asks for a folder that the gate sandbox does not open: ${refused}`);
  const ws = report.workspace;
  if (ws) {
    out.push(`base: ${ws.base_ref} at ${ws.base_sha.slice(0, 12)}${ws.fetched ? "" : ws.fetch_error === undefined ? " (this repo has no origin, so its own branch is used)" : ` (not fetched: ${ws.fetch_error}; the local copy of it)`}`);
    out.push(`run directory: ${ws.run_dir}`);
  }
  for (const note of report.notes) out.push(`note: ${note}`);
  report.setup.forEach((step, index) => {
    const status = step.ok ? "ok" : "FAILED";
    out.push(`setup ${index + 1}: ${status} (exit ${step.exit_code ?? "none"}, ${seconds(step.duration_ms)}): ${step.cmd}`);
    if (step.error !== undefined) out.push(`    ${step.error}`);
    if (step.hint !== undefined) out.push(`    ${step.hint}`);
    if (!step.ok) out.push(...indent(tail(step.output_tail)));
  });
  for (const gate of report.gates) {
    const status = gate.status === "passed" ? "passed" : gate.status.toUpperCase();
    out.push(`gate ${gate.gate_id}: ${status} (exit ${gate.exit_code ?? "none"}, ${seconds(gate.duration_ms)})${gate.required ? "" : ", optional"}`);
    if (gate.status === "passed") continue;
    if (gate.error !== undefined) out.push(`    ${gate.error}`);
    const hint = report.gate_hints?.[gate.gate_id];
    if (hint !== undefined) out.push(`    ${hint}`);
    if (gate.failing_tests?.length) out.push(`    failing tests: ${gate.failing_tests.join(", ")}`);
    out.push(...indent(tail(gate.output_tail)));
    if (gate.sandbox_hints?.length) {
      out.push("  sandbox hints (the gate sandbox may have caused this failure; the path or host comes from the output):");
      for (const hint of gate.sandbox_hints) out.push(...indent(hintLines(hint)));
    }
  }
  if (report.removed !== null) out.push(`removed ${report.removed}`);
  else if (ws) out.push(`could not remove ${ws.run_dir}`);
  if (report.error !== undefined) out.push(`error: ${report.error}`);
  const failedGates = report.gates.filter((gate) => gate.required && gate.status !== "passed").length;
  out.push(report.ok ? "result: ok" : `result: FAILED${failedGates > 0 ? ` (${failedGates} required gate${failedGates === 1 ? "" : "s"} did not pass)` : ""}`);
  // A line of a text with several lines is indented, so none of them reads as a line of this report.
  return `${out.map((line) => terminalText(line).replace(/\n/g, "\n    ")).join("\n")}\n`;
}
