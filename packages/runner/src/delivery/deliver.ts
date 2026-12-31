import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MERGE_LIMITS, PUSH_LIMITS, changeRequestNumber, redactStart, sameRemoteAddress, type DeliveryStop, type EarlierDelivery, type Event, type PushedRepo, type TicketCommentMerge } from "@brt/protocol";
import type { ChangeRequestFacts, Forge } from "../forge/adapters.ts";
import { forgeText } from "../forge/github-merge.ts";
import { notOpenWords } from "./merge.ts";
import { readEffectiveOrigin } from "../workspace/repo-remote.ts";
import { GIT_ENV, REMOTE_TEXT, git, type OriginLogin } from "../workspace/workspace.ts";

export type DeliveryFinished = Extract<Event, { type: "delivery.finished" }>;
type Step = NonNullable<DeliveryFinished["failed_step"]>;

const HOOK_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 300_000;

// What was done already for `tree`; a retry with the same tree continues after it.
export interface DeliveryProgress {
  tree?: string;
  commit_sha?: string;
  pushed?: boolean;
  // A push of the run branch began, for any tree. Saved before the push, so a crash cannot lose it.
  branch_pushed?: boolean;
  pr_url?: string;
  // The link of the change request of the branch, once any try opened or found one. Kept for every later tree: the
  // change request stays open until a human closes it.
  opened_url?: string;
  // Workspace runs: the change request this run opened as a draft and did not mark ready yet. Kept for every later tree.
  draft_url?: string;
  // Set right before a draft is created: when the create fails after the forge made it, the next try finds it open
  // and still knows it as the draft of this run.
  draft_pending?: boolean;
  // Set right before an automatic delivery opens a change request, and gone once its link is saved. While it is set, one may
  // exist that this record does not know. Kept for every later tree.
  create_open?: true;
  finished?: DeliveryFinished;
  // The last delivery command of the run, and what it asked for (deliveryKey).
  asked?: { id: string; key: string };
  // Every commit this run made, for any tree. One of them may already be on the remote branch.
  commits?: string[];
  // The commit of the last base merge, one of `commits`. It is the only one whose history has the base commit of the
  // run, so a later commit goes on top of it.
  base_merge_commit?: string;
  // Workspace runs, per repo: the description last given to the change request with the links to the others.
  links?: string;
  // Workspace runs, for the whole delivery: the aliases of the last workspace.deliver, in its order.
  repos?: string[];
}

export interface DeliveryInput {
  clone: string;
  run_dir: string;
  branch: string;
  base_sha: string;
  base_branch: string;
  project: string;
  // From diff.captured: the only content that is delivered.
  tree: string;
  commit_title: string;
  commit_body?: string | undefined;
  pr_title: string;
  pr_body: string;
  // The file in run_dir that holds pr_body for the forge CLI. Default: pr-body.md.
  pr_body_file?: string;
  // <workspace root>/agent-docs/hooks/commit-msg, or null when there is no workspace root.
  hook: string | null;
  forge: Forge;
  // The login of the source checkout's origin URL; the clone's URL does not carry it.
  origin_login?: OriginLogin | null;
  // The origin the runner reported when it prepared the run (workspace.prepared.repo_remote). Absent: an older record,
  // or none could be reported; then only the rule that origin pushes where it fetches from holds.
  reported_origin?: string | undefined;
  // Aborted: the step at work finishes, the next one does not start.
  signal?: AbortSignal;
  // Asked before each step: a reason when the clone is not to be trusted any more, else null.
  untrusted?: () => string | null;
  // The change request of an earlier delivery: this one goes to it or stops, and never opens another. may_be_merged: a
  // merge call of this runner for it started, and its end is not known.
  earlier?: (EarlierDelivery & { may_be_merged?: boolean }) | undefined;
  // No person approved it: a change request that somebody closed is not replaced by a new one.
  automatic?: true | undefined;
  // This tree was delivered by an earlier command, so this one pushed nothing.
  delivered_before?: boolean;
}

// What a commit of the run needs; keep.ts has no more than this.
export type CommitInput = Pick<DeliveryInput, "clone" | "run_dir" | "branch" | "base_sha" | "tree" | "commit_title" | "commit_body" | "hook" | "signal" | "untrusted" | "origin_login">;

export class StepError extends Error {
  readonly step: Step;
  readonly stopped: DeliveryStop | undefined;
  constructor(step: Step, message: string, stopped?: DeliveryStop) {
    super(message);
    this.step = step;
    this.stopped = stopped;
  }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function runHook(hook: string, file: string, cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(hook, [file], { cwd, env: GIT_ENV, timeout: HOOK_TIMEOUT_MS, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      const output = `${String(stdout)}${String(stderr)}`.trim();
      resolve({ ok: !err, output: output || (err ? err.message : "") });
    });
  });
}

export const isExecutable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// The error text when a commit of the delivery in `cwd` would have no author; null when it would have one.
export async function gitIdentityProblem(cwd: string, env?: Record<string, string>): Promise<string | null> {
  try {
    await git(["-c", "user.useConfigOnly=true", "var", "GIT_COMMITTER_IDENT"], { cwd, ...(env ? { env } : {}) });
    return null;
  } catch (err) {
    return `the runner's user has no git identity (set user.name and user.email in its git config): ${message(err)}`;
  }
}

async function gitIdentity(clone: string): Promise<void> {
  const problem = await gitIdentityProblem(clone);
  if (problem !== null) throw new StepError("commit", problem);
}

