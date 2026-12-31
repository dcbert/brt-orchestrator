import { runPreset, sentToFixSummary, type EvidencePack, type Finding, askedDecisionIndexes, planQuestionsOf } from "@brt/protocol";
import type { ReactNode } from "react";
import { StatusMark, type Tone } from "../../components/app/status-badge.tsx";
import { ofBrtGates } from "../../board/model.ts";
import { TURN_NOT_COUNTED, atLeast, cost } from "../../format.ts";
import { changeSummary, isWorkspacePack, reviewFixes, scopeOf, sizeOnly, uncheckedMerge, uncheckedSentence, uncheckedText } from "../../pipeline/evidence.ts";
import type { MatchedPatch } from "../../pipeline/patch.ts";
import { unreadableCount } from "./change.tsx";
import { MISSING_REVIEW, reviewPending, type MissingReview } from "./review-state.ts";
import { plural } from "./shared.tsx";
import { openText, type OpenCount } from "./warnings.tsx";

const countOf = (findings: readonly Finding[], s: Finding["severity"]) => findings.filter((f) => f.severity === s).length;

export type GatesState = { tone: Tone; value: string; note: string; short: string; passed: boolean };

export function gatesState(pack: EvidencePack): GatesState {
  if (!pack.gates_configured && !sizeOnly(pack)) return { tone: "attention", value: "Not checked", note: "no gates for the repo", short: "nothing was checked", passed: false };
  if (pack.latest === undefined) return { tone: "neutral", value: "Not run yet", note: "no round yet", short: "check did not run", passed: false };
  const { latest } = pack;
  if (latest.passed === undefined && latest.verdicts === undefined && latest.capture_error === undefined) return { tone: "neutral", value: "Not ended", note: `round ${latest.round} has no result`, short: "check not ended", passed: false };
  if (uncheckedMerge(pack)) return { tone: "attention", value: "Out of date", note: `new base merged after round ${pack.latest.round}`, short: "check out of date", passed: false };
  if (pack.gates_passed) {
    const scope = scopeOf(pack);
    if (scope === "none") return { tone: "attention", value: "Not checked", note: uncheckedText(pack), short: "nothing was checked", passed: false };
    if (scope === "unknown") return { tone: "ok", value: "Did not fail", note: uncheckedText(pack), short: "check did not fail", passed: true };
    if (scope === "part") return { tone: "ok", value: "Passed in part", note: uncheckedText(pack), short: "check passed in part", passed: true };
    return { tone: "ok", value: "Passed", note: `round ${pack.latest.round}`, short: "check passed", passed: true };
  }
  if (sizeOnly(pack)) {
    const scope = scopeOf(pack);
    return { tone: "attention", value: "Large change", note: scope === "all" ? "you decide about the size" : `${uncheckedSentence(pack).slice(0, -1)}, and you decide about the size`, short: `large change${scope === "none" ? ", nothing was checked" : scope === "part" ? ", checked in part" : ""}`, passed: false };
  }
  if (pack.latest.passed === true) return { tone: "attention", value: "Out of date", note: `worked after round ${pack.latest.round}`, short: "check out of date", passed: false };
  return { tone: "danger", value: "Failed", note: `round ${pack.latest.round}`, short: "check did not pass", passed: false };
}

// One sentence for the decision: do the gates pass, did the reviewer find blockers, is there anything to check.
function headline(pack: EvidencePack, gates: GatesState, blockers: number, counts: OpenCount, failed: boolean, open: boolean, missing: MissingReview | null): { tone: Tone; text: string } {
  const split = openText(counts);
  const toCheck = split !== "";
  const check = toCheck ? (open ? ` Before you approve: ${split}.` : ` Warnings: ${split}.`) : "";
  const sent = sentToFixSummary(pack);
  const earlier = sent ? ` ${sent.sentence}` : "";
  const review = (missing ? ` ${MISSING_REVIEW[missing].headline}` : blockers > 0 ? ` The reviewer found ${plural(blockers, "blocker", "blockers")}.` : "") + earlier;
  if (!pack.gates_configured) return { tone: "attention", text: `Nothing mechanical checked this change: no gates are configured.${review}${check}` };
  if (pack.latest === undefined) return { tone: "neutral", text: `Check did not run after the change.${review}${check}` };
  if (gates.value === "Not ended") return { tone: "neutral", text: `Check round ${pack.latest.round} has not ended.${review}${check}` };
  if (uncheckedMerge(pack)) return { tone: "attention", text: `The new base is merged into the run branch, and Check did not run on that change yet.${earlier}` };
  const unchecked = uncheckedSentence(pack);
  if (gates.value === "Not checked") return { tone: "attention", text: `Nothing checked this change: ${uncheckedText(pack)}.${review}${check}` };
  if (gates.value === "Large change") return { tone: "attention", text: `The change is large, so you decide about its size.${unchecked === "" ? "" : ` ${unchecked}`}${review}${check}` };
  const whole = gates.value === "Passed";
  const words = { all: "Check passed", part: "Check passed in part", none: "Nothing was checked", unknown: "Check did not fail" }[scopeOf(pack)];
  const passed = whole ? words : `${words}: ${uncheckedText(pack)}`;
  if (!gates.passed) {
    const text = pack.latest.passed === true ? `${words} on an older change, and Check did not run on this one.` : "Check did not pass.";
    return { tone: pack.latest.passed === true ? "attention" : "danger", text: `${text}${review}${check}` };
  }
  if (blockers > 0 || failed) return { tone: "danger", text: `${passed}.${review}${check}` };
  if (toCheck || missing) return { tone: !toCheck && reviewPending(missing) ? "active" : counts.questions + counts.problems + counts.unsent > 0 || missing ? "attention" : "ok", text: `${passed}.${review}${check}` };
  return { tone: "ok", text: `${passed}${whole ? " and the" : ". The"} ${sent ? "last review" : "reviewer"} found no blocker.${earlier}${open ? " Nothing to check before you approve." : ""}` };
}

