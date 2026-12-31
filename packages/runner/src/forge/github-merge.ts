import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKS_ACCESS_HELP, NO_CHECKS_ACCESS, type MergeMethod } from "@brt/protocol";
import { ForgeRefusedError, MergeReadError, type ChangeRequestFacts, type ChangedFile, type ForgeChecks, type MergeReader, type MergedCommit } from "./adapters.ts";
import { GhError, checkBranch, gh, ghOutput } from "./forge.ts";
import { ghApiGet, readGithubProtection, withDeadline, type ApiAnswer, type ApiGet } from "./protection.ts";

// The merge step on GitHub. Reads go through `gh pr list` (the review decision and the merge state exist only in
// GitHub's GraphQL answer) and `gh api --method GET`; the one write is `gh pr merge` bound to the head commit.

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// GitHub lists at most 300 files in a comparison.
const COMPARE_FILES = 300;
const PAGE = 100;
// The blob id of a file with no content, in a SHA-1 repo and in a SHA-256 repo.
const EMPTY_BLOBS = new Set(["e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"]);
// How long a check suite with no check run is waited for.
const EMPTY_SUITE_MS = 5 * 60_000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// One line of the forge's own words, without controls, cut.
export const forgeText = (text: string, max = 300): string => {
  const plain = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();
  return plain.length <= max ? plain : `${plain.slice(0, max - 1)}…`;
};

function json(body: string, what: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new MergeReadError(`${what}: the answer was not JSON`);
  }
}

// A 200 answer as JSON, else a MergeReadError with the forge's message.
export async function getJson(get: ApiGet, endpoint: string, what: string): Promise<unknown> {
  const answer: ApiAnswer = await get(endpoint);
  if (answer.status !== 200) {
    const parsed = (() => {
      try {
        return JSON.parse(answer.body) as unknown;
      } catch {
        return undefined;
      }
    })();
    const message = isObject(parsed) && typeof parsed.message === "string" ? parsed.message : (answer.error ?? "");
    throw new MergeReadError(`${what} could not be read${answer.status === 0 ? "" : ` (HTTP ${answer.status})`}${message === "" ? "" : `: ${forgeText(message)}`}`);
  }
  return json(answer.body, what);
}

const sha = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !SHA.test(value)) throw new MergeReadError(`${what} is not a commit id`);
  return value;
};

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const enc = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

const PR_FIELDS = "number,url,state,isDraft,headRefName,headRefOid,headRepositoryOwner,isCrossRepository,baseRefName,mergeable,mergeStateStatus,reviewDecision,mergeCommit,mergedBy,autoMergeRequest";
const PR_STATES: Record<string, ChangeRequestFacts["state"]> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };
const MERGEABLE: Record<string, ChangeRequestFacts["mergeable"]> = { MERGEABLE: "yes", CONFLICTING: "conflict", UNKNOWN: "unknown" };
const MERGE_STATES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE", "BLOCKED", "BEHIND", "DIRTY", "DRAFT", "UNKNOWN"]);
const REVIEWS: Record<string, ChangeRequestFacts["review"]> = { "": "ok", APPROVED: "ok", REVIEW_REQUIRED: "required", CHANGES_REQUESTED: "required" };

type PrItem = { facts: ChangeRequestFacts; merge_commit: string | null; merged_by: string | null };

export const loginOf = (user: unknown, field: string): string | null => {
  const login = isObject(user) ? user[field] : undefined;
  return typeof login === "string" && login !== "" ? login.toLowerCase() : null;
};

// MergeReader.mergedByOther, with the logins of the merged change requests that the reader saw.
export async function byOther(get: ApiGet, merger: string | null | undefined, field: string): Promise<boolean> {
  if (merger == null) return false;
  const own = loginOf(await getJson(get, "user", "the login of the runner").catch(() => null), field);
  return own !== null && own !== merger;
}

