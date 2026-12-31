import { shownRead } from "../runs/forge-read.ts";
import {
  AUTO_DELIVERY_LIMITS,
  AutoDeliverySettings,
  DECISION_CHECKS,
  DECISION_VERSION,
  MergeTarget,
  autoDeliveryDecision,
  changeRequestWords,
  isAutomaticDecision,
  mergeCodeText,
  mergedRepos,
  otherBaseText,
  repoOnDefault,
  sameRepoTrees,
  type DecisionCheckId,
  type DecisionInput,
  type DecisionReason,
  type DeliveryDecision,
  type Run,
  type RunMerge, CHECKS_ACCESS_HELP } from "@brt/protocol";
import type { Ahead } from "./merge-queue.ts";
import { baseMergedNote } from "../runs/base-merge-evidence.ts";
import { NO_INDEPENDENT_CHECK, evidenceFromFacts } from "../runs/evidence.ts";
import { DELIVERY_UNKNOWN, actedOnForge, mergeOfNow, sameDelivery, stopEntry } from "../runs/earlier-delivery.ts";
import { turnUsedMs, currentBase, decisionBaseMerge, deliveryUnknown, personFacts, type EventOf, type Facts, type MergeFacts } from "../runs/facts.ts";
import { laterWord, notOpenChange, readNotOpen } from "../runs/not-open.ts";
import type { StateChange } from "../runs/run-state.ts";
import { webUrl } from "../runs/urls.ts";
import { mergedBefore, mergedCode, repoMerges, reposText, sameTarget, workspaceOutcome, workspaceTargets } from "./workspace-merge.ts";

// What the server checks before it acts on a decision with the result automatic, and how it reads the runner's answer.
// Pure: stored facts and the inputs of now. Whatever fails or cannot be checked means that a person decides.

// The server waits this long before the first merge command and between two of them: a check of the forge can appear
// some seconds after the push.
export const MERGE_GAP_MS = 60_000;
export const MERGE_WAIT_MS = 60 * 60_000;

// acting: the server runs with BRT_AUTO_DELIVERY=on.
// settings_line: the last line of the settings log that stopped automatic delivery (a person, or a server start with
// off), switched the repo or a project of the run off, removed the run's machine from its binding, took the repo out of
// a project or deleted one (0: none). A workspace run: the same for every changed repo and for the workspace.
// can_merge_base: the runner of the run says the capability base_merge.
export const EVENTS_LOST = "the server lost events of the run, and one of them could have stopped it";

// result_only: it says the capability result_only.
export type AutomaticInputs = Pick<DecisionInput, "policy" | "runner"> & { acting?: boolean; settings_line?: number; can_merge_base?: boolean; result_only?: boolean; checks_unreadable?: readonly string[] };

const REASONS: Readonly<Record<string, string>> = {
  setting_unreadable: "the setting of automatic delivery cannot be read",
  stopped: "automatic delivery is stopped",
  stopped_by_server: "the server runs with BRT_AUTO_DELIVERY=off",
  stop_unreadable: "the stop switch cannot be read, so it counts as stopped",
  login_off: "the server runs without login",
  level_not_set: "automatic delivery is not set for the repo",
  level_off: "automatic delivery is switched off for the repo",
  level_not_bound: "the repo is not bound to a forge project and machines",
  machine_not_bound: "the machine of the run is not bound to the repo",
  project_unknown: "the forge project of the run is not known for sure",
  project_differs: "the forge project of the run is not the bound one",
  projects_unreadable: "the stored projects cannot be read",
  project_missing: "the project of the run was deleted",
  project_level_not_set: "automatic delivery is not set for a project of the run",
  project_level_off: "automatic delivery is switched off for a project of the run",
  project_level_not_bound: "a project of the run is not bound to its members",
  not_bound_member: "the repo is not a member that a person confirmed for a project of the run",
  runner_offline: "the machine of the run is offline",
  runner_cannot_merge: "the runner of the machine cannot merge",
  runner_cannot_check: "the runner of the machine is too old to check whether the change request is still open",
  gitlab_not_verified: "merging is not verified for GitLab yet",
  forge_unsupported: "the runner cannot merge on this forge",
  method_rebase: "the merge method of the repo is now rebase",
  started_through_mcp: "the run was started through MCP, so a person approves it",
  started_by_schedule: "a schedule started the run, so a person approves it",
  too_many_lines: "the change has more lines than the limit of now allows",
  too_many_files: "the change has more files than the limit of now allows",
  protected_path: "the change touches a path that is protected now",
  stopped_by_person: "a person stopped the run",
  stopped_since_base_merge: "automatic delivery was stopped, or switched off for the repo, the machine or a project of the run, after the base branch moved",
  projects_changed: "the projects of the run changed after the first decision",
  method_changed: "the merge method of the repo changed after the first decision",
  merge_changed_files: "after the base merge the change touches a file that the delivered change did not touch",
  gates_not_passed: "the change is no longer the one the gates passed on",
  same_project: "two repos of the run have the same forge project",
  delivery_unknown: DELIVERY_UNKNOWN,
  merged_before: "a change of an earlier delivery of the run is or may be merged already",
  repo_dropped: "an earlier delivery of the run pushed a change to a repo that is not changed any more",
};

