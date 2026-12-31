import {
  AUTO_DELIVERY_LIMITS,
  AutoDeliverySettings,
  COMMAND_SEEN,
  MergeTarget,
  ObjectId,
  REVERT,
  WORKSPACE_MERGE,
  RepoBinding,
  RevertBranch,
  RevertTitle,
  autoDeliveryDecision,
  changeRequestLink,
  changeRequestWords,
  cleanMerge,
  claimedProject,
  forgeProjectOf,
  forgeProjectText,
  mergeCodeText,
  sameForgeProject,
  type Command,
  type EventEnvelope,
  type EvidencePack,
  type ForgeProject,
  type RepoRemote,
  type Run,
  type RunRevert,
} from "@brt/protocol";
import type { Ahead } from "./merge-queue.ts";
import { EVENTS_LOST, MERGE_WAIT_MS, mergeOutcome, reasonWordsIn, silentSince, outOfTime, type AutomaticInputs, type MergeOutcome } from "./automatic.ts";
import { evidenceFromFacts } from "../runs/evidence.ts";
import type { EventOf, Facts } from "../runs/facts.ts";
import { commitTitle } from "../runs/titles.ts";

// The revert of an automatic delivery, as pure functions over the stored events and the inputs of now. The run stays
// what it is: nothing here reads or writes its state, its evidence or its delivery. revert-control.ts acts on it.

export type RevertFacts = {
  request: EventOf<"revert.requested">;
  requested_at: string;
  // The first answer of the runner to exactly this command.
  answer: EventOf<"revert.finished"> | undefined;
  // The server asks for no merge any more. The first one counts.
  held: string | undefined;
  // The last merge command, and the runner's first answer to exactly that command. question: sent after a loss, so it could merge nothing.
  merge: { request: EventOf<"merge.requested">; at: string; question: boolean; answer: EventOf<"merge.finished"> | undefined; answered_at: string | undefined } | undefined;
  merges: number;
  // The merge waited for another one of its forge project: behind that run now (undefined: its turn came).
  queued?: { behind: string | undefined; at: string };
  first_merge_at?: string;
  // When the server ended the automatic merge (held).
  held_at?: string;
  // The server lost events of the run.
  lost: boolean;
  // Without a loss always. After one: the runner has answered a merge command since.
  merge_known: boolean;
};

// url: the change request of the merge, which is not always the one of the run now.
function viewOf(run: Run, url: string | undefined): Run {
  const view = { ...run };
  if (url === undefined) delete view.pr_url;
  else view.pr_url = url;
  return view;
}

/**
 * One repo of a workspace run as every function below reads a run: with the merge, the change request and the revert of
 * that repo. A run on one repo is its own view. Never stored.
 */
export function revertView(run: Run, repo: string | undefined): Run | { problem: string } {
  if (run.workspace === undefined) {
    if (repo !== undefined) return { problem: "the run is on one repo, so the request names none" };
    const merge = cleanMerge(run);
    return merge === undefined || merge === run.merge ? run : viewOf({ ...run, merge }, merge.pr_url);
  }
  if (repo === undefined) return { problem: "the run changed several repos: name the repo to revert" };
  const cr = run.change_requests?.find((entry) => entry.repo === repo);
  if (cr?.merge?.state !== "merged") return { problem: `BRT did not merge a change of the repo ${repo} in this run` };
  const { delivered_commit, method, code, commit, at } = cr.merge;
  const view = viewOf({
    ...run,
    repo,
    delivered_by: "auto",
    merge: { state: "merged", delivered_commit, method, since: run.merge?.since ?? run.created_at, ...(code === undefined ? {} : { code }), ...(commit === undefined ? {} : { commit }), ...(at === undefined ? {} : { at }) },
  }, cr.merge.earlier === true ? cr.merge.pr_url : cr.url);
  delete view.revert;
  if (cr.revert !== undefined) view.revert = cr.revert;
  return view;
}

