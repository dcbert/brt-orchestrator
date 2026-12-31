import { BUILTIN_PROTECTED_PATHS, COMMAND_SEEN, MERGE_LIMITS, changeRequestNumber, judgePath, type Command, type Event, type KnownMergeRepoState, type KnownMergeState, type MergeKind, type MergeRepoResult, type MergeTarget } from "@brt/protocol";
import { ForgeRefusedError, type ChangeRequestFacts, type ChangedFiles, type Forge, type MergeReader, type MergedCommit } from "../forge/adapters.ts";
import type { DeliveryProgress } from "./deliver.ts";
import type { RepoRecord, TicketRecord } from "../runs/run-record.ts";
import { forgeText } from "../forge/github-merge.ts";
import { GITLAB_MERGE_VERIFIED } from "../forge/gitlab-merge.ts";

export type MergeFinished = Extract<Event, { type: "merge.finished" }>;

// What the run record keeps of the merge of one delivered commit. started: saved right before the merge call; from then
// on every command reads the forge first (see mergeRun). forge_refused: the last call ended with a refusal the forge
// stated itself. base_branch and tree: what the call was judged against, for the checks after a merge on a later
// command. unproven: a call that started may have merged, although the forge showed the change request closed after it.
// result: kept once merged; a later command for the same commit answers it.
export interface MergeProgress {
  kind: MergeKind;
  project: string;
  commit_sha: string;
  started?: true;
  forge_refused?: true;
  // The merge call itself ended with success, so brt merged what the forge shows merged at this commit.
  accepted?: true;
  unproven?: true;
  base_branch?: string;
  tree?: string;
  result?: MergeRepoResult;
}

export interface LastMerge {
  id: string;
  key: string;
  event?: MergeFinished;
}

export interface MergeRepoInput {
  target: MergeTarget;
  // From the run record: the run's base branch and the tree of the delivered commit.
  base_branch: string;
  tree: string;
  // The number of the change request this runner delivered to. Another one of the same branch is never merged.
  number?: number | undefined;
  // Absent when the target was refused before (refused is then set).
  forge?: Forge;
  progress: MergeProgress;
  // Set when the runner refuses the target before it reads anything (it did not deliver it, its forge is unknown).
  refused?: { code: string; error: string };
}

export interface MergeOptions {
  // Saves the run record; false when it could not.
  save: () => boolean;
  // Aborted: no merge call starts any more.
  signal?: AbortSignal;
  // Asked before the reads and before each merge call: a reason when the run is not to be trusted any more, else null.
  untrusted?: () => string | null;
  gitlab_verified?: boolean;
}

export type MergeCommand = Extract<Command, { type: "change_request.merge" }>;

// Names the targets of a command, so a command sent again after a restart is known as the same one.
export const mergeKey = (command: MergeCommand): string =>
  JSON.stringify([command.kind, command.repos.map((r) => [r.repo.toLowerCase(), r.branch, r.commit_sha, r.base_sha, r.method])]);

const mergeAttempt = (id: string | undefined): number | undefined => {
  const n = /:(?:revert-)?merge:(?:.*:)?(\d+):\d+$/.exec(id ?? "")?.[1];
  return n === undefined ? undefined : Number(n);
};

// The answer to a merge command whose id was used for another one: what is merged at its commits, and no merge call.
export async function mergeSeen(command: MergeCommand, inputs: readonly MergeRepoInput[], options: MergeOptions, last: LastMerge | undefined): Promise<MergeFinished> {
  const error = "the runner has already seen this merge command, or a later one";
  const event = await mergeRun(command.kind, inputs.map((input) => ({ ...input, refused: input.refused ?? { code: COMMAND_SEEN, error } })), options, command.command_id);
  const last_attempt = event.repos.some((r) => r.code === COMMAND_SEEN) ? mergeAttempt(last?.id) : undefined;
  return last_attempt === undefined ? event : { ...event, last_attempt };
}

// GitHub and GitLab find a project whatever the case of its path.
export const sameProject = (a: string, b: string, forge: string | undefined): boolean => ((forge ?? "github") === "github" || forge === "gitlab" ? a.toLowerCase() === b.toLowerCase() : a === b);