export function reasonWords(id: DecisionCheckId, reason: DecisionReason | undefined): string {
  if (reason === undefined) return `the check ${id} could not be made again`;
  if (reason.code === "warning" && reason.kind === "events_lost") return EVENTS_LOST;
  if (reason.code === "warning" && reason.kind === "credential_in_change") return "a changed line of the run holds what looks like a credential";
  if (reason.code === "acted_on_forge") return actedOnForge(reason.detail);
  if (Object.hasOwn(REASONS, reason.code)) return REASONS[reason.code] as string;
  return id === "run" ? "a person acted on the run after the decided gate round started" : `the check ${id} does not pass any more (${reason.code})`;
}

// A workspace run has several repos, so its words name the one they are about.
export const reasonWordsIn = (run: Run, id: DecisionCheckId, reason: DecisionReason | undefined): string => {
  const where = reason?.repo ?? reason?.name;
  const words = reasonWords(id, reason);
  if (run.workspace === undefined || where === undefined) return words;
  return reason?.level === "workspace" ? `${words.replace("the repo", "the workspace")} (workspace ${where})` : `${words} (repo ${where})`;
};

export const projectsOf = (d: Pick<DeliveryDecision, "policy">): string[] => (d.policy?.project_level ?? []).map((p) => p.id).sort();

const methodsOf = (d: Pick<DeliveryDecision, "policy">): string => JSON.stringify((d.policy?.limits ?? []).map((l) => [l.repo ?? null, l.merge_method]));

/**
 * Why the server must not go on with the automatic delivery of the run now, or null. Asked before the delivery starts
 * and before each merge command. merging: an offline machine is then no reason, because no command is sent to it.
 * lostAllowed: only for a step that cannot push or merge, such as asking for the result of a command sent before.
 */
export function automaticHold(run: Run, facts: Facts, inputs: AutomaticInputs | undefined, merging = false, lostAllowed = false): string | null {
  if (inputs === undefined) return "the setting of automatic delivery could not be read";
  if (inputs.acting !== true) return "the server does not run with BRT_AUTO_DELIVERY=on";
  const decision = facts.decision;
  if (decision === undefined || decision.shadow || !isAutomaticDecision(decision)) return "the run has no decision with the result automatic";
  if (decision.version !== DECISION_VERSION) return "the decision was taken by another version of the server";
  let now: ReturnType<typeof autoDeliveryDecision>;
  try {
    const pack = evidenceFromFacts(run, facts);
    if (lostAllowed) delete pack.lost_events;
    now = autoDeliveryDecision({ run, pack, person_acted: facts.person_acted, person: personFacts(run, facts), policy: inputs.policy, runner: inputs.runner, acted_on_forge: facts.acted_on_forge, delivery_unknown: deliveryUnknown(facts), base_merge: decisionBaseMerge(facts, inputs.settings_line), merged_before: mergedBefore(facts) });
  } catch {
    return "the checks could not be made again";
  }
  const sameChange = run.workspace === undefined ? decision.tree !== undefined && now.tree === decision.tree : (decision.trees ?? []).length > 0 && sameRepoTrees(decision.trees ?? [], now.trees ?? []);
  if (!sameChange || decision.round === undefined || now.round !== decision.round) return "the decision is not about the current change";
  for (const id of DECISION_CHECKS) {
    if (id === "runner" && merging && !inputs.runner.online) continue;
    const check = now.checks.find((c) => c.id === id);
    if (check?.ok !== true) return reasonWordsIn(run, id, check?.reasons[0]);
  }
  // Also when it was started again since: the person who stopped it did not see this run go on.
  if (decision.settings_line === undefined || inputs.settings_line !== decision.settings_line) return "automatic delivery was stopped, or switched off for the repo, the machine or a project of the run, after the decision";
  if (JSON.stringify(projectsOf(now)) !== JSON.stringify(projectsOf(decision))) return "the projects of the run changed after the decision";
  if (methodsOf(now) !== methodsOf(decision)) return `the merge method of ${run.workspace === undefined ? "the repo" : "a repo of the run"} changed after the decision`;
  return null;
}

