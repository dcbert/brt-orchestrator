import { checkScope, notSent, onlyTooLarge, uncheckedReasons, type CheckScope, type EvidencePack, type EvidenceRepo, type Finding, type GateRound, type RepoTrees } from "@brt/protocol";

// What the evaluation of a workspace run shows per repo, and what an approval sends. Single-repo packs keep their
// own fields: `workspace` is absent there.

export const isWorkspacePack = (pack: EvidencePack): boolean => pack.workspace !== undefined;

// The approval names what the human looked at: the tree of a single-repo run, or the tree of every changed repo.
export type ApproveBody = { decision: "approve"; override?: true; tree?: string; trees?: RepoTrees; confirmed_disputes?: number[] };

// confirmed: the person answered a question that listed the open items of this pack.
export function approveRequest(pack: EvidencePack, override: boolean, confirmed = false): ApproveBody {
  const body: ApproveBody = { decision: "approve" };
  if (override) body.override = true;
  const disputed = confirmed ? (pack.blockers_sent_to_fix ?? []).map((sent) => sent.fix) : [];
  if (disputed.length > 0) body.confirmed_disputes = disputed;
  if (isWorkspacePack(pack)) body.trees = pack.trees ?? [];
  else if (pack.tree !== undefined) body.tree = pack.tree;
  return body;
}

// The fix rounds after a review.
export const reviewFixes = (pack: EvidencePack): number => (pack.blockers_sent_to_fix ?? []).filter((sent) => !notSent(sent)).length;

// Something an approval would deliver.
export const hasDelivery = (pack: EvidencePack): boolean => !emptyChange(pack) && (isWorkspacePack(pack) ? (pack.trees ?? []).length > 0 : pack.tree !== undefined);

// The new base was merged into the run branch, and no gate round has captured that change yet.
export const uncheckedMerge = (pack: EvidencePack): boolean => pack.tree === undefined && pack.base_merges?.some((merge) => merge.state === "merged") === true;

// The last gate round captured no changed file: the session's answer may be that nothing needs to change.
export const emptyChange = (pack: EvidencePack): boolean => pack.latest !== undefined && changeSummary(pack)?.files === 0;

// The rows of a gate round about one repo; `repo` undefined: the rows about the whole run.
export function roundOfRepo<R extends GateRound>(round: R | undefined, repo: string | undefined): R | undefined {
  if (round === undefined) return undefined;
  const out: R = { ...round, results: round.results.filter((r) => r.repo === repo) };
  if (round.verdicts !== undefined) out.verdicts = round.verdicts.filter((v) => v.repo === repo);
  return out;
}

// The repos that have a row in any round, in the order of the pack's repos, then any other.
export function reposOfRounds(pack: EvidencePack, rounds: readonly (GateRound | undefined)[]): string[] {
  const seen = new Set<string>();
  for (const round of rounds) {
    for (const r of round?.results ?? []) if (r.repo !== undefined) seen.add(r.repo);
    for (const v of round?.verdicts ?? []) if (v.repo !== undefined) seen.add(v.repo);
  }
  const known = (pack.repos ?? []).map((r) => r.repo).filter((repo) => seen.has(repo));
  return [...known, ...[...seen].filter((repo) => !known.includes(repo))];
}

export type FindingGroup = { repo: string | undefined; findings: Finding[] };

// Findings per repo of the pack, in its order. A finding without a repo, or with a name that is not a repo of the
// pack (a session wrote it), is about the whole run.
export function findingGroups(pack: EvidencePack): FindingGroup[] {
  const findings = pack.review?.findings ?? [];
  const repos = (pack.repos ?? []).map((r) => r.repo);
  const groups: FindingGroup[] = repos.map((repo) => ({ repo, findings: findings.filter((f) => f.repo === repo) })).filter((g) => g.findings.length > 0);
  const rest = findings.filter((f) => f.repo === undefined || !repos.includes(f.repo));
  return rest.length > 0 ? [...groups, { repo: undefined, findings: rest }] : groups;
}

