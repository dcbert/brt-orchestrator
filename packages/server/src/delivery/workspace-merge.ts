import { shownRead } from "../runs/forge-read.ts";
import { AUTO_DELIVERY_LIMITS, AutoDeliverySettings, MERGE_LIMITS, MergeTarget, mergeCodeText, otherBaseText, repoMergeText, repoOnDefault, type MergedBy, type RunRepoMerge } from "@brt/protocol";
import type { AutomaticInputs, MergeOutcome } from "./automatic.ts";
import { lastCaptureTrees, type EventOf, type Facts, type MergeFacts, type MergeRepoFacts } from "../runs/facts.ts";
import { mergeOfNow } from "../runs/earlier-delivery.ts";
import { readNotOpen } from "../runs/not-open.ts";
import { webUrl } from "../runs/urls.ts";

// The merge of a run that changed several repos: one command names them all, and each one can end in another way. Pure,
// as automatic.ts. Nothing here says "merged" of a repo without the runner's word for exactly the commit it was asked for.

type Answer = EventOf<"merge.finished">;
type Entry = Answer["repos"][number];
type Judged = { state: "merged" | "waiting" | "not_merged" | "not_tried" | "not_known"; code?: string | undefined; commit?: string | undefined; change_request?: "merged" | "closed"; merged_by?: MergedBy; other_change?: true; other_base?: string | undefined };

// The code of a merged change that is not exactly the delivered change on the base of the run; undefined when it is.
export function mergedCode(target: MergeTarget, entry: Entry, tree: string | undefined): string | undefined {
  if (entry.code !== undefined) return entry.code;
  if (entry.other_base !== undefined) return "merged_other_base";
  if (entry.merge_commit_sha === undefined || entry.parents === undefined || entry.tree === undefined || entry.method !== target.method) return "merged_unverified";
  const parents = target.method === "squash" ? [target.base_sha] : [target.base_sha, target.commit_sha];
  const expected = entry.tree === tree && entry.parents.length === parents.length && parents.every((sha, i) => entry.parents?.[i] === sha);
  return expected ? undefined : "merged_other_base";
}

export const sameTarget = (target: MergeTarget, entry: Entry): boolean => entry.repo.toLowerCase() === target.repo.toLowerCase() && entry.commit_sha === target.commit_sha;

function judgeEntry(target: MergeTarget, entry: Entry, tree: string | undefined): Judged {
  switch (entry.state) {
    case "merged":
      return { state: "merged", commit: entry.merge_commit_sha, code: mergedCode(target, entry, tree), other_base: entry.other_base };
    case "waiting":
      return { state: "waiting", code: entry.code };
    case "not_tried":
      return { state: "not_tried" };
    case "refused": {
      if (entry.code === "merge_unconfirmed") return { state: "not_known", code: entry.code };
      const said: Judged = { state: "not_merged", code: entry.code };
      if (entry.code !== "not_open") return said;
      const read = readNotOpen(entry);
      if (read.kind === "unknown") return said;
      if (read.kind === "closed") return { ...said, change_request: "closed" };
      return { ...said, change_request: "merged", merged_by: read.by, other_base: entry.other_base, ...(read.kind === "delivered" ? {} : { other_change: true as const }) };
    }
    default:
      return { state: "not_known", code: entry.code };
  }
}

// What the answer says of each target, in the order of the command. An answer that disagrees with itself proves nothing
// about the repos it disagrees on.
function judgeAnswer(request: EventOf<"merge.requested">, answer: Answer, repos: readonly MergeRepoFacts[]): Judged[] {
  const unknown: Judged = { state: "not_known" };
  if (answer.kind !== request.kind || request.repos.length !== repos.length || answer.repos.some((entry) => !request.repos.some((target) => sameTarget(target, entry)))) return repos.map(() => unknown);
  const judged = request.repos.map((target, i): Judged => {
    const said = answer.repos.filter((entry) => sameTarget(target, entry));
    return said.length === 1 ? judgeEntry(target, said[0] as Entry, repos[i]?.tree) : unknown;
  });
  const every = judged.every((j) => j.state === "merged");
  if (answer.state === "merged") return judged.map((j) => (j.state === "merged" ? j : unknown));
  if (every) return judged.map(() => unknown);
  if (answer.state === "waiting" || answer.state === "refused" || judged.some((j) => j.state === "not_known")) return judged;
  return judged.map((j) => (j.state === "merged" ? j : unknown));
}

const answered = (merge: MergeFacts): Judged[] | undefined => (merge.repos === undefined || merge.request === undefined || merge.answer === undefined ? undefined : judgeAnswer(merge.request, merge.answer, merge.repos));