/**
 * The one change request the server may ask the runner to merge. The project comes from the binding in the settings of
 * now, never from a link or a project the runner reported. The commit, the branch and the base are the runner's claims;
 * the runner compares them with its own record and with the forge.
 */
export function mergeTarget(run: Run, facts: Facts, inputs: AutomaticInputs): { target: MergeTarget } | { problem: string } {
  const settings = AutoDeliverySettings.safeParse(inputs.policy.settings);
  const entry = settings.success && Object.hasOwn(settings.data.repos, run.repo) ? settings.data.repos[run.repo] : undefined;
  const project = entry?.binding?.project;
  if (project === undefined) return { problem: "the repo is not bound to a forge project" };
  if (project.forge !== "github") return { problem: "the runner cannot merge on this forge" };
  const decision = facts.decision;
  const limits = decision?.policy?.limits;
  if (decision === undefined || limits?.length !== 1) return { problem: "the decision has no limits for the repo" };
  const prepared = facts.delivery_claims.prepared;
  if (prepared?.branch === undefined || facts.delivery?.branch !== prepared.branch) return { problem: "the delivered branch is not the branch of the run" };
  const base = facts.base_merges.length === 0 ? prepared.base_sha : currentBase(facts);
  if (base === undefined || base !== facts.capture?.base_sha) return { problem: "the base commit of the change is not the base commit of the run" };
  const merged = facts.base_merge?.answer;
  if (merged?.ok === true && facts.delivery.commit_sha !== merged.merge_commit_sha) return { problem: "the delivered commit is not the commit of the base merge" };
  const [limit] = limits;
  // The stricter of the decision and the setting of now: a looser setting never widens what was decided.
  const strictest = (a: number | undefined, b: number | undefined): number => Math.min(a ?? Number.NaN, b ?? Number.NaN);
  const paths = [...new Set([...(limit?.protected_paths ?? []), ...(entry?.protected_paths ?? [])])];
  if (paths.length > AUTO_DELIVERY_LIMITS.protectedPaths) {
    return { problem: `the protected paths changed after the decision, and the old and the new ones together are more than ${AUTO_DELIVERY_LIMITS.protectedPaths}` };
  }
  const parsed = MergeTarget.safeParse({
    repo: project.path,
    branch: prepared.branch,
    commit_sha: facts.delivery.commit_sha,
    base_sha: base,
    method: limit?.merge_method,
    require_protection: decision.forge_protection === "protected",
    limits: {
      max_changed_lines: strictest(limit?.max_changed_lines, entry?.max_changed_lines),
      max_files: strictest(limit?.max_files, entry?.max_files),
      protected_paths: paths,
    },
  });
  if (!parsed.success) return { problem: `the stored facts give no valid merge command (${parsed.error.issues[0]?.path.join(".") ?? "unknown"})` };
  return { target: parsed.data };
}

// The targets of the next merge command, in the order of the merge.
export const mergeTargets = (run: Run, facts: Facts, inputs: AutomaticInputs): { targets: MergeTarget[] } | { problem: string } => {
  if (run.workspace !== undefined) return workspaceTargets(facts, inputs);
  const built = mergeTarget(run, facts, inputs);
  return "problem" in built ? built : { targets: [built.target] };
};

export type MergeOutcome =
  // partial: a workspace run of which some repos are merged and some are not.
  | { state: "waiting" | "refused" | "unknown" | "partial"; code?: string | undefined; text?: string }
  // code absent: exactly the delivered change on the base of the run.
  | { state: "merged"; commit?: string | undefined; code?: string | undefined; other_base?: string | undefined };

// The answer to the server's own command. Only the exact words count: a state the server does not know, or two states
// that disagree, are "unknown", never merged and never "not merged".
export function mergeOutcome(request: EventOf<"merge.requested">, answer: EventOf<"merge.finished">, tree: string | undefined): MergeOutcome {
  const target = request.repos[0] as MergeTarget;
  const [entry, ...more] = answer.repos;
  if (entry === undefined || more.length > 0 || answer.kind !== request.kind || !sameTarget(target, entry)) {
    return { state: "unknown", text: "the runner answered for another change than the delivered commit" };
  }
  const code = entry.code;
  if (answer.state === "merged" && entry.state === "merged") {
    const odd = mergedCode(target, entry, tree);
    return { state: "merged", commit: entry.merge_commit_sha, ...(odd === undefined ? {} : { code: odd }), ...(entry.other_base === undefined ? {} : { other_base: entry.other_base }) };
  }
  if (answer.state === "waiting" && entry.state === "waiting") return { state: "waiting", code };
  if (answer.state === "refused" && entry.state === "refused" && code !== "merge_unconfirmed") return { state: "refused", code };
  return { state: "unknown", code };
}