export type ChangeSummary = { files: number; added: number; removed: number; truncated: boolean; repos: number };

// The change of the whole run: the one diff, or the diffs of all repos together.
export function changeSummary(pack: EvidencePack): ChangeSummary | undefined {
  if (!isWorkspacePack(pack)) {
    const diff = pack.diff;
    return diff === undefined ? undefined : { files: diff.files.length, added: diff.added, removed: diff.removed, truncated: diff.truncated, repos: 1 };
  }
  const diffs = (pack.repos ?? []).flatMap((r) => (r.diff === undefined ? [] : [r.diff]));
  if (pack.latest === undefined && diffs.length === 0) return undefined;
  return {
    files: diffs.reduce((n, d) => n + d.files.length, 0),
    added: diffs.reduce((n, d) => n + d.added, 0),
    removed: diffs.reduce((n, d) => n + d.removed, 0),
    truncated: diffs.some((d) => d.truncated),
    repos: diffs.length,
  };
}

// Why a repo has no diff to show.
export function noDiffText(repo: EvidenceRepo): string {
  if (repo.capture_error !== undefined) return `The change of this repo could not be captured: ${repo.capture_error}`;
  return "The runner sent no diff of this repo.";
}

// The text where the change would be when there is none to show.
export function noChangeText(pack: EvidencePack): string {
  if (!isWorkspacePack(pack) || pack.latest === undefined) return "No change was captured yet.";
  return `No repo differs from its base commit in gate round ${pack.latest.round}.`;
}

// The paths of a repo that ignore rules new since the base hide from its diff. Quoted, so a name with ", " reads as one.
export function ignoredNote(repo: EvidenceRepo): string | undefined {
  const ignored = repo.ignored ?? [];
  if (ignored.length > 0) {
    return `This diff does not show these files, because an ignore rule that is new since the base commit hides them. The gates see them: ${ignored.map((path) => JSON.stringify(path)).join(", ")}${repo.ignored_incomplete === true ? ", and more" : ""}.`;
  }
  if (repo.ignored_incomplete === true) return "The runner could not check all ignored paths: ignore rules that the base commit does not have may hide paths from this diff.";
  return undefined;
}

const treeRepos = (pack: EvidencePack): string[] | undefined => pack.trees?.map((t) => t.repo);

export const scopeOf = (pack: EvidencePack): CheckScope => (pack.gates_configured ? checkScope(pack.latest, treeRepos(pack)) : "none");

// Why the required gates did not check all of the change. rest: without the gates that are broken on the base commit.
export function uncheckedText(pack: EvidencePack, rest = false): string {
  if (!pack.gates_configured) return "no gates are configured";
  return uncheckedReasons(pack.latest, pack.baseline?.results, treeRepos(pack)).filter(({ broken }) => !rest || !broken).map(({ text }) => text).join("; ");
}

// No required gate found a new failure: only the size keeps the round from passing.
export const sizeOnly = (pack: EvidencePack): boolean => !pack.gates_passed && !uncheckedMerge(pack) && onlyTooLarge(pack.latest);

const SCOPE_WORDS = { none: "Nothing was checked", part: "Not all of it was checked", unknown: "It is not known whether all of it was checked" } as const;

// A sentence for a round without a new failure that did not check all of the change; "" when it did.
export function uncheckedSentence(pack: EvidencePack): string {
  const scope = scopeOf(pack);
  if (scope === "all") return "";
  const why = uncheckedText(pack);
  return `${SCOPE_WORDS[scope]}${why === "" ? "" : `: ${why}`}.`;
}

// The words of the question before an approval with override.
export function overrideWords(pack: EvidencePack): { title: string; what: string; more: string } {
  if (!sizeOnly(pack)) return { title: "although Check did not pass", what: "failing checks", more: "" };
  const more = uncheckedSentence(pack);
  return { title: "a change over the size limit", what: "a change over the size limit", more: more === "" ? "" : ` ${more}` };
}
