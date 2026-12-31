import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { COMMAND_SEEN, type Event, type RepoGates, type RoundRepo } from "@brt/protocol";
import { CaptureRefusedError, captureDiff, changedSince } from "../workspace/diff.ts";
import { cacheStates, foldersIn, gateCaches, gateEnvironments, withoutGateCaches } from "../workspace/gate-caches.ts";
import { compareEnvironments, environmentStates, notesAfterGates, readEnvironmentStates, writeEnvironmentStates } from "../workspace/gate-environments.ts";
import { installedChanges, installedFolders, installedStates, removeInstalled, workInInstalled } from "../workspace/installed.ts";
import { reasonText } from "../hub/event-guard.ts";
import { gateContext, gatesHash, runGate, type GateContext, type RoundGuard, type StepPlace } from "../gates/gates.ts";
import type { RepoRecord, TicketRecord } from "./run-record.ts";
import { gateSandboxMode, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import { hintKeys, withoutUnbackedSettings } from "../sandbox/sandbox-hints.ts";
import type { Spool } from "../hub/spool.ts";
import { git } from "../workspace/workspace.ts";
import { BASE_DIR, makeBaseCopy, removeBaseCopy, removeLeftBaseCopies } from "./workspace-run.ts";
import { type EmitFor, type TicketRun, errorText, type CommandResult, RESTORED, kitFilesIn, nestedNow, atWork } from "./run-state.ts";
import type { RunGuards } from "./run-guard.ts";
import type { runSetups } from "./run-setup.ts";

type DiffCaptured = Extract<Event, { type: "diff.captured" }>;
type UnchangedIgnored = NonNullable<Extract<Event, { type: "gates.finished" }>["unchanged_ignored"]>[number];

export interface RunRoundPorts
  extends Pick<RunGuards, "tamperedNow" | "beforeRound" | "afterRound" | "guardIn" | "afterWorkspaceRound">,
    Pick<ReturnType<typeof runSetups>, "warnNotOpened" | "setupSteps" | "stepPlace" | "repoPlace"> {
  sandbox: ResolvedSandbox | null;
  spool: Pick<Spool, "pending">;
  quarantine: string;
  emitFor: EmitFor;
  persist: (run: TicketRun) => boolean;
  enqueue: (run: TicketRun, op: () => Promise<void>) => Promise<void>;
  // Read at each use: stop() sets it while a round is at work.
  shuttingDown: () => boolean;
}

export function runRounds(ports: RunRoundPorts) {
  const { sandbox, spool, quarantine, emitFor, persist, enqueue, shuttingDown, tamperedNow, beforeRound, afterRound, guardIn, afterWorkspaceRound, warnNotOpened, setupSteps, stepPlace, repoPlace } = ports;

  // A clean copy of the new base commit, for the baseline after a base merge: the clone holds the merged change, and what
  // its commands left. The reason when it could not be made.
  async function newBasePlace(run: TicketRun): Promise<StepPlace | string> {
    const { record } = run;
    const rel = basename(record.path);
    try {
      for (const name of removeLeftBaseCopies(record.run_dir)) {
        emitFor(record.run_id, null, null, { type: "log", level: "warn", message: `an old base copy ${join(record.run_dir, name)} could not be removed` });
      }
      const base = await makeBaseCopy(record.run_dir, [{ rel, path: record.path, base_sha: record.base_sha }]);
      const clone = join(base, rel);
      return { ...stepPlace(run, guardIn(run, clone, "the base copy").protect), clone };
    } catch (err) {
      return `the copy of the new base could not be made: ${errorText(err)}`;
    }
  }

  const statesFile = (run: TicketRun, owner: TicketRecord | RepoRecord): string => join(run.record.run_dir, `gate-environments${"rel" in owner ? `-${owner.repo}` : ""}.json`);

  // The folders that a round compares, so that they need no place in the list of hidden files.
  const comparedIn = (owner: TicketRecord | RepoRecord): string[] => [...(owner.installed ?? []), ...(owner.gate_environments ?? [])].filter((folder) => owner.environment_notes?.find((note) => note.folder === folder)?.not_compared === undefined);

  // Before the first command of a round in the clone.
  async function compareAtStart(run: TicketRun, owner: TicketRecord | RepoRecord, round: number): Promise<void> {
    if ((owner.gate_environments ?? []).length === 0 || owner.environments_round === round) return;
    const states = owner.environments_round === undefined ? readEnvironmentStates(statesFile(run, owner)) : {};
    owner.environment_notes = await compareEnvironments(owner.path, owner.gate_environments ?? [], states, owner.environment_notes ?? [], { run_dir: run.record.run_dir, quarantine });
    // The gates make such a folder new: its files are not a change of the old ones.
    const gone = Object.keys(states).filter((folder) => !existsSync(join(owner.path, folder)));
    if (gone.length > 0) writeEnvironmentStates(statesFile(run, owner), Object.fromEntries(Object.entries(states).filter(([folder]) => !gone.includes(folder))));
    owner.environments_round = round;
    persist(run);
  }

  // After the gates of a round in the clone.
  async function saveStates(run: TicketRun, owner: TicketRecord | RepoRecord, round: number): Promise<void> {
    if ((owner.gate_environments ?? []).length === 0) return;
    const file = statesFile(run, owner);
    try {
      const earlier = readEnvironmentStates(file);
      const now = await environmentStates(owner.path, owner.gate_environments ?? [], earlier);
      if (round > 0) owner.environment_notes = await notesAfterGates(owner.path, earlier, now, owner.environment_notes ?? []);
      writeEnvironmentStates(file, now);
    } catch (err) {
      emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `the state of the Python environments of the gates could not be saved, so the next round cannot compare them: ${errorText(err)}` });
    }
    delete owner.environments_round;
    persist(run);
  }

  const foundEnvironments = (owner: TicketRecord | RepoRecord, clone: string, before: ReadonlySet<string> | null): string[] => [...new Set([...(owner.gate_environments ?? []), ...gateEnvironments(clone, before)])];

  const installedFile = (run: TicketRun, owner: TicketRecord | RepoRecord): string => join(run.record.run_dir, `installed${"rel" in owner ? `-${owner.repo}` : ""}.json`);
  const inRepo = (owner: TicketRecord | RepoRecord): string => ("rel" in owner ? ` of repo "${owner.repo}"` : "");

  // After the gates of the baseline and after each later setup, and not after other gates: they run the code of the
  // session, which can write there. Without the file the setup runs again before the next gates.
  async function saveInstalled(run: TicketRun, owner: TicketRecord | RepoRecord): Promise<void> {
    if ((owner.installed ?? []).length === 0) return;
    const file = installedFile(run, owner);
    try {
      rmSync(file, { force: true });
      writeEnvironmentStates(file, await installedStates(owner.path, owner.installed ?? []));
    } catch (err) {
      emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `the state of the installed packages${inRepo(owner)} could not be saved, so the setup runs again before the next gates: ${errorText(err)}` });
    }
  }

  // Right after the setup of the baseline, before any gate.
  async function foundInstalled(run: TicketRun, owner: TicketRecord | RepoRecord, clone: string): Promise<string[]> {
    try {
      return [...new Set([...(owner.installed ?? []), ...(await installedFolders(clone, owner.base_sha))])];
    } catch (err) {
      emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `the packages that the setup installed${inRepo(owner)} could not be listed, so a change of them is not seen in this run: ${errorText(err)}` });
      return owner.installed ?? [];
    }
  }

  // Whether a session changed what the setup installed. The gates must not use that: the setup installs it again.
  async function installedAgain(run: TicketRun, owner: TicketRecord | RepoRecord, tree: string, round: number): Promise<boolean> {
    if ((owner.installed ?? []).length === 0) return false;
    const changes = await installedChanges(owner.path, owner.installed ?? [], tree, readEnvironmentStates(installedFile(run, owner)), { run_dir: run.record.run_dir, quarantine }).catch((err: unknown) => [`they could not be compared: ${errorText(err)}`]);
    if (changes.length === 0) return false;
    emitFor(run.record.run_id, null, null, { type: "log", level: "info", message: reasonText(`the installed packages${inRepo(owner)} changed after the last gates, by the session or by a gate, so the setup installs them again before the gates of round ${round}: ${changes.slice(0, 10).join(", ")}`) });
    return true;
  }

  // null, or why the setup cannot install again.
  async function clearInstalled(run: TicketRun, owner: TicketRecord | RepoRecord, tree: string): Promise<string | null> {
    if ((owner.installed ?? []).length === 0) return null;
    try {
      const work = await workInInstalled(owner.path, owner.installed ?? [], tree);
      if (work.length > 0) return `the setup must install the packages again, and that would delete files of the change: ${work.slice(0, 5).join(", ")}${work.length > 5 ? ` and ${work.length - 5} more` : ""}. Keep them in another folder and not where the setup installs`;
      const left = await removeInstalled(owner.path, owner.installed ?? [], tree, { run_dir: run.record.run_dir, quarantine });
      return left.length === 0 ? null : `the changed packages in ${left.join(", ")} could not be removed, so the setup did not run again`;
    } catch (err) {
      return `the changed packages could not be removed, so the setup did not run again: ${errorText(err)}`;
    }
  }

  // What new ignore rules still hide after the caches of the gates were removed. undefined: nothing was removed.
  async function cleaned(run: TicketRun, owner: TicketRecord | RepoRecord, captured: DiffCaptured, round: number): Promise<Pick<DiffCaptured, "ignored" | "ignored_incomplete"> | undefined> {
    const done = await withoutGateCaches(owner.path, captured, owner.gate_caches, owner.gate_cache_states, { run_dir: run.record.run_dir, quarantine }, comparedIn(owner));
    if (done === undefined) return undefined;
    const { removed, changed } = done;
    const where = "rel" in owner ? ` in repo "${owner.repo}"` : "";
    const since = changed.length === 0 ? "" : `. Files changed after the last gates in ${changed.join(", ")}, for example by the session; they are gone too`;
    emitFor(run.record.run_id, null, null, { type: "log", level: changed.length === 0 ? "info" : "warn", message: `removed caches of the gates${where} before the gates of round ${round}: ${removed.join(", ")}${since}` });
    return done.hidden;
  }

  async function captureClean(run: TicketRun, owner: TicketRecord | RepoRecord, round: number): Promise<DiffCaptured> {
    await compareAtStart(run, owner, round);
    const captured = await captureDiff(owner.path, owner.base_sha, round, kitFilesIn(run.record, owner.path), comparedIn(owner));
    const hidden = await cleaned(run, owner, captured, round);
    if (hidden === undefined) return captured;
    delete captured.ignored;
    delete captured.ignored_incomplete;
    return Object.assign(captured, hidden);
  }

  // What the gates of a round (in a workspace run: those of one repo) saw of the gate sandbox.
  type SandboxSeen = { home_ro: Set<string>; home_rw: Set<string>; gates: number; network_off: boolean };
  const newSandboxSeen = (): SandboxSeen => ({ home_ro: new Set(), home_rw: new Set(), gates: 0, network_off: false });

  // Called right before the gate of `context` runs.
  function watchSandbox(context: GateContext, seen: SandboxSeen): void {
    context.bound = (opened) => {
      for (const rel of opened.home_ro) seen.home_ro.add(rel);
      for (const rel of opened.home_rw) seen.home_rw.add(rel);
    };
    seen.gates += 1;
    if (context.sandbox && context.network === false && context.worker_network === true) seen.network_off = true;
  }

  function sandboxSeen(seen: SandboxSeen): Pick<RoundRepo, "sandbox_opened" | "gate_sandbox" | "gate_net" | "gate_net_fallback" | "gate_cache" | "gate_allow"> {
    if (seen.gates === 0) return {};
    const mode = gateSandboxMode(sandbox);
    // Gates without the network reached no service, whatever the network of the sandbox would have been.
    if (seen.network_off || sandbox?.gate_network === false) {
      delete mode.gate_net;
      delete mode.gate_net_fallback;
      delete mode.gate_allow;
    }
    return { sandbox_opened: { home_ro: [...seen.home_ro], home_rw: [...seen.home_rw], network_off: seen.network_off }, gate_sandbox: sandbox?.gates != null, ...mode };
  }

  async function runRound(run: TicketRun, round: number): Promise<void> {
    const { record } = run;
    const runId = record.run_id;
    const cutShort = () => {
      run.rounds.delete(round);
    };
    let tree: string | null = null;
    let captureError: string | null = null;
    // Why no gate can run although the change was captured.
    let notReady: string | null = null;
    // The last lines of the setup that failed, for the first gate that did not run.
    let setupOutput = "";
    const refused = tamperedNow(run);
    if (refused !== null) {
      emitFor(runId, null, null, { type: "log", level: "error", message: `gate round ${round} not run: ${refused}` });
      // Each gate gets the reason as its error, so no row of the round reads as missing.
      for (const gate of record.gates?.gates ?? []) {
        emitFor(runId, null, null, { type: "gate.finished", gate_id: gate.id, round, required: gate.required, status: "error", exit_code: null, duration_ms: 0, output_tail: "", error: `not run: ${refused}` });
      }
      const closed: Extract<Event, { type: "gates.finished" }> = { type: "gates.finished", round, configured: record.gates !== null };
      if (round > 0) closed.capture_error = reasonText(refused);
      emitFor(runId, null, null, closed);
      run.rounds.set(round, "done");
      return;
    }
    const guard = beforeRound(run);
    if (round > 0 && !run.abort.signal.aborted) {
      try {
        const captured = await captureClean(run, record, round);
        tree = captured.tree ?? null;
        if (tree !== null && !record.captures?.some((c) => c.tree === tree && c.base_sha === captured.base_sha)) {
          record.captures = [...(record.captures ?? []), { tree, base_sha: captured.base_sha }];
          persist(run);
        }
        emitFor(runId, null, null, captured);
      } catch (err) {
        const message = err instanceof CaptureRefusedError ? err.message : `the diff of round ${round} could not be captured: ${errorText(err)}`;
        emitFor(runId, null, null, { type: "log", level: "error", message });
        captureError = message;
      }
    }
    warnNotOpened(run, `the gates of round ${round}`);
    const onNewBase = round === 0 && record.base_merges?.some(({ event }) => event.ok) === true;
    let place = stepPlace(run, guard.protect);
    if (onNewBase && record.gates !== null) {
      const copy = await newBasePlace(run);
      if (typeof copy === "string") notReady = copy;
      else {
        place = copy;
        notReady = await setupSteps(run, record.gates.setup, place, { baseline: true });
      }
    }
    // A server that lost the baseline asks for it again, when sessions have worked in the clone already.
    if (round === 0 && record.gates !== null && record.gates.setup.length > 0 && notReady === null && (onNewBase || record.installed === undefined)) {
      record.installed = await foundInstalled(run, record, place.clone);
    }
    if (tree !== null && record.gates !== null && !run.abort.signal.aborted && (await installedAgain(run, record, tree, round))) {
      record.setup_again = true;
      persist(run);
    }
    if (tree !== null && !onNewBase && record.setup_again && record.gates !== null && !run.abort.signal.aborted) notReady = await clearInstalled(run, record, tree);
    if (!onNewBase && record.setup_again && record.gates !== null && captureError === null && notReady === null && !run.abort.signal.aborted) {
      notReady = await setupSteps(run, record.gates.setup, place, { round }, (output) => (setupOutput = output));
      if (notReady === null) {
        await saveInstalled(run, record);
        delete record.setup_again;
        persist(run);
      }
    }
    const seen = newSandboxSeen();
    const before = round === 0 && record.gates !== null ? foldersIn(place.clone) : null;
    for (const gate of record.gates?.gates ?? []) {
      if (shuttingDown()) return cutShort();
      // A round whose change was not captured is not judged: its gates would check files that no tree holds.
      if (run.abort.signal.aborted || captureError !== null || notReady !== null) {
        const why = captureError ?? notReady;
        const reason = why !== null ? reasonText(why) : String(run.abort.signal.reason ?? "the run was stopped");
        emitFor(runId, null, null, {
          type: "gate.finished",
          gate_id: gate.id,
          round,
          required: gate.required,
          status: "error",
          exit_code: null,
          duration_ms: 0,
          output_tail: setupOutput,
          error: `not run: ${reason}`,
        });
        setupOutput = "";
        continue;
      }
      emitFor(runId, null, null, { type: "gate.started", gate_id: gate.id, round });
      const context = gateContext(place, round);
      watchSandbox(context, seen);
      const result = await runGate(gate, context);
      if (shuttingDown()) return cutShort();
      if (round === 0) {
        record.baseline_hints = { ...record.baseline_hints, [gate.id]: hintKeys(result.sandbox_hints ?? []) };
        persist(run);
      } else if (result.sandbox_hints) {
        result.sandbox_hints = withoutUnbackedSettings(result.sandbox_hints, record.baseline_hints?.[gate.id] ?? []);
      }
      emitFor(runId, null, null, { type: "gate.finished", ...result });
    }
    if (round === 0) {
      record.gate_caches = gateCaches(place.clone, before);
      record.gate_environments = foundEnvironments(record, place.clone, before);
    }
    if (!onNewBase && (record.gate_caches ?? []).length > 0) record.gate_cache_states = cacheStates(record.path, record.gate_caches);
    persist(run);
    if (onNewBase && !removeBaseCopy(record.run_dir)) {
      emitFor(runId, null, null, { type: "log", level: "warn", message: `the base copy ${join(record.run_dir, BASE_DIR)} could not be removed completely; it was moved aside` });
    }
    if (shuttingDown()) return cutShort();
    const intact = afterRound(run, guard, `the gates of round ${round}`);
    // After the check above, which removes files that the gates may not make.
    if (record.environments_round === round || (round === 0 && !onNewBase && !existsSync(statesFile(run, record)))) await saveStates(run, record, round);
    if (round === 0 && !onNewBase && notReady === null && !existsSync(installedFile(run, record))) await saveInstalled(run, record);
    const finished: Extract<Event, { type: "gates.finished" }> = { type: "gates.finished", round, configured: record.gates !== null };
    if (record.gates !== null) finished.gates_hash = gatesHash(record.gates);
    if (captureError !== null) finished.capture_error = reasonText(captureError);
    if (round > 0 && (record.environment_notes ?? []).length > 0) finished.environments = record.environment_notes;
    Object.assign(finished, sandboxSeen(seen));
    if (tree !== null && intact && !run.abort.signal.aborted) {
      try {
        finished.changed_during = await changedSince(record.path, tree, record.run_dir, kitFilesIn(record, record.path));
      } catch (err) {
        emitFor(runId, null, null, { type: "log", level: "warn", message: `the files changed by the gates of round ${round} could not be listed: ${errorText(err)}` });
      }
    }
    emitFor(runId, null, null, finished);
    run.rounds.set(round, "done");
    if (!record.rounds_done.includes(round)) record.rounds_done.push(round);
    persist(run);
  }

  // The gates of one repo in `place`. false: the round was cut short by the shutdown.
  async function repoGates(run: TicketRun, repo: RepoRecord, place: StepPlace, round: number, seen: SandboxSeen): Promise<boolean> {
    const runId = run.record.run_id;
    const context = { ...gateContext(place, round), out_root: join(run.record.run_dir, "out", "repos", repo.repo) };
    for (const gate of repo.gates?.gates ?? []) {
      if (shuttingDown()) return false;
      if (run.abort.signal.aborted) {
        const reason = String(run.abort.signal.reason ?? "the run was stopped");
        emitFor(runId, null, null, { type: "gate.finished", repo: repo.repo, gate_id: gate.id, round, required: gate.required, status: "error", exit_code: null, duration_ms: 0, output_tail: "", error: `not run: ${reason}` });
        continue;
      }
      emitFor(runId, null, null, { type: "gate.started", repo: repo.repo, gate_id: gate.id, round });
      watchSandbox(context, seen);
      const result = await runGate(gate, context);
      if (shuttingDown()) return false;
      if (round === 0) {
        repo.baseline_hints = { ...repo.baseline_hints, [gate.id]: hintKeys(result.sandbox_hints ?? []) };
        persist(run);
      } else if (result.sandbox_hints) {
        result.sandbox_hints = withoutUnbackedSettings(result.sandbox_hints, repo.baseline_hints?.[gate.id] ?? []);
      }
      emitFor(runId, null, null, { type: "gate.finished", repo: repo.repo, ...result });
    }
    return !shuttingDown();
  }

  /**
   * A gate round of a workspace run. Captures every clone first; then, for each changed repo with gates, its setup and
   * gates in the base copy when it has no baseline yet, its setup in the clone when that never passed, and its gates
   * in the clone. The guards of every clone and of the root of ws/ are checked after the round. One gates.finished
   * closes the round for all repos.
   */
  async function runWorkspaceRound(run: TicketRun, repos: RepoRecord[], round: number): Promise<void> {
    const { record } = run;
    const runId = record.run_id;
    const cutShort = () => {
      run.rounds.delete(round);
    };
    const refused = tamperedNow(run);
    if (refused !== null) {
      emitFor(runId, null, null, { type: "log", level: "error", message: `gate round ${round} not run: ${refused}` });
      // Nothing was captured, so the round has no repos; the reason is the one capture_error of the round.
      emitFor(runId, null, null, { type: "gates.finished", round, configured: repos.some((repo) => repo.gates !== null), capture_error: reasonText(refused) });
      run.rounds.set(round, "done");
      return;
    }
    for (const name of removeLeftBaseCopies(record.run_dir)) {
      emitFor(runId, null, null, { type: "log", level: "warn", message: `an old base copy ${join(record.run_dir, name)} could not be removed` });
    }
    const guards = repos.map((repo) => guardIn(run, repo.path, `the clone ${repo.rel}`));
    // The .claude folders just made are the runner's own: a check during the round must keep them.
    record.claude_nested = nestedNow(record);
    persist(run);
    // The repos of the round, each with its record.
    const listed: { entry: RoundRepo; record: RepoRecord; captured?: DiffCaptured }[] = [];
    const unchanged: { repo: RepoRecord; tree: string }[] = [];
    const unchangedIgnored: UnchangedIgnored[] = [];
    // A repo whose entry in gates.json has no gate is not checked by anything, so the round says configured: false.
    const checked = (repo: RepoRecord): boolean => (repo.gates?.gates.length ?? 0) > 0;
    for (const repo of repos) {
      if (run.abort.signal.aborted) break;
      try {
        const captured = await captureClean(run, repo, round);
        const baseTree = (await git(["rev-parse", `${repo.base_sha}^{tree}`], { cwd: repo.path })).trim();
        if (captured.tree === undefined || captured.tree === baseTree) {
          unchanged.push({ repo, tree: baseTree });
          const changed = comparedIn(repo).filter((folder) => repo.environment_notes?.some((note) => note.folder === folder)).map((folder) => `${folder}/`);
          if (captured.ignored !== undefined || captured.ignored_incomplete !== undefined || changed.length > 0) {
            const hidden: UnchangedIgnored = { repo: repo.repo, ignored: [...changed, ...(captured.ignored ?? [])] };
            if (captured.ignored_incomplete !== undefined) hidden.ignored_incomplete = captured.ignored_incomplete;
            unchangedIgnored.push(hidden);
          }
          continue;
        }
        if (!(repo.captured ?? []).includes(captured.tree)) {
          repo.captured = [...(repo.captured ?? []), captured.tree];
          persist(run);
        }
        emitFor(runId, null, null, { ...captured, repo: repo.repo });
        listed.push({ entry: { repo: repo.repo, tree: captured.tree, configured: checked(repo), ...(repo.gates !== null ? { gates_hash: gatesHash(repo.gates) } : {}) }, record: repo, captured });
      } catch (err) {
        const message = err instanceof CaptureRefusedError ? err.message : `the diff of round ${round} could not be captured: ${errorText(err)}`;
        emitFor(runId, null, null, { type: "log", level: "error", message: `repo "${repo.repo}": ${message}` });
        listed.push({ entry: { repo: repo.repo, configured: checked(repo), capture_error: reasonText(message) }, record: repo });
      }
    }
    const seen = new Map(repos.map((repo) => [repo, newSandboxSeen()] as const));
    const seenOf = (repo: RepoRecord): SandboxSeen => seen.get(repo) as SandboxSeen;
    const toCheck = listed.filter(({ entry, record: repo }) => entry.tree !== undefined && repo.gates !== null).map(({ record: repo }) => repo);
    // A repo with setup commands and no gate has nothing to compare with a baseline.
    for (const repo of toCheck) if (!repo.baseline_done && repo.gates?.gates.length === 0) repo.baseline_done = true;
    // Every pending baseline runs before any command in a clone, each in a base copy made new for it, so no baseline
    // sees what a command of the run wrote.
    for (const repo of toCheck) {
      if (repo.baseline_done || run.abort.signal.aborted) continue;
      const gates = repo.gates as RepoGates;
      warnNotOpened(run, `the baseline of repo "${repo.repo}"`, gates.sandbox);
      try {
        let base: string;
        try {
          base = await makeBaseCopy(record.run_dir, repos);
        } catch (err) {
          emitFor(runId, null, null, { type: "log", level: "error", message: `the base copy could not be made, so no command of repo "${repo.repo}" ran in round ${round}: ${errorText(err)}` });
          const entry = listed.find((item) => item.record === repo)?.entry;
          if (entry !== undefined) entry.base_copy_error = reasonText(`the base copy could not be made: ${errorText(err)}`);
          continue;
        }
        const folder = join(base, ...repo.rel.split("/"));
        const baseGuard = guardIn(run, folder, `the base copy of ${repo.rel}`);
        const failed = await setupSteps(run, gates.setup, repoPlace(run, repo, folder, baseGuard.protect), { repo: repo.repo, round, baseline: true });
        if (shuttingDown()) return cutShort();
        if (failed !== null || run.abort.signal.aborted) continue;
        if (gates.setup.length > 0) repo.installed = await foundInstalled(run, repo, folder);
        const before = foldersIn(folder);
        if (!(await repoGates(run, repo, repoPlace(run, repo, folder, baseGuard.protect), 0, seenOf(repo)))) return cutShort();
        if (run.abort.signal.aborted) continue;
        repo.gate_caches = gateCaches(folder, before);
        repo.gate_environments = foundEnvironments(repo, folder, before);
        await compareAtStart(run, repo, round);
        // The capture of this round came before the baseline, so its event is out already.
        const item = listed.find(({ record: other }) => other === repo);
        try {
          const hidden = item?.captured === undefined ? undefined : await cleaned(run, repo, item.captured, round);
          if (item !== undefined && hidden !== undefined) item.entry.ignored_now = { ignored: hidden.ignored ?? [], ...(hidden.ignored_incomplete === undefined ? {} : { ignored_incomplete: true as const }) };
        } catch (err) {
          emitFor(runId, null, null, { type: "log", level: "warn", message: `the hidden files of repo "${repo.repo}" could not be listed again: ${errorText(err)}` });
        }
        repo.baseline_done = true;
        persist(run);
      } finally {
        if (!removeBaseCopy(record.run_dir)) {
          emitFor(runId, null, null, { type: "log", level: "warn", message: `the base copy ${join(record.run_dir, BASE_DIR)} could not be removed completely; it was moved aside` });
        }
      }
    }
    const ran: RepoRecord[] = [];
    for (const repo of toCheck) {
      if (!repo.baseline_done) continue;
      const gates = repo.gates as RepoGates;
      const guard = guards[repos.indexOf(repo)] as RoundGuard;
      warnNotOpened(run, `the commands of repo "${repo.repo}" in round ${round}`, gates.sandbox);
      const tree = listed.find((item) => item.record === repo)?.entry.tree ?? repo.base_sha;
      if (repo.setup_done && !run.abort.signal.aborted && (await installedAgain(run, repo, tree, round))) {
        delete repo.setup_done;
        persist(run);
      }
      if (!repo.setup_done) {
        const stuck = run.abort.signal.aborted ? null : await clearInstalled(run, repo, tree);
        if (stuck !== null) {
          emitFor(runId, null, null, { type: "setup.finished", repo: repo.repo, round, cmd: gates.setup[0]?.cmd ?? "", ok: false, exit_code: null, duration_ms: 0, output_tail: stuck });
          continue;
        }
        const failed = await setupSteps(run, gates.setup, repoPlace(run, repo, repo.path, guard.protect), { repo: repo.repo, round });
        if (shuttingDown()) return cutShort();
        if (failed !== null || run.abort.signal.aborted) continue;
        repo.setup_done = true;
        persist(run);
        await saveInstalled(run, repo);
      }
      if (!(await repoGates(run, repo, repoPlace(run, repo, repo.path, guard.protect), round, seenOf(repo)))) return cutShort();
      if ((repo.gate_caches ?? []).length > 0) repo.gate_cache_states = cacheStates(repo.path, repo.gate_caches);
      ran.push(repo);
      persist(run);
    }
    if (shuttingDown()) return cutShort();
    const intact = afterWorkspaceRound(run, repos, guards, `the gates of round ${round}`);
    for (const repo of ran) await saveStates(run, repo, round);
    for (const { entry, record: repo } of listed) {
      Object.assign(entry, sandboxSeen(seenOf(repo)));
      if ((repo.environment_notes ?? []).length > 0) entry.environments = repo.environment_notes;
    }
    const finished: Extract<Event, { type: "gates.finished" }> = {
      type: "gates.finished",
      round,
      configured: listed.some(({ entry }) => entry.configured),
      repos: listed.map(({ entry }) => entry),
    };
    if (unchangedIgnored.length > 0) finished.unchanged_ignored = unchangedIgnored;
    if (intact && !run.abort.signal.aborted) {
      for (const { entry, record: repo } of listed) {
        if (entry.tree === undefined) continue;
        try {
          const changed = await changedSince(repo.path, entry.tree, record.run_dir, kitFilesIn(record, repo.path));
          if (changed.length > 0) entry.changed_during = changed;
        } catch (err) {
          emitFor(runId, null, null, { type: "log", level: "warn", message: `the files of repo "${entry.repo}" changed by the gates of round ${round} could not be listed: ${errorText(err)}` });
        }
      }
      const touched: string[] = [];
      for (const { repo, tree } of unchanged) {
        try {
          if ((await changedSince(repo.path, tree, record.run_dir, kitFilesIn(record, repo.path))).length > 0) touched.push(repo.repo);
        } catch (err) {
          emitFor(runId, null, null, { type: "log", level: "warn", message: `repo "${repo.repo}" could not be compared with its base commit after the gates of round ${round}: ${errorText(err)}` });
        }
      }
      if (touched.length > 0) finished.touched = touched;
    }
    emitFor(runId, null, null, finished);
    run.rounds.set(round, "done");
    if (!record.rounds_done.includes(round)) record.rounds_done.push(round);
    persist(run);
  }

  function startRound(run: TicketRun, round: number): void {
    run.rounds.set(round, "running");
    void enqueue(run, () => (run.record.repos ? runWorkspaceRound(run, run.record.repos, round) : runRound(run, round)));
  }

  // A round that is done, with nothing of it left to send, is asked for again only by a server that lost its result.
  function repeatRound(run: TicketRun, round: number): CommandResult {
    const { record } = run;
    const state = run.rounds.get(round);
    if (state === "running" || (state === "done" && spool.pending().some(({ run_id, event }) => run_id === record.run_id && event.type === "gates.finished" && event.round === round))) return { ok: true };
    if (state === "done") {
      if (atWork(run)) return { ok: false, code: COMMAND_SEEN, error: `the runner has already run gate round ${round}, and a session of the run is at work in the clone now. ${RESTORED}` };
      // Such a server may not have the baselines either.
      for (const repo of record.repos ?? []) delete repo.baseline_done;
    }
    startRound(run, round);
    return { ok: true };
  }

  return { startRound, repeatRound };
}