// One item of `gh pr list`, or null when it is not a pull request of the branch of the project itself.
function prItem(item: unknown, project: string, branch: string, host: string): PrItem | null {
  if (!isObject(item)) throw new MergeReadError("gh pr list printed an item that is not an object");
  const owner = isObject(item.headRepositoryOwner) ? item.headRepositoryOwner.login : undefined;
  if (item.headRefName !== branch || item.isCrossRepository !== false || typeof owner !== "string" || owner.toLowerCase() !== project.split("/")[0]?.toLowerCase()) return null;
  const url = item.url;
  if (typeof url !== "string" || !new RegExp(`^https://${escape(host)}/${escape(project)}/pull/[1-9]\\d*$`, "i").test(url)) throw new MergeReadError("the pull request has a URL outside the project");
  const id = item.number;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !url.endsWith(`/pull/${id}`)) throw new MergeReadError("the pull request number could not be read");
  const state = PR_STATES[String(item.state)];
  const mergeable = MERGEABLE[String(item.mergeable)];
  const review = item.reviewDecision === null ? "ok" : REVIEWS[String(item.reviewDecision)];
  if (state === undefined) throw new MergeReadError("the pull request has an unknown state");
  if (mergeable === undefined || typeof item.mergeStateStatus !== "string" || !MERGE_STATES.has(item.mergeStateStatus)) throw new MergeReadError("whether the pull request can be merged could not be read");
  if (review === undefined) throw new MergeReadError("the review decision of the pull request could not be read");
  if (typeof item.isDraft !== "boolean") throw new MergeReadError("whether the pull request is a draft could not be read");
  if (typeof item.baseRefName !== "string") throw new MergeReadError("the base branch of the pull request could not be read");
  if (item.autoMergeRequest !== null && !isObject(item.autoMergeRequest)) throw new MergeReadError("the automatic merge of the pull request could not be read");
  let mergeCommit: string | null = null;
  if (item.mergeCommit !== null) {
    if (!isObject(item.mergeCommit)) throw new MergeReadError("the merge commit of the pull request could not be read");
    mergeCommit = sha(item.mergeCommit.oid, "the merge commit of the pull request");
  }
  const facts: ChangeRequestFacts = {
    url,
    id,
    state,
    draft: item.isDraft,
    head_sha: sha(item.headRefOid, "the head of the pull request"),
    base_branch: item.baseRefName,
    mergeable: item.mergeStateStatus === "DIRTY" ? "conflict" : mergeable,
    review,
    auto_merge: item.autoMergeRequest !== null,
  };
  return { facts, merge_commit: mergeCommit, merged_by: loginOf(item.mergedBy, "login") };
}

async function listPrs(bin: string, host: string, project: string, branch: string): Promise<PrItem[]> {
  const out = await gh(bin, ["pr", "list", `--repo=${project}`, `--head=${checkBranch(branch)}`, "--state=all", `--json=${PR_FIELDS}`, `--limit=${PAGE}`], undefined, host).catch((err: unknown) => {
    throw new MergeReadError(err instanceof Error ? err.message : String(err));
  });
  const list = json(out, "gh pr list");
  if (!Array.isArray(list)) throw new MergeReadError("gh pr list printed no list");
  if (list.length >= PAGE) throw new MergeReadError(`the branch has ${PAGE} or more pull requests`);
  return list.map((item) => prItem(item, project, branch, host)).filter((item): item is PrItem => item !== null);
}

function chosen(items: readonly PrItem[], number?: number): PrItem | null {
  if (number !== undefined) return items.find((item) => item.facts.id === number) ?? null;
  const open = items.filter((item) => item.facts.state === "open");
  if (open.length > 1) throw new MergeReadError("the branch has more than one open pull request");
  return open[0] ?? items[0] ?? null;
}

