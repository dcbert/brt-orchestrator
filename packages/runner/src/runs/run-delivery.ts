import { existsSync } from "node:fs";
import { join } from "node:path";
import { keepChange, keptFile } from "../delivery/keep.ts";
import { deliveryAttempt, type Command } from "@brt/protocol";
import type { Forge } from "../forge/adapters.ts";
import { deliver, deliverWorkspace, type DeliveryFinished, type RepoDelivery, forgetPush, lookAgain, type DeliveryInput } from "../delivery/deliver.ts";
import type { RepoMap } from "../workspace/repos.ts";
import type { TicketRecord } from "./run-record.ts";
import type { Spool } from "../hub/spool.ts";
import { originLogin } from "../workspace/workspace.ts";
import { type EmitFor, type TicketRun, errorText, openedUrl, RESTORED, mayBeMerged } from "./run-state.ts";
import type { RunForges } from "./run-forge.ts";

// Names the trees of a workspace delivery, so a repeated command is known as the same delivery.
type DeliverCommand = Extract<Command, { type: "run.deliver" | "workspace.deliver" }>;
const treeOf = (command: DeliverCommand): string => (command.type === "run.deliver" ? command.tree : treesKey(command.repos));
// Whether a command that comes again asks for the same delivery. Not its texts: a newer server can write them differently.
function deliveryKey(command: DeliverCommand): string {
  const repos = command.type === "run.deliver" ? [{ ...command, repo: "" }] : command.repos;
  return JSON.stringify([command.automatic === true, ...repos.map((r) => [r.repo, r.tree, r.earlier?.pr_url ?? "", r.earlier?.commit_sha ?? "", r.closed_url ?? ""])]);
}
const treesKey = (repos: readonly { repo: string; tree: string }[]): string => repos.map((r) => `${r.repo}:${r.tree}`).join(",");

export interface RunDeliveryPorts extends Pick<RunForges, "runForge" | "repoForge"> {
  repos: RepoMap;
  workspaceRoot: string | null;
  emitFor: EmitFor;
  // false when the record is not on disk.
  persist: (run: TicketRun) => boolean;
  enqueue: (run: TicketRun, op: () => Promise<void>) => Promise<void>;
  // The reason when the clone is not to be trusted any more, else null.
  tamperedNow: (run: TicketRun) => string | null;
  spool: Pick<Spool, "pending">;
}