// The aliases with a revert, or one undefined for the revert of a run on one repo.
export const repoReverts = (run: Run): (string | undefined)[] =>
  run.workspace === undefined ? (run.revert === undefined ? [] : [undefined]) : (run.change_requests ?? []).flatMap((cr) => (cr.revert === undefined ? [] : [cr.repo]));

// The last request of the run with everything stored about it. Undefined: nobody asked for a revert. repo: of that repo of
// a workspace run.
export function revertFacts(events: Iterable<EventEnvelope>, repo?: string): RevertFacts | undefined {
  let facts: RevertFacts | undefined;
  let lost = false;
  for (const { origin, event, ts } of events) {
    if (origin === "orchestrator" && event.type === "log" && event.lost !== undefined) {
      lost = true;
      if (facts !== undefined) Object.assign(facts, { lost, merge_known: false });
    }
    if (origin === "orchestrator" && event.type === "revert.requested") {
      if (event.repo !== repo) continue;
      facts = { request: event, requested_at: ts, answer: undefined, held: undefined, merge: undefined, merges: 0, lost, merge_known: !lost };
    } else if (facts === undefined) {
      continue;
    } else if (origin === "orchestrator" && event.type === "revert.held") {
      if (event.command_id !== facts.request.command_id) continue;
      facts.held ??= event.reason;
      facts.held_at ??= ts;
    } else if (origin === "orchestrator" && event.type === "merge.requested" && event.kind === "revert") {
      if (repo !== undefined && (event.repos[0]?.branch !== facts.request.branch || event.repos[0].repo !== facts.request.project.path)) continue;
      facts.merge = { request: event, at: ts, question: facts.lost, answer: undefined, answered_at: undefined };
      facts.first_merge_at ??= ts;
      if (facts.queued !== undefined) facts.queued.behind = undefined;
      facts.merges += 1;
    } else if (origin === "orchestrator" && event.type === "merge.queued" && event.kind === "revert") {
      if (event.repo === repo) facts.queued = { behind: event.behind, at: ts };
    } else if (origin === "runner" && event.type === "revert.finished") {
      if (event.command_id === facts.request.command_id) facts.answer ??= event;
    } else if (origin === "runner" && event.type === "merge.finished" && event.kind === "revert") {
      const merge = facts.merge;
      if (merge === undefined || merge.answer !== undefined || event.command_id !== merge.request.command_id) continue;
      merge.answer = event;
      merge.answered_at = ts;
      facts.merge_known = true;
    }
  }
  return facts;
}

// Checks that failed end the wait of a revert at once: nothing pushes a new commit to its branch.
function outcomeOf(facts: RevertFacts): MergeOutcome | undefined {
  if (facts.merge?.answer === undefined) return undefined;
  const outcome = mergeOutcome(facts.merge.request, facts.merge.answer, facts.answer?.tree);
  return outcome.state === "waiting" && outcome.code === "checks_failed" ? { ...outcome, state: "refused" } : outcome;
}

const commandOpen = (facts: RevertFacts): boolean => facts.merge !== undefined && facts.merge.answer === undefined;

type Ended = Pick<RunRevert, "state"> & Partial<Pick<RunRevert, "reason" | "held" | "code" | "failed_step" | "merged_by" | "merged_commit" | "merged_at">>;

// What the forge said when the runner found the change request not open. "": the runner could not tell.
function notOpen(facts: RevertFacts): "merged" | "closed" | "" | undefined {
  const outcome = outcomeOf(facts);
  if (outcome?.state !== "refused" || outcome.code !== "not_open") return undefined;
  const said = facts.merge?.answer?.repos[0]?.change_request;
  return said === "merged" || said === "closed" ? said : "";
}

type Forge = Pick<RunRevert, "pr_state" | "pr_checked_at">;