// GitHub opens a check suite on every commit for each installed app that may write checks, also for an app that never
// does: that suite stays queued with no check run for ever. GitHub Actions is never treated as such an app.
function neverReports(suite: Record<string, unknown>, now: number): boolean {
  const app = isObject(suite.app) ? suite.app.slug : undefined;
  const created = typeof suite.created_at === "string" ? Date.parse(suite.created_at) : Number.NaN;
  return suite.status === "queued" && suite.latest_check_runs_count === 0 && typeof app === "string" && app !== "github-actions" && now - created >= EMPTY_SUITE_MS;
}

// GitHub's check runs on a commit (the latest of each name) and its commit statuses. success passes; every other end
// (failure, cancelled, timed_out, action_required, startup_failure, stale, neutral, skipped) does not, and never will
// by itself.
async function githubChecks(get: ApiGet, base: string, commit: string): Promise<ForgeChecks> {
  const checks: ForgeChecks = { total: 0, passed: 0, pending: 0, failed: 0 };
  const runs = await getJson(get, `${base}/commits/${commit}/check-runs?filter=latest&per_page=${PAGE}`, "the check runs of the commit");
  if (!isObject(runs) || !Array.isArray(runs.check_runs) || !isCount(runs.total_count)) throw new MergeReadError("the check runs of the commit had another form");
  if (runs.total_count !== runs.check_runs.length) throw new MergeReadError(`the commit has more check runs than the runner reads (${PAGE})`);
  for (const run of runs.check_runs) {
    if (!isObject(run)) throw new MergeReadError("a check run had another form");
    checks.total += 1;
    if (run.status === "completed") {
      if (run.conclusion === "success") checks.passed += 1;
      else if (typeof run.conclusion === "string") checks.failed += 1;
      else throw new MergeReadError("a finished check run has no conclusion");
    } else if (["queued", "in_progress", "waiting", "requested", "pending"].includes(String(run.status))) checks.pending += 1;
    else throw new MergeReadError("a check run has an unknown status");
  }
  const status = await getJson(get, `${base}/commits/${commit}/status?per_page=${PAGE}`, "the commit statuses");
  if (!isObject(status) || !Array.isArray(status.statuses) || !isCount(status.total_count)) throw new MergeReadError("the commit statuses had another form");
  if (status.total_count !== status.statuses.length) throw new MergeReadError(`the commit has more statuses than the runner reads (${PAGE})`);
  for (const item of status.statuses) {
    const state = isObject(item) ? item.state : undefined;
    checks.total += 1;
    if (state === "success") checks.passed += 1;
    else if (state === "pending") checks.pending += 1;
    else if (state === "failure" || state === "error") checks.failed += 1;
    else throw new MergeReadError("a commit status has an unknown state");
  }
  // A suite that has not completed, also a new one with no check run yet: its checks are not all known, so the step waits.
  const suites = await getJson(get, `${base}/commits/${commit}/check-suites?per_page=${PAGE}`, "the check suites of the commit");
  if (!isObject(suites) || !Array.isArray(suites.check_suites) || !isCount(suites.total_count)) throw new MergeReadError("the check suites of the commit had another form");
  if (suites.total_count !== suites.check_suites.length) throw new MergeReadError(`the commit has more check suites than the runner reads (${PAGE})`);
  checks.suites_pending = 0;
  checks.suites_failed = 0;
  for (const suite of suites.check_suites) {
    const state = isObject(suite) ? suite.status : undefined;
    if (state === "completed") {
      // As for a check run: only success passes, also for a suite with no check run.
      const conclusion = (suite as Record<string, unknown>).conclusion;
      if (typeof conclusion !== "string") throw new MergeReadError("a finished check suite has no conclusion");
      if (conclusion !== "success") checks.suites_failed += 1;
      continue;
    }
    if (["queued", "in_progress", "waiting", "requested", "pending"].includes(String(state))) {
      if (neverReports(suite as Record<string, unknown>, Date.now())) checks.suites_ignored = (checks.suites_ignored ?? 0) + 1;
      else checks.suites_pending += 1;
    } else throw new MergeReadError("a check suite has an unknown status");
  }
  return checks;
}

const FILE_STATES = new Set(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);

