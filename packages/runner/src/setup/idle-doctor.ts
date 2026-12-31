import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MAX_DOCTOR_GATES, MAX_DOCTOR_REPOS, RepoDoctor, type LogLevel, type MachineDoctor } from "@brt/protocol";
import { doctorRunId, removeDoctorRun, runDoctor, type DoctorOptions, type DoctorReport } from "./doctor.ts";
import { gatesHash, readGatesFile } from "../gates/gates.ts";
import { runnerCommand } from "./preflight.ts";

export const DOCTOR_CHECK_MS = 60_000;
// A repo that could not be checked is tried again: the cause (disk, git, a missing checkout) is outside its gates entry.
export const DOCTOR_RETRY_MS = 86_400_000;
// A check that ends the runner itself (memory) must not do so at every start.
const MAX_CRASHES = 2;
// How many intervals an interrupted repo waits, by the number of its interruptions: 5, 15 and then 60 minutes.
const INTERRUPTED_WAITS = [5, 15, 60];
// An older mark of a doctor command does not count: its process id can belong to another program by then.
const COMMAND_MARK_MS = 7_200_000;

const Target = z.object({ repo: z.string(), hash: z.string() });
const State = z.object({
  repos: z.record(z.string(), RepoDoctor.omit({ repo: true }).extend({ hash: z.string() })).default({}),
  // The check at work. Still there at a start: the runner ended in the middle of it.
  // stopped: the runner was asked to stop, so it is no crash.
  current: Target.extend({ run_id: z.string(), stopped: z.literal(true).optional() }).optional(),
  // A doctor command that a person started and that may still work.
  command: z.object({ repo: z.string(), pid: z.number().int().positive(), started_at: z.string() }).optional(),
  crashes: Target.extend({ count: z.number() }).optional(),
});
type State = z.infer<typeof State>;
type Outcome = Pick<RepoDoctor, "state" | "failing_gates" | "reason">;

const statePath = (stateDir: string): string => join(stateDir, "doctor.json");

function readState(stateDir: string): State {
  try {
    return State.parse(JSON.parse(readFileSync(statePath(stateDir), "utf8")));
  } catch {
    return { repos: {} };
  }
}

// Read again before each change: the doctor command writes the same file.
function changeState(stateDir: string, change: (state: State) => void): void {
  const state = readState(stateDir);
  change(state);
  const path = statePath(stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.${process.pid}`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${path}.${process.pid}`, path);
}

const setResult = (state: State, repo: string, hash: string, outcome: Outcome): void => {
  state.repos = Object.fromEntries([...Object.entries(state.repos).filter(([alias]) => alias !== repo), [repo, { ...outcome, hash, finished_at: new Date().toISOString() }]]);
  delete state.crashes;
};

// Fixed texts and gate ids only: this goes to the server, and the report holds paths and output of commands.
export function doctorOutcome(report: DoctorReport): Outcome {
  if (report.ok) return { state: "passed" };
  if (report.workspace === undefined) return { state: "could_not_run", reason: "the repo could not be cloned, or its gates entry is refused" };
  const step = report.setup.findIndex((done) => !done.ok);
  const missing = report.missing_tool === undefined ? "" : `: the worker has no ${report.missing_tool}`;
  if (step >= 0) return { state: "failed", reason: `setup step ${step + 1} failed, so no gate ran${missing}` };
  const failing = report.gates.filter((gate) => gate.required && gate.status !== "passed").map((gate) => gate.gate_id);
  const outcome: Outcome = { state: "failed" };
  if (failing.length > 0) outcome.failing_gates = failing.slice(0, MAX_DOCTOR_GATES);
  if (report.not_captured !== undefined) outcome.reason = "the setup or a gate leaves a git repository or files in a submodule folder, so a run could not record its change";
  else if (report.error !== undefined) outcome.reason = "the setup or a gate changed a guarded file of the clone";
  else if (report.missing_tool !== undefined) outcome.reason = `the worker has no ${report.missing_tool}`;
  return outcome;
}

const realPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// Per repo of the runner with at least one gate, the hash of what a check depends on: its entry, the gate sandbox and
// the checkout. Empty when gates.json cannot be read: the preflight says that.
function doctorHashes({ workspace_root, repos, sandbox }: Pick<DoctorOptions, "workspace_root" | "repos" | "sandbox">): Map<string, string> {
  if (workspace_root === null) return new Map();
  try {
    const box = [sandbox?.gates != null, sandbox?.gate_network ?? true, sandbox?.net ?? null];
    return new Map(
      Object.entries(readGatesFile(workspace_root) ?? {}).flatMap(([repo, gates]) => {
        const source = repos.get(repo);
        if (source === undefined || gates.gates.length === 0) return [];
        return [[repo, createHash("sha256").update(JSON.stringify([gatesHash(gates), box, realPath(source)])).digest("hex")] as const];
      }),
    );
  } catch {
    return new Map();
  }
}