// The later word of the forge: the last pr.status, or the answer to the merge command. The order in which the server got
// them counts, not the time in the event, which is the clock of the runner. `not_open` stored with the revert says that
// its answer counted already. Merged stays merged.
function forgeState(facts: RevertFacts, kept: RunRevert | undefined): Forge {
  const said = notOpen(facts);
  if (said === undefined || kept?.pr_state === "merged" || kept?.code === "not_open") return { pr_state: kept?.pr_state, pr_checked_at: kept?.pr_checked_at };
  return said === "" ? {} : { pr_state: said, pr_checked_at: new Date().toISOString() };
}

function ended(facts: RevertFacts, pr_state: RunRevert["pr_state"], url: string | undefined): Ended {
  const { answer, held } = facts;
  const outcome = outcomeOf(facts);
  if (outcome?.state === "merged") {
    const out: Ended = { state: "merged", merged_by: "brt" };
    if (outcome.commit !== undefined) out.merged_commit = outcome.commit;
    if (facts.merge?.answered_at !== undefined) out.merged_at = facts.merge.answered_at;
    if (outcome.code !== undefined) Object.assign(out, { code: outcome.code, reason: mergeCodeText(outcome.code) });
    return out;
  }
  const earlierCall = notOpen(facts) === "merged" && facts.merge?.answer?.repos[0]?.earlier_call === true;
  const unclear = commandOpen(facts) || outcome?.state === "unknown" || earlierCall;
  if (pr_state === "merged") return { state: "merged", merged_by: unclear ? "not_known" : "forge" };
  if (answer === undefined) return held === undefined ? { state: "making" } : { state: "failed", reason: `${held}. A revert may exist: look for the branch ${facts.request.branch} on the forge` };
  if (!answer.ok && url !== undefined) return { state: "open", reason: `the change request was opened, but the runner ${answer.failed_step === "record" ? "could not save its record" : "did not finish its work"}: ${answer.error ?? "no reason given"}` };
  if (!answer.ok) return { state: "failed", ...(answer.failed_step === undefined ? {} : { failed_step: answer.failed_step }), reason: answer.error ?? "the runner gave no reason" };
  const code = outcome?.code === undefined ? {} : { code: outcome.code };
  if (notOpen(facts) === "") return { state: "unknown", ...code, reason: "the runner found no open change request, and the forge did not say whether it was merged or closed" };
  if (outcome?.state === "refused" && outcome.code === COMMAND_SEEN && facts.lost) return { state: "open", held: true, ...code, reason: EVENTS_LOST };
  // The fixed text of this code speaks of the base commit of the run.
  if (outcome?.state === "refused") return { state: "open", ...code, reason: outcome.code === "base_moved" ? "the base branch moved after the revert was made" : mergeCodeText(outcome.code) };
  if (outcome?.state === "unknown") return { state: "unknown", ...code, reason: outcome.text ?? mergeCodeText(outcome.code ?? "merge_unconfirmed") };
  if (held === undefined) return { state: "waiting", ...code };
  return commandOpen(facts) ? { state: "unknown", held: true, reason: `${held}. ${facts.merge?.question === true ? "The runner was asked whether it merged the revert before the server lost events, and has not answered" : "A merge command was sent before and has no answer"}` } : { state: "open", held: true, ...code, reason: held };
}

// Run.revert from the stored events. What the forge said about the change request (pr_*) is kept from the run.
export function runRevert(run: Run, facts: RevertFacts): RunRevert {
  const { request, answer } = facts;
  const kept = run.revert?.attempt === request.attempt ? run.revert : undefined;
  const url = changeRequestLink(answer?.pr_url, request.project);
  const { pr_state, pr_checked_at } = forgeState(facts, kept);
  const out: RunRevert = {
    ...ended(facts, pr_state, url),
    attempt: request.attempt,
    requested_at: facts.requested_at,
    requested_by: request.actor,
    merge_commit: request.merge_commit,
    branch: request.branch,
  };
  if (url !== undefined) out.pr_url = url;
  if (out.state === "waiting" && facts.queued?.behind !== undefined) out.waits_for = facts.queued.behind;
  if (answer?.commit_sha !== undefined) out.commit = answer.commit_sha;
  if (pr_state !== undefined) out.pr_state = pr_state;
  if (kept?.pr_checks !== undefined) out.pr_checks = kept.pr_checks;
  if (kept?.pr_checks_unknown !== undefined) out.pr_checks_unknown = kept.pr_checks_unknown;
  if (pr_checked_at !== undefined) out.pr_checked_at = pr_checked_at;
  return out;
}