// The answer as a whole. "partial" comes before everything but a complete merge, also when the runner says that it waits:
// a command that came again after a crash can find one repo merged and the next one waiting.
export function workspaceOutcome(merge: MergeFacts): MergeOutcome | undefined {
  const all = answered(merge);
  if (all === undefined) return undefined;
  const merged = all.filter((j) => j.state === "merged");
  if (all.length > 0 && merged.length === all.length) return { state: "merged", code: merged.find((j) => j.code !== undefined)?.code };
  if (merged.length > 0) return { state: "partial", code: all.find((j) => j.state !== "merged" && j.code !== undefined)?.code };
  if (all.some((j) => j.state === "not_known")) return { state: "unknown", code: "merge_unconfirmed" };
  const refused = all.find((j) => j.state === "not_merged");
  if (refused !== undefined || merge.answer?.state !== "waiting" || !all.some((j) => j.state === "waiting")) return { state: "refused", code: refused?.code };
  return { state: "waiting", code: all.find((j) => j.state === "waiting")?.code };
}

/** Every repo of one automatic merge. merging: the run still waits for it, so a repo without a final word waits too. */
export function repoMerges(merge: MergeFacts, merging: boolean): RunRepoMerge[] {
  const said = answered(merge);
  const waits = merging && (said === undefined || workspaceOutcome(merge)?.state === "waiting");
  return (merge.repos ?? []).map((repo, i) => {
    const judged: Judged = said?.[i] ?? { state: merge.request === undefined ? "not_merged" : "not_known" };
    const state = waits ? "waiting" : judged.state === "waiting" ? "not_merged" : judged.state;
    const out: RunRepoMerge = { repo: repo.repo, state, delivered_commit: repo.commit, method: repo.method };
    if (judged.code !== undefined) out.code = judged.code;
    if (judged.change_request !== undefined) out.change_request = judged.change_request;
    if (judged.merged_by !== undefined) out.merged_by = judged.merged_by;
    if (judged.other_change === true) out.other_change = true;
    if (judged.other_base !== undefined) out.other_base = judged.other_base;
    if (judged.commit !== undefined) out.commit = judged.commit;
    const at = merge.late_at ?? merge.ended_at;
    if (state === "merged" && at !== undefined) out.at = at;
    if (repo.no_independent_check) out.no_independent_check = true;
    const read = shownRead(state, merge.forge_reads?.[i]);
    if (read !== undefined) out.forge_read = read;
    return out;
  });
}

// Merged by anyone and into any branch, or maybe: stricter than what a page says of the default branch, because no other
// automatic step may follow such a merge.
const mayBeMerged = (merge: RunRepoMerge): boolean => merge.state === "merged" || merge.change_request === "merged" || merge.state === "not_known";

// A repo of an earlier automatic delivery of the run is merged, or may be. A late answer never opens the way for another
// automatic delivery, also when it says that nothing was merged.
export const mergedBefore = (facts: Facts): boolean => facts.earlier_merges.some((merge) => (merge.repos !== undefined && merge.late_at !== undefined) || repoMerges(merge, false).some(mayBeMerged));

// What the run says of one repo: a change that is or may be merged is never replaced by a later word.
export function repoMergeOf(facts: Facts, repo: string, merging: boolean): RunRepoMerge | undefined {
  const tree = lastCaptureTrees(facts).find((t) => t.repo === repo)?.tree;
  const of = (merge: MergeFacts, now: boolean): RunRepoMerge | undefined => {
    const [out, about] = [repoMerges(merge, now).find((r) => r.repo === repo), merge.repos?.find((r) => r.repo === repo)];
    if (out === undefined || about === undefined || mergeOfNow(about, facts.repo_opened.get(repo), tree)) return out;
    const url = webUrl(about.pr_url);
    return { ...out, earlier: true, ...(url === undefined ? {} : { pr_url: url }) };
  };
  const earlier = facts.earlier_merges.flatMap((merge) => of(merge, false) ?? []).filter(mayBeMerged);
  return earlier.find((r) => r.state === "merged") ?? earlier.at(-1) ?? (facts.merge === undefined ? undefined : of(facts.merge, merging));
}

const listed = (merges: readonly RunRepoMerge[], text: (merge: RunRepoMerge) => string): string => merges.map(text).join(", ");