export const outcomeOf = (merge: MergeFacts): MergeOutcome | undefined =>
  merge.repos !== undefined ? workspaceOutcome(merge) : merge.request === undefined || merge.answer === undefined ? undefined : mergeOutcome(merge.request, merge.answer, merge.tree);

export const commandOpen = (merge: MergeFacts | undefined): boolean => merge?.request !== undefined && merge.answer === undefined;

export const crOf = (run: Run, facts: Facts): string => {
  const url = webUrl(facts.delivery?.pr_url);
  const long = changeRequestWords(run.forge ?? facts.workspace?.forge).long;
  if (run.workspace !== undefined) {
    const links = [...facts.change_requests].flatMap(([repo, link]) => (webUrl(link) === undefined ? [] : [`${repo}: ${link}`]));
    return `the ${long}s of the run${links.length === 0 ? "" : ` (${links.join(", ")})`}`;
  }
  return url === undefined ? `the ${long}` : `the ${long} ${url}`;
};

// The run leaves `merging` without a merge the server can vouch for. A command without its answer may still have merged.
export function mergeStopped(run: Run, facts: Facts, why: string): StateChange & { reason: string } {
  if (commandOpen(facts.merge)) {
    if (run.workspace !== undefined) {
      return { state: "needs_attention", cause: "merge_unconfirmed", reason: `${why}. A merge command for all repos was sent and has no answer, so it is not known which repos are merged. Check ${crOf(run, facts)} on the forge, each one` };
    }
    return { state: "needs_attention", cause: "merge_unconfirmed", reason: `${why}. A merge command was sent and has no answer: ${crOf(run, facts)} may be merged. Check it on the forge` };
  }
  return { state: "needs_attention", cause: "merge_refused", reason: `${why}. The server asks for no merge any more. Look at ${crOf(run, facts)}` };
}

export function mergeTimedOut(run: Run, facts: Facts, online: boolean): StateChange & { reason: string } {
  const outcome = facts.merge === undefined ? undefined : outcomeOf(facts.merge);
  const last = outcome?.code === undefined ? "" : ` (last answer: ${mergeCodeText(outcome.code)})`;
  const late = `the change was not merged in ${MERGE_WAIT_MS / 60_000} minutes`;
  if (!online) return mergeStopped(run, facts, `${late}, and the machine of the run is offline${last}`);
  if (outcome?.code === "checks_failed") return mergeStopped(run, facts, `${late}: ${mergeCodeText(outcome.code)}`);
  if (outcome?.code === "checks_pending") return mergeStopped(run, facts, `the forge's checks did not finish in ${MERGE_WAIT_MS / 60_000} minutes${last}`);
  return mergeStopped(run, facts, `${late}${last}`);
}

// What a final answer of the runner makes of the run; null while the runner waits for the forge's checks.
export function mergeChange(run: Run, facts: Facts, outcome: MergeOutcome): (StateChange & { reason: string }) | null {
  if (facts.merge?.repos !== undefined) return workspaceMergeChange(facts, facts.merge, outcome);
  const cr = crOf(run, facts);
  const base = facts.merge?.answer?.repos[0]?.base_sha_now;
  switch (outcome.state) {
    case "waiting":
      return null;
    case "merged":
      if (outcome.code === undefined) {
        const warning = facts.merge?.no_independent_check !== false ? ` ${NO_INDEPENDENT_CHECK}` : "";
        return { state: "delivered", reason: `Delivered automatically: the change is merged. No person approved it.${baseMergedNote(facts)}${warning}` };
      }
      if (outcome.other_base !== undefined) {
        return { state: "needs_attention", cause: "merge_unconfirmed", reason: `the change is merged automatically ${otherBaseText(outcome.other_base)}. BRT cannot take this merge back: look at that branch and ${cr} on the forge` };
      }
      return { state: "needs_attention", cause: "merge_unconfirmed", reason: `the change is merged automatically, and not as expected: ${mergeCodeText(outcome.code)}. It is not known whether it is on the default branch. BRT cannot take this merge back: check the default branch and ${cr}` };
    case "refused": {
      const entry = outcome.code === "not_open" ? facts.merge?.answer?.repos[0] : undefined;
      const known = entry === undefined ? null : notOpenChange(cr, entry);
      if (known !== null) return known;
      if (outcome.code === "base_moved") {
        return { state: "needs_attention", cause: "merge_refused", reason: `not merged automatically: the base moved${base === undefined ? "" : ` to ${base.slice(0, 12)}`} after the run started. Look at ${cr}` };
      }
      return { state: "needs_attention", cause: "merge_refused", reason: `not merged automatically: ${mergeCodeText(outcome.code)}. Look at ${cr}` };
    }
    case "partial":
    case "unknown":
      return { state: "needs_attention", cause: "merge_unconfirmed", reason: `it is not known whether the change is merged: ${outcome.text ?? mergeCodeText(outcome.code ?? "merge_unconfirmed")}. Check ${cr} on the forge before you decide` };
  }
}