const delivered = (progress: DeliveryProgress | undefined, commit: string): boolean =>
  progress?.finished?.ok === true && progress.finished.commit_sha === commit && progress.commit_sha === commit && progress.pushed === true;

/**
 * The inputs of mergeRun, from the run record only: each target must be a change request this runner delivered for this
 * run, at its last delivered commit, on the run's base commit and branch, in the project of the run's own record.
 * Anything else is refused with not_delivered before the forge is asked. A revert has a record of its own (revertInputs in
 * revert.ts), so every revert target is refused here.
 */
export async function mergeInputs(record: TicketRecord, command: MergeCommand, forgeOf: (repo: RepoRecord | null) => Promise<Forge | { error: string }>): Promise<MergeRepoInput[]> {
  const merges = record.merges ?? [];
  return Promise.all(
    command.repos.map(async (target, index): Promise<MergeRepoInput> => {
      const stored = merges.find((m) => m.kind === command.kind && m.commit_sha === target.commit_sha && sameProject(m.project, target.repo, record.forge));
      // Kept in the record only for a target the runner may merge: a refused command stores nothing.
      const progress = stored ?? { kind: command.kind, project: target.repo, commit_sha: target.commit_sha };
      const repo = record.repos?.find((r) => sameProject(r.project, target.repo, record.forge)) ?? null;
      // A call already started is read on the forge whatever this command is, so the refusal keeps the forge.
      const refused = async (error: string, code = "not_delivered"): Promise<MergeRepoInput> => {
        const plain: MergeRepoInput = { target, base_branch: record.base_branch, tree: "", progress, refused: { code, error } };
        if (stored?.started !== true) return plain;
        const forge = await forgeOf(repo);
        return "error" in forge ? plain : { ...plain, forge };
      };
      const refuse = (error: string, code?: string): Promise<MergeRepoInput> => refused(error, code);
      if (command.kind === "revert") return refuse("a revert is not in the record of the delivery");
      if (record.repos !== undefined && repo === null) return refuse(`${target.repo} is not a repo of run ${record.run_id}`);
      if (record.repos === undefined && (index > 0 || !sameProject(record.project, target.repo, record.forge))) return refuse(`run ${record.run_id} delivered to ${record.project} only`);
      const progressOf = repo === null ? record.delivery : repo.delivery;
      const base = repo === null ? { sha: record.base_sha, branch: record.base_branch } : { sha: repo.base_sha, branch: repo.base_branch };
      if (target.branch !== record.branch) return refuse(`the run branch is ${record.branch}, not ${target.branch}`);
      if (!delivered(progressOf, target.commit_sha)) return refuse(`commit ${target.commit_sha} is not the last commit this runner delivered for run ${record.run_id}`);
      if (target.base_sha !== base.sha) return refuse(`the base commit of the run is ${base.sha}, not ${target.base_sha}`);
      const forge = await forgeOf(repo);
      if ("error" in forge) return { target, base_branch: base.branch, tree: "", progress, refused: { code: "forge_unsupported", error: forge.error } };
      if (stored === undefined) (record.merges ??= []).push(progress);
      return { target, base_branch: base.branch, tree: progressOf?.tree ?? "", number: changeRequestNumber(progressOf?.pr_url), forge, progress };
    }),
  );
}

const WAIT = new Set(["no_checks", "checks_pending", "checks_failed", "mergeable_unknown"]);

class Stop extends Error {
  readonly code: string;
  readonly extra: Partial<MergeRepoResult>;
  constructor(code: string, error: string, extra: Partial<MergeRepoResult> = {}) {
    super(error);
    this.code = code;
    this.extra = extra;
  }
}

const text = (err: unknown): string => forgeText(err instanceof Error ? err.message : String(err), MERGE_LIMITS.error);

function result(input: MergeRepoInput, state: KnownMergeRepoState, fields: Partial<MergeRepoResult> = {}): MergeRepoResult {
  const out: MergeRepoResult = { repo: input.target.repo, commit_sha: input.target.commit_sha, state, ...fields };
  if (out.error !== undefined) out.error = forgeText(out.error, MERGE_LIMITS.error);
  return out;
}

