import { join } from "node:path";
import { COMMAND_SEEN, BASE_MERGE_LIMITS, type BaseMergeTarget, type DeliveryStop, type Event } from "@brt/protocol";
import { deliveryNotOpen } from "../delivery/deliver.ts";
import { instructionPaths } from "../agents/profiles.ts";
import { SETTINGS_GUARDED, snapshot, topClaudeHash } from "../workspace/guard.ts";
import type { RepoMap } from "../workspace/repos.ts";
import { saveRecord, type TicketRecord } from "./run-record.ts";
import { CheckoutLost, mergeBase, putBack, type BaseMergeInput, type MergeBaseCommand, type MergedBase } from "../delivery/base-merge.ts";
import { forgeText } from "../forge/github-merge.ts";
import { mergeInputs, mergeKey, mergeRun, mergeSeen, sameProject, type MergeCommand } from "../delivery/merge.ts";
import { originLogin } from "../workspace/workspace.ts";
import { type EmitFor, type TicketRun, errorText, kitFilesIn, nestedNow, atWork, mayBeMerged } from "./run-state.ts";
import type { RunForges } from "./run-forge.ts";

const REPAIR = "repair";
type BaseMerged = Extract<Event, { type: "base.merged" }>;
const baseMergeKey = (target: Pick<BaseMerged, "commit_sha" | "from_base_sha" | "base_sha">): string => [target.commit_sha, target.from_base_sha, target.base_sha].join(" ");

export interface RunMergePorts extends Pick<RunForges, "runForge" | "repoForge"> {
  repos: RepoMap;
  workspaceRoot: string | null;
  emitFor: EmitFor;
  // false when the record is not on disk. Where the step must not go on then, it calls saveRecord, which throws.
  persist: (run: TicketRun) => boolean;
  enqueue: (run: TicketRun, op: () => Promise<void>) => Promise<void>;
  // The reason when the clone is not to be trusted any more, else null.
  tamperedNow: (run: TicketRun) => string | null;
  markTampered: (run: TicketRun, what: string) => void;
  quarantine: string;
  // Read at each use: stop() sets it while a step is at work.
  shuttingDown: () => boolean;
}