export type MachineNow = { id: string; name: string; enrolled_at: string; own_token: boolean; enabled: boolean; online: boolean; capabilities: readonly string[]; repo_remotes: readonly RepoRemote[] };

export type RevertInputs = {
  automatic: AutomaticInputs | undefined;
  // The machine of the run, from the machine table and its connection.
  machine: MachineNow | undefined;
  // What the repo was bound to until its automatic delivery was switched off (Store.lastRepoBinding).
  last_binding: unknown;
};

export const BY_HAND = "revert by hand on the forge";

/**
 * Which forge project the runner of the run may make the revert in now, or why it may not. The machine must be bound to the
 * repo as it was enrolled. Switching the repo off removes the binding, and a revert is still made then: so the binding of that moment
 * counts, never one a machine was taken out of before.
 */
export function revertMaker(run: Run, facts: Facts, inputs: RevertInputs): { project: ForgeProject } | { problem: string; advice?: string } {
  const settings = AutoDeliverySettings.safeParse(inputs.automatic === undefined ? undefined : (inputs.automatic.policy.settings ?? { repos: {}, workspaces: {} }));
  if (!settings.success) return { problem: "the setting of automatic delivery cannot be read" };
  const entry = Object.hasOwn(settings.data.repos, run.repo) ? settings.data.repos[run.repo] : undefined;
  const last = RepoBinding.safeParse(inputs.last_binding);
  const binding = entry?.binding ?? (entry?.enabled !== true && last.success ? last.data : undefined);
  const { machine } = inputs;
  if (binding === undefined) return { problem: `the repo ${run.repo} is not bound to a forge project and machines` };
  if (machine === undefined) return { problem: "the machine of the run is gone" };
  if (!machine.own_token || !binding.machines.some((m) => m.id === machine.id && m.enrolled_at === machine.enrolled_at)) {
    return { problem: `the machine ${machine.name}, which delivered the run, is not bound to the repo ${run.repo}` };
  }
  const claimed = claimedProject(facts.delivery_claims, run.repo);
  if (claimed === null || !sameForgeProject(claimed, binding.project)) return { problem: `the repo ${run.repo} is bound to another forge project than the one of the delivery` };
  if (!machine.online || !machine.enabled) return { problem: "No bound machine is online", advice: `${BY_HAND}, or try again later. The machine ${machine.name} delivered the run and makes its revert` };
  const needed = [REVERT, "merge", ...(run.workspace === undefined ? [] : [WORKSPACE_MERGE])];
  if (needed.some((capability) => !machine.capabilities.includes(capability))) return { problem: `the runner of the machine ${machine.name} is too old to make a revert`, advice: `update it, or ${BY_HAND}` };
  const reported = machine.repo_remotes.filter((r) => r.alias === run.repo);
  const now = reported.length === 1 ? forgeProjectOf(reported[0]) : null;
  if (now === null || !sameForgeProject(now, binding.project)) return { problem: `the machine ${machine.name} does not report ${forgeProjectText(binding.project)} as the project of ${run.repo} now` };
  return { project: binding.project };
}

// Workspace runs: each repo counts its own attempts, so its alias is part of every command id.
export const revertKey = (run: Run): string => (run.workspace === undefined ? "" : `${run.repo}:`);

export type RevertPlan = { merge_commit: string; delivered_commit: string; branch: string; title: string };