const stopped = (input: MergeRepoInput, err: Stop, seen: Partial<MergeRepoResult>): MergeRepoResult =>
  result(input, WAIT.has(err.code) ? "waiting" : "refused", { ...seen, ...err.extra, code: err.code, error: err.message });

const refusedBy = (input: MergeRepoInput, err: unknown, seen: Partial<MergeRepoResult>): MergeRepoResult =>
  err instanceof Stop ? stopped(input, err, seen) : result(input, "refused", { ...seen, code: "unreadable", error: text(err) });

// What a change request that is not open says. earlierCall: a merge call of this runner may have merged it.
export function notOpenWords(change: ChangeRequestFacts, baseBranch: string, earlierCall: boolean): Pick<MergeRepoResult, "change_request" | "head_sha_now" | "other_base" | "earlier_call"> {
  if (change.state !== "merged") return { change_request: change.state };
  return {
    change_request: change.state,
    head_sha_now: change.head_sha,
    ...(change.base_branch === baseBranch ? {} : { other_base: forgeText(change.base_branch, 100) }),
    ...(earlierCall ? { earlier_call: true } : {}),
  };
}

const notOpen = (change: ChangeRequestFacts, baseBranch: string, earlierCall: boolean): Stop =>
  new Stop("not_open", `the change request is ${change.state}`, notOpenWords(change, baseBranch, earlierCall));

// The files of the change on the forge against the size limit and the protected paths, built-in ones included.
function judgeFiles(input: MergeRepoInput, files: ChangedFiles, seen: Partial<MergeRepoResult>): void {
  const { limits } = input.target;
  const lines = files.files.reduce((sum, file) => sum + file.changed_lines, 0);
  seen.changes = { files: files.files.length, changed_lines: lines };
  if (files.files.length > limits.max_files || lines > limits.max_changed_lines) {
    throw new Stop("too_large", `the change on the forge has ${files.files.length} files and ${lines} changed lines; the limit is ${limits.max_files} files and ${limits.max_changed_lines} lines`);
  }
  if (!files.complete) throw new Stop("unreadable", "the forge did not list every changed file");
  const binary = files.files.filter((file) => file.binary).map((file) => file.path);
  if (binary.length > 0) {
    throw new Stop("binary_file", `the change on the forge touches ${binary.length === 1 ? "a file" : `${binary.length} files`} with no text diff, which may be binary: a person approves it`, {
      paths: binary.slice(0, MERGE_LIMITS.paths).map((path) => forgeText(path, MERGE_LIMITS.path)),
    });
  }
  const globs = [...BUILTIN_PROTECTED_PATHS, ...limits.protected_paths];
  const hits: string[] = [];
  for (const file of files.files) {
    const paths = [file.path, ...(file.old_path === undefined ? [] : [file.old_path])];
    if ((file.renamed && file.old_path === undefined) || paths.some((path) => judgePath(path, globs).protected)) hits.push(...paths);
  }
  if (hits.length > 0) {
    const named = [...new Set(hits)].slice(0, MERGE_LIMITS.paths).map((path) => forgeText(path, MERGE_LIMITS.path));
    throw new Stop("protected_path", `the change on the forge touches ${hits.length === 1 ? "a protected path" : "protected paths"}`, { paths: named });
  }
}

// The change request is open, as the runner delivered it, and targets the base branch of the run.
function asDelivered(input: MergeRepoInput, change: ChangeRequestFacts | null): ChangeRequestFacts {
  const { target } = input;
  if (change === null) throw new Stop("not_open", "no change request has the run branch of the project itself as its head");
  if (change.state !== "open") throw notOpen(change, input.base_branch, input.progress.unproven === true);
  if (change.head_sha !== target.commit_sha) throw new Stop("head_moved", `the head of the change request is ${change.head_sha}, not the delivered commit`);
  if (change.draft) throw new Stop("draft", "the change request is a draft");
  if (change.base_branch !== input.base_branch) throw new Stop("base_branch_differs", `the change request targets ${forgeText(change.base_branch, 100)}, not ${input.base_branch}`);
  if (change.auto_merge) throw new Stop("auto_merge_on", "the forge's own automatic merge is set on the change request");
  return change;
}