/** Which repos are merged and which are not, in fixed words: "merged: a; not merged: b (…), c (not tried)". */
export function reposText(facts: Facts, merges: readonly RunRepoMerge[]): string {
  const withLink = (merge: RunRepoMerge, words: string): string => {
    const about = [...facts.earlier_merges, facts.merge].flatMap((all) => all?.repos ?? []).findLast((r) => r.repo === merge.repo && r.commit === merge.delivered_commit);
    const url = webUrl(about?.pr_url ?? facts.change_requests.get(merge.repo));
    return `${merge.repo} (${[words, ...(url === undefined ? [] : [url])].join(", ")})`;
  };
  const clean = merges.filter((m) => m.state === "merged" && m.code === undefined);
  const elsewhere = merges.filter((m) => m.state === "merged" && m.other_base !== undefined);
  const odd = merges.filter((m) => m.state === "merged" && m.code !== undefined && m.other_base === undefined);
  const onForge = merges.filter((m) => m.change_request === "merged");
  const byPerson = onForge.filter((m) => repoOnDefault(m) === "yes" && m.merged_by !== "not_known");
  const unclear = onForge.filter((m) => !byPerson.includes(m));
  const unknown = merges.filter((m) => m.state === "not_known");
  const rest = merges.filter((m) => m.state !== "merged" && m.state !== "not_known" && m.change_request !== "merged");
  const parts = [
    ...(clean.length > 0 ? [`merged: ${listed(clean, (m) => m.repo)}`] : []),
    ...(odd.length > 0 ? [`merged, and not as expected: ${listed(odd, (m) => withLink(m, `${mergeCodeText(m.code)}, and it is not known whether it is on the default branch`))}`] : []),
    ...(elsewhere.length > 0 ? [`merged into another branch: ${listed(elsewhere, (m) => withLink(m, otherBaseText(m.other_base as string)))}`] : []),
    ...(byPerson.length > 0 ? [`merged on the forge, not by BRT: ${listed(byPerson, (m) => m.repo)}`] : []),
    ...(unclear.length > 0 ? [`not clear: ${listed(unclear, (m) => withLink(m, repoMergeText(m)))}`] : []),
    ...(rest.length > 0 ? [`not merged: ${listed(rest, (m) => withLink(m, repoMergeText(m)))}`] : []),
    ...(unknown.length > 0 ? [`not known: ${listed(unknown, (m) => withLink(m, "it may be merged"))}`] : []),
  ];
  return parts.join("; ");
}

// The change requests the server may ask the runner to merge, in the order of the clones, each with the project of the
// binding of now and the stricter of the decided limits and those of now.
export function workspaceTargets(facts: Facts, inputs: AutomaticInputs): { targets: MergeTarget[] } | { problem: string } {
  const settings = AutoDeliverySettings.safeParse(inputs.policy.settings);
  const { decision, merge } = facts;
  const prepared = facts.delivery_claims.prepared;
  if (!settings.success || decision?.trees === undefined || merge?.repos === undefined || merge.repos.length === 0) return { problem: "the stored facts of the delivery are missing" };
  if (merge.repos.length > MERGE_LIMITS.repos) return { problem: `the delivery has more than ${MERGE_LIMITS.repos} repos` };
  const round = facts.last_capture === undefined ? undefined : facts.rounds.get(facts.last_capture.round);
  const targets: MergeTarget[] = [];
  for (const { repo, commit, tree } of merge.repos) {
    const entry = Object.hasOwn(settings.data.repos, repo) ? settings.data.repos[repo] : undefined;
    const project = entry?.binding?.project;
    if (project === undefined) return { problem: `the repo ${repo} is not bound to a forge project` };
    if (project.forge !== "github") return { problem: `the runner cannot merge on the forge of the repo ${repo}` };
    const limits = (decision.policy?.limits ?? []).filter((l) => l.repo === repo);
    const [limit] = limits;
    if (limit === undefined || limits.length > 1) return { problem: `the decision has no limits for the repo ${repo}` };
    const clone = prepared?.repos?.find((r) => r.repo === repo);
    if (prepared?.branch === undefined || clone === undefined || facts.repo_deliveries.get(repo)?.branch !== prepared.branch) return { problem: `the delivered branch of the repo ${repo} is not the branch of the run` };
    // Without its link nothing could show a person what was merged.
    if (!facts.change_requests.has(repo) || facts.refused_links.has(repo)) return { problem: `the runner reported no change request of the repo ${repo} that the server can link to` };
    if (tree === undefined || facts.repo_delivered_trees.get(repo) !== tree) return { problem: `the delivered change of the repo ${repo} is not the decided one` };
    if (round?.diffs.find((d) => d.repo === repo && d.tree === tree)?.base_sha !== clone.base_sha) return { problem: `the base commit of the change of the repo ${repo} is not the base commit of the run` };
    const paths = [...new Set([...limit.protected_paths, ...(entry?.protected_paths ?? [])])];
    if (paths.length > AUTO_DELIVERY_LIMITS.protectedPaths) {
      return { problem: `the protected paths of the repo ${repo} changed after the decision, and the old and the new ones together are more than ${AUTO_DELIVERY_LIMITS.protectedPaths}` };
    }
    const strictest = (a: number | undefined, b: number | undefined): number => Math.min(a ?? Number.NaN, b ?? Number.NaN);
    const parsed = MergeTarget.safeParse({
      repo: project.path,
      branch: prepared.branch,
      commit_sha: commit,
      base_sha: clone.base_sha,
      method: limit.merge_method,
      require_protection: decision.forge_protection_claims?.find((c) => c.repo === repo)?.state === "protected",
      limits: { max_changed_lines: strictest(limit.max_changed_lines, entry?.max_changed_lines), max_files: strictest(limit.max_files, entry?.max_files), protected_paths: paths },
    });
    if (!parsed.success) return { problem: `the stored facts give no valid merge command for the repo ${repo} (${parsed.error.issues[0]?.path.join(".") ?? "unknown"})` };
    targets.push(parsed.data);
  }
  if (new Set(targets.map((t) => t.repo.toLowerCase())).size !== targets.length) return { problem: "two repos of the delivery have the same forge project" };
  return { targets };
}