// What would be reverted, and under which names. Only an automatic merge that is known and clean has one.
export function revertPlan(run: Run, facts: Facts): RevertPlan | { problem: string } {
  if (run.delivered_by !== "auto" && cleanMerge(run) === undefined) return { problem: "only a run that was delivered automatically can be reverted here" };
  // A run that was delivered automatically has ended. Any other can be at work again.
  if ((run.workspace !== undefined || run.delivered_by !== "auto") && !["needs_attention", "to_evaluate", "delivered", "discarded", "failed"].includes(run.state)) return { problem: `the run is ${run.state}: wait until it ends or needs you` };
  const commit = ObjectId.safeParse(run.merge?.state === "merged" && run.merge.code === undefined ? run.merge.commit : undefined);
  if (!commit.success) return { problem: `the merge commit of the delivery is not known: ${BY_HAND}` };
  const delivered_commit = ObjectId.safeParse(run.merge?.delivered_commit);
  if (!delivered_commit.success) return { problem: `the delivered commit is not known: ${BY_HAND}` };
  const delivered = facts.delivered_title ?? commitTitle(run, facts);
  const ticket = run.ticket?.key ?? (facts.ticket === undefined ? undefined : `${facts.ticket.ticket_key}-${facts.ticket.number}`);
  // Quotes of the subject would end the quotes around it.
  const title = RevertTitle.safeParse(delivered === undefined ? undefined : `chore(${ticket}): revert "${delivered.replaceAll('"', "'")}"`);
  const branch = RevertBranch.safeParse(`chore/${ticket}-revert-${commit.data.slice(0, 7)}`);
  if (!title.success || !branch.success) return { problem: `the ticket of the run gives no valid branch or title: ${BY_HAND}` };
  return { merge_commit: commit.data, delivered_commit: delivered_commit.data, branch: branch.data, title: title.data };
}

// Fixed text and ids only: no name of a person and no text of an agent.
export function revertBody(run: Run, request: Pick<EventOf<"revert.requested">, "merge_commit">): string {
  const { long } = changeRequestWords(run.forge);
  return [
    `This reverts the automatic delivery of BRT run ${run.id}.`,
    "",
    `- Reverted merge commit: ${request.merge_commit}`,
    ...(run.pr_url === undefined ? [] : [`- Reverted ${long}: ${run.pr_url}`]),
    "",
    "The delivery was merged without a person. A person asked for this revert.",
    `BRT merges this ${long} when the checks of the forge pass, unless automatic delivery is stopped or switched off, or the server lost events of the run. Then a person merges it.`,
    "",
  ].join("\n");
}

// run: the view of the repo.
export const revertCommand = (run: Run, request: EventOf<"revert.requested">): Extract<Command, { type: "change_request.revert" }> => ({
  type: "change_request.revert",
  run_id: run.id,
  command_id: request.command_id,
  repo: run.repo,
  project: request.project,
  merge_commit: request.merge_commit,
  delivered_commit: request.delivered_commit,
  branch: request.branch,
  title: request.title,
  body: revertBody(run, request),
  ...(run.workspace === undefined ? {} : { per_repo: true as const }),
});

// The levels of a revert in a workspace run are those of its own repo, of the workspace and of the projects, whatever the
// run changes now.
function revertPack(run: Run, facts: Facts): EvidencePack {
  const pack = evidenceFromFacts(run, facts);
  if (run.workspace === undefined) return pack;
  const own = pack.repos?.find((r) => r.repo === run.repo) ?? { repo: run.repo, gates_configured: false, changed_during_gates: [] };
  return { ...pack, repos: [own], trees: [{ repo: run.repo, tree: own.tree ?? "" }] };
}

/**
 * Why the server must not ask for the merge of the revert now, or null. The setting of now decides, with the checks of the
 * delivery decision about it: the stop, the login, the repo level with its binding, every project level, the runner and
 * the forge. It is read at the request and before each merge command. lostAllowed: only to ask what is merged already.
 */