function sameBase({ target, base_branch }: MergeRepoInput, now: string): void {
  if (now !== target.base_sha) throw new Stop("base_moved", `the base branch ${base_branch} is at ${now}, not at ${target.base_sha}`, { base_sha_now: now });
}

// Right before a merge call: both reads at the same time, so that little time is left between them and the call.
async function readAgain(input: MergeRepoInput, reader: MergeReader): Promise<ChangeRequestFacts> {
  const [change, base] = await Promise.allSettled([reader.changeRequest(input.number), reader.baseHead(input.base_branch)]);
  if (change.status === "rejected") throw change.reason;
  const now = asDelivered(input, change.value);
  if (base.status === "rejected") throw base.reason;
  sameBase(input, base.value);
  return now;
}

// m1 to m5 and the files, read from the forge now. Returns the change request to merge, or throws a Stop. A refusal is
// found before a wait: a change request that waits for its checks and has a conflict is refused at once.
async function check(input: MergeRepoInput, reader: MergeReader, seen: Partial<MergeRepoResult>): Promise<ChangeRequestFacts> {
  const { target } = input;
  const change = asDelivered(input, await reader.changeRequest(input.number));
  sameBase(input, await reader.baseHead(input.base_branch));
  const queue = await reader.mergeQueue(input.base_branch);
  if (queue === true) throw new Stop("merge_queue", "the base branch uses a merge queue, where a merge call only queues the change request");
  if (queue === "unreadable") seen.rules_unreadable = true;
  const method = await reader.methodProblem(target.method);
  if (method !== null) throw new Stop("method_differs", method);
  seen.protection = await reader.protection();
  if (target.require_protection && !(seen.protection.state === "protected" && seen.protection.branch === input.base_branch)) {
    throw new Stop("no_protection", `the base branch must be protected with a required check, and the forge read is ${seen.protection.state}`);
  }
  if (change.mergeable === "conflict") throw new Stop("conflict", "the forge says the change request has a conflict with its base branch");
  if (change.review === "required") throw new Stop("review_required", "a review that the forge requires is missing or asks for changes");
  if (change.blocked !== undefined) throw new Stop("forge_refused", change.blocked);
  judgeFiles(input, await reader.changedFiles(target.base_sha, target.commit_sha), seen);
  const checks = await reader.checks(target.commit_sha);
  seen.checks = checks;
  const suites = checks.suites_pending ?? 0;
  if (checks.total === 0 && suites === 0) throw new Stop("no_checks", "the forge has no check on the delivered commit");
  if (checks.failed > 0) throw new Stop("checks_failed", `${checks.failed} of ${checks.total} checks of the forge did not pass`);
  if ((checks.suites_failed ?? 0) > 0) throw new Stop("checks_failed", `${checks.suites_failed} check ${checks.suites_failed === 1 ? "suite" : "suites"} of the forge on the delivered commit did not pass`);
  if (checks.pending > 0 || checks.passed !== checks.total) throw new Stop("checks_pending", `${checks.pending} of ${checks.total} checks of the forge have not finished`);
  if (suites > 0) throw new Stop("checks_pending", `${suites} check ${suites === 1 ? "suite" : "suites"} of the forge on the delivered commit ${suites === 1 ? "has" : "have"} not completed`);
  if (change.mergeable === "unknown") throw new Stop("mergeable_unknown", "the forge has not computed yet whether the change request can be merged");
  return change;
}

// Parent 1 must be the base that m2 saw and, for a merge commit, parent 2 the delivered commit; the tree must be the
// delivered tree. Otherwise the forge merged something else than what the gates and the checks judged.
function judgeMerged(input: MergeRepoInput, merged: MergedCommit, into: string): MergeRepoResult {
  const { target } = input;
  const expected = target.method === "squash" ? [target.base_sha] : [target.base_sha, target.commit_sha];
  const fields: Partial<MergeRepoResult> = { method: target.method, merge_commit_sha: merged.sha, parents: merged.parents.slice(0, MERGE_LIMITS.parents) };
  if (merged.tree !== undefined) fields.tree = merged.tree;
  // The forge does not refuse a merge call when the base branch was changed right before it, and that branch can be at the
  // same commit.
  if (into !== input.base_branch) {
    const other_base = forgeText(into, 100);
    return result(input, "merged", { ...fields, code: "merged_other_base", other_base, error: `the change request was merged into ${other_base}, not into ${input.base_branch}` });
  }
  if (merged.parents.length !== expected.length || merged.parents.some((parent, i) => parent !== expected[i])) {
    return result(input, "merged", { ...fields, code: "merged_other_base", error: "the parents of the merge commit are not the base commit and the delivered commit" });
  }
  if (merged.tree === undefined) return result(input, "merged", { ...fields, code: "merged_unverified", error: "the forge does not give the tree of the merge commit" });
  if (merged.tree !== input.tree) return result(input, "merged", { ...fields, code: "merged_other_base", error: "the tree of the merge commit is not the delivered tree" });
  return result(input, "merged", fields);
}