// The repo that a doctor command checks now.
function commandAtWork(state: State): string | null {
  const { command } = state;
  if (command === undefined || !(Date.now() - Date.parse(command.started_at) < COMMAND_MARK_MS)) return null;
  try {
    process.kill(command.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return null;
  }
  return command.repo;
}

// For the doctor command: its result replaces the one the runner shows, for example after a fix outside gates.json.
// The report counts, so a state file that cannot be written is only a note in it.
export async function runDoctorCommand(options: DoctorOptions): Promise<DoctorReport> {
  const { repo, state_dir } = options;
  const hash = doctorHashes(options).get(repo);
  let problem: string | null = null;
  const save = (change: (state: State) => void): void => {
    try {
      changeState(state_dir, change);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
  };
  save((state) => {
    state.command = { repo, pid: process.pid, started_at: new Date().toISOString() };
  });
  let report: DoctorReport | undefined;
  try {
    report = await runDoctor(options);
    return report;
  } finally {
    save((state) => {
      if (state.command?.pid === process.pid) delete state.command;
      if (report !== undefined && hash !== undefined && !options.signal?.aborted) setResult(state, repo, hash, doctorOutcome(report));
    });
    if (problem !== null) report?.notes.push(`warning: the runner cannot show this result, because it could not be saved: ${problem as string}`);
  }
}

// For an entry that was tried before it went into gates.json: its result is the one of the new entry.
export function recordDoctor(options: Pick<DoctorOptions, "workspace_root" | "repos" | "sandbox" | "state_dir">, report: DoctorReport): void {
  const hash = doctorHashes(options).get(report.repo);
  if (hash !== undefined) changeState(options.state_dir, (state) => setResult(state, report.repo, hash, doctorOutcome(report)));
}

export interface IdleDoctorOptions {
  // As for the doctor command.
  doctor: Omit<DoctorOptions, "repo" | "signal" | "run_id" | "progress">;
  enabled: boolean;
  check_ms?: number;
  // Connected, and no run or command at work.
  idle: () => boolean;
  // The report changed since the last call of report().
  changed: () => void;
  log: (level: LogLevel, message: string) => void;
}

/**
 * Runs the doctor for each repo whose gates entry has no result yet, one at a time and only while the runner is idle.
 * It only reports: no run waits for it or reads its result.
 */
export class IdleDoctor {
  readonly #options: IdleDoctorOptions;
  #timer: NodeJS.Timeout | null = null;
  #work: { repo: string; abort: AbortController; done: Promise<void> } | null = null;
  // Repos whose check was cut, in the order of their last interruption.
  readonly #interrupted = new Map<string, { hash: string; times: number; until: number }>();
  // A command came since the last look, so the runner was not idle for a whole interval.
  #disturbed = false;
  #stopped = false;
  #reported = "";

  constructor(options: IdleDoctorOptions) {
    this.#options = options;
  }

  start(): void {
    try {
      this.#clearCrash();
    } catch (err) {
      this.#warn(err);
    }
    if (!this.#options.enabled) return;
    this.#timer = setInterval(() => this.#look(), this.#options.check_ms ?? DOCTOR_CHECK_MS);
    this.#timer.unref();
  }

  report(): MachineDoctor {
    const report = this.#view();
    this.#reported = JSON.stringify(report);
    return report;
  }

  // Work arrived. It does not wait for the end of the check.
  interrupt(): void {
    this.#disturbed = true;
    this.#work?.abort.abort("a run needs the machine");
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    if (this.#work === null) return;
    // The runner may end before the folder of the check is gone.
    try {
      changeState(this.#options.doctor.state_dir, (state) => {
        if (state.current !== undefined) state.current.stopped = true;
      });
    } catch (err) {
      this.#warn(err);
    }
    this.#work.abort.abort("the runner stops");
    await this.#work.done;
  }

  #hashes(): [string, string][] {
    return [...doctorHashes(this.#options.doctor)];
  }

  // A result of an older entry is left out: the repo then reads as not checked yet.
  #view(): MachineDoctor {
    if (!this.#options.enabled) return { enabled: false, repos: [] };
    const known = new Map(Object.entries(readState(this.#options.doctor.state_dir).repos));
    const repos = this.#hashes().flatMap(([repo, hash]): RepoDoctor[] => {
      const found = known.get(repo);
      if (found === undefined || found.hash !== hash) return [];
      const result: RepoDoctor & { hash?: string } = { repo, ...found };
      delete result.hash;
      return [result];
    });
    return { enabled: true, repos: repos.slice(0, MAX_DOCTOR_REPOS) };
  }

  #look(): void {
    try {
      if (JSON.stringify(this.#view()) !== this.#reported) this.#options.changed();
      const byHand = commandAtWork(readState(this.#options.doctor.state_dir));
      if (byHand !== null && this.#work?.repo === byHand) this.#work.abort.abort("a person runs the doctor for it");
      if (this.#work !== null || this.#stopped || byHand !== null) return;
      const quiet = !this.#disturbed;
      this.#disturbed = false;
      if (!quiet || !this.#options.idle()) return;
      const next = this.#next();
      if (next === undefined) return;
      const abort = new AbortController();
      const done = this.#check(next[0], next[1], abort.signal)
        .catch((err: unknown) => this.#warn(err))
        .finally(() => {
          this.#work = null;
        });
      this.#work = { repo: next[0], abort, done };
    } catch (err) {
      this.#warn(err);
    }
  }

  #warn(err: unknown): void {
    this.#options.log("warn", `the doctor stopped: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Repos that were not cut first, then the one cut longest ago.
  #next(): [string, string] | undefined {
    const known = new Map(Object.entries(readState(this.#options.doctor.state_dir).repos));
    const open = this.#hashes().filter(([repo, hash]) => {
      const found = known.get(repo);
      return found === undefined || found.hash !== hash || (found.state === "could_not_run" && Date.now() - Date.parse(found.finished_at) > DOCTOR_RETRY_MS);
    });
    const cut = [...this.#interrupted];
    const waits = ([repo, hash]: [string, string]) => this.#interrupted.get(repo)?.hash === hash;
    return open.find((item) => !waits(item)) ?? cut.flatMap(([repo, { until }]) => (until <= Date.now() ? open.filter((item) => item[0] === repo) : []))[0];
  }

  #cut(repo: string, hash: string): void {
    const before = this.#interrupted.get(repo);
    const times = before?.hash === hash ? before.times + 1 : 1;
    const wait = (INTERRUPTED_WAITS[Math.min(times, INTERRUPTED_WAITS.length) - 1] as number) * (this.#options.check_ms ?? DOCTOR_CHECK_MS);
    this.#interrupted.delete(repo);
    this.#interrupted.set(repo, { hash, times, until: Date.now() + wait });
  }

  async #check(repo: string, hash: string, signal: AbortSignal): Promise<void> {
    const { log, changed, doctor } = this.#options;
    const { state_dir } = doctor;
    const run_id = doctorRunId();
    changeState(state_dir, (state) => {
      state.current = { repo, hash, run_id };
    });
    log("info", `doctor ${repo}: running its setup and gates once, because its gates entry, its sandbox or its checkout is new or changed`);
    let outcome: Outcome;
    let detail: string | undefined;
    try {
      const report = await runDoctor({ ...doctor, repo, run_id, signal });
      outcome = doctorOutcome(report);
      detail = report.error;
    } catch (err) {
      outcome = { state: "could_not_run", reason: "the check ended with an error" };
      detail = err instanceof Error ? err.message : String(err);
    }
    changeState(state_dir, (state) => {
      delete state.current;
      if (!signal.aborted) setResult(state, repo, hash, outcome);
    });
    if (signal.aborted) this.#cut(repo, hash);
    else this.#interrupted.delete(repo);
    if (signal.aborted) return log("info", `doctor ${repo}: stopped (${String(signal.reason)}); it is tried again later`);
    if (outcome.state === "passed") log("info", `doctor ${repo}: passed`);
    else {
      const why = [outcome.failing_gates?.join(", "), detail ?? outcome.reason].filter(Boolean).join("; ");
      const command = runnerCommand("doctor", repo);
      log("warn", `doctor ${repo}: ${outcome.state === "failed" ? "failed" : "could not run"} (${why}).${command === null ? "" : ` Run "${command}" on this machine to see the output`}`);
    }
    changed();
  }

  #clearCrash(): void {
    const { log } = this.#options;
    const { state_dir } = this.#options.doctor;
    const left = existsSync(statePath(state_dir)) ? readState(state_dir).current : undefined;
    if (left === undefined) return;
    if (!left.stopped) log("warn", `doctor ${left.repo}: the runner ended in the middle of it`);
    changeState(state_dir, (state) => {
      delete state.current;
      if (left.stopped) return;
      const before = state.crashes?.repo === left.repo && state.crashes.hash === left.hash ? state.crashes.count : 0;
      if (before + 1 < MAX_CRASHES) state.crashes = { repo: left.repo, hash: left.hash, count: before + 1 };
      else setResult(state, left.repo, left.hash, { state: "could_not_run", reason: "the runner ended in the middle of the check, twice" });
    });
    removeDoctorRun(state_dir, left.run_id, "left by a doctor the runner did not end");
  }
}