// The runner found the change request not open: when it was to merge it, or before a second delivery to it.
function notOpenEntry(facts: Facts): Parameters<typeof readNotOpen>[0] | undefined {
  if (facts.delivery_stop !== undefined) return facts.delivery_stop.answer.code === "not_open" ? stopEntry(facts.delivery_stop) : undefined;
  const outcome = facts.merge === undefined || facts.merge.repos !== undefined ? undefined : outcomeOf(facts.merge);
  return outcome?.state === "refused" && outcome.code === "not_open" ? facts.merge?.answer?.repos[0] : undefined;
}

// What the answer to the merge command says of the change request. undefined: nothing.
export function notOpenWord(facts: Facts): "merged" | "closed" | undefined {
  // Never a word for the change request of a later delivery.
  if (deliveredSince(facts)) return undefined;
  if (stoppedByOwnMerge(facts)) return "merged";
  const entry = notOpenEntry(facts);
  const kind = entry === undefined ? "unknown" : readNotOpen(entry).kind;
  return kind === "unknown" ? undefined : kind === "closed" ? "closed" : "merged";
}

export function notOpenLater(run: Run, facts: Facts): string | undefined {
  if (run.pr_state === undefined || notOpenEntry(facts) === undefined || notOpenWord(facts) !== undefined) return undefined;
  return laterWord(crOf(run, facts), run.pr_state);
}

// What an answer says that came after the run had left the merge. The reason of the run was written before it.
export function lateAnswer(run: Run, facts: Facts): string | undefined {
  const { merge } = facts;
  const outcome = merge?.late_at === undefined || merge.late_told === true ? undefined : outcomeOf(merge);
  if (merge === undefined || outcome === undefined) return undefined;
  const clean = outcome.state === "merged" && outcome.code === undefined;
  const said =
    merge.repos !== undefined && (clean || outcome.state === "waiting") ? reposText(facts, repoMerges(merge, false))
    : clean ? (facts.delivery_stop === undefined ? `BRT merged ${crOf(run, facts)}` : `it was BRT that merged ${crOf(run, facts)}`)
    : outcome.state === "waiting" ? `BRT did not merge ${crOf(run, facts)}: ${mergeCodeText(outcome.code)}`
    : mergeChange(run, facts, outcome)?.reason;
  return `The runner answered later: ${said}`;
}

// The forge is asked again about a waiting run only when the answer to its merge command left open what happened. In a
// workspace run a person merges the rest there, so its change requests are read as long as the run waits.
export const asksForgeAgain = (run: Run): boolean =>
  run.kind === "ticket" && run.state === "needs_attention" && (run.workspace !== undefined ? run.merge !== undefined || mergedRepos(run).length > 0 : run.merge?.state === "refused" && run.merge.code === "not_open");

// The runner proved that brt merged the last delivery with a merge step, and stopped the delivery after it for that.
export const stoppedByOwnMerge = (facts: Facts): boolean => {
  const outcome = facts.delivery_stop?.answer.code !== "not_open" || facts.merge === undefined ? undefined : outcomeOf(facts.merge);
  return outcome?.state === "merged" && outcome.code === undefined;
};

// The change request of the run is no longer the one of its last merge step. Workspace runs: decided per repo (repoMergeOf).
const deliveredSince = (facts: Facts): boolean => facts.merge !== undefined && facts.merge.repos === undefined && !sameDelivery(facts.merge, facts.opened);

