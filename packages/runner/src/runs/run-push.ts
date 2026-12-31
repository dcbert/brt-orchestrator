import { join } from "node:path";
import { PUSH_LIMITS, pushAttempt, redactStart, type Command, type Event, type PushedTree } from "@brt/protocol";
import { pushOnly, type DeliveryInput, type PushItem } from "../delivery/deliver.ts";
import { originLogin } from "../workspace/workspace.ts";
import { errorText, RESTORED, type TicketRun } from "./run-state.ts";
import type { RunDeliveryPorts } from "./run-delivery.ts";

type PushCommand = Extract<Command, { type: "run.push_branch" }>;
type BranchPushed = Extract<Event, { type: "branch.pushed" }>;

const keyOf = (command: PushCommand): string => JSON.stringify(command.trees.map((t) => [t.repo ?? "", t.tree]));

// Why the trees of the command are not ones this run can push, or null.
function treesProblem({ record }: TicketRun, trees: readonly PushedTree[]): string | null {
  if (record.repos === undefined) {
    const [only, ...more] = trees;
    if (only === undefined || only.repo !== undefined || more.length > 0) return "a run on one repo has one tree to push";
    // On the new base, a commit of the old tree would take back what the base brought in.
    if (only.tree !== record.delivery.tree && record.base_merges?.some(({ from_tree }) => from_tree === only.tree)) return "this change was captured before the base merge of the run; let the gates run again";
    return null;
  }
  const seen = new Set<string>();
  for (const { repo, tree } of trees) {
    const known = record.repos.find((r) => r.repo === repo);
    if (repo === undefined || known === undefined) return `repo "${repo ?? ""}" is not a repo of this run`;
    if (seen.has(repo)) return `repo "${repo}" is listed twice`;
    seen.add(repo);
    if (!(known.captured ?? []).includes(tree)) return `tree ${tree} of repo "${repo}" was not captured in this run`;
  }
  return null;
}

export function runPush(ports: RunDeliveryPorts) {
  const { repos, workspaceRoot, spool, emitFor, persist, enqueue, tamperedNow, runForge, repoForge } = ports;
  // The ids of the commands that wait or are at work.
  const atWork = new Set<string>();

  const failed = (run: TicketRun, command_id: string, error: string, last_attempt?: number): BranchPushed => ({ type: "branch.pushed", command_id, ok: false, repos: [], error: redactStart(`${run.record.branch}: ${error}`).text.slice(0, PUSH_LIMITS.error), ...(last_attempt === undefined ? {} : { last_attempt }) });

  async function itemsOf(run: TicketRun, command: PushCommand): Promise<PushItem[]> {
    const { record } = run;
    const items: PushItem[] = [];
    for (const { repo: alias, tree } of command.trees) {
      const clone = alias === undefined ? undefined : record.repos?.find((r) => r.repo === alias);
      const at = clone ?? record;
      let refused: string | undefined;
      const forge = await (clone === undefined ? runForge(record) : repoForge(record, clone));
      let login = null;
      if ("error" in forge) refused = forge.error;
      else {
        try {
          const source = repos.get(at.repo);
          login = source ? await originLogin(source) : null;
        } catch (err) {
          refused = errorText(err);
        }
      }
      const progress = clone === undefined ? record.delivery : (clone.delivery ??= {});
      const input: DeliveryInput = {
        clone: at.path,
        run_dir: record.run_dir,
        branch: record.branch,
        base_sha: at.base_sha,
        base_branch: at.base_branch,
        project: at.project,
        tree,
        commit_title: command.commit_title,
        commit_body: command.commit_body,
        pr_title: "",
        pr_body: "",
        hook: workspaceRoot ? join(workspaceRoot, "agent-docs", "hooks", "commit-msg") : null,
        forge: "error" in forge ? (null as never) : forge,
        origin_login: login,
        reported_origin: at.origin,
        signal: run.deliveryStop.signal,
        untrusted: () => tamperedNow(run),
      };
      if (at.unfetched === true) refused = "the run started from the local copy of the default branch, which can hold commits that are not on the remote, so nothing was pushed";
      items.push({ repo: alias, input, progress, ...(record.continued === true ? { continued: true } : {}), ...(refused === undefined ? {} : { refused }) });
    }
    return items;
  }

  function start(run: TicketRun, command: PushCommand, id: string): void {
    atWork.add(id);
    void enqueue(run, async () => {
      const { record } = run;
      try {
        if (record.push?.id === id && record.push.event !== undefined) {
          // After a restart the answer can still be on its way in the spool: it is not said twice.
          const waits = spool.pending().some(({ run_id, event }) => run_id === record.run_id && event.type === "branch.pushed" && event.command_id === id);
          if (!waits) emitFor(record.run_id, null, null, record.push.event);
          return;
        }
        const refused = tamperedNow(run);
        let event: BranchPushed;
        if (refused !== null) event = failed(run, id, refused);
        else {
          const results = await pushOnly(await itemsOf(run, command), () => persist(run));
          const ok = results.every((r) => r.ok);
          event = { type: "branch.pushed", command_id: id, ok, repos: results };
        }
        if (record.push?.id === id) record.push.event = event;
        persist(run);
        emitFor(record.run_id, null, null, event);
      } catch (err) {
        emitFor(record.run_id, null, null, failed(run, id, `the runner could not finish the push: ${errorText(err)}`));
      } finally {
        atWork.delete(id);
      }
    });
  }

  return function pushBranchCommand(run: TicketRun, command: PushCommand, id: string): { ok: boolean; error?: string } {
    if (atWork.has(id)) return { ok: true };
    const { record } = run;
    const last = record.push;
    const [known, attempt] = [pushAttempt(last?.id ?? ""), pushAttempt(id)];
    // A server restored from a backup counts from an older number: its request would add an older change on top.
    if ((known !== undefined && attempt !== undefined && attempt < known) || (last?.id === id && last.key !== keyOf(command))) {
      emitFor(record.run_id, null, null, failed(run, id, `the runner has already seen a later push request of this run, so it did nothing. ${RESTORED}. Push again`, known ?? 0));
      return { ok: true };
    }
    if (last?.id !== id) {
      if (run.merging_base.size > 0) return { ok: false, error: "a base merge of the run is at work" };
      const problem = tamperedNow(run) ?? treesProblem(run, command.trees);
      if (problem !== null) return { ok: false, error: problem };
      record.push = { id, key: keyOf(command) };
      if (!persist(run)) {
        if (last === undefined) delete record.push;
        else record.push = last;
        return { ok: false, error: "the run record could not be saved, so nothing was pushed" };
      }
    }
    start(run, command, id);
    return { ok: true };
  };
}