async function githubFiles(get: ApiGet, base: string, from: string, to: string): Promise<{ files: ChangedFile[]; complete: boolean }> {
  const answer = await getJson(get, `${base}/compare/${from}...${to}`, "the comparison of the base commit and the delivered commit");
  if (!isObject(answer) || !isObject(answer.merge_base_commit)) throw new MergeReadError("the comparison had another form");
  if (answer.merge_base_commit.sha !== from || answer.behind_by !== 0) throw new MergeReadError("the delivered commit is not on the base commit, as the forge compares them");
  const list = answer.files ?? [];
  if (!Array.isArray(list)) throw new MergeReadError("the changed files had another form");
  const files = list.map((file): ChangedFile => {
    if (!isObject(file) || typeof file.filename !== "string" || !FILE_STATES.has(String(file.status)) || !isCount(file.additions) || !isCount(file.deletions)) {
      throw new MergeReadError("a changed file had another form");
    }
    if (file.patch !== undefined && typeof file.patch !== "string") throw new MergeReadError("a changed file had another form");
    const renamed = file.status === "renamed" || file.status === "copied";
    // GitHub gives no patch text for a binary file (and for a text diff too large to show, which cannot be told apart).
    // A rename or copy with no change in content has no patch either, and is not binary content of this change. Nor has
    // an added file with no content.
    const pure = renamed && file.additions + file.deletions === 0;
    const empty = file.status === "added" && typeof file.sha === "string" && EMPTY_BLOBS.has(file.sha);
    const changed: ChangedFile = { path: file.filename, renamed, changed_lines: file.additions + file.deletions, binary: file.patch === undefined && !pure && !empty };
    if (file.previous_filename !== undefined) {
      if (typeof file.previous_filename !== "string") throw new MergeReadError("a renamed file had another form");
      changed.old_path = file.previous_filename;
    }
    return changed;
  });
  return { files, complete: files.length < COMPARE_FILES };
}

// The rules of the branch, which the runner's login may not read: GitHub answers 403 (and on a private repo of a free
// plan "Upgrade to GitHub Pro"). That answer only, and no other failure, gives "unreadable": the step goes on as for an
// unprotected repo.
const PLAN_REFUSAL = /upgrade to github pro|not available for (?:this|your) plan/i;

async function mergeQueueOn(get: ApiGet, base: string, branch: string): Promise<boolean | "unreadable"> {
  const endpoint = `${base}/rules/branches/${enc(checkBranch(branch))}?per_page=${PAGE}`;
  const answer = await get(endpoint);
  if (answer.status === 403 || (answer.status === 404 && PLAN_REFUSAL.test(answer.body))) return "unreadable";
  const rules = await getJson(async () => answer, endpoint, "the rules of the base branch, so a merge queue cannot be ruled out,");
  if (!Array.isArray(rules)) throw new MergeReadError("the rules of the base branch had another form");
  if (rules.length >= PAGE) throw new MergeReadError("the base branch has more rules than the runner reads");
  if (!rules.every((rule) => isObject(rule) && typeof rule.type === "string")) throw new MergeReadError("a rule of the base branch had another form");
  return rules.some((rule) => (rule as { type: string }).type === "merge_queue");
}