// A merge of brt that is not about the change the run has now belongs to earlier_merge.
const landedBefore = (facts: Facts): boolean => {
  const { merge } = facts;
  return merge !== undefined && merge.repos === undefined && outcomeOf(merge)?.state === "merged" && !mergeOfNow(merge, facts.opened, facts.capture?.tree);
};

// The merge step of the change the run has now.
export const runMerge = (run: Run, facts: Facts): RunMerge | undefined => (deliveredSince(facts) ? undefined : lastMerge(run, facts));

function lastMerge(run: Run, facts: Facts): RunMerge | undefined {
  if (facts.merge === undefined) return undefined;
  const out = mergeOf(facts.merge, run.state === "merging");
  const forge = facts.merge.repos === undefined ? shownRead(out.state, facts.merge.forge_reads?.[0]) : undefined;
  if (forge !== undefined) out.forge_read = forge;
  if (landedBefore(facts)) {
    delete out.forge_read;
    delete out.commit;
    delete out.at;
    delete out.other_base;
  }
  // While that delivery is open, the run says nothing of its end yet.
  if (facts.delivery_stop !== undefined && !(facts.stage?.automatic === true && facts.stage.open)) Object.assign(out, { state: "refused", code: facts.delivery_stop.answer.code });
  const entry = notOpenEntry(facts);
  if (entry === undefined || stoppedByOwnMerge(facts)) return out;
  const read = readNotOpen(entry);
  // A person who approved after that merge delivered the change again: "not by brt" is then said of another delivery.
  if ("by" in read && (read.by === "not_known" || facts.stage?.automatic === true)) {
    out.merged_by = read.by;
    if (entry.other_base !== undefined) out.other_base = entry.other_base;
  }
  // Kept from the run: a person who approves ends what the later read of the forge said.
  else if (read.kind === "unknown" && (run.pr_state === "merged" || run.merge?.merged_by === "not_known")) out.merged_by = "not_known";
  if (read.kind === "delivered") delete out.no_independent_check;
  return out;
}

function workspaceMergeChange(facts: Facts, merge: MergeFacts, outcome: MergeOutcome): (StateChange & { reason: string }) | null {
  if (outcome.state === "waiting") return null;
  const repos = repoMerges(merge, false);
  const state = reposText(facts, repos);
  if (outcome.state === "merged" && outcome.code === undefined) {
    const warning = merge.no_independent_check ? ` ${NO_INDEPENDENT_CHECK}` : "";
    return { state: "delivered", reason: `Delivered automatically: the change is merged in every repo (${repos.map((r) => r.repo).join(", ")}). No person approved it.${warning}` };
  }
  // A person merged the delivered commit in every repo where brt did not: nothing is left to do.
  if (repos.every((r) => (r.state === "merged" && r.code === undefined) || (r.state !== "merged" && repoOnDefault(r) === "yes"))) {
    return { state: "delivered", reason: `The delivered change is merged in every repo: ${state}` };
  }
  const cause = repos.some((r) => r.state === "not_known" || r.merged_by === "not_known" || r.other_change === true || (r.state === "merged" && r.code !== undefined)) ? "merge_unconfirmed" : "merge_refused";
  const attention = (reason: string): StateChange & { reason: string } => ({ state: "needs_attention", cause, reason });
  const elsewhere = repos.some((r) => r.other_base !== undefined);
  if (outcome.state === "merged") return attention(`every repo is merged automatically, and not every one as expected: ${state}. Check the default branches${elsewhere ? " and the other branches named here" : ""} on the forge`);
  if (outcome.state === "partial") {
    return attention(`only some repos are merged automatically: ${state}. BRT asks for no other merge of this run, and takes nothing back by itself. Merge the rest by hand on the forge${repos.some((r) => r.state === "merged" && r.code === undefined) ? ", or revert what BRT merged on the default branch" : ""}${elsewhere ? ". Look there at the other branches named here too" : ""}`);
  }
  if (outcome.state === "unknown") return attention(`it is not known which repos are merged: ${state}. Check each one on the forge before you decide`);
  return attention(`BRT merged nothing: ${state}`);
}

const SAYS_MOST: readonly RunMerge["state"][] = ["merged", "partial", "unknown", "refused", "stopped"];

// The link is there because the run can name another change request by now.
const withLink = (merge: MergeFacts, out: RunMerge): RunMerge => {
  const url = webUrl(merge.pr_url);
  return url === undefined || merge.repos !== undefined ? out : { ...out, pr_url: url };
};

