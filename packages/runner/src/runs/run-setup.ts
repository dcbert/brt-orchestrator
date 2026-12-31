import { redactTokens, type RepoGates, type RepoSandbox } from "@brt/protocol";
import { resolveInside, runShell, setupShell, type StepPlace } from "../gates/gates.ts";
import type { RepoRecord } from "./run-record.ts";
import { gateSandboxMode, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import type { EmitFor, TicketRun } from "./run-state.ts";

export interface RunSetupPorts {
  sandbox: ResolvedSandbox | null;
  setup_env: readonly string[];
  emitFor: EmitFor;
  // Read at each use: stop() sets it while a step is at work.
  shuttingDown: () => boolean;
}

// What a session may read of a failed step. A value of BRT_SETUP_ENV can stand in the output in any form, so then nothing of it.
const outputForSession = (output: string, setup_env: readonly string[]): string =>
  setup_env.some((name) => process.env[name] !== undefined)
    ? "The output is not shown here, because the setup got variables of BRT_SETUP_ENV and could have printed their values. A person finds it in the transcript, at the setup step."
    : redactTokens(output);

export function runSetups(ports: RunSetupPorts) {
  const { sandbox, setup_env, emitFor, shuttingDown } = ports;

  // A folder that passed the check at the start can be refused later (it became a link, a checkout appeared).
  // The sandbox then does not bind it; the log says so, since the command only fails with "No such file".
  function warnNotOpened(run: TicketRun, what: string, settings: RepoSandbox | undefined = run.record.gates?.sandbox): void {
    if (!settings || !sandbox?.gates) return;
    for (const refused of sandbox.gates.check(settings)) {
      emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `the gate sandbox does not open a folder of gates.json for ${what}: ${refused}` });
    }
  }

  // null when every step worked, else which step failed.
  async function runSetup(run: TicketRun, protect: string[]): Promise<string | null> {
    const steps = run.record.gates?.setup ?? [];
    if (steps.length > 0) warnNotOpened(run, "the setup");
    return setupSteps(run, steps, stepPlace(run, protect), {});
  }

  // The setup steps in place.clone. `tag` names the repo, the round and the base copy in a workspace run.
  async function setupSteps(run: TicketRun, steps: RepoGates["setup"], place: StepPlace, tag: { repo?: string; round?: number; baseline?: true }, failed?: (output: string) => void): Promise<string | null> {
    for (const [index, step] of steps.entries()) {
      if (run.abort.signal.aborted) return "the run was stopped";
      const which = `setup step ${index + 1} of ${steps.length} (${step.cmd})`;
      const cwd = resolveInside(place.clone, step.cwd);
      if ("error" in cwd) {
        emitFor(run.record.run_id, null, null, { type: "setup.finished", ...tag, cmd: step.cmd, ok: false, exit_code: null, duration_ms: 0, output_tail: cwd.error });
        return `${which} failed: ${cwd.error}`;
      }
      const result = await runShell(setupShell(step, cwd.dir, place));
      const ok = result.error === undefined && result.exit_code === 0;
      // A step that the shutdown killed did not fail: the setup runs again after the restart.
      if (run.stopped || (shuttingDown() && run.abort.signal.aborted)) return "the run was stopped";
      emitFor(run.record.run_id, null, null, {
        type: "setup.finished",
        ...tag,
        cmd: step.cmd,
        ok,
        exit_code: result.exit_code,
        duration_ms: result.duration_ms,
        output_tail: result.error ? `${result.output_tail}\n[brt runner: ${result.error}]`.trimStart() : result.output_tail,
        ...gateSandboxMode(sandbox),
      });
      if (!ok) failed?.(outputForSession(result.output_tail, setup_env));
      if (!ok) return `${which} failed: ${result.error ?? `exit code ${result.exit_code}`}`;
    }
    return null;
  }

  function stepPlace(run: TicketRun, protect: string[]): StepPlace {
    return { clone: run.record.path, run_dir: run.record.run_dir, sandbox, protect, repo_sandbox: run.record.gates?.sandbox, signal: run.abort.signal, setup_env };
  }

  // A clone of a workspace run (or its folder in the base copy) as the place of its commands.
  function repoPlace(run: TicketRun, repo: RepoRecord, clone: string, protect: string[]): StepPlace {
    return { clone, run_dir: run.record.run_dir, sandbox, protect, repo_sandbox: repo.gates?.sandbox, signal: run.abort.signal, setup_env };
  }

  return { warnNotOpened, runSetup, setupSteps, stepPlace, repoPlace };
}