export function revertHold(run: Run, facts: Facts, inputs: AutomaticInputs | undefined, lostAllowed = false): string | null {
  if (inputs === undefined) return "the setting of automatic delivery could not be read";
  let now: ReturnType<typeof autoDeliveryDecision>;
  try {
    now = autoDeliveryDecision({ run, pack: revertPack(run, facts), person_acted: false, person: undefined, policy: inputs.policy, runner: { online: inputs.runner.online, can_merge: inputs.runner.can_merge } });
  } catch {
    return "the setting of automatic delivery could not be checked";
  }
  for (const id of ["setting", "runner"] as const) {
    // No command goes to a machine that is offline: the revert waits for it.
    if (id === "runner" && !inputs.runner.online) continue;
    const check = now.checks.find((c) => c.id === id);
    if (check?.ok !== true) return reasonWordsIn(run, id, check?.reasons[0]);
  }
  if (inputs.acting !== true) return "the server does not run with BRT_AUTO_DELIVERY=on";
  if (facts.lost_events > 0 && !lostAllowed) return EVENTS_LOST;
  return null;
}

// The commit, its base and its tree come only from the runner's answer to the revert command. The limits are the stricter
// of the decision and the setting of now.
export function revertTarget(run: Run, facts: Facts, revert: RevertFacts, inputs: AutomaticInputs): { target: MergeTarget } | { problem: string } {
  const settings = AutoDeliverySettings.safeParse(inputs.policy.settings);
  const entry = settings.success && Object.hasOwn(settings.data.repos, run.repo) ? settings.data.repos[run.repo] : undefined;
  const limits = (facts.decision?.policy?.limits ?? []).filter((l) => l.repo === (run.workspace === undefined ? undefined : run.repo));
  const limit = limits.length === 1 ? limits[0] : undefined;
  if (revert.answer?.branch !== revert.request.branch) return { problem: "the runner answered with another branch" };
  const strictest = (a: number | undefined, b: number | undefined): number => Math.min(a ?? Number.NaN, b ?? Number.NaN);
  const paths = [...new Set([...(limit?.protected_paths ?? []), ...(entry?.protected_paths ?? [])])];
  if (paths.length > AUTO_DELIVERY_LIMITS.protectedPaths) return { problem: `the old and the new protected paths together are more than ${AUTO_DELIVERY_LIMITS.protectedPaths}` };
  const parsed = MergeTarget.safeParse({
    repo: revert.request.project.path,
    branch: revert.request.branch,
    commit_sha: revert.answer.commit_sha,
    base_sha: revert.answer.base_sha,
    method: "merge",
    require_protection: (run.workspace === undefined ? facts.decision?.forge_protection : facts.decision?.forge_protection_claims?.find((c) => c.repo === run.repo)?.state) === "protected",
    limits: { max_changed_lines: strictest(limit?.max_changed_lines, entry?.max_changed_lines), max_files: strictest(limit?.max_files, entry?.max_files), protected_paths: paths },
  });
  if (!parsed.success) return { problem: `the stored facts give no valid merge command (${parsed.error.issues[0]?.path.join(".") ?? "unknown"})` };
  return { target: parsed.data };
}

const MINUTES = MERGE_WAIT_MS / 60_000;

function timedOut(facts: RevertFacts, online: boolean): string {
  const code = outcomeOf(facts)?.code;
  if (!online) return `no bound machine was online to merge it in ${MINUTES} minutes`;
  if (code === "no_checks") return `no check of the forge ran on its commit in ${MINUTES} minutes`;
  if (code === "checks_pending") return `the checks of the forge did not finish in ${MINUTES} minutes`;
  return `it was not merged in ${MINUTES} minutes${code === undefined ? "" : ` (last answer: ${mergeCodeText(code)})`}`;
}

export type RevertStep =
  | { kind: "wait" }
  // The revert command again, with its first id.
  | { kind: "make" }
  | { kind: "merge"; request: EventOf<"merge.requested">; repeated: boolean; result_only: boolean }
  | { kind: "hold"; reason: string }
  // Another merge of the forge project comes first.
  | { kind: "queue"; behind: string };

// answered_ms: when this server process learned of the revert commit. repeat: the machine has just connected.
export type RevertClock = { now_ms: number; gap_ms: number; answered_ms: number; silent_since_ms?: number };