type Checked = { input: MergeRepoInput; reader: MergeReader; seen: Partial<MergeRepoResult> };

function readerOf(input: MergeRepoInput, options: MergeOptions): MergeReader {
  const forge = input.forge;
  if (input.target.method === "rebase") throw new Stop("method_unsupported", "the runner merges with a merge commit or a squash, never with a rebase");
  if (forge?.mergeState === undefined || forge.merge === undefined) throw new Stop("forge_unsupported", `the runner cannot merge on the forge ${forge?.name ?? "of this run"}`);
  if (forge.name === "gitlab" && !(options.gitlab_verified ?? GITLAB_MERGE_VERIFIED)) throw new Stop("gitlab_not_verified", "merging is not verified for GitLab yet");
  return forge.mergeState(input.target.repo, input.target.branch);
}

/**
 * The merge step for every repo of one command: first every check of every repo, from the forge; when one repo waits or
 * is refused, nothing is merged. Then one merge call per repo, in the given order, each bound to its delivered commit;
 * the first one that does not end in a clean merge stops the rest. Before each call the change request and the base branch
 * of every repo that is not merged yet are read again, because a person can act on any of them during the calls before.
 * A repo merged by an earlier try is not read again.
 */
export async function mergeRun(kind: MergeKind, inputs: readonly MergeRepoInput[], options: MergeOptions, commandId?: string): Promise<MergeFinished> {
  const out = new Map<MergeRepoInput, MergeRepoResult>();
  const ready: Checked[] = [];
  const untrusted = options.untrusted?.() ?? null;
  for (const input of inputs) {
    const done = input.progress.result;
    if (done?.state === "merged" && done.commit_sha === input.target.commit_sha) {
      out.set(input, done);
      continue;
    }
    const seen: Partial<MergeRepoResult> = { method: input.target.method };
    try {
      if (input.progress.started === true) {
        // An earlier call may have merged, also when this command is refused or the run is not trusted now: read the
        // forge (GET only) before any other answer.
        const after = await afterStarted(input, options, seen);
        if (after !== null) {
          out.set(input, after);
          continue;
        }
      }
      if (input.refused !== undefined) throw new Stop(input.refused.code, input.refused.error);
      if (untrusted !== null) throw new Stop("run_untrusted", untrusted);
      const reader = readerOf(input, options);
      await check(input, reader, seen);
      ready.push({ input, reader, seen });
    } catch (err) {
      out.set(input, refusedBy(input, err, seen));
    }
  }
  // Only a clean merge lets the others go on: a result with a code (merged_other_base, merged_unverified) stops them
  // on every later command too, as it did the first time.
  const blocked = inputs.some((input) => out.has(input) && !clean(out.get(input)));
  if (blocked) {
    for (const { input, seen } of ready) out.set(input, result(input, "not_tried", { ...seen, code: "other_repo", error: "another repo of the delivery stopped the merge first" }));
    return finished(kind, inputs, out, commandId);
  }
  let halted: string | null = null;
  for (const [i, { input, reader, seen }] of ready.entries()) {
    let change: ChangeRequestFacts | undefined;
    if (halted === null) {
      const left = ready.slice(i);
      const again = await Promise.allSettled(left.map((r) => readAgain(r.input, r.reader)));
      for (const [k, read] of again.entries()) {
        const { input: other, seen: before } = left[k] as Checked;
        if (read.status === "rejected") out.set(other, refusedBy(other, read.reason, before));
      }
      const stops = left.filter((r) => out.has(r.input)).map((r) => `repo ${r.input.target.repo} ended with ${out.get(r.input)?.code}`);
      if (stops.length > 0) halted = `not merged: ${stops.join(", ")}`;
      else change = (again[0] as PromiseFulfilledResult<ChangeRequestFacts>).value;
    }
    if (out.has(input)) continue;
    if (halted !== null || change === undefined) {
      out.set(input, result(input, "not_tried", { ...seen, code: "other_repo", error: halted ?? "" }));
      continue;
    }
    const merged = await mergeOne(input, reader, change, seen, options);
    out.set(input, merged);
    if (!clean(merged)) halted = `not merged: repo ${input.target.repo} ended with ${merged.code ?? merged.state}`;
  }
  return finished(kind, inputs, out, commandId);
}

