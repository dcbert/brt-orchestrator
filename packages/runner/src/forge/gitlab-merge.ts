import type { MergeMethod } from "@brt/protocol";
import { MergeReadError, type ChangeRequestFacts, type ChangedFile, type ForgeChecks, type MergeReader, type MergedCommit } from "./adapters.ts";
import { checkBranch } from "./forge.ts";
import { byOther, forgeText, getJson, loginOf } from "./github-merge.ts";
import { GITLAB_PROJECT_PATTERN, fromProjectItself, glab, listMrs, projectRef } from "./gitlab.ts";
import { GITLAB_READER_VERIFIED, glabApiGet, readGitlabProtection, withDeadline, type ApiGet } from "./protection.ts";

// The merge step on GitLab. Every call and field here is read from GitLab's documentation and glab's help text only;
// none was run against a GitLab instance. Until it is, the runner refuses to merge on GitLab (GITLAB_MERGE_VERIFIED).
export const GITLAB_MERGE_VERIFIED = false;

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const PAGE = 100;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const sha = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !SHA.test(value)) throw new MergeReadError(`${what} is not a commit id`);
  return value;
};

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MR_STATES: Record<string, ChangeRequestFacts["state"]> = { opened: "open", merged: "merged", closed: "closed" };

// detailed_merge_status of GitLab: what each value means for the merge step. A value not listed is not understood.
const WAIT_TO_COMPUTE = new Set(["checking", "unchecked", "preparing", "approvals_syncing"]);
const REVIEW = new Set(["not_approved", "requested_changes"]);
// The pipeline is judged by the merge step itself (m4); the draft and the state by m1.
const JUDGED_ELSEWHERE = new Set(["mergeable", "ci_must_pass", "ci_still_running", "draft_status", "not_open", "conflict", "need_rebase"]);
const BLOCKING = new Set(["discussions_not_resolved", "blocked_status", "external_status_checks", "status_checks_must_pass", "jira_association_missing", "commits_status", "security_policy_violations", "merge_time", "locked_paths", "locked_lfs_files", "title_regex", "merge_request_blocked"]);

function mrFacts(mr: unknown, project: string, branch: string, host: string | undefined): ChangeRequestFacts & { merge_commit: string | null; merged_by: string | null } {
  if (!isObject(mr)) throw new MergeReadError("the merge request had another form");
  if (mr.source_branch !== branch || typeof mr.source_project_id !== "number" || mr.source_project_id !== mr.target_project_id) throw new MergeReadError("the merge request is not of the run branch of the project itself");
  const id = mr.iid;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new MergeReadError("the merge request iid could not be read");
  const url = mr.web_url;
  const where = host === undefined ? `https://[^/]+/${escape(project)}` : `https://${escape(host)}/${escape(project)}`;
  if (typeof url !== "string" || !new RegExp(`^${where}/-/merge_requests/${id}$`, "i").test(url)) throw new MergeReadError("the merge request has a URL outside the project");
  const state = MR_STATES[String(mr.state)];
  if (state === undefined) throw new MergeReadError("the merge request has a state the runner does not merge from");
  const status = mr.detailed_merge_status;
  if (typeof status !== "string" || !(WAIT_TO_COMPUTE.has(status) || REVIEW.has(status) || JUDGED_ELSEWHERE.has(status) || BLOCKING.has(status))) {
    throw new MergeReadError("whether the merge request can be merged could not be read");
  }
  if (typeof mr.draft !== "boolean" || typeof mr.has_conflicts !== "boolean" || typeof mr.merge_when_pipeline_succeeds !== "boolean" || typeof mr.target_branch !== "string") {
    throw new MergeReadError("the merge request had another form");
  }
  const facts: ChangeRequestFacts & { merge_commit: string | null; merged_by: string | null } = {
    url,
    id,
    state,
    draft: mr.draft,
    head_sha: sha(mr.sha, "the head of the merge request"),
    base_branch: mr.target_branch,
    mergeable: mr.has_conflicts || status === "conflict" ? "conflict" : WAIT_TO_COMPUTE.has(status) ? "unknown" : "yes",
    review: REVIEW.has(status) ? "required" : "ok",
    auto_merge: mr.merge_when_pipeline_succeeds,
    merge_commit: mr.merge_commit_sha === null || mr.merge_commit_sha === undefined ? null : sha(mr.merge_commit_sha, "the merge commit of the merge request"),
    merged_by: loginOf(mr.merge_user, "username"),
  };
  if (BLOCKING.has(status)) facts.blocked = `GitLab says the merge request cannot be merged: ${status}`;
  return facts;
}

