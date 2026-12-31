import { baseMergeCodeText, type EvidenceBaseMerge, type EvidencePack } from "@brt/protocol";
import { useId } from "react";
import { FactList, type Fact } from "../../components/app/fact-list.tsx";
import { sentence } from "../../format.ts";
import type { MarkKind } from "../../components/app/mark.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { exactTime } from "../../auto-delivery/settings-model.ts";

const Sha = ({ value }: { value: string }) => <span className="font-mono break-all">{value}</span>;

const DECIDED = { auto: "Automatic: every check passed again", person: "A person approves" } as const;

const STATE = {
  merging: { mark: "works", text: "The runner merges the new base into the run branch" },
  merged: { mark: "past", text: "New base merged into the run branch" },
  failed: { mark: "need", text: "New base not merged into the run branch" },
  unanswered: { mark: "need", text: "No answer from the runner: it is not known whether the new base is in the run branch" },
} as const satisfies Record<string, { mark: MarkKind; text: string }>;

const stateOf = (merge: EvidenceBaseMerge): keyof typeof STATE => (merge.state === "merging" && merge.unanswered === true ? "unanswered" : merge.state);

const BASELINE = { ran: "Ran", failed: "Could not run" } as const;

function factsOf(merge: EvidenceBaseMerge): Fact[] {
  const { base_commits: count, paths = [], paths_left_out: more } = merge;
  return [
    ...(merge.at === undefined ? [] : [{ label: "When", value: exactTime(merge.at) }]),
    ...(merge.state === "failed" ? [{ label: "Reason", value: `${sentence(baseMergeCodeText(merge.code))}.` }] : []),
    ...(paths.length === 0
      ? []
      : [
          {
            label: "Files",
            value: (
              <ul className="space-y-0.5 font-mono text-body [overflow-wrap:anywhere]">
                {paths.map((path) => (
                  <li key={path}>
                    <UntrustedText value={path} max={300} />
                  </li>
                ))}
                {more !== undefined && <li className="font-sans text-muted">and {more} more</li>}
              </ul>
            ),
          },
        ]),
    { label: "Old base", value: <Sha value={merge.from_base_sha} /> },
    { label: "New base", value: <Sha value={merge.base_sha} /> },
    ...(count === undefined ? [] : [{ label: "Brought in", value: `${count} ${count === 1 ? "commit" : "commits"} of the base branch` }]),
    { label: "Delivered before", value: <Sha value={merge.delivered_commit} /> },
    ...(merge.commit === undefined ? [] : [{ label: "New commit", value: <Sha value={merge.commit} />, testId: "base-merge-commit" }]),
    ...(merge.state === "merged" ? [{ label: "Gates on the new base alone", value: merge.baseline === undefined ? "Did not run" : BASELINE[merge.baseline] }] : []),
    ...(merge.sent_on === true ? [{ label: "Sent on", value: "By a person, after this base merge. Later gate rounds and the decision are also about that work." }] : []),
    ...(merge.state === "merged" ? [{ label: "Gates after it", value: merge.rounds.length === 0 ? "None" : merge.rounds.map(({ round, passed }) => `round ${round} ${passed ? "passed" : "did not pass"}`).join(", ") }] : []),
    ...(merge.state === "merged" ? [{ label: "New decision", value: merge.decision === undefined ? "None" : DECIDED[merge.decision], testId: "base-merge-decision" }] : []),
  ];
}

// Each time the base branch moved during an automatic delivery.
export function BaseMerges({ pack }: { pack: EvidencePack }) {
  const id = useId();
  const merges = pack.base_merges ?? [];
  if (merges.length === 0) return null;
  return (
    <section aria-labelledby={id} className="space-y-3" data-testid="base-merges">
      <div className="space-y-1">
        <h2 id={id} className="text-title font-bold text-ink">
          The base branch moved during the delivery
        </h2>
        <p className="max-w-prose text-body text-muted">The runner merges the new base into the run branch, in its own workspace. That puts nothing on the base branch. Every check then runs again, on the change of this run alone, unless the run was left to a person first.</p>
      </div>
      <ol className="divide-y divide-line border-y border-line">
        {merges.map((merge, index) => (
          <li key={index} className="space-y-3 py-4" data-testid="base-merge" data-state={stateOf(merge)}>
            <MarkedLine kind={STATE[stateOf(merge)].mark} className="font-semibold">
              {index + 1}. {STATE[stateOf(merge)].text}
            </MarkedLine>
            <FactList facts={factsOf(merge)} />
          </li>
        ))}
      </ol>
    </section>
  );
}
