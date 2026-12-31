import { rmSync } from "node:fs";
import { join } from "node:path";
import { removeSessionHomes } from "../sandbox/session-home.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { runProcessesGone, type RunProcess } from "../session/run-processes.ts";
import { sandboxLeftovers } from "../workspace/guard.ts";
import { foldersBetween } from "../workspace/workspace-paths.ts";
import { type EmitFor, type TicketRun, errorText } from "./run-state.ts";

// A stopped session needs about 2 s to end, and one whose runner was killed 11 s (measured).
const COMMAND_WAIT_MS = 10_000;
const ENDED_WAIT_MS = 60_000;

const named = (left: readonly RunProcess[]): string => left.slice(0, 3).map(({ pid, name }) => `${name} ${pid}`).join(", ") + (left.length > 3 ? ` and ${left.length - 3} more` : "");

const listed = (files: readonly string[]): string => files.slice(0, 3).join(", ") + (files.length > 3 ? ` and ${files.length - 3} more` : "");

export interface SessionCleanupPorts {
  sandbox: ResolvedSandbox | null;
  emitFor: EmitFor;
  persist: (run: TicketRun) => boolean;
  command_wait_ms?: number;
}

/**
 * What a session leaves in the run folder: its home folder, and, when it was killed, the empty files of its sandbox.
 * Those files are mount points. Deleted from outside while a command still runs, the kernel takes the read-only mount
 * away from it, and it can write the very file that the mount protected. So nothing is removed before the processes of
 * the run are gone.
 */
export function sessionCleanup(ports: SessionCleanupPorts) {
  const { sandbox, emitFor, persist } = ports;
  const say = (run: TicketRun, level: "info" | "warn", message: string) => emitFor(run.record.run_id, null, null, { type: "log", level, message });

  const emptyFiles = ({ record }: TicketRun): string[] => {
    const rels = (record.repos ?? []).map((repo) => repo.rel);
    return sandboxLeftovers(record.path, ["", ...foldersBetween(rels), ...rels]);
  };

  function leftovers(run: TicketRun): string[] {
    const own = run.record.own_empty;
    if (own === undefined || run.sessions.size > 0 || run.record.tampered) return [];
    return emptyFiles(run).filter((rel) => !own.includes(rel));
  }

  // Called when no session is live: an empty read-only file that is there now is none of a sandbox.
  function beforeSession(run: TicketRun): void {
    if (!sandbox?.sessions || run.sessions.size > 0) return;
    run.record.own_empty = emptyFiles(run);
    persist(run);
  }

  function forgetOwn(run: TicketRun): void {
    if (run.record.own_empty === undefined || run.sessions.size > 0) return;
    delete run.record.own_empty;
    persist(run);
  }

  // Before a command uses the clone. The reason when it cannot, else null. It answers at once when there is nothing to
  // remove: a command that waits here for no reason could be overtaken by the next one.
  function settle(run: TicketRun, ms = ports.command_wait_ms ?? COMMAND_WAIT_MS): Promise<string | null> | null {
    if (leftovers(run).length > 0) return remove(run, ms);
    forgetOwn(run);
    return null;
  }

  async function remove(run: TicketRun, ms: number): Promise<string | null> {
    const { run_id, run_dir } = run.record;
    const left = await runProcessesGone(run_id, run_dir, ms, run.abort.signal);
    const files = leftovers(run);
    if (run.stopped || files.length === 0) return null;
    if (left === null || left.length > 0) {
      const why = left === null ? "the runner cannot see the processes of this machine" : `processes of an earlier session are still at work (${named(left)})`;
      return `${why}, so it did not remove the empty files that the sandbox of that session put in the run folder (${listed(files)}). ${left === null ? "Remove them when no process of the run is left" : "End these processes or wait"}, then try again`;
    }
    try {
      for (const rel of files) rmSync(join(run.record.path, rel), { force: true });
    } catch (err) {
      return `the empty files that the session sandbox left could not be removed: ${errorText(err)}`;
    }
    say(run, "info", `removed what the session sandbox put in place of protected files and did not take away when the session ended: ${listed(files)}`);
    forgetOwn(run);
    return null;
  }

  // After the end of a session, and at the start of the runner. Never throws.
  async function ended(run: TicketRun): Promise<void> {
    if (!sandbox?.sessions || run.stopped) return;
    const { run_id, run_dir } = run.record;
    try {
      const left = await runProcessesGone(run_id, run_dir, ENDED_WAIT_MS, run.abort.signal);
      if (run.stopped || run.abort.signal.aborted || run.sessions.size > 0 || run.starting) return;
      const problem = await settle(run, 0);
      if (problem !== null) say(run, "warn", problem);
      if (left?.length === 0 && !run.starting && run.sessions.size === 0) await removeSessionHomes(run_dir);
    } catch (err) {
      say(run, "warn", `what a session left in the run folder could not be removed: ${errorText(err)}`);
    }
  }

  return { beforeSession, settle, ended };
}