export function runMerge(ports: RunMergePorts) {
  const { repos, workspaceRoot, emitFor, persist, enqueue, tamperedNow, runForge, repoForge, markTampered, quarantine, shuttingDown } = ports;

  // Reads the forge and merges only through it; nothing in the clone is used. The result is one merge.finished, also
  // after run.stop: a merge call already sent cannot be recalled.
  function startMerge(run: TicketRun, command: MergeCommand, id: string): void {
    const { record } = run;
    const key = mergeKey(command);
    run.merging = true;
    record.merge_open = key;
    record.merge_last = { id, key };
    persist(run);
    void enqueue(run, async () => {
      try {
        const inputs = await mergeInputs(record, command, (repo) => (repo === null ? runForge(record) : repoForge(record, repo)));
        const event = await mergeRun(command.kind, inputs, { save: () => persist(run), signal: run.deliveryStop.signal, untrusted: () => tamperedNow(run) }, command.command_id);
        emitFor(record.run_id, null, null, event);
        delete record.merge_open;
        record.merge_last = { id, key, event };
        persist(run);
      } finally {
        run.merging = false;
      }
    });
  }

  // A merge command whose id the runner knows. Its stored result answers the same command only. After a restore the server
  // uses old numbers for other commits, or asks about a commit that is merged since: that is read, and nothing is merged.
  function repeatMerge(run: TicketRun, command: MergeCommand, id: string): void {
    const { record } = run;
    const key = mergeKey(command);
    const isLast = (): boolean => record.merge_last?.id === id && record.merge_last.key === key;
    if (run.merging && isLast()) return;
    if (command.result_only !== true && !run.merging && record.merge_open === key && (record.merge_last === undefined || isLast())) return startMerge(run, command, id);
    void enqueue(run, async () => {
      const last = record.merge_last;
      if (isLast() && last?.event !== undefined) return emitFor(record.run_id, null, null, last.event);
      const inputs = await mergeInputs({ ...record, merges: [...(record.merges ?? [])] }, command, (repo) => (repo === null ? runForge(record) : repoForge(record, repo)));
      emitFor(record.run_id, null, null, await mergeSeen(command, inputs, { save: () => persist(run), signal: run.deliveryStop.signal }, last));
    });
  }

  // What a person did to the change request the base merge is for. null: it is open, or nothing is known.
  async function endedOnForge({ record }: TicketRun, command: MergeBaseCommand): Promise<DeliveryStop | null> {
    const { finished } = record.delivery;
    if (finished?.ok !== true || finished.pr_url === undefined || finished.commit_sha !== command.commit_sha) return null;
    const forge = await runForge(record);
    if ("error" in forge) return null;
    return deliveryNotOpen(forge, record.project, record.branch, record.base_branch, { pr_url: finished.pr_url, commit_sha: command.commit_sha, may_be_merged: mayBeMerged(record, command.commit_sha) });
  }

  const lastDelivery = ({ delivery }: TicketRecord): { commit_sha: string; tree: string } | null =>
    delivery.finished?.ok === true && delivery.pushed === true && delivery.commit_sha !== undefined && delivery.finished.commit_sha === delivery.commit_sha && delivery.tree !== undefined
      ? { commit_sha: delivery.commit_sha, tree: delivery.tree }
      : null;

  const guardsNow = (record: TicketRecord): Pick<TicketRecord, "settings_guard" | "instructions_guard" | "claude_nested" | "claude_top"> => ({
    settings_guard: snapshot(record.path, SETTINGS_GUARDED),
    instructions_guard: snapshot(record.path, instructionPaths(record.agent)),
    claude_nested: nestedNow(record),
    claude_top: topClaudeHash(record.path),
  });

  // The record after a base merge. Written whole before it counts: with the old base, the next capture would show the
  // changes of the base as those of the run.
  function saveMergedBase(run: TicketRun, command: MergeBaseCommand, merged: MergedBase): void {
    const { record } = run;
    const { commits, opened_url } = record.delivery;
    const from = record.delivery.tree;
    const event = { type: "base.merged" as const, command_id: command.command_id, ok: true, commit_sha: command.commit_sha, from_base_sha: command.from_base_sha, base_sha: command.base_sha, merge_commit_sha: merged.commit_sha, tree: merged.tree, base_commits: merged.base_commits };
    const next: TicketRecord = {
      ...record,
      ...guardsNow(record),
      base_sha: command.base_sha,
      rounds_done: record.rounds_done.filter((round) => round !== 0),
      delivery: { tree: merged.tree, commit_sha: merged.commit_sha, commits: [...(commits ?? []), merged.commit_sha], base_merge_commit: merged.commit_sha, ...(opened_url === undefined ? {} : { opened_url }) },
      base_merges: [...(record.base_merges ?? []), { event, ...(from === undefined ? {} : { from_tree: from }) }],
      setup_again: true,
    };
    delete next.baseline_hints;
    delete next.base_checkout_open;
    saveRecord(next);
    delete record.baseline_hints;
    delete record.base_checkout_open;
    Object.assign(record, next);
    run.rounds.delete(0);
  }

  async function baseMergeInput(run: TicketRun, target: BaseMergeTarget): Promise<BaseMergeInput> {
    const { record } = run;
    const source = repos.get(record.repo);
    return {
      clone: record.path,
      run_dir: record.run_dir,
      run_id: record.run_id,
      target,
      base_branch: record.base_branch,
      base_sha: record.base_sha,
      delivered: lastDelivery(record),
      hook: workspaceRoot ? join(workspaceRoot, "agent-docs", "hooks", "commit-msg") : null,
      origin_login: source ? await originLogin(source) : null,
      reported_origin: record.origin,
      kit_files: kitFilesIn(record, record.path),
      removal: { run_dir: record.run_dir, quarantine },
      signal: run.abort.signal,
      untrusted: () => tamperedNow(run),
      checkout: {
        // Not persist(): without the mark on disk the checkout must not begin. The guards go, since the base may change
        // the files they watch.
        starts: () => {
          delete record.settings_guard;
          delete record.instructions_guard;
          delete record.claude_nested;
          delete record.claude_top;
          saveRecord(Object.assign(record, { base_checkout_open: true as const }));
        },
        ended: () => {
          delete record.base_checkout_open;
          Object.assign(record, guardsNow(record));
          persist(run);
        },
      },
    };
  }

  function repairBaseCheckout(run: TicketRun): void {
    run.merging_base.set(REPAIR, "");
    void enqueue(run, async () => {
      try {
        if (shuttingDown() || run.record.tampered !== undefined) return;
        const { record } = run;
        const input = await baseMergeInput(run, { repo: record.project, branch: record.branch, commit_sha: "", from_base_sha: record.base_sha, base_sha: record.base_sha });
        await putBack(input);
        input.checkout.ended();
      } catch (err) {
        markTampered(run, errorText(err));
      } finally {
        run.merging_base.delete(REPAIR);
      }
    });
  }

  const refusedBaseMerge = (command: MergeBaseCommand, code: string, error: string): BaseMerged => ({ type: "base.merged", command_id: command.command_id, ok: false, commit_sha: command.commit_sha, from_base_sha: command.from_base_sha, base_sha: command.base_sha, code, error });

  function startBaseMerge(run: TicketRun, command: MergeBaseCommand): void {
    const { record } = run;
    run.merging_base.set(command.command_id, baseMergeKey(command));
    void enqueue(run, async () => {
      try {
        if (shuttingDown()) return;
        const refused = (code: string, error: string): BaseMerged => refusedBaseMerge(command, code, error);
        const stoppedBy = (stopped: DeliveryStop): BaseMerged => ({ ...refused("not_open", "the change request of the delivered commit is not open any more"), stopped });
        let event: BaseMerged;
        let ended: DeliveryStop | null;
        if (command.branch !== record.branch || !sameProject(record.project, command.repo, record.forge)) event = refused("not_delivered", `run ${record.run_id} is on the branch ${record.branch} of ${record.project}`);
        else if (atWork(run)) event = refused("session_at_work", "a session of the run is at work in the clone");
        else if ((ended = await endedOnForge(run, command)) !== null) event = stoppedBy(ended);
        else {
          try {
            const result = await mergeBase(
              await baseMergeInput(run, { repo: command.repo, branch: command.branch, commit_sha: command.commit_sha, from_base_sha: command.from_base_sha, base_sha: command.base_sha }),
              (merged) => saveMergedBase(run, command, merged),
            );
            event = { type: "base.merged", command_id: command.command_id, ...result };
            // A person who merged it a moment ago moved the base branch too.
            if (!event.ok && (ended = await endedOnForge(run, command)) !== null) event = stoppedBy(ended);
          } catch (err) {
            if (err instanceof CheckoutLost) markTampered(run, err.message);
            event = refused("failed", forgeText(errorText(err), BASE_MERGE_LIMITS.error));
          }
        }
        // Cut by the shutdown: the server sends the command again, and the step starts anew.
        if (!event.ok && shuttingDown()) return;
        if (!event.ok) {
          record.base_merges = [...(record.base_merges ?? []), { event }];
          persist(run);
        }
        emitFor(record.run_id, null, null, event);
      } finally {
        run.merging_base.delete(command.command_id);
      }
    });
  }

  // A repeated command answers its first result.
  function mergeBaseOnce(run: TicketRun, command: MergeBaseCommand): void {
    const { record } = run;
    const known = record.base_merges?.find(({ event }) => event.command_id === command.command_id)?.event;
    const seen = known === undefined ? run.merging_base.get(command.command_id) : baseMergeKey(known);
    if (seen === undefined) return startBaseMerge(run, command);
    const same = seen === baseMergeKey(command) && command.branch === record.branch && sameProject(record.project, command.repo, record.forge);
    if (!same) emitFor(record.run_id, null, null, refusedBaseMerge(command, COMMAND_SEEN, "nothing was merged"));
    else if (known !== undefined) emitFor(record.run_id, null, null, known);
  }

  return { startMerge, repeatMerge, repairBaseCheckout, mergeBaseOnce };
}
