import type { EvidenceBaseMerge } from "@brt/protocol";
import type { Facts } from "./facts.ts";

// What the evidence, the change request and the reasons say about base merges. Each text says that the base went into
// the run branch, so nobody reads that the run was merged into the base branch.

export const timesText = (count: number): string => `${count} ${count === 1 ? "time" : "times"}`;

// The gates on the new base alone, the gates on the change, the review and the decision, all after the last work.
const allChecksRan = (merge: Pick<EvidenceBaseMerge, "baseline" | "rounds" | "decision">): boolean => merge.baseline === "ran" && merge.rounds.at(-1)?.passed === true && merge.decision !== undefined;

// waiting: the run still waits for the answer to its last base merge.
export function evidenceBaseMerges(facts: Facts, waiting: boolean): EvidenceBaseMerge[] | undefined {
  if (facts.base_merges.length === 0) return undefined;
  return facts.base_merges.map(({ request, answer, answered_at, baseline, sent_on, rounds, decision }): EvidenceBaseMerge => {
    const out: EvidenceBaseMerge = {
      state: answer === undefined ? "merging" : answer.ok ? "merged" : "failed",
      from_base_sha: request.from_base_sha,
      base_sha: request.base_sha,
      delivered_commit: request.commit_sha,
      rounds,
    };
    if (answer === undefined && !waiting) out.unanswered = true;
    if (baseline !== undefined) out.baseline = baseline;
    if (sent_on) out.sent_on = true;
    if (answered_at !== undefined) out.at = answered_at;
    if (answer?.merge_commit_sha !== undefined) out.commit = answer.merge_commit_sha;
    if (answer?.base_commits !== undefined) out.base_commits = answer.base_commits;
    if (answer?.code !== undefined) out.code = answer.code;
    if (answer?.paths !== undefined) out.paths = answer.paths;
    if (answer?.paths_left_out !== undefined) out.paths_left_out = answer.paths_left_out;
    if (decision !== undefined) out.decision = decision;
    return out;
  });
}

// Machine-made lines of the change request: full commit ids of the runner's claim, checked to be ids by the protocol.
export function baseMergeLines(merges: readonly EvidenceBaseMerge[] | undefined): string[] {
  const done = (merges ?? []).filter((merge) => merge.state === "merged");
  if (done.length === 0) return [];
  const checked = done.every(allChecksRan) ? " and ran every check again" : "";
  const sent = done.some((merge) => merge.sent_on === true) ? " A person sent the run on after it, so the later gate rounds and the decision are also about that work." : "";
  const lines = [
    "## Base merges",
    "",
    `The base branch moved during the automatic delivery, so BRT merged the new base into this branch ${timesText(done.length)}${checked}. This merged nothing into the base branch.${checked === "" ? " The table says which checks ran after it." : ""}${sent}`,
    "",
    "| Old base | New base | Commits merged in | New commit | Gates on the new base alone | Gate rounds after it | New decision |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const merge of done) {
    const rounds = merge.rounds.map(({ round, passed }) => `round ${round} ${passed ? "passed" : "failed"}`).join(", ") || "none";
    const decision = merge.decision === undefined ? "none" : merge.decision === "auto" ? "automatic" : "a person approves";
    lines.push(`| ${merge.from_base_sha} | ${merge.base_sha} | ${merge.base_commits ?? "?"} | ${merge.commit ?? "?"} | ${merge.baseline === undefined ? "did not run" : merge.baseline === "ran" ? "ran" : "could not run"} | ${rounds} | ${decision} |`);
  }
  return lines;
}

// The end of the reason of an automatic delivery that had a base merge.
export const baseMergedNote = (facts: Facts): string => {
  const done = facts.base_merges.filter((merge) => merge.answer?.ok === true);
  return done.length === 0 ? "" : ` Before that the base moved: BRT merged the new base into the run branch ${timesText(done.length)}${done.every(allChecksRan) ? " and ran every check again" : ""}.`;
};