export function runDelivery(ports: RunDeliveryPorts & { state_dir: string; kept_change_days: number | null }) {
  const { repos, state_dir, kept_change_days, workspaceRoot, emitFor, persist, enqueue, tamperedNow, runForge, repoForge, spool } = ports;

  function enqueueDelivery(run: TicketRun, deliverNow: () => Promise<void>): void {
    run.delivering = true;
    void enqueue(run, async () => {
      // Another delivery of the run can have ended while this one waited.
      run.delivering = true;
      try {
        await deliverNow();
      } finally {
        run.delivering = false;
      }
    });
  }

  // A server restored from a backup counts its commands from an older number. An old command would push the old change over
  // newer work, and one with a used number would get the result of another change. true: refused, with a result of its own.
  function refuseDelivery({ record }: TicketRun, command: DeliverCommand, command_id: string): boolean {
    const { asked, finished, tree } = record.delivery;
    const last = asked?.id ?? finished?.command_id;
    if (last === undefined) return false;
    const [known, attempt] = [deliveryAttempt(last), deliveryAttempt(command_id)];
    // Without `asked` an older runner took the last command: only its tree is known.
    const same = asked === undefined ? tree === undefined || tree === treeOf(command) : asked.key === deliveryKey(command);
    let error;
    if (known !== undefined && attempt !== undefined && attempt < known) error = `the runner has already seen a later delivery command of this run (number ${known}, and this one is number ${attempt})`;
    else if (last === command_id && !same) error = `the runner has already seen this delivery command of the run${known === undefined ? "" : ` (number ${known})`} for another change`;
    else return false;
    if (spool.pending().some(({ event }) => event.type === "delivery.finished" && event.command_id === command_id && event.last_attempt !== undefined)) return true;
    emitFor(record.run_id, null, null, { type: "delivery.finished", ok: false, branch: record.branch, ...(command.type === "run.deliver" ? { failed_step: "push" as const } : { failed_at: "before_push" as const }), error: `${error}, so it did nothing. ${RESTORED}. Look on the forge for what was delivered since`, command_id, last_attempt: known ?? 0 });
    return true;
  }

  // The server lost events and asks only for what is known of this command. true: nothing is, and it has this answer.
  function refuseNewDelivery({ record }: TicketRun, command: DeliverCommand, command_id: string): boolean {
    if (command.result_only !== true || record.delivery.finished?.command_id === command_id) return false;
    emitFor(record.run_id, null, null, { type: "delivery.finished", ok: false, branch: record.branch, ...(command.type === "run.deliver" ? { failed_step: "push" as const } : { failed_at: "before_push" as const }), error: `the runner has no result of this delivery command, and it does not deliver by itself after the server lost events of the run. ${RESTORED}. Look on the forge for what was delivered since`, command_id, last_attempt: deliveryAttempt(command_id) ?? 0 });
    return true;
  }

  // false: the number is not on disk, so nothing is delivered. A later process would not know this command.
  function takeDelivery(run: TicketRun, command: DeliverCommand, id: string): boolean {
    const { record } = run;
    if (record.delivery.asked?.id === id) return true;
    record.delivery.asked = { id, key: deliveryKey(command) };
    if (persist(run)) return true;
    emitFor(record.run_id, null, null, { type: "delivery.finished", ok: false, branch: record.branch, failed_step: "push", error: "the run record could not be saved, so nothing was pushed", command_id: id });
    return false;
  }

  const sayChanged = ({ run_id }: TicketRecord, changed: string): void =>
    emitFor(run_id, null, null, { type: "log", level: "warn", message: `this change was delivered before, and now ${changed}. The approval pushes and opens what is missing` });

  function startDelivery(run: TicketRun, command: Extract<Command, { type: "run.deliver" }>, command_id: string): void {
    const { record } = run;
    enqueueDelivery(run, async () => {
      if (refuseNewDelivery(run, command, command_id)) return;
      const progress = record.delivery;
      // This tree is delivered, but to a change request that somebody closed.
      if (command.closed_url !== undefined && progress.pr_url === command.closed_url) {
        forgetPush(progress);
        persist(run);
      }
      const known = progress.finished;
      // Also for the same command: nothing of it is on its way any more, so the copy that the server was restored from can be older.
      const before = known?.ok === true && progress.tree === command.tree;
      if (known !== undefined && (before ? command.as_it_is === true || command.result_only === true : known.command_id === command_id)) {
        emitFor(record.run_id, null, null, { ...known, command_id });
        return;
      }
      const refused = tamperedNow(run);
      if (refused !== null) {
        emitFor(record.run_id, null, null, { type: "delivery.finished", ok: false, branch: record.branch, failed_step: "commit", error: refused, command_id });
        return;
      }
      const forge = await runForge(record);
      if ("error" in forge) {
        emitFor(record.run_id, null, null, { type: "delivery.finished", ok: false, branch: record.branch, failed_step: "commit", error: forge.error, command_id });
        return;
      }
      const source = repos.get(record.repo);
      let login;
      try {
        login = source ? await originLogin(source) : null;
      } catch (err) {
        emitFor(record.run_id, null, null, { type: "delivery.finished", ok: false, branch: record.branch, failed_step: "push", error: errorText(err), command_id });
        return;
      }
      const input: DeliveryInput = {
        clone: record.path,
        run_dir: record.run_dir,
        branch: record.branch,
        base_sha: record.base_sha,
        base_branch: record.base_branch,
        project: record.project,
        tree: command.tree,
        commit_title: command.commit_title,
        commit_body: command.commit_body,
        pr_title: command.pr_title,
        pr_body: command.pr_body,
        hook: workspaceRoot ? join(workspaceRoot, "agent-docs", "hooks", "commit-msg") : null,
        forge,
        origin_login: login,
        reported_origin: record.origin,
        signal: run.deliveryStop.signal,
        // Without the sandbox a gate's child that left its process group could still be at work.
        untrusted: () => tamperedNow(run),
        automatic: command.automatic,
        earlier: command.earlier && { ...command.earlier, may_be_merged: mayBeMerged(record, command.earlier.commit_sha) },
      };
      if (known !== undefined && before) {
        const now = await lookAgain(input, progress);
        // The stored success stays: a later command looks again.
        if (now === null || "failed" in now) return emitFor(record.run_id, null, null, { ...(now === null ? known : now.failed), command_id });
        sayChanged(record, now.changed);
      }
      delete record.delivery.finished;
      persist(run);
      const result = await deliver(input, record.delivery, () => persist(run));
      const event = { ...result, command_id };
      record.delivery.finished = event;
      persist(run);
      // Also after run.stop: the server waits for the outcome of what was pushed.
      emitFor(record.run_id, null, null, event);
    });
  }

  function startKeep(run: TicketRun, command: Extract<Command, { type: "run.keep" }>, command_id: string): void {
    const { record } = run;
    enqueueDelivery(run, async () => {
      const target = keptFile(state_dir, record.run_id);
      const known = record.delivery.finished;
      // Also for a later command id: a kept tree is not committed a second time.
      if (known?.ok === true && record.delivery.tree === command.tree && existsSync(target)) return emitFor(record.run_id, null, null, { ...known, command_id });
      const refused = tamperedNow(run);
      const result = refused !== null
        ? { type: "delivery.finished" as const, ok: false, branch: record.branch, failed_step: "commit" as const, error: refused }
        : await keepChange(
            {
              clone: record.path,
              run_dir: record.run_dir,
              branch: record.branch,
              base_sha: record.base_sha,
              tree: command.tree,
              commit_title: command.commit_title,
              commit_body: command.commit_body,
              hook: workspaceRoot ? join(workspaceRoot, "agent-docs", "hooks", "commit-msg") : null,
              signal: run.deliveryStop.signal,
              untrusted: () => tamperedNow(run),
            },
            target,
            record.delivery,
            () => persist(run),
            kept_change_days,
          );
      const event = { ...result, command_id };
      record.delivery.finished = event;
      persist(run);
      emitFor(record.run_id, null, null, event);
    });
  }

  type WorkspaceDeliverCommand = Extract<Command, { type: "workspace.deliver" }>;

  // A forge that refuses every call, for a repo whose own forge could not be made: that repo fails, the others go on.
  const refusingForge = (error: string): Forge => {
    const refuse = (): Promise<never> => Promise.reject(new Error(error));
    return { name: "none", project_pattern: /$^/, project_hint: "", findOpen: refuse, create: refuse, edit: refuse, status: refuse };
  };

  // The stored results of a workspace delivery: one event per repo of it, then the whole one. A repo without a result of
  // this command has one of an earlier try, which counts only when everything is delivered.
  function replayWorkspaceDelivery({ record }: TicketRun, whole: DeliveryFinished, command_id: string): void {
    for (const alias of record.delivery.repos ?? []) {
      const finished = record.repos?.find((repo) => repo.repo === alias)?.delivery?.finished;
      if (finished !== undefined && (whole.ok || finished.command_id === command_id)) emitFor(record.run_id, null, null, { ...finished, command_id });
    }
    emitFor(record.run_id, null, null, { ...whole, command_id });
  }

  function startWorkspaceDelivery(run: TicketRun, command: WorkspaceDeliverCommand, command_id: string): void {
    const { record } = run;
    const all = record.repos ?? [];
    enqueueDelivery(run, async () => {
      let sent = false;
      try {
        if (refuseNewDelivery(run, command, command_id)) {
          sent = true;
          return;
        }
        // As closed_url of run.deliver, for one repo.
        for (const { repo, closed_url } of command.repos) {
          const own = all.find((r) => r.repo === repo)?.delivery;
          if (closed_url === undefined || own?.pr_url !== closed_url) continue;
          delete record.delivery.finished;
          forgetPush(own);
          persist(run);
        }
        const known = record.delivery.finished;
        const before = known?.ok === true && record.delivery.tree === treesKey(command.repos);
        const asItIs = command.result_only === true || command.repos.every((repo) => repo.as_it_is === true);
        if (known !== undefined && (before ? asItIs : known.command_id === command_id)) {
          sent = true;
          replayWorkspaceDelivery(run, known, command_id);
          return;
        }
        const refused = tamperedNow(run);
        const items: RepoDelivery[] = [];
        let untouched = refused === null;
        for (const { repo: alias, tree, pr_body, earlier, as_it_is } of command.repos) {
          const repo = all.find((r) => r.repo === alias);
          if (repo === undefined) continue;
          let forge = refused === null ? await repoForge(record, repo) : { error: refused };
          let login = null;
          if (!("error" in forge)) {
            try {
              const source = repos.get(alias);
              login = source ? await originLogin(source) : null;
            } catch (err) {
              forge = { error: errorText(err) };
            }
          }
          repo.delivery ??= {};
          const item: RepoDelivery = {
            repo: alias,
            progress: repo.delivery,
            input: {
              clone: repo.path,
              run_dir: record.run_dir,
              branch: record.branch,
              base_sha: repo.base_sha,
              base_branch: repo.base_branch,
              project: repo.project,
              tree,
              commit_title: command.commit_title,
              commit_body: command.commit_body,
              pr_title: command.pr_title,
              pr_body,
              pr_body_file: `pr-body-${alias}.md`,
              hook: workspaceRoot ? join(workspaceRoot, "agent-docs", "hooks", "commit-msg") : null,
              forge: "error" in forge ? refusingForge(forge.error) : forge,
              origin_login: login,
              reported_origin: repo.origin,
              signal: run.deliveryStop.signal,
              untrusted: () => tamperedNow(run),
              automatic: command.automatic,
              earlier: earlier && { ...earlier, may_be_merged: mayBeMerged(record, earlier.commit_sha) },
            },
          };
          items.push(item);
          if ("error" in forge) {
            item.refused = { step: "commit", error: forge.error };
            untouched = false;
            continue;
          }
          // An earlier command delivered this repo. An automatic delivery that must stop finds it again below, for all repos.
          const own = item.progress;
          if (as_it_is === true || own.finished === undefined || own.tree !== tree || own.pr_url === undefined) continue;
          const now = await lookAgain(item.input, own);
          if (now === null) continue;
          untouched = false;
          if ("changed" in now) sayChanged(record, `in repo ${alias} ${now.changed}`);
          else if (command.automatic !== true) item.refused = { step: "pr", error: now.failed.error ?? "it could not be read" };
        }
        if (known !== undefined && before && untouched) {
          sent = true;
          replayWorkspaceDelivery(run, known, command_id);
          return;
        }
        const named = new Set(command.repos.map((r) => r.repo));
        const earlier = all.flatMap((repo) => {
          const url = openedUrl(repo);
          return named.has(repo.repo) || url === undefined ? [] : [{ repo: repo.repo, url }];
        });
        delete record.delivery.finished;
        record.delivery.tree = treesKey(command.repos);
        record.delivery.repos = command.repos.map((r) => r.repo);
        persist(run);
        const result = await deliverWorkspace(items, earlier, () => persist(run));
        const whole = { ...result.whole, command_id };
        const events = result.repos.map((event) => ({ ...event, command_id }));
        for (const event of events) {
          const own = all.find((r) => r.repo === event.repo)?.delivery;
          if (own !== undefined) own.finished = event;
        }
        record.delivery.finished = whole;
        persist(run);
        // Also after run.stop: the server waits for the outcome of what was pushed.
        for (const event of events) emitFor(record.run_id, null, null, event);
        sent = true;
        emitFor(record.run_id, null, null, whole);
      } catch (err) {
        // The server waits for the event without repo: without it the run would stay delivering.
        if (!sent) {
          const whole: DeliveryFinished = { type: "delivery.finished", ok: false, branch: record.branch, error: `the runner could not finish the delivery: ${errorText(err)}`, command_id };
          try {
            record.delivery.finished = whole;
            persist(run);
          } catch {
            // The event below still reaches the server; a retry starts again from the saved steps.
          }
          emitFor(record.run_id, null, null, whole);
        }
      }
    });
  }

  return { refuseDelivery, takeDelivery, startDelivery, startWorkspaceDelivery, startKeep };
}