// The commit of the run: exactly `tree`, on top of the base or of a commit of this run already on the remote branch.
export async function commitTree(input: CommitInput, progress: DeliveryProgress, msgFile: string): Promise<string> {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(input.tree)) throw new StepError("commit", `tree ${input.tree} is not a full object id`);
  const kind = await git(["cat-file", "-t", input.tree], { cwd: input.clone }).then(
    (out) => out.trim(),
    () => "missing",
  );
  if (kind !== "tree") throw new StepError("commit", `tree ${input.tree} is not a tree in the run workspace (${kind})`);
  const baseTree = (await git(["rev-parse", `${input.base_sha}^{tree}`], { cwd: input.clone })).trim();
  if (baseTree === input.tree) throw new StepError("commit", "nothing to commit: the captured tree is the base commit's tree");
  await gitIdentity(input.clone);
  let parent = input.base_sha;
  if (progress.commits?.length) {
    // An earlier try may have pushed one of its commits. A new commit on the base would then need a force push.
    const remoteSha = await remoteHead(input).catch((err: unknown) => {
      throw new StepError("commit", `the branch on origin could not be read: ${message(err)}`);
    });
    if (remoteSha && progress.commits.includes(remoteSha)) {
      const merged = progress.base_merge_commit;
      parent = merged !== undefined && progress.commits.indexOf(remoteSha) < progress.commits.indexOf(merged) ? merged : remoteSha;
    }
  }
  // The push names the commit by its id. No local ref is moved: that would write the ref and its reflog, files a
  // session can reach, after the last check of the clone.
  return (await git(["commit-tree", "--no-gpg-sign", input.tree, "-p", parent, "-F", msgFile], { cwd: input.clone })).trim();
}

const STOPPED = "the run was stopped during the delivery";