function cleared(progress: MergeProgress): void {
  delete progress.started;
  delete progress.forge_refused;
  delete progress.accepted;
}

const clean = (r: MergeRepoResult | undefined): boolean => r?.state === "merged" && r.code === undefined;

const unconfirmed = (input: MergeRepoInput, seen: Partial<MergeRepoResult>, why: string): MergeRepoResult =>
  result(input, "unknown", { ...seen, code: "merge_unconfirmed", error: why });

// What the forge shows after a merge call that may have reached it. Merged at the delivered commit: the checks after a
// merge when the call itself ended with success, else who merged it. Otherwise the change request as read, or the reason
// it could not be read. One read that says "open" proves nothing: GitHub can finish a merge after gh gave up waiting,
// and a list read can be stale.
async function readAfter(input: MergeRepoInput, reader: MergeReader, seen: Partial<MergeRepoResult>, options: MergeOptions): Promise<{ done: MergeRepoResult } | { now: ChangeRequestFacts | null } | { unreadable: string }> {
  let now: ChangeRequestFacts | null;
  try {
    now = await reader.changeRequest(input.number);
  } catch (err) {
    return { unreadable: `the change request could not be read again: ${text(err)}` };
  }
  if (now?.state !== "merged" || now.head_sha !== input.target.commit_sha) return { now };
  if (input.progress.accepted !== true) {
    // A person can have merged it between the last read and the call of brt.
    const other = await reader.mergedByOther(now.id).catch(() => false);
    if (other) {
      cleared(input.progress);
      delete input.progress.unproven;
      options.save();
    }
    return { done: stopped(input, notOpen(now, input.base_branch, !other), seen) };
  }
  let merged: MergedCommit | null;
  try {
    merged = await reader.mergedCommit(now.id);
  } catch (err) {
    // Not kept: the next command reads the forge again.
    return { done: result(input, "merged", { ...seen, code: "merged_unverified", error: `the change request is merged, and the merge commit could not be read: ${text(err)}` }) };
  }
  if (merged === null) return { done: result(input, "merged", { ...seen, code: "merged_unverified", error: "the change request is merged, and the forge does not show its merge commit yet" }) };
  return { done: finish(input, { ...judgeMerged(input, merged, now.base_branch), ...pick(seen) }, options) };
}

/**
 * A repo whose earlier merge call started (started is saved) and has no stored merge. The answer is merged, not_open with
 * the forge's word "merged", or unknown, with two exceptions, after which the repo is checked as new (null):
 * - the forge shows the change request closed and not merged: no merge can follow;
 * - the forge shows it open at the delivered commit, and the earlier call ended with a refusal the forge stated itself
 *   (forge_refused). Only then may the runner make a second merge call.
 * started is cleared only then, when a merge is stored, or when another login than the runner's own merged it.
 */