// From the request. One that waited for its turn: from its first merge command, and with its machine offline as a
// delivery. The time behind another merge is not taken out: a sent revert goes before the others, so it meets that only
// after its machine was away.
function revertTimeOver(revert: RevertFacts, online: boolean, clock: RevertClock): boolean {
  const { queued, first_merge_at: first } = revert;
  if (queued === undefined) return outOfTime(clock.now_ms - Date.parse(revert.requested_at));
  const away = !online && outOfTime(clock.now_ms - Date.parse(silentSince(queued.at, clock.silent_since_ms)));
  if (!online && queued.behind !== undefined) return away;
  if (first === undefined) return away;
  return outOfTime(clock.now_ms - Date.parse(first));
}

/**
 * What the server does now for the revert of a run: nothing, one command, or the end of its automatic merge. Nothing follows
 * a stored hold, an answer that ended the merge, or a change request that the forge shows as merged or closed.
 */
export function revertStep(run: Run, facts: Facts, revert: RevertFacts, inputs: RevertInputs, clock: RevertClock, repeat: boolean, ahead: Ahead = () => undefined): RevertStep {
  // A held revert is never in these two states (ended).
  const state = runRevert(run, revert).state;
  if (state !== "making" && state !== "waiting") return { kind: "wait" };
  const late = revertTimeOver(revert, inputs.automatic?.runner.online === true, clock);
  if (state === "making") {
    if (late) return { kind: "hold", reason: `the runner did not answer in ${MINUTES} minutes` };
    if (!repeat) return { kind: "wait" };
    const maker = revertMaker(run, facts, inputs);
    return "problem" in maker ? { kind: "hold", reason: maker.problem } : { kind: "make" };
  }
  if (run.revert?.pr_state === "closed") return { kind: "hold", reason: "it was closed on the forge" };
  const { automatic } = inputs;
  if (revert.request.held !== undefined) return { kind: "hold", reason: revert.request.held };
  const { merge } = revert;
  // The runner can have merged the revert after the copy that the server was restored from, so it is asked once.
  const hold = revertHold(run, facts, automatic, automatic?.result_only === true && !revert.merge_known);
  if (hold !== null || automatic === undefined) return { kind: "hold", reason: hold ?? "the setting of automatic delivery could not be read" };
  // Also when it was started again since: the person who stopped it did not see this revert go on.
  if (automatic.settings_line !== revert.request.settings_line) return { kind: "hold", reason: "automatic delivery was stopped, or switched off for the repo, the machine or a project of the run, after the revert was asked for" };
  if (late) return { kind: "hold", reason: timedOut(revert, automatic.runner.online) };
  if (!automatic.runner.online) return { kind: "wait" };
  // The machine can be back with an older runner, or with another repo behind the alias.
  const maker = revertMaker(run, facts, inputs);
  if ("problem" in maker) return { kind: "hold", reason: maker.problem };
  const built = revertTarget(run, facts, revert, automatic);
  if ("problem" in built) return { kind: "hold", reason: built.problem };
  if (merge !== undefined && merge.answer === undefined) {
    if (JSON.stringify(merge.request.repos) !== JSON.stringify([built.target])) return { kind: "hold", reason: "the target of the merge changed after the command was sent" };
    return repeat ? { kind: "merge", request: merge.request, repeated: true, result_only: revert.lost } : { kind: "wait" };
  }
  // A question after lost events merges nothing, so it waits for nobody.
  const behind = revert.lost ? undefined : ahead([built.target.repo]);
  if (behind !== undefined) return { kind: "queue", behind };
  const last = Math.max(clock.answered_ms, merge === undefined ? 0 : Date.parse(merge.at));
  if (!revert.lost && clock.now_ms - last < clock.gap_ms) return { kind: "wait" };
  const { attempt } = revert.request;
  return { kind: "merge", repeated: false, result_only: revert.lost, request: { type: "merge.requested", command_id: `${run.id}:revert-merge:${revertKey(run)}${attempt}:${revert.merges + 1}`, kind: "revert", attempt, repos: [built.target] } };
}