export function earlierMerge(run: Run, facts: Facts): RunMerge | undefined {
  const all = facts.earlier_merges.map((merge) => withLink(merge, mergeOf(merge, false)));
  const { merge } = facts;
  if (merge !== undefined && landedBefore(facts)) all.push(withLink(merge, mergeOf(merge, false)));
  else if (merge !== undefined && deliveredSince(facts)) {
    const last = lastMerge(run, facts) as RunMerge;
    // Merged on the forge, not known by whom. Kept from the run, as in lastMerge.
    if (last.merged_by === "not_known" || (last.code === "not_open" && last.merged_by === undefined && run.earlier_merge?.state === "unknown")) last.state = "unknown";
    all.push(withLink(merge, last));
  }
  return SAYS_MOST.flatMap((state) => all.findLast((merge) => merge.state === state) ?? [])[0];
}

function mergeOf(merge: MergeFacts, merging: boolean): RunMerge {
  const outcome = outcomeOf(merge);
  const state: RunMerge["state"] =
    outcome !== undefined && outcome.state !== "waiting" ? outcome.state : merging ? "waiting" : commandOpen(merge) ? "unknown" : "stopped";
  const out: RunMerge = { state, delivered_commit: merge.commit, method: merge.method, since: merge.since };
  if (state === "waiting" && merge.queued?.behind !== undefined) out.waits_for = merge.queued.behind;
  const at = merge.late_at ?? merge.ended_at;
  if (outcome?.code !== undefined) out.code = outcome.code;
  if (outcome?.state === "merged") {
    if (outcome.commit !== undefined) out.commit = outcome.commit;
    if (outcome.other_base !== undefined) out.other_base = outcome.other_base;
    if (at !== undefined) out.at = at;
  }
  if (outcome?.state === "partial" && at !== undefined) out.at = at;
  if (merge.no_independent_check) out.no_independent_check = true;
  if (merge.repos !== undefined) out.repos = repoMerges(merge, merging);
  return out;
}

// What the reason of a run that ends for another cause must add: a merge cannot be taken back, and a command without
// its answer may have merged.
export function mergeNote(run: Run, facts: Facts): string | undefined {
  if (run.workspace !== undefined) return workspaceMergeNote(run, facts);
  const merge = runMerge(run, facts);
  const now = merge?.state;
  if (now === "merged" || merge?.merged_by !== undefined) return `${crOf(run, facts)} is merged${merge?.other_base === undefined ? "" : ` ${otherBaseText(merge.other_base)}`}`;
  if (now === "unknown" || commandOpen(facts.merge)) return `${crOf(run, facts)} may be merged: check it on the forge`;
  const before = earlierMerge(run, facts);
  const earlier = before?.state;
  if (earlier === "merged" && before?.other_base !== undefined) return `an earlier change of this run is merged ${otherBaseText(before.other_base)}: look at that branch`;
  if (earlier === "merged") return "an earlier change of this run is merged: check the default branch";
  if (earlier === "unknown") return "an earlier change of this run may be merged: check it on the forge";
  return undefined;
}

function workspaceMergeNote(run: Run, facts: Facts): string | undefined {
  const all = [...facts.earlier_merges, ...(facts.merge === undefined ? [] : [facts.merge])];
  const said = all.findLast((merge) => repoMerges(merge, false).some((r) => r.state === "merged" || r.state === "not_known" || r.change_request === "merged"));
  return said === undefined ? undefined : `${said === facts.merge ? "" : "an earlier delivery of this run: "}${reposText(facts, repoMerges(said, false))}. Check ${crOf(run, facts)}`;
}

// overtaken: a merge went into a repo of the run while it waited for its turn.
export type MergeClock = { now_ms: number; gap_ms: number; silent_since_ms?: number; overtaken?: boolean };

export type MergeStep =
  | { kind: "wait" }
  | { kind: "send"; request: EventOf<"merge.requested">; repeated: boolean; result_only: boolean }
  | { kind: "leave"; change: StateChange & { reason: string } }
  // Another merge of the forge project comes first.
  | { kind: "queue"; behind: string };

// The later of the last wait for a turn and the moment from which the machine was not heard any more.
export const silentSince = (queuedAt: string, silentMs: number | undefined): string => new Date(Math.max(Date.parse(queuedAt), silentMs ?? 0)).toISOString();

// A clock that jumped back gives a negative wait; it must not keep a run or a revert at its merge for ever.
export const outOfTime = (waitedMs: number): boolean => !(waitedMs > -MERGE_WAIT_MS && waitedMs < MERGE_WAIT_MS);