export function githubMergeState(bin: string, host: string, project: string, branch: string, get: ApiGet = ghApiGet(bin, host)): MergeReader {
  const parts = /^([\w.-]+)\/([\w.-]+)$/.exec(project);
  if (parts === null) throw new MergeReadError(`the project ${JSON.stringify(project)} is not owner/name`);
  const base = `repos/${encodeURIComponent(parts[1] as string)}/${encodeURIComponent(parts[2] as string)}`;
  const mergers = new Map<number, string | null>();
  return {
    changeRequest: async (number) => {
      const item = chosen(await listPrs(bin, host, project, branch), number);
      if (item !== null) mergers.set(item.facts.id, item.merged_by);
      return item?.facts ?? null;
    },
    mergedByOther: (id) => byOther(get, mergers.get(id), "login"),
    baseHead: async (name) => {
      const answer = await getJson(get, `${base}/branches/${enc(checkBranch(name))}`, "the base branch");
      if (!isObject(answer) || answer.name !== name || !isObject(answer.commit)) throw new MergeReadError("the base branch had another form");
      return sha(answer.commit.sha, "the commit of the base branch");
    },
    mergeQueue: (name) => mergeQueueOn(get, base, name),
    protection: () => withDeadline((read) => readGithubProtection(read, project), get),
    checks: (commit) =>
      githubChecks(get, base, sha(commit, "the delivered commit")).catch((err: unknown) => {
        if (err instanceof MergeReadError && NO_CHECKS_ACCESS.test(err.message)) throw new MergeReadError(`${err.message}. ${CHECKS_ACCESS_HELP}`);
        throw err;
      }),
    changedFiles: (from, to) => githubFiles(get, base, sha(from, "the base commit"), sha(to, "the delivered commit")),
    methodProblem: async (method) => (method === "merge" || method === "squash" ? null : `the runner does not merge with ${method} on GitHub`),
    mergedCommit: async (id): Promise<MergedCommit | null> => {
      const item = (await listPrs(bin, host, project, branch)).find((pr) => pr.facts.id === id);
      if (item === undefined) throw new MergeReadError("the pull request is not listed any more");
      if (item.facts.state !== "merged") return null;
      if (item.merge_commit === null) throw new MergeReadError("the merged pull request names no merge commit");
      const commit = await getJson(get, `${base}/commits/${item.merge_commit}`, "the merge commit");
      if (!isObject(commit) || commit.sha !== item.merge_commit || !Array.isArray(commit.parents) || !isObject(commit.commit) || !isObject(commit.commit.tree)) {
        throw new MergeReadError("the merge commit had another form");
      }
      const parents = commit.parents.map((parent) => sha(isObject(parent) ? parent.sha : undefined, "a parent of the merge commit"));
      return { sha: item.merge_commit, parents, tree: sha(commit.commit.tree.sha, "the tree of the merge commit") };
    },
  };
}

const METHOD_FLAGS: Partial<Record<MergeMethod, string>> = { merge: "--merge", squash: "--squash" };

// In an empty folder of its own: in a clone, gh would also act on the local branch.
export async function githubMerge(bin: string, host: string, project: string, change: ChangeRequestFacts, method: MergeMethod, commit: string): Promise<void> {
  const flag = METHOD_FLAGS[method];
  if (flag === undefined) throw new Error(`the runner does not merge with ${method} on GitHub`);
  if (!new RegExp(`^https://${escape(host)}/${escape(project)}/pull/${change.id}$`, "i").test(change.url)) throw new Error("refusing to merge a pull request outside the project");
  const cwd = mkdtempSync(join(tmpdir(), "brt-merge-"));
  try {
    const { stderr } = await ghOutput(bin, ["pr", "merge", flag, `--match-head-commit=${sha(commit, "the delivered commit")}`, "--", change.url], cwd, host);
    // gh merged nothing then, and still ends with success. On a base branch with a merge queue GitHub may merge it later.
    if (/Pull request \S+#\d+ (?:was already merged|is already queued to merge)|The merge strategy for .+ is set by the merge queue/.test(stderr)) throw new GhError(`gh merged nothing: ${forgeText(stderr)}`);
  } catch (err) {
    // gh prints GitHub's own refusal of the mergePullRequest mutation as "GraphQL: <message>", and "X Pull request
    // <repo>#<n> is not mergeable: <why>" when it stops before it sends the mutation. Anything else (a timeout, a
    // signal, a transport error) may have merged.
    if (err instanceof GhError && /^gh pr merge failed: (?:GraphQL: \S|X Pull request \S+#\d+ is not mergeable: \S)/.test(err.message)) throw new ForgeRefusedError(err.message);
    throw err;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