// Job statuses of the commit, the latest of each. success passes; skipped and manual never will by themselves.
async function gitlabChecks(get: ApiGet, base: string, commit: string): Promise<ForgeChecks> {
  const list = await getJson(get, `${base}/repository/commits/${commit}/statuses?per_page=${PAGE}`, "the statuses of the commit");
  if (!Array.isArray(list)) throw new MergeReadError("the statuses of the commit had another form");
  if (list.length >= PAGE) throw new MergeReadError(`the commit has more statuses than the runner reads (${PAGE})`);
  const checks: ForgeChecks = { total: 0, passed: 0, pending: 0, failed: 0 };
  for (const item of list) {
    const status = isObject(item) ? item.status : undefined;
    checks.total += 1;
    if (status === "success") checks.passed += 1;
    else if (["failed", "canceled", "canceling", "skipped", "manual"].includes(String(status))) checks.failed += 1;
    else if (["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled"].includes(String(status))) checks.pending += 1;
    else throw new MergeReadError("a status of the commit is unknown");
  }
  return checks;
}

// GitLab's diff text of a file has no header lines: every line that starts with + or - is a changed line.
const changedLines = (diff: string): number => diff.split("\n").filter((line) => line.startsWith("+") || line.startsWith("-")).length;

async function gitlabFiles(get: ApiGet, base: string, from: string, to: string): Promise<{ files: ChangedFile[]; complete: boolean }> {
  const answer = await getJson(get, `${base}/repository/compare?from=${from}&to=${to}&straight=true`, "the comparison of the base commit and the delivered commit");
  if (!isObject(answer) || !Array.isArray(answer.diffs) || answer.compare_timeout === true) throw new MergeReadError("the comparison had another form or timed out");
  let complete = true;
  const files = answer.diffs.map((diff): ChangedFile => {
    if (!isObject(diff) || typeof diff.new_path !== "string" || typeof diff.old_path !== "string" || typeof diff.renamed_file !== "boolean" || typeof diff.diff !== "string") {
      throw new MergeReadError("a changed file had another form");
    }
    if (diff.too_large === true || diff.collapsed === true) complete = false;
    // GitLab's diff of a binary file is empty or "Binary files ... differ"; an empty diff of a rename alone or of an empty
    // new file cannot be told apart from it, except a rename with no other change.
    const binary = /^Binary files /.test(diff.diff) || (diff.diff === "" && !(diff.renamed_file && diff.new_file !== true && diff.deleted_file !== true));
    const file: ChangedFile = { path: diff.new_path, renamed: diff.renamed_file, changed_lines: changedLines(diff.diff), binary };
    if (diff.renamed_file || diff.old_path !== diff.new_path) file.old_path = diff.old_path;
    return file;
  });
  return { files, complete };
}