// No space, quote, bracket or angle bracket: the link cannot end early or carry markup into the comment.
export const isWebLink = (url: string): boolean => /^https?:\/\/[^\s<>()[\]"'`]+$/.test(url);

// The comment on the ticket after a delivery: fixed text and links only, nothing a session wrote. merge and
// mergedBy: as in the command ticket.comment.
export function ticketCommentBody(ticket: string, prUrls: readonly string[], runId: string, merge?: TicketCommentMerge, mergedBy?: "forge"): string {
  const links = prUrls.filter(isWebLink).map((url) => `- [${url}](${url})`);
  const delivered = `The change for ${ticket} is delivered.`;
  const first = mergedBy === "forge" ? `The change for ${ticket} is merged on the forge, not by BRT.` : {
    auto: `The change for ${ticket} was merged automatically. No person approved it.`,
    unknown: `${delivered} An automatic merge of this run did or may have happened: check the change request on the forge.`,
    none: `${delivered} BRT merged nothing. Check the change request on the forge.`,
    never: `${delivered} Nothing was merged.`,
  }[merge ?? "never"];
  return [first, "", "Change requests:", "", ...links, "", `Written by BRT, run ${runId}.`, ""].join("\n");
}

export interface CommentLink {
  repo: string;
  url: string;
  // The repo is not part of the change that was delivered last; its change request stays open until a human closes it.
  no_longer_changed?: boolean;
}

export type RepoMerges = readonly { repo: string; merge: TicketCommentMerge; merged_by?: "forge" | undefined }[];

// The comment after the delivery of a workspace run: one line per change request of the run, with its repo. merge: as in
// the command ticket.comment; then each line says what brt did with the repo.
export function workspaceCommentBody(ticket: string, branch: string, links: readonly CommentLink[], runId: string, merge?: TicketCommentMerge, merges: RepoMerges = []): string {
  const words = { auto: "merged automatically", unknown: "may be merged: check it on the forge", none: "not merged by BRT: check it on the forge" };
  const said = (repo: string): string => {
    const found = merges.find((r) => r.repo === repo);
    return merge === undefined ? "" : found?.merged_by === "forge" ? " (merged on the forge, not by BRT)" : ` (${words[found?.merge ?? "none"]})`;
  };
  const line = (link: CommentLink): string => `- ${link.repo}: [${link.url}](${link.url})${said(link.repo)}`;
  const shown = links.filter((link) => isWebLink(link.url));
  const current = shown.filter((link) => link.no_longer_changed !== true);
  const old = shown.filter((link) => link.no_longer_changed === true);
  const delivered = `The change for ${ticket} is delivered on the branch ${branch} of each repo.`;
  const first = {
    auto: `The change for ${ticket} was merged automatically in every repo. No person approved it.`,
    unknown: `${delivered} An automatic merge of this run did or may have happened in some of the repos, not in all: check each change request on the forge.`,
    none: `${delivered} BRT merged nothing. Check each change request on the forge.`,
    never: `${delivered} Nothing was merged.`,
  }[merge ?? "never"];
  const lines = [first, "", "Change requests:", "", ...current.map(line)];
  if (old.length > 0) lines.push("", "Opened earlier and no longer part of the change; close it by hand:", "", ...old.map(line));
  lines.push("", `Written by BRT, run ${runId}.`, "");
  return lines.join("\n");
}

type Progressed = { input: DeliveryInput; progress: DeliveryProgress };

// A delivery of another tree starts again from the commit; the commits made so far stay known.
function forTree(input: DeliveryInput, progress: DeliveryProgress): void {
  if (progress.tree === input.tree) return;
  delete progress.commit_sha;
  delete progress.pushed;
  delete progress.pr_url;
  delete progress.finished;
  delete progress.links;
  progress.tree = input.tree;
}

export function checkStop(input: CommitInput, next: Step): void {
  if (input.signal?.aborted) throw new StepError(next, STOPPED);
  const untrusted = input.untrusted?.() ?? null;
  if (untrusted !== null) throw new StepError(next, untrusted);
}

// Writes the commit message and lets the kit hook check it in `input.clone`. Returns the file.
export async function checkMessage(input: CommitInput): Promise<string> {
  checkStop(input, "commit_msg");
  const msgFile = join(input.run_dir, "commit-msg.txt");
  writeFileSync(msgFile, input.commit_body ? `${input.commit_title}\n\n${input.commit_body}\n` : `${input.commit_title}\n`);
  if (input.hook && existsSync(input.hook) && isExecutable(input.hook)) {
    const check = await runHook(input.hook, msgFile, input.clone);
    if (!check.ok) throw new StepError("commit_msg", check.output || "the commit-msg hook refused the message");
  }
  return msgFile;
}

async function commitStep({ input, progress }: Progressed, msgFile: string, save: Save): Promise<void> {
  checkStop(input, "commit");
  try {
    const sha = await commitTree(input, progress, msgFile);
    progress.commit_sha = sha;
    progress.commits = [...(progress.commits ?? []), sha];
  } catch (err) {
    throw err instanceof StepError ? err : new StepError("commit", message(err));
  }
  if (save()) return;
  // Else the next try would push a commit that the record does not know.
  delete progress.commit_sha;
  progress.commits = progress.commits?.slice(0, -1);
  checkStop(input, "push");
  throw new StepError("push", NOT_SAVED);
}

const NOT_SAVED = "the run record could not be saved, so nothing was pushed";

const MOVED = /\[rejected\]|non-fast-forward|fetch first/;

// A push refused because the remote branch has commits that the delivery does not have. A retry would be refused the
// same way, so the person is told the cause. The push is never forced.
export function pushRefusal(branch: string, error: string): string {
  if (!MOVED.test(error.split(REMOTE_TEXT)[0] as string)) return error;
  return `the branch ${branch} on the remote has commits that this delivery does not have: it moved after the run was prepared, or it held other commits. The push without force was refused, and the branch was not changed. Approving again fails the same way: discard the run and start it again, or first change the branch on the remote. (${error})`;
}

export type PushInput = Pick<DeliveryInput, "clone" | "branch" | "origin_login" | "reported_origin">;

// Read again right before each push, with the git config of that moment: origin must push to exactly one address,
// the one it fetches from, and that must be the address reported when the run was prepared. Otherwise nothing is
// pushed, so a push rewrite or a push URL cannot send the branch to another project than the one shown and compared.
export async function checkPushTarget(input: Pick<DeliveryInput, "clone" | "reported_origin">): Promise<void> {
  const now = await readEffectiveOrigin(input.clone);
  if (!("origin" in now)) {
    throw new Error(
      now.problem === "push_differs"
        ? "origin pushes to another address than it fetches from (remote.origin.pushurl, a url.*.pushInsteadOf rule, or more than one push URL), so nothing was pushed; make origin push where it fetches from"
        : "the origin of the clone could not be read, so nothing was pushed",
    );
  }
  if (input.reported_origin !== undefined && !sameRemoteAddress(input.reported_origin, now.origin)) {
    throw new Error("origin now points to another address than when the run was prepared, so nothing was pushed");
  }
}

// The one push of the runner, for a delivery and for a revert: one commit to one new or own branch, never forced.
export const push = async (input: PushInput, progress: Pick<DeliveryProgress, "commit_sha">, dryRun: boolean): Promise<string> => {
  await checkPushTarget(input);
  return git(
    ["push", ...(dryRun ? ["--dry-run"] : []), "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "origin", `${progress.commit_sha}:refs/heads/${input.branch}`],
    { cwd: input.clone, timeoutMs: PUSH_TIMEOUT_MS, ...input.origin_login },
  );
};

/**
 * The check before the push of a workspace delivery: the git identity, then the same push with --dry-run. The dry run
 * logs in like the push and asks the remote for its branches, so it fails when the login is refused, when the login
 * may not push to the project, and when the branch on the remote is not in the history of the commit (a push without
 * force is refused). It cannot see what the remote decides only when it gets the commits: protected branch rules,
 * server hooks and push rules, and a branch that moves after the check.
 */
async function pushCheck({ input, progress }: Progressed): Promise<void> {
  checkStop(input, "push");
  try {
    await gitIdentity(input.clone);
    await push(input, progress, true);
  } catch (err) {
    throw new StepError("push", `the check before the push failed: ${message(err)}`);
  }
}

// Saves the run record; false when it could not.
export type Save = () => boolean;

type Earlier = NonNullable<DeliveryInput["earlier"]>;

// The commit the branch has on the remote; null: it has no such branch.
async function remoteHead(input: CommitInput): Promise<string | null> {
  const out = await git(["ls-remote", "--heads", "origin", `refs/heads/${input.branch}`], { cwd: input.clone, timeoutMs: PUSH_TIMEOUT_MS, ...input.origin_login });
  return out.split("\t")[0]?.trim() || null;
}

// An earlier command can have pushed: that is no push of this one.
const pushedNow = ({ input, progress }: Progressed): boolean => progress.pushed === true && input.delivered_before !== true;

function stopAt(pushed: boolean, why: string, stopped: DeliveryStop): StepError {
  const answer: DeliveryStop = { ...stopped, error: forgeText(why, MERGE_LIMITS.error) };
  return pushed ? new StepError("pr", why, { ...answer, pushed: true }) : new StepError("push", why, answer);
}

// The change request of the earlier delivery by its number, whatever else the branch has. It is not read from a list of
// open ones: a closed one must stop the delivery.
async function readEarlier(input: DeliveryInput, earlier: Earlier, pushed: boolean): Promise<ChangeRequestFacts> {
  const unreadable = (why: string): StepError => stopAt(pushed, `the change request ${earlier.pr_url} could not be read: ${why}`, { code: "unreadable" });
  const number = changeRequestNumber(earlier.pr_url);
  if (number === undefined || input.forge.mergeState === undefined) throw unreadable("the runner cannot read it on this forge");
  let now: ChangeRequestFacts | null;
  try {
    now = await input.forge.mergeState(input.project, input.branch).changeRequest(number);
  } catch (err) {
    throw unreadable(message(err));
  }
  if (now === null) throw unreadable("the forge does not list it for the branch of the run");
  return now;
}

const notOpen = (input: DeliveryInput, earlier: Earlier, now: ChangeRequestFacts, pushed: boolean): StepError =>
  stopAt(pushed, `the change request ${earlier.pr_url} is ${now.state}`, { code: "not_open", ...notOpenWords(now, input.base_branch, earlier.may_be_merged === true) });

// Before a base merge: what the forge says of the change request of the delivery when it is closed or merged, else null.
// An answer that cannot be read stops nothing here: nothing is pushed, and the next delivery reads it again.
export async function deliveryNotOpen(forge: Forge, project: string, branch: string, baseBranch: string, earlier: Earlier): Promise<DeliveryStop | null> {
  const number = changeRequestNumber(earlier.pr_url);
  if (number === undefined) return null;
  const now = await forge.mergeState?.(project, branch).changeRequest(number).catch(() => null);
  if (now == null || now.state === "open") return null;
  return { code: "not_open", ...notOpenWords(now, baseBranch, earlier.may_be_merged === true) };
}

// An earlier try began to open a change request, and its link was never saved. That one when it is not open any more and has
// the commit of this delivery: the merge step says what became of it. null: none is known to exist, or it is open.
async function endedBefore({ input, progress }: Progressed, pushed: boolean): Promise<ChangeRequestFacts | null> {
  if (input.automatic !== true || progress.create_open !== true) return null;
  const unreadable = (why: string): StepError => stopAt(pushed, `the change requests of the branch could not be read: ${why}`, { code: "unreadable" });
  if (input.forge.mergeState === undefined) throw unreadable("the runner cannot read them on this forge");
  const now = await input.forge.mergeState(input.project, input.branch).changeRequest().catch((err: unknown) => {
    throw unreadable(message(err));
  });
  if (now === null || now.state === "open") return null;
  if (pushed && now.head_sha === progress.commit_sha) return now;
  throw stopAt(pushed, `the newest change request of the branch, ${now.url}, is ${now.state}`, { code: "not_open", ...notOpenWords(now, input.base_branch, false) });
}

// Right before the push: the change request of the earlier delivery must be as brt left it. true: it is merged with the
// commit of this delivery, which an earlier try pushed, so there is nothing to push.
async function checkEarlier({ input, progress }: Progressed, earlier: Earlier): Promise<boolean> {
  const own = [earlier.commit_sha, progress.commit_sha, ...(input.earlier === undefined ? (progress.commits ?? []) : [])];
  const head = await remoteHead(input).catch((err: unknown) => {
    throw stopAt(false, `the branch on origin could not be read: ${message(err)}`, { code: "unreadable" });
  });
  // An earlier try can have ended between its push and the save.
  const pushed = input.delivered_before !== true && (progress.pushed === true || (head !== null && head === progress.commit_sha));
  // Last, so that as little time as possible is left between this read and the push.
  const now = await readEarlier(input, earlier, pushed);
  const stop = (code: string, why: string, more: Partial<DeliveryStop> = {}): StepError => stopAt(pushed, `the change request ${earlier.pr_url} ${why}`, { code, change_request: now.state, ...more });
  if (now.state === "merged" && now.head_sha === progress.commit_sha) return true;
  if (now.state !== "open") throw notOpen(input, earlier, now, pushed);
  if (now.draft && progress.draft_url !== now.url) throw stop("draft", "is a draft now");
  if (now.base_branch !== input.base_branch) throw stop("base_branch_differs", `targets ${forgeText(now.base_branch, 100)} now, not ${input.base_branch}`, { other_base: forgeText(now.base_branch, 100) });
  if (now.auto_merge) throw stop("auto_merge_on", "has the forge's own automatic merge set");
  // The own new commit: a push of an earlier try that ended before it was saved.
  if (!own.includes(now.head_sha)) throw stop("head_moved", `is at ${now.head_sha} now`, { head_sha_now: now.head_sha });
  if (head === null) throw stop("branch_deleted", `is open, and its branch ${input.branch} is not on the remote any more`);
  if (!own.includes(head)) throw stop("head_moved", `is open, and its branch is at ${head} now`);
  return false;
}

// The change request of the earlier delivery gets the new title and body. No other one is looked for and none is opened.
async function earlierStep({ input, progress }: Progressed, earlier: Earlier, save: Save): Promise<void> {
  checkStop(input, "pr");
  const now = await readEarlier(input, earlier, true);
  // Merged with the commit of this delivery: the merge step finds it so and says who.
  const mergedNew = now.state === "merged" && now.head_sha === progress.commit_sha;
  if (now.state !== "open" && !mergedNew) throw notOpen(input, earlier, now, true);
  checkStop(input, "pr");
  if (!mergedNew) {
    try {
      const bodyFile = join(input.run_dir, input.pr_body_file ?? "pr-body.md");
      writeFileSync(bodyFile, input.pr_body);
      await input.forge.edit(input.project, now.url, input.pr_title, bodyFile, input.clone, now.url === progress.draft_url);
    } catch (err) {
      throw new StepError("pr", message(err));
    }
  }
  progress.pr_url = now.url;
  progress.opened_url = now.url;
  save();
}

/**
 * Before a stored success answers another command for the same tree. null: the change request is merged, or it is open and
 * its branch is at the delivered commit. A text: what is not so any more. Throws when that cannot be read, and for an
 * automatic delivery when a person must decide (checkEarlier).
 */
async function changedSince(input: DeliveryInput, progress: DeliveryProgress): Promise<string | null> {
  const { pr_url, commit_sha } = progress;
  if (pr_url === undefined || commit_sha === undefined) return "it has no change request";
  if (input.automatic === true) {
    await checkEarlier({ input, progress }, input.earlier ?? { pr_url, commit_sha });
    return null;
  }
  try {
    const number = changeRequestNumber(pr_url);
    const reader = number === undefined ? undefined : input.forge.mergeState?.(input.project, input.branch);
    const now = reader === undefined ? await input.forge.status(input.project, input.branch) : await reader.changeRequest(number);
    if (now?.state === "merged") return null;
    if (now?.state !== "open") return `${pr_url} is ${now === null ? "not on the forge any more" : now.state}`;
    const head = await remoteHead(input);
    return head === commit_sha ? null : `the branch ${input.branch} of ${pr_url} ${head === null ? "was deleted" : `is at ${head}, not at the delivered commit`}`;
  } catch (err) {
    throw new StepError("pr", `this change was delivered before, and what became of ${pr_url} could not be read: ${message(err)}. Nothing was pushed or opened`);
  }
}

// null: it is on the forge as delivered. changed: the steps from the push on are forgotten, so the next delivery does what
// is missing. failed: the delivery must not go on.
export async function lookAgain(input: DeliveryInput, progress: DeliveryProgress): Promise<null | { changed: string } | { failed: DeliveryFinished }> {
  let changed: string | null;
  input.delivered_before = true;
  try {
    changed = await changedSince(input, progress);
  } catch (err) {
    return { failed: finishedOf(input, progress, failureOf(failedOf(err))) };
  }
  if (changed === null) return null;
  input.delivered_before = false;
  forgetPush(progress);
  return { changed };
}

export function forgetPush(progress: DeliveryProgress): void {
  delete progress.finished;
  delete progress.pr_url;
  delete progress.pushed;
  delete progress.draft_url;
  delete progress.links;
}

async function pushStep({ input, progress }: Progressed, save: Save): Promise<void> {
  checkStop(input, "push");
  let there = false;
  if (input.earlier !== undefined) there = await checkEarlier({ input, progress }, input.earlier);
  else {
    await endedBefore({ input, progress }, false);
    if (input.automatic === true) await branchThere({ input, progress }, false);
  }
  checkStop(input, "push");
  if (!there) await pushBranch({ input, progress }, save);
  else {
    progress.pushed = true;
    save();
  }
}

// delivers false: a push that a person asked for before the approval, so the delivery pushes again and checks the remote.
async function pushBranch({ input, progress }: Progressed, save: Save, delivers = true): Promise<void> {
  checkStop(input, "push");
  const { branch_pushed } = progress;
  progress.branch_pushed = true;
  if (!save()) {
    if (branch_pushed !== true) delete progress.branch_pushed;
    throw new StepError("push", NOT_SAVED);
  }
  try {
    await push(input, progress, false);
  } catch (err) {
    throw new StepError("push", delivers ? pushRefusal(input.branch, message(err)) : askedRefusal(input.branch, message(err)));
  }
  if (delivers) progress.pushed = true;
  save();
}

function askedRefusal(branch: string, error: string): string {
  if (!MOVED.test(error.split(REMOTE_TEXT)[0] as string)) return error;
  return `the branch ${branch} on the remote has commits that the run does not have, so it was not changed: a push is never forced. (${error})`;
}

// Before a step of an automatic workspace delivery: the change request of this repo must be as brt left it. The rules are
// those of a delivery to one repo (checkEarlier, endedBefore); only a merge at the commit of this delivery stops here too,
// since the other repos may not follow it without a person.
async function untouchedOnForge(at: Progressed): Promise<void> {
  const { input, progress } = at;
  if (input.automatic !== true) return;
  // Opened by an earlier try whose result named no change request, so the server cannot name it either.
  const last = progress.commit_sha ?? progress.commits?.at(-1);
  const own = progress.opened_url === undefined || last === undefined ? undefined : { pr_url: progress.opened_url, commit_sha: last };
  const earlier = input.earlier ?? own;
  if (earlier !== undefined) {
    if (await checkEarlier(at, earlier)) throw stopAt(input.delivered_before !== true, `the change request ${earlier.pr_url} is merged`, { code: "not_open", change_request: "merged", head_sha_now: progress.commit_sha as string });
    return;
  }
  const pushed = pushedNow(at);
  const ended = await endedBefore(at, pushed);
  if (ended !== null) throw stopAt(true, `the change request ${ended.url} is ${ended.state}`, { code: "not_open", ...notOpenWords(ended, input.base_branch, false) });
  await branchThere(at, pushed);
}

// A branch that a push of brt may have made must still be there: a person can have deleted it.
async function branchThere({ input, progress }: Progressed, pushed: boolean): Promise<void> {
  if (progress.branch_pushed !== true) return;
  const head = await remoteHead(input).catch((err: unknown) => {
    throw stopAt(pushed, `the branch on origin could not be read: ${message(err)}`, { code: "unreadable" });
  });
  // Without the end of the push on record, nobody may have deleted it.
  if (head === null) throw stopAt(pushed, `the branch ${input.branch}, which BRT pushed or began to push, is not on the remote`, { code: pushed ? "branch_deleted" : "unreadable" });
}

// Before a call to the forge that a later try must know of: without the mark on disk the call is not made.
function mark(progress: DeliveryProgress, marks: Pick<DeliveryProgress, "create_open" | "draft_pending">, save: Save): void {
  if (marks.create_open !== true && marks.draft_pending !== true) return;
  const { create_open, draft_pending } = progress;
  Object.assign(progress, marks);
  if (save()) return;
  if (create_open !== true) delete progress.create_open;
  if (draft_pending !== true) delete progress.draft_pending;
  throw new StepError("pr", "the run record could not be saved, so no change request was opened or edited");
}

// The open change request of the branch gets the approved title and body; without one a new one is opened, as a draft
// when `draft` is set and the forge can mark it ready later.
// look: the last read before the change request is opened or edited; it throws when that must not happen.
async function prStep({ input, progress }: Progressed, draft: boolean, save: Save, look: () => Promise<void> = async () => {}): Promise<void> {
  checkStop(input, "pr");
  try {
    const bodyFile = join(input.run_dir, input.pr_body_file ?? "pr-body.md");
    writeFileSync(bodyFile, input.pr_body);
    let url = await input.forge.findOpen(input.project, input.branch, input.clone);
    const ended = url ? null : await endedBefore({ input, progress }, true);
    await look();
    checkStop(input, "pr");
    if (ended !== null) url = ended.url;
    else if (url) {
      if (progress.draft_pending === true) {
        progress.draft_url = url;
        delete progress.draft_pending;
      }
      // Not in the record yet: after a crash during the edit, the next try must not take it for one that never was.
      if (input.automatic === true && progress.opened_url !== url) mark(progress, { create_open: true }, save);
      await input.forge.edit(input.project, url, input.pr_title, bodyFile, input.clone, url === progress.draft_url);
    } else {
      const asDraft = draft && input.forge.ready !== undefined;
      mark(progress, { ...(asDraft ? { draft_pending: true } : {}), ...(input.automatic === true ? { create_open: true } : {}) }, save);
      url = await input.forge.create({ project: input.project, branch: input.branch, base: input.base_branch, title: input.pr_title, body_file: bodyFile, ...(asDraft ? { draft: true } : {}) }, input.clone);
      if (asDraft) {
        progress.draft_url = url;
        delete progress.draft_pending;
      }
    }
    delete progress.create_open;
    progress.pr_url = url;
    progress.opened_url = url;
  } catch (err) {
    throw err instanceof StepError ? err : new StepError("pr", message(err));
  }
  save();
}

const finishedOf = (input: DeliveryInput, progress: DeliveryProgress, extra: Partial<DeliveryFinished>): DeliveryFinished => {
  const event: DeliveryFinished = { type: "delivery.finished", ok: false, branch: input.branch, ...extra };
  if (progress.commit_sha && event.commit_sha === undefined) event.commit_sha = progress.commit_sha;
  return event;
};

const failureOf = (failed: StepError): Partial<DeliveryFinished> => ({ failed_step: failed.step, error: failed.message, ...(failed.stopped === undefined ? {} : { stopped: failed.stopped }) });

const failedOf = (err: unknown): StepError => (err instanceof StepError ? err : new StepError("commit", message(err)));

/**
 * commit_msg, commit, push, pr. `save` is called after each step that changed something outside, so a
 * retry after a crash or a failure starts at the first step not done. Never forces and pushes one ref only.
 * Never stages: the commit is `input.tree`, whatever the working tree holds now.
 */
export async function deliver(input: DeliveryInput, progress: DeliveryProgress, save: Save): Promise<DeliveryFinished> {
  forTree(input, progress);
  const at = { input, progress };
  try {
    if (!progress.commit_sha) await commitStep(at, await checkMessage(input), save);
    if (!progress.pushed) await pushStep(at, save);
    if (!progress.pr_url) await (input.earlier === undefined ? prStep(at, false, save) : earlierStep(at, input.earlier, save));
    return finishedOf(input, progress, { ok: true, pr_url: progress.pr_url });
  } catch (err) {
    return finishedOf(input, progress, failureOf(failedOf(err)));
  }
}

// One repo of a workspace delivery: `input` with its own clone, project, forge, tree and body.
export interface RepoDelivery {
  repo: string;
  input: DeliveryInput;
  progress: DeliveryProgress;
  // Set when the repo cannot be delivered at all (its forge or its login could not be read): it fails at this step.
  refused?: { step: Step; error: string };
}

// A change request of the run from an earlier delivery whose repo is not in this one.
export interface EarlierChangeRequest {
  repo: string;
  url: string;
}

export const EARLIER_LINE = "Opened earlier, not part of this change. Close it by hand.";

// The description of a change request of a workspace run: the server's body, then the links to the other change
// requests of the run. Plain web links only.
export function linkedBody(body: string, others: readonly EarlierChangeRequest[], earlier: readonly EarlierChangeRequest[]): string {
  const line = (cr: EarlierChangeRequest): string => `- ${cr.repo}: ${cr.url}`;
  const lines = [body.replace(/\s+$/, ""), "", "---", "", "The same change in the other repos of the workspace:", ""];
  lines.push(...(others.length > 0 ? others.map(line) : ["None."]));
  if (earlier.length > 0) lines.push("", EARLIER_LINE, "", ...earlier.map(line));
  return `${lines.join("\n")}\n`;
}

export interface WorkspaceDelivered {
  // One event with `repo` per repo of the delivery, in its order. Empty when the commit message was refused.
  repos: DeliveryFinished[];
  // The event without `repo` for the whole delivery.
  whole: DeliveryFinished;
}

/**
 * A workspace delivery, in phases: the commit message once, then the commit of every repo, the check before the push
 * of every repo, the push of every branch, the change request of every repo (a draft when there are several repos),
 * the links, and last the draft change requests marked ready. When a repo fails before the push, no branch is pushed.
 * A repo that fails in a later phase skips the phases after it; the other repos go on, and their change requests stay
 * drafts. Each repo keeps its own progress, so a retry does only what is missing: it never commits a tree twice, never
 * pushes again what was pushed, and looks for the open change request of the branch before it opens one.
 * `earlier`: change requests of the run whose repo is not in this delivery; they are named, not touched.
 * With `automatic` in the inputs (no person approved): every change request of the delivery is read before the first
 * step, before each push, before each change request is opened or edited, and before the links; what a person did to one
 * stops every repo.
 */
export async function deliverWorkspace(repos: readonly RepoDelivery[], earlier: readonly EarlierChangeRequest[], save: Save): Promise<WorkspaceDelivered> {
  const first = repos[0];
  if (first === undefined) throw new Error("a workspace delivery needs at least one repo");
  const branch = first.input.branch;
  for (const r of repos) forTree(r.input, r.progress);
  const failed = new Map<string, StepError>(repos.flatMap((r) => (r.refused === undefined ? [] : [[r.repo, new StepError(r.refused.step, r.refused.error)] as const])));
  const each = async (phase: (r: RepoDelivery) => boolean, step: (r: RepoDelivery) => Promise<void>): Promise<void> => {
    for (const r of repos) {
      if (failed.has(r.repo) || !phase(r)) continue;
      try {
        await step(r);
      } catch (err) {
        failed.set(r.repo, failedOf(err));
      }
    }
  };
  let acted = false;
  const untouched = async (r: RepoDelivery, step: Step): Promise<void> => {
    if (!acted) {
      const reads = await Promise.allSettled(repos.map((one) => untouchedOnForge(one)));
      for (const [i, read] of reads.entries()) {
        if (read.status === "fulfilled") continue;
        acted = true;
        const { repo } = repos[i] as RepoDelivery;
        const why = failedOf(read.reason);
        // A repo that failed before keeps its own reason, unless a person acted on it.
        if (!failed.has(repo) || (why.stopped !== undefined && why.stopped.code !== "unreadable")) failed.set(repo, why);
      }
    }
    if (acted) throw failed.get(r.repo) ?? new StepError(step, "not done, because the change request of another repo cannot be used any more");
  };
  for (const r of repos) {
    if (failed.has(r.repo)) continue;
    await untouchedOnForge(r).catch((err: unknown) => void failed.set(r.repo, failedOf(err)));
  }
  if (failed.size > 0 && first.input.automatic === true) acted = true;
  const toCommit = acted ? [] : repos.filter((r) => !failed.has(r.repo) && !r.progress.commit_sha);
  if (toCommit.length > 0) {
    let msgFile: string;
    try {
      msgFile = await checkMessage((toCommit[0] as RepoDelivery).input);
    } catch (err) {
      const refused = failedOf(err);
      return { repos: [], whole: { type: "delivery.finished", ok: false, branch, failed_step: refused.step, failed_at: refused.step, error: refused.message } };
    }
    await each((r) => !r.progress.commit_sha, (r) => commitStep(r, msgFile, save));
  }
  await each((r) => !acted && !r.progress.pushed, (r) => pushCheck(r));
  let held: string | null = null;
  if (failed.size > 0) {
    held = [...failed].map(([repo, err]) => `repo ${repo} failed at the step ${err.step}: ${err.message}`).join("; ");
    const names = [...failed.keys()].map((repo) => `repo ${repo}`).join(" and ");
    for (const r of repos) {
      if (!failed.has(r.repo) && !r.progress.pushed) failed.set(r.repo, new StepError("push", `not pushed, so that no repo is pushed without the others: ${names} cannot be pushed`));
    }
  } else {
    await each((r) => !r.progress.pushed, (r) => untouched(r, "push").then(() => pushBranch(r, save)));
  }
  const draft = repos.length > 1;
  await each((r) => !r.progress.pr_url, async (r) => {
    if (r.input.earlier === undefined) return prStep(r, draft, save, () => untouched(r, "pr"));
    await untouched(r, "pr");
    await earlierStep(r, r.input.earlier, save);
  });
  if (failed.size === 0) await untouched(first, "pr").catch(() => undefined);
  const events = (): DeliveryFinished[] =>
    repos.map((r) => {
      const error = failed.get(r.repo);
      const extra: Partial<DeliveryFinished> = error === undefined ? { ok: true, pr_url: r.progress.pr_url } : { failed_step: error.step, error: error.message, ...(error.stopped === undefined ? {} : { stopped: error.stopped }) };
      if (r.progress.draft_url !== undefined && r.progress.draft_url === r.progress.pr_url) extra.draft = true;
      const event = finishedOf(r.input, r.progress, extra);
      r.progress.finished = { ...event, repo: r.repo };
      return r.progress.finished;
    });
  if (held !== null) {
    return { repos: events(), whole: { type: "delivery.finished", ok: false, branch, failed_at: "before_push", error: `nothing was pushed by this try: ${held}` } };
  }
  if (failed.size > 0) {
    const error = [...failed].map(([repo, err]) => `repo ${repo} failed at the step ${err.step}: ${err.message}`).join("; ");
    return { repos: events(), whole: { type: "delivery.finished", ok: false, branch, failed_at: "repos", error } };
  }
  const opened = repos.map((r) => ({ repo: r.repo, url: r.progress.pr_url as string })).filter((cr) => isWebLink(cr.url));
  const kept = earlier.filter((cr) => isWebLink(cr.url));
  if (opened.length + kept.length >= 2) {
    const linkErrors: string[] = [];
    for (const r of repos) {
      const body = linkedBody(r.input.pr_body, opened.filter((cr) => cr.repo !== r.repo), kept);
      if (r.progress.links === body) continue;
      try {
        checkStop(r.input, "pr");
        const bodyFile = join(r.input.run_dir, r.input.pr_body_file ?? "pr-body.md");
        writeFileSync(bodyFile, body);
        await r.input.forge.edit(r.input.project, r.progress.pr_url as string, r.input.pr_title, bodyFile, r.input.clone, r.progress.draft_url === r.progress.pr_url);
        r.progress.links = body;
        save();
      } catch (err) {
        linkErrors.push(`repo ${r.repo}: ${message(err)}`);
      }
    }
    if (linkErrors.length > 0) {
      return { repos: events(), whole: { type: "delivery.finished", ok: false, branch, failed_at: "links", error: `the links between the change requests could not be written: ${linkErrors.join("; ")}` } };
    }
  }
  const readyErrors: string[] = [];
  for (const r of repos) {
    const url = r.progress.draft_url;
    if (url === undefined || url !== r.progress.pr_url) continue;
    try {
      checkStop(r.input, "pr");
      if (r.input.forge.ready === undefined) throw new Error(`the forge ${r.input.forge.name} cannot mark a draft ready`);
      await r.input.forge.ready(r.input.project, url, r.input.clone);
      delete r.progress.draft_url;
      save();
    } catch (err) {
      readyErrors.push(`repo ${r.repo}: ${message(err)}`);
    }
  }
  if (readyErrors.length > 0) {
    return { repos: events(), whole: { type: "delivery.finished", ok: false, branch, failed_at: "ready", error: `every repo is pushed, but these change requests are still drafts: ${readyErrors.join("; ")}` } };
  }
  return { repos: events(), whole: { type: "delivery.finished", ok: true, branch } };
}

export interface PushItem {
  // The alias in a workspace run.
  repo?: string | undefined;
  input: DeliveryInput;
  progress: DeliveryProgress;
  // The run started from its branch on origin.
  continued?: boolean;
  // Set when the repo cannot be pushed at all, for example when its forge could not be read.
  refused?: string;
}

/**
 * The push a person asks for before the approval: the commit of each tree, as a delivery makes it, on the run branch.
 * No change request is opened. Nothing is pushed for any repo while one of them fails a check before the push. The
 * delivery later finds the commit in `progress` and pushes it again, which changes nothing when the branch is as it was
 * left, and is refused when somebody added to it.
 */
export async function pushOnly(items: readonly PushItem[], save: Save): Promise<PushedRepo[]> {
  const failed = new Map<PushItem, string>();
  const each = async (step: (item: PushItem) => Promise<void>): Promise<void> => {
    for (const item of items) {
      if (failed.has(item)) continue;
      try {
        await step(item);
      } catch (err) {
        failed.set(item, message(err));
      }
    }
  };
  for (const item of items) {
    if (item.refused !== undefined) failed.set(item, item.refused);
    else forTree(item.input, item.progress);
  }
  // The push would put code that no person approved into that change request.
  await each(async ({ input, continued }) => {
    // Its commits are in the base of the run, so no diff showed them, and a push would bring a deleted branch back.
    if (continued === true && (await remoteHead(input)) === null) throw new Error(`the branch ${input.branch}, which the run continued, is no longer on the remote, so nothing was pushed: a push would put its commits there again`);
    if (input.branch === input.base_branch) throw new Error(`the run branch is the base branch ${input.base_branch}, so nothing was pushed`);
    const open = await input.forge.findOpen(input.project, input.branch, input.clone).catch((err: unknown) => {
      throw new Error(`the forge could not say whether the branch ${input.branch} has an open change request, so nothing was pushed: ${message(err)}`);
    });
    if (open !== null) throw new Error(`the branch ${input.branch} has an open change request, ${open}. A push would change it before an approval, so nothing was pushed`);
  });
  const first = items.find((item) => !failed.has(item));
  if (first !== undefined) {
    let msgFile = "";
    try {
      msgFile = await checkMessage(first.input);
    } catch (err) {
      for (const item of items) if (!failed.has(item)) failed.set(item, message(err));
    }
    await each(async ({ input, progress }) => {
      if (!progress.commit_sha) await commitStep({ input, progress }, msgFile, save);
    });
  }
  // The next request picks the parent of its commit from what is on the remote then.
  const dropCommit = (item: PushItem): void => {
    delete item.progress.commit_sha;
    save();
  };
  if (items.length > 1) {
    await each(async (item) => {
      try {
        await pushCheck(item);
      } catch (err) {
        dropCommit(item);
        throw new Error(askedRefusal(item.input.branch, message(err)), { cause: err });
      }
    });
    const stopped = items.filter((item) => failed.has(item)).map((item) => `repo ${item.repo}`);
    if (stopped.length > 0) for (const item of items) if (!failed.has(item)) failed.set(item, `not pushed, so that no repo is pushed without the others: ${stopped.join(" and ")} cannot be pushed`);
  }
  await each(async (item) => {
    delete item.progress.pushed;
    try {
      await pushBranch(item, save, false);
    } catch (err) {
      dropCommit(item);
      throw err;
    }
  });
  return items.map((item) => {
    const { repo, input, progress } = item;
    const error = failed.get(item);
    const out: PushedRepo = { ...(repo === undefined ? {} : { repo }), tree: input.tree, ok: error === undefined };
    if (error === undefined) out.commit_sha = progress.commit_sha;
    else out.error = redactStart(error).text.slice(0, PUSH_LIMITS.error);
    return out;
  });
}
