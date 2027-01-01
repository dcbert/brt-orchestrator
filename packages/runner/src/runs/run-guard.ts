import { DEFAULT_AGENT } from "@brt/protocol";
import type { BashCall } from "@brt/testkit";
import { closeRound, roundGuard, type RoundGuard } from "../gates/gates.ts";
import { GIT_GUARDED, SETTINGS_GUARDED, gitLinks, changedPaths, claudeState, collectLimits, isHashLimit, isMarker, limitNote, isUnreadable, nestedClaude, removeInside, snapshot, topClaudeHash } from "../workspace/guard.ts";
import type { RepoRecord } from "./run-record.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import type { Log } from "../workspace/workspace.ts";
import { agentTitle } from "../agents/profiles.ts";
import { rootState } from "./workspace-run.ts";
import { type EmitFor, type LiveSession, type TicketRun, errorText, nestedNow } from "./run-state.ts";

export interface RunGuardPorts {
  sandbox: ResolvedSandbox | null;
  quarantine: string;
  emitFor: EmitFor;
  persist: (run: TicketRun) => boolean;
  stopSession: (live: LiveSession, reason?: string) => Promise<void>;
  log: Log;
}

export type RunGuards = ReturnType<typeof runGuards>;

export function runGuards(ports: RunGuardPorts) {
  const { sandbox, quarantine, emitFor, persist, stopSession, log } = ports;

  function beforeRound(run: TicketRun): RoundGuard {
    const clone = run.record.path;
    const guard = roundGuard(clone, sandbox);
    if (guard.error !== undefined) log("warn", `run ${run.record.run_id}: could not make ${clone}/.claude: ${guard.error}`, run.record.run_id);
    if (guard.incomplete) {
      emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `the clone has too many files to look for every .claude folder in it; some are not checked` });
    }
    return guard;
  }

  // false when the round changed what makes git or Claude Code run commands in the clone. What it created
  // (.mcp.json, a .claude folder at any depth) is removed.
  function afterRound(run: TicketRun, guard: RoundGuard, what: string): boolean {
    const clone = run.record.path;
    const { result: { removed, changed }, limits } = collectLimits(() => closeRound(clone, guard, { run_dir: run.record.run_dir, quarantine }));
    for (const rel of removed) emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `${what} created ${rel} in the clone; the runner removed it` });
    if (changed.length > 0) markTampered(run, `${what} changed ${changed.join(", ")} in the clone${limitNote(limits)}`);
    else {
      run.record.claude_nested = nestedClaude(claudeState(clone));
      run.record.claude_top = topClaudeHash(clone);
    }
    persist(run);
    return tamperedNow(run) === null;
  }

  // The second line of defence behind the sandbox: checked before every git command of the runner in the clone
  // and before every session. The reason when the clone is not to be trusted any more, else null.
  function tamperedNow(run: TicketRun): string | null {
    const { record } = run;
    if (record.tampered) return record.tampered;
    const { result: changed, limits } = collectLimits(() => changedNow(run));
    if (changed.length > 0) markTampered(run, `${changed.join(", ")} changed in the ${record.repos ? "run workspace" : "clone"}${limitNote(limits)}`);
    return record.tampered ?? null;
  }

  // What changed of the guarded paths since the known state; a new nested .claude is removed instead.
  function changedNow(run: TicketRun): string[] {
    const { record } = run;
    record.git_guard ??= snapshot(record.path, GIT_GUARDED);
    record.settings_guard ??= snapshot(record.path, SETTINGS_GUARDED);
    record.claude_nested ??= nestedNow(record);
    // Without the session sandbox nothing keeps a Bash command of a session out of the top-level .claude. In a
    // workspace run the top-level .claude of each clone is in claude_nested already.
    const top = !record.repos && !sandbox?.sessions ? topClaudeHash(record.path) : undefined;
    if (top !== undefined) record.claude_top ??= top;
    // Before the removal below: at the root of ws/ nothing is removed, every change stops the run.
    const inWorkspace = record.repos
      ? [
          ...changedPaths(record.root_guard ?? {}, rootState(record.path, record.repos.map((repo) => repo.rel))),
          ...record.repos.flatMap((repo) =>
            [
              ...changedPaths(repo.git_guard, snapshot(repo.path, GIT_GUARDED)),
              ...changedPaths(repo.settings_guard, snapshot(repo.path, SETTINGS_GUARDED)),
              ...(repo.instructions_guard === undefined ? [] : changedPaths(repo.instructions_guard, snapshot(repo.path, Object.keys(repo.instructions_guard)))),
            ].map(
              (rel) => `${repo.rel}/${rel}`,
            ),
          ),
        ]
      : [];
    // A new nested .claude is removed, not treated as tampering: packages ship such folders (an install made by
    // a session or by a running round creates them), and nothing has loaded it yet.
    // Once the workspace changed, nothing is removed: what a command created stays for the human to see.
    const known = record.claude_nested;
    const now = nestedNow(record);
    const unreadable = Object.keys(now).filter((rel) => isUnreadable(rel) && rel in known);
    const nested = [...changedPaths(known, now), ...unreadable].filter((rel) => {
      if (rel in known || isMarker(rel) || inWorkspace.length > 0 || !removeInside(record.path, rel, { run_dir: record.run_dir, quarantine })) return true;
      emitFor(record.run_id, null, null, { type: "log", level: "warn", message: `a command created ${rel} in the clone; the runner removed it` });
      return false;
    });
    const settingsChanged = changedPaths(record.settings_guard, snapshot(record.path, SETTINGS_GUARDED));
    const changed = [
      ...inWorkspace,
      ...changedPaths(record.git_guard, snapshot(record.path, GIT_GUARDED)),
      ...settingsChanged,
      // A settings file in it is named already.
      ...(top !== undefined && top !== record.claude_top && !settingsChanged.some((rel) => rel.startsWith(".claude/")) ? [".claude"] : []),
      ...(record.repos || record.instructions_guard === undefined ? [] : changedPaths(record.instructions_guard, snapshot(record.path, Object.keys(record.instructions_guard)))),
      ...nested,
      ...gitLinks(record.path),
      ...(record.repos ?? []).flatMap((repo) => gitLinks(repo.path).map((rel) => `${repo.rel}/${rel}`)),
    ];
    return [...new Set(changed)];
  }

  // After a Bash call of a ticket session, before the session goes on. The runner stops the sessions itself: Claude
  // Code ignores a stop answer from a failed call and, from a subagent, ends only that subagent.
  function afterBash(run: TicketRun, live: LiveSession | null, call: BashCall): string | null {
    let checked: { result: string | null; limits: string[] };
    try {
      checked = collectLimits(() => tamperedNow(run));
    } catch (err) {
      markTampered(run, `the check after a Bash call of a session failed (${errorText(err)})`);
      return run.record.tampered ?? "the check after a Bash call failed";
    }
    for (const limit of checked.limits) {
      const key = `${run.record.run_id}\n${limit}`;
      if (limitWarned.has(key)) continue;
      limitWarned.add(key);
      emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `the check after a Bash call is incomplete: ${limit}${isHashLimit(limit) ? "" : "; changes beyond it are not found"}` });
    }
    if (checked.result !== null) return checked.result;
    if (!call.backgrounded) return null;
    const reason = "a Bash command of the session went on in the background after its timeout, where the runner cannot check what it changes";
    if (live) void stopSession(live, reason);
    return reason;
  }
  const limitWarned = new Set<string>();

  function markTampered(run: TicketRun, what: string): void {
    const { record } = run;
    if (record.tampered) return;
    record.tampered =
      `${what}. That could make git or ${agentTitle(record.agent ?? DEFAULT_AGENT)} run a command outside the sandbox, so the runner runs no more git ` +
      `commands and starts no session in the workspace of run ${record.run_id}`;
    persist(run);
    emitFor(record.run_id, null, null, { type: "log", level: "error", message: `brt runner: ${record.tampered}` });
    // A live session could load changed settings; it ends, and the run waits for the human.
    for (const live of [...run.sessions]) void stopSession(live, `the workspace was changed by a command: ${what}`);
  }

  function guardIn(run: TicketRun, path: string, label: string): RoundGuard {
    const guard = roundGuard(path, sandbox);
    if (guard.error !== undefined) log("warn", `run ${run.record.run_id}: could not make ${path}/.claude: ${guard.error}`, run.record.run_id);
    if (guard.incomplete) {
      emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `${label} has too many files to look for every .claude folder in it; some are not checked` });
    }
    return guard;
  }

  // As afterRound, for every clone of a workspace run: what the round created (.mcp.json, a .claude folder) is removed,
  // a change of what existed stops the run, and so does any change at the root of ws/.
  function afterWorkspaceRound(run: TicketRun, repos: RepoRecord[], guards: RoundGuard[], what: string): boolean {
    const changed: string[] = [];
    const limits = new Set<string>();
    for (const [index, repo] of repos.entries()) {
      const { result: closed, limits: hit } = collectLimits(() => closeRound(repo.path, guards[index] as RoundGuard, { run_dir: run.record.run_dir, quarantine }));
      for (const limit of hit) limits.add(limit);
      for (const rel of closed.removed) emitFor(run.record.run_id, null, null, { type: "log", level: "warn", message: `${what} created ${repo.rel}/${rel} in the run workspace; the runner removed it` });
      changed.push(...closed.changed.map((rel) => `${repo.rel}/${rel}`));
    }
    if (changed.length > 0) markTampered(run, `${what} changed ${changed.join(", ")} in the run workspace${limitNote([...limits])}`);
    else run.record.claude_nested = nestedNow(run.record);
    persist(run);
    return tamperedNow(run) === null;
  }

  return { beforeRound, afterRound, tamperedNow, afterBash, markTampered, guardIn, afterWorkspaceRound };
}