export function Verdict({ pack, matched, counts, failed, open, missing, forge, turnOpen: openTurn }: { turnOpen: boolean; pack: EvidencePack; matched: MatchedPatch | null; counts: OpenCount; failed: boolean; open: boolean; missing: MissingReview | null; forge: boolean }) {
  const findings = pack.review?.findings ?? [];
  const change = changeSummary(pack);
  const hidden = unreadableCount(pack.diff, matched);
  const blockers = countOf(findings, "blocker");
  const majors = countOf(findings, "major");
  const decisions = askedDecisionIndexes(pack).length;
  const decided = (pack.decisions ?? []).some((d) => !d.open || d.kept !== undefined);
  const questions = planQuestionsOf(pack.report, pack.plan_step?.answers);
  const aboutPlan = askedDecisionIndexes(pack).filter((index) => questions[index] !== undefined).length;
  const sent = sentToFixSummary(pack);
  const gates = gatesState(pack);
  const head = headline(pack, gates, blockers, counts, failed, open, missing);
  const price = cost(pack.usage?.cost_usd_estimate);
  const counted = price !== null && !!pack.usage?.cost_usd_estimate;
  const amount = price ? (atLeast(pack.usage) ? `${atLeast(pack.usage)}${price}` : `~${price}`) : "Not known";
  const costValue = openTurn && !counted ? "Not counted yet" : amount;
  const mostFixes = runPreset(pack).fix_rounds;
  const changeProblem = hidden > 0 || change?.truncated === true;
  return (
    <div className="space-y-4" data-testid="verdict-strip">
      <p className="flex max-w-prose items-start gap-2.5 text-title font-semibold text-ink" data-testid="verdict" data-tone={head.tone}>
        <StatusMark tone={head.tone} className="mt-1" />
        <span className="min-w-0">{forge ? ofBrtGates(head.text) : head.text}</span>
      </p>
      <dl aria-label="Summary of the checks" className="grid gap-x-10 border-t border-line text-body md:grid-cols-2">
        <Check label="Check" value={gates.value} note={gates.note} tone={gates.tone} />
        <Check
          label="Review"
          tone={missing ? MISSING_REVIEW[missing].tone : blockers > 0 ? "danger" : majors > 0 ? "attention" : "ok"}
          value={missing ? MISSING_REVIEW[missing].value : blockers > 0 ? plural(blockers, "blocker", "blockers") : majors > 0 ? `${majors} major` : "No blocker"}
          note={`${missing ? MISSING_REVIEW[missing].note : `${plural(findings.length, "finding", "findings")} ${sent ? "in the last review" : "in all"}`}${sent ? `, ${sent.note}` : ""}`}
        />
        <Check label="Open decisions" tone={decisions > 0 ? "attention" : undefined} value={decisions} note={decisions > 0 ? `made without you${aboutPlan > 0 ? `; the agent says ${aboutPlan} ${aboutPlan === 1 ? "is" : "are"} about the plan` : ""}` : decided ? "all decided by a person" : "none made alone"} />
        <Check
          label="Change"
          tone={changeProblem ? "attention" : undefined}
          value={change ? plural(change.files, "file", "files") : "None yet"}
          note={
            change && changeProblem
              ? hidden > 0
                ? `${plural(hidden, "file", "files")} not shown`
                : "patch cut"
              : change
                ? `${isWorkspacePack(pack) ? `in ${plural(change.repos, "repo", "repos")}, ` : ""}+${change.added} −${change.removed} lines`
                : "none captured"
          }
        />
        <Check label="Fix rounds" tone={pack.fix_rounds > 0 && pack.fix_rounds >= mostFixes ? "attention" : undefined} value={`${pack.fix_rounds} of ${mostFixes}`} note={reviewFixes(pack) > 0 ? `for gate failures, and ${reviewFixes(pack)} after a review` : pack.fix_rounds === 0 ? "no fix was needed" : "to fix gate failures"} />
        <Check label="Policy denials" tone={pack.policy_denials.length > 0 ? "attention" : undefined} value={pack.policy_denials.length} note={pack.policy_denials.length > 0 ? "refused by runner" : "nothing refused"} />
        <Check label="Cost" value={costValue} note={openTurn && counted ? TURN_NOT_COUNTED : openTurn ? "the turn is still open" : pack.usage?.incomplete ? "the real cost is higher" : price ? "estimate, not a bill" : "no usage yet"} />
      </dl>
    </div>
  );
}

// One checked fact: its name, what was found, and the detail of it. Only a failure has a mark: the line above them has the
// one that asks for the person.
function Check({ label, value, note, tone }: { label: string; value: ReactNode; note: string; tone?: Tone | undefined }) {
  return (
    <div data-slot="check" className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-4 border-b border-line py-2">
      <dt className="text-muted">{label}</dt>
      <dd className="flex min-w-0 flex-wrap content-start items-center gap-x-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-ink tabular-nums">
          {tone === "danger" && <StatusMark tone={tone} />}
          {value}
        </span>{" "}
        <span className="text-fg">{note}</span>
      </dd>
    </div>
  );
}