export function gitlabMergeState(bin: string, host: string | undefined, project: string, branch: string, get: ApiGet = glabApiGet(bin, host)): MergeReader {
  if (!GITLAB_PROJECT_PATTERN.test(project)) throw new MergeReadError(`the project ${JSON.stringify(project)} is not group/name`);
  const base = `projects/${encodeURIComponent(project)}`;
  const mergers = new Map<number, string | null | undefined>();
  const read = async (id: number) => mrFacts(await getJson(get, `${base}/merge_requests/${id}`, "the merge request"), project, branch, host);
  return {
    changeRequest: async (number) => {
      const list = await listMrs(bin, project, branch, true, host).catch((err: unknown) => {
        throw new MergeReadError(err instanceof Error ? err.message : String(err));
      });
      const ours = list.filter((item) => fromProjectItself(item, branch) && typeof item.iid === "number");
      const open = ours.filter((item) => item.state === "opened");
      if (number === undefined && open.length > 1) throw new MergeReadError("the branch has more than one open merge request");
      const pick = number === undefined ? (open[0] ?? ours[0]) : ours.find((item) => item.iid === number);
      if (pick === undefined) return null;
      const facts: Partial<Awaited<ReturnType<typeof read>>> = await read(pick.iid as number);
      if (facts.id !== undefined) mergers.set(facts.id, facts.merged_by);
      delete facts.merge_commit;
      delete facts.merged_by;
      return facts as ChangeRequestFacts;
    },
    baseHead: async (name) => {
      const answer = await getJson(get, `${base}/repository/branches/${encodeURIComponent(checkBranch(name))}`, "the base branch");
      if (!isObject(answer) || answer.name !== name || !isObject(answer.commit)) throw new MergeReadError("the base branch had another form");
      return sha(answer.commit.id, "the commit of the base branch");
    },
    // A merge train is GitLab's merge queue: a project that uses it has merge_trains_enabled.
    mergeQueue: async () => {
      const answer = await getJson(get, base, "the project");
      if (!isObject(answer) || (answer.merge_trains_enabled !== undefined && typeof answer.merge_trains_enabled !== "boolean")) throw new MergeReadError("the project had another form");
      return answer.merge_trains_enabled === true;
    },
    protection: async () => (GITLAB_READER_VERIFIED ? withDeadline((reader) => readGitlabProtection(reader, project), get) : { state: "unknown", reason: "gitlab_not_verified" }),
    checks: (commit) => gitlabChecks(get, base, sha(commit, "the delivered commit")),
    changedFiles: (from, to) => gitlabFiles(get, base, sha(from, "the base commit"), sha(to, "the delivered commit")),
    // The project's own setting decides the form of the merge, not a flag of the call.
    methodProblem: async (method) => {
      if (method !== "merge") return `the runner merges on GitLab only with a merge commit, not with ${method}`;
      const answer = await getJson(get, base, "the project");
      if (!isObject(answer) || typeof answer.merge_method !== "string" || typeof answer.squash_option !== "string") throw new MergeReadError("the merge settings of the project could not be read");
      if (answer.merge_method !== "merge") return `the project merges with "${forgeText(answer.merge_method, 40)}", not with a merge commit`;
      if (answer.squash_option === "always") return "the project squashes every merge";
      if (!["never", "default_off", "default_on"].includes(answer.squash_option)) throw new MergeReadError("the squash setting of the project could not be read");
      return null;
    },
    mergedCommit: async (id): Promise<MergedCommit | null> => {
      const mr = await read(id);
      if (mr.state !== "merged") return null;
      if (mr.merge_commit === null) throw new MergeReadError("the merged merge request names no merge commit");
      const commit = await getJson(get, `${base}/repository/commits/${mr.merge_commit}`, "the merge commit");
      if (!isObject(commit) || commit.id !== mr.merge_commit || !Array.isArray(commit.parent_ids)) throw new MergeReadError("the merge commit had another form");
      return { sha: mr.merge_commit, parents: commit.parent_ids.map((parent) => sha(parent, "a parent of the merge commit")) };
    },
    mergedByOther: (id) => byOther(get, mergers.get(id), "username"),
  };
}

// --auto-merge=false: glab sets GitLab's own automatic merge by default when a pipeline runs. Never
// --remove-source-branch, never --squash or --rebase (the project's setting decides the form, checked before).
export async function gitlabMerge(bin: string, host: string | undefined, project: string, change: ChangeRequestFacts, method: MergeMethod, commit: string): Promise<void> {
  if (method !== "merge") throw new Error(`the runner merges on GitLab only with a merge commit, not with ${method}`);
  await glab(bin, ["mr", "merge", `--repo=${projectRef(project, host)}`, `--sha=${sha(commit, "the delivered commit")}`, "--auto-merge=false", "--yes", "--", String(change.id)], { host });
}