/**
 * The time limit of one merge step of a run: from when it entered merging, or, after a wait for its turn, from its first
 * merge command. It stands still while the run waits behind another merge, and a run that has sent no command has none
 * while it waits. With its machine offline it gets no turn, so a waiting run then counts from the later of the start of
 * the wait and the moment the machine was not heard any more. The time of the whole turn limits only what the run holds
 * (merge-queue.ts): a repo with slow checks must not fail each run again after a base merge.
 */
function timeOver(facts: Facts, merge: MergeFacts, online: boolean, clock: MergeClock): boolean {
  const { queued, first_requested_at: first } = merge;
  if (queued === undefined) return outOfTime(clock.now_ms - Date.parse(merge.since));
  const away = !online && outOfTime(clock.now_ms - Date.parse(silentSince(queued.at, clock.silent_since_ms)));
  if (first === undefined || (!online && queued.behind !== undefined)) return away;
  return outOfTime(turnUsedMs({ turn_since: first, turn_paused_at: facts.turn_paused_at, turn_paused_ms: facts.turn_paused_ms - (merge.paused_before ?? 0) }, clock.now_ms));
}

/**
 * What the server does now for a run in `merging`. ahead: the run whose merge of one of these projects comes first. repeat: the machine has just connected, so a command without its
 * answer goes out again with its first id: the runner then finishes the step it began and never starts a second one.
 */
export function mergeStep(run: Run, facts: Facts, inputs: AutomaticInputs | undefined, clock: MergeClock, repeat: boolean, ahead: Ahead = () => undefined): MergeStep {
  const merge = facts.merge;
  if (merge === undefined) return { kind: "leave", change: mergeStopped(run, facts, "the stored facts of the merge are missing") };
  const resultOnly = facts.lost_events > 0 && commandOpen(merge);
  const hold = automaticHold(run, facts, inputs, true, resultOnly && inputs?.result_only === true);
  if (hold !== null || inputs === undefined) return { kind: "leave", change: mergeStopped(run, facts, `the automatic merge is stopped: ${hold}`) };
  if (clock.overtaken === true && run.workspace !== undefined && !commandOpen(merge)) {
    return { kind: "leave", change: mergeStopped(run, facts, "another merge of BRT went into a repo of this run while it waited for its turn, and BRT cannot take a new base into a workspace run") };
  }
  if (timeOver(facts, merge, inputs.runner.online, clock)) return { kind: "leave", change: mergeTimedOut(run, facts, inputs.runner.online) };
  if (!inputs.runner.online) return { kind: "wait" };
  const built = mergeTargets(run, facts, inputs);
  if ("problem" in built) return { kind: "leave", change: mergeStopped(run, facts, `the automatic merge is stopped: ${built.problem}`) };
  if (commandOpen(merge)) {
    const request = merge.request as EventOf<"merge.requested">;
    if (JSON.stringify(request.repos) !== JSON.stringify(built.targets)) return { kind: "leave", change: mergeStopped(run, facts, "the automatic merge is stopped: its target changed after the command was sent") };
    return repeat ? { kind: "send", request, repeated: true, result_only: resultOnly } : { kind: "wait" };
  }
  // The preflight already knows that the runner cannot read the checks. Such a merge must not wait for a turn, and a
  // moved base would make it keep the turn through a recheck that cannot end in a merge.
  const unreadable = (facts.merge?.repos?.map((entry) => entry.repo) ?? [run.repo]).filter((repo) => inputs.checks_unreadable?.includes(repo));
  if (unreadable.length > 0 && !resultOnly) {
    return { kind: "leave", change: mergeStopped(run, facts, `the automatic merge is stopped: the login of the worker cannot read the checks of ${unreadable.join(", ")}. ${CHECKS_ACCESS_HELP} After the new login, run the preflight of the machine again`) };
  }
  // A question after lost events merges nothing, so it waits for nobody.
  const behind = resultOnly ? undefined : ahead(built.targets.map((target) => target.repo));
  if (behind !== undefined) return { kind: "queue", behind };
  if (clock.now_ms - Date.parse(merge.requested_at ?? merge.since) < clock.gap_ms) return { kind: "wait" };
  const request: EventOf<"merge.requested"> = {
    type: "merge.requested",
    command_id: `${run.id}:merge:${facts.merge_attempts}:${merge.requests + 1}`,
    kind: "delivery",
    attempt: facts.merge_attempts,
    repos: built.targets,
  };
  return { kind: "send", request, repeated: false, result_only: false };
}