async function afterStarted(stored: MergeRepoInput, options: MergeOptions, seen: Partial<MergeRepoResult>): Promise<MergeRepoResult | null> {
  const { progress } = stored;
  const input: MergeRepoInput = { ...stored, base_branch: progress.base_branch ?? stored.base_branch, tree: progress.tree ?? stored.tree };
  let reader: MergeReader;
  try {
    reader = readerOf(input, options);
  } catch (err) {
    return unconfirmed(stored, seen, `an earlier merge call may have merged, and the forge cannot be read: ${text(err)}`);
  }
  const read = await readAfter(input, reader, seen, options);
  if ("done" in read) return read.done;
  if ("unreadable" in read) return unconfirmed(stored, seen, `an earlier merge call may have merged: ${read.unreadable}`);
  const { now } = read;
  const closed = now?.state === "closed";
  const refusedOpen = now?.state === "open" && now.head_sha === input.target.commit_sha && progress.forge_refused === true;
  if (!closed && !refusedOpen) {
    return unconfirmed(stored, seen, `an earlier merge call may have merged; the change request is ${now === null ? "not found" : `${now.state} at ${now.head_sha}`}, which does not prove it`);
  }
  if (closed && progress.forge_refused !== true) progress.unproven = true;
  cleared(progress);
  options.save();
  return null;
}

async function mergeOne(input: MergeRepoInput, reader: MergeReader, change: ChangeRequestFacts, seen: Partial<MergeRepoResult>, options: MergeOptions): Promise<MergeRepoResult> {
  const forge = input.forge as Forge & Required<Pick<Forge, "merge">>;
  if (options.signal?.aborted) return result(input, "refused", { ...seen, code: "stopped", error: "the run was stopped before the merge" });
  const untrusted = options.untrusted?.() ?? null;
  if (untrusted !== null) return result(input, "refused", { ...seen, code: "run_untrusted", error: untrusted });
  const { progress } = input;
  cleared(progress);
  progress.started = true;
  progress.base_branch = input.base_branch;
  progress.tree = input.tree;
  if (!options.save()) {
    delete progress.started;
    return result(input, "refused", { ...seen, code: "record_unsaved", error: "the run record could not be saved before the merge call" });
  }
  let callError: string | null = null;
  let stated = false;
  try {
    await forge.merge(input.target.repo, change, input.target.method, input.target.commit_sha);
  } catch (err) {
    callError = text(err);
    stated = err instanceof ForgeRefusedError;
  }
  if (stated) progress.forge_refused = true;
  if (callError === null) progress.accepted = true;
  if (stated || callError === null) options.save();
  // started stays in every case below that is not a stored merge: the next command reads the forge first.
  const read = await readAfter(input, reader, seen, options);
  if ("done" in read) return read.done;
  if (stated) return result(input, "refused", { ...seen, code: "forge_refused", error: callError ?? "" });
  const why = "unreadable" in read ? read.unreadable : "the change request is not merged yet";
  // A timeout, a signal, a transport error or an answer the runner does not recognise may still have merged.
  return unconfirmed(input, seen, callError === null ? `the forge accepted the merge call, and ${why}` : `${callError}; ${why}`);
}

const pick = (seen: Partial<MergeRepoResult>): Partial<MergeRepoResult> => {
  const kept: Partial<MergeRepoResult> = {};
  if (seen.protection !== undefined) kept.protection = seen.protection;
  if (seen.checks !== undefined) kept.checks = seen.checks;
  if (seen.changes !== undefined) kept.changes = seen.changes;
  if (seen.rules_unreadable !== undefined) kept.rules_unreadable = seen.rules_unreadable;
  return kept;
};

function finish(input: MergeRepoInput, merged: MergeRepoResult, options: MergeOptions): MergeRepoResult {
  input.progress.result = merged;
  cleared(input.progress);
  options.save();
  return merged;
}

function finished(kind: MergeKind, inputs: readonly MergeRepoInput[], out: Map<MergeRepoInput, MergeRepoResult>, commandId?: string): MergeFinished {
  const repos = inputs.map((input) => out.get(input) as MergeRepoResult);
  const has = (state: KnownMergeRepoState): boolean => repos.some((r) => r.state === state);
  // The most severe state of a repo: unknown, then refused, then waiting. not_tried has no weight of its own (another
  // repo is the reason); when only merged repos with a code stopped the rest, the command did not finish: refused.
  const state: KnownMergeState = repos.every((r) => r.state === "merged") ? "merged" : has("unknown") ? "unknown" : has("refused") ? "refused" : has("waiting") ? "waiting" : "refused";
  return { type: "merge.finished", ...(commandId === undefined ? {} : { command_id: commandId }), kind, state, repos };
}
