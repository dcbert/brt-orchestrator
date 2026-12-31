import type { DiffFile, EvidencePack, Finding, Plan, PlanAnswer } from "@brt/protocol";
import { useMemo, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button.tsx";
import { comparePlan } from "../../plan/compare.ts";
import { PlanAnswers, PlanChanges } from "../plan/PlanContent.tsx";
import { who } from "../plan/PlanStatus.tsx";
import { AsWritten, Markdown, MarkdownLine } from "../shared/Markdown.tsx";
import { plural } from "./shared.tsx";
import { visible, visibleDeep } from "./shown.tsx";

// The plan beside the change. Three sources, each under its name: none of them says that the change follows the plan.

export const NOT_A_PROOF = "BRT compares only file names. That nobody reports a difference does not prove that there is none.";
export const NO_APPROVAL_OF_CHANGE = "The approval of the plan was no approval of this change.";
export const WITHOUT_PLAN = "This run went without a plan.";

// A list longer than this shows its first entries, and the rest one step away.
const SHOWN = 20;
const SHOWN_TEXTS = 8;

export function PlanAnswerNote({ answer }: { answer: PlanAnswer & { id: string } }) {
  return (
    <div className="max-w-3xl space-y-1 border-y border-line py-2 [overflow-wrap:anywhere]" data-testid="plan-answer">
      <p className="text-body text-muted">
        <bdi>{visible(answer.question)}</bdi>
      </p>
      <p className="text-body text-ink">
        {answer.own ? "Answered in the plan: " : "Answered in the plan with its suggestion: "}
        <bdi className="whitespace-pre-wrap">{visible(answer.answer)}</bdi>
      </p>
      <p className="text-body text-muted">The agent says that the text below is about this question. BRT did not check that, or that the agent kept to the answer.</p>
    </div>
  );
}

function Paths({ label, paths }: { label: string; paths: readonly string[] }) {
  const [every, setEvery] = useState(false);
  if (paths.length === 0) return null;
  const shown = every ? paths : paths.slice(0, SHOWN);
  return (
    <div>
      <p>
        {label} ({paths.length})
      </p>
      <ul className="list-disc pl-5 marker:text-muted">
        {shown.map((path, i) => (
          <li key={i} className="font-mono break-all text-ink">
            <bdi>{visible(path)}</bdi>
          </li>
        ))}
      </ul>
      {shown.length < paths.length && (
        <Button type="button" variant="link" size="xs" className="px-0" onClick={() => setEvery(true)}>
          Show {paths.length - shown.length} more
        </Button>
      )}
    </div>
  );
}

function Source({ name, testId, children }: { name: string; testId: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5 py-3" data-testid={testId}>
      <h4 className="text-body text-muted">{name}</h4>
      {children}
    </div>
  );
}

// What is compared. A workspace run has one change per repo, and its plan names a file as alias/path. A repo whose
// change was not captured is left out on both sides, and said. With nothing captured at all there is nothing to compare.
function compareInput({ plan_step, diff, repos, latest }: EvidencePack): { plan?: Plan | undefined; files?: DiffFile[] | undefined; uncaptured: string[] } {
  const plan = plan_step?.plan;
  if (repos === undefined) return { plan, files: diff?.files, uncaptured: [] };
  // A tree without its diff: the repo changed, and what changed is not here.
  const uncaptured = repos.filter((r) => r.capture_error !== undefined || (r.tree !== undefined && r.diff === undefined)).map((r) => r.repo);
  const refused = latest === undefined || latest.capture_error !== undefined || uncaptured.length > 0;
  if (refused && repos.every((r) => r.diff === undefined)) return { plan, uncaptured: [] };
  const files = repos.flatMap(({ repo, diff: change }) => (change?.files ?? []).map((f) => ({ ...f, path: `${repo}/${f.path}`, ...(f.old_path === undefined ? {} : { old_path: `${repo}/${f.old_path}` }) })));
  const known = (path: string) => !uncaptured.some((repo) => path === repo || path.startsWith(`${repo}/`));
  return { plan: plan && { ...plan, changes: plan.changes.map((c) => ({ ...c, paths: c.paths.filter(known) })) }, files, uncaptured };
}

function FileNames({ pack }: { pack: EvidencePack }) {
  const { plan, files, uncaptured } = useMemo(() => compareInput(pack), [pack]);
  const compared = useMemo(() => (plan === undefined || files === undefined ? undefined : comparePlan(plan, files)), [plan, files]);
  if (plan === undefined) return null;
  if (compared === undefined) return <p>No change is captured, so there is nothing to compare.</p>;
  const { unchanged, unplanned, wide, unread, named } = compared;
  const none = named > 0 && unchanged.length === 0 && unplanned.length === 0;
  const exact = wide.length === 0 && unread.length === 0 && uncaptured.length === 0;
  return (
    <>
      {uncaptured.length > 0 && <p>The change of {uncaptured.join(", ")} was not captured, so its files are not compared.</p>}
      {named === 0 && <p>The plan names no file that BRT can compare.</p>}
      {none && exact && <p>Each file name of the plan has a changed file, and each changed file has a name in the plan.</p>}
      {none && !exact && <p>BRT lists no difference here, but it could not compare the plan file by file:</p>}
      <Paths label="In the plan, not changed" paths={unchanged} />
      {/* Without a name in the plan every file would stand here, which says nothing. */}
      {named > 0 && <Paths label="Changed, not in the plan" paths={unplanned} />}
      {wide.length > 0 && (
        <ul className="space-y-0.5">
          {wide.map((w, i) => (
            <li key={i}>
              The plan names a folder or pattern, <bdi className="font-mono break-all">{visible(w.path)}</bdi>: {plural(w.files, "changed file is", "changed files are")} under it.
            </li>
          ))}
        </ul>
      )}
      <Paths label="Entries of the plan that BRT does not read as a file name" paths={unread} />
    </>
  );
}

// stale: a later turn of the implement session ended with no report that BRT could read.
function AgentSays({ report, stale }: { report: EvidencePack["report"]; stale: boolean }) {
  const changes = (report?.plan_changes ?? []).filter((text) => text.trim() !== "");
  const list = <Entries entries={changes} />;
  if (stale) {
    return (
      <>
        <p>Its last report could not be read, so what it says about the change as it is now is not known.</p>
        {changes.length > 0 && (
          <>
            <p className="text-muted">An earlier report said:</p>
            {list}
          </>
        )}
      </>
    );
  }
  if (report?.plan_changes === undefined) return <p>Its last report says nothing about the plan.</p>;
  if (changes.length === 0) return <p>It reports no difference from the plan.</p>;
  return list;
}

function Entries({ entries }: { entries: readonly string[] }) {
  const [every, setEvery] = useState(false);
  const shown = every ? entries : entries.slice(0, SHOWN_TEXTS);
  return (
    <>
      <ul className="list-disc space-y-1 pl-5 marker:text-muted">
        {shown.map((text, i) => (
          <li key={i} className="[overflow-wrap:anywhere]">
            <MarkdownLine text={text} />
          </li>
        ))}
      </ul>
      {shown.length < entries.length && (
        <Button type="button" variant="link" size="xs" className="px-0" onClick={() => setEvery(true)}>
          Show {entries.length - shown.length} more
        </Button>
      )}
    </>
  );
}

const SEVERITY: Record<Finding["severity"], string> = { blocker: "Blocker", major: "Major finding", minor: "Minor finding", note: "Note" };

function ReviewerSays({ review, onReview }: { review: EvidencePack["review"]; onReview: () => void }) {
  if (review === undefined) return <p>There is no review of this change.</p>;
  const differences = review.findings.filter((f) => f.plan_difference === true);
  const others = review.findings.length - differences.length;
  const unread = review.findings.filter((f) => f.plan_difference === "unread").length;
  return (
    <>
      {unread > 0 && <p>BRT could not read whether it marks {plural(unread, "finding", "findings")} as a difference from the plan.</p>}
      {differences.length === 0 ? (
        unread === 0 && <p>It marks no finding as a difference from the plan.</p>
      ) : (
        <ul className="list-disc space-y-1 pl-5 marker:text-muted">
          {differences.map((f, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">
              <Button type="button" variant="link" className="h-auto justify-start px-0 py-0 text-left text-body whitespace-normal" onClick={onReview}>
                <span>
                  {SEVERITY[f.severity]}: <bdi>{f.title}</bdi>
                </span>
              </Button>
              {f.detail !== "" && (
                <AsWritten texts={[f.detail]}>
                  <Markdown by="reviewer" text={f.detail} />
                </AsWritten>
              )}
            </li>
          ))}
        </ul>
      )}
      {others > 0 && (
        <Button type="button" variant="link" size="xs" className="px-0" onClick={onReview}>
          {differences.length === 0 ? `Read its ${plural(others, "finding", "findings")}` : `It has ${plural(others, "other finding", "other findings")}`}
        </Button>
      )}
    </>
  );
}

// `raw` is the pack with the names as they are, which the files are compared by; `pack` is what is shown.
export function PlanAndChange({ pack, raw, onReview }: { pack: EvidencePack; raw: EvidencePack; onReview: () => void }) {
  const step = pack.plan_step;
  if (step === undefined) return null;
  const by = who(step.by);
  const at = step.at === undefined ? "" : `, ${new Date(step.at).toLocaleString("en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}`;
  if (step.decision === "without") {
    return (
      <div className="max-w-3xl space-y-2 text-body text-fg" data-testid="plan-and-change">
        <p>
          {WITHOUT_PLAN} Decided{by}
          {at}.
        </p>
        <p>There is no plan to compare the change with.</p>
      </div>
    );
  }
  const own = (step.answers ?? []).filter((a) => a.own).length;
  const taken = (step.answers ?? []).length - own;
  const answered = [own > 0 ? plural(own, "answer", "answers") : "", taken > 0 ? plural(taken, "suggestion", "suggestions") : ""].filter((part) => part !== "").join(" and ");
  return (
    <div className="max-w-3xl space-y-6 text-body text-fg min-[1680px]:grid min-[1680px]:max-w-none min-[1680px]:grid-cols-2 min-[1680px]:gap-x-12 min-[1680px]:gap-y-6 min-[1680px]:space-y-0 min-[1680px]:[&>p]:col-span-2" data-testid="plan-and-change">
      <p>
        Plan {step.number} was approved{by}
        {at}
        {answered !== "" && `, with ${answered}`}. {NO_APPROVAL_OF_CHANGE}
      </p>
      <section className="space-y-2">
        <h3 className="text-title font-bold">Where the change differs</h3>
        <div className="divide-y divide-line border-y border-line">
          <Source name="BRT compared the file names" testId="plan-files">
            <FileNames pack={raw} />
          </Source>
          <Source name="The agent says" testId="plan-agent">
            <AgentSays report={pack.report} stale={pack.report_problem_details.some((p) => p.stage !== "review")} />
          </Source>
          <Source name="The reviewer says" testId="plan-reviewer">
            <ReviewerSays review={pack.review} onReview={onReview} />
          </Source>
        </div>
        <p className="text-muted">{NOT_A_PROOF}</p>
      </section>
      {step.plan !== undefined && (
        <section className="space-y-4 border-t border-line pt-4 min-[1680px]:border-t-0 min-[1680px]:pt-0">
          <h3 className="text-lead font-bold">The approved plan</h3>
          <p className="text-muted">The agent wrote the plan. Nothing in it was checked.</p>
          <PlanChanges plan={visibleDeep(step.plan)} />
          {step.answers !== undefined && step.answers.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-title font-bold">The questions and what counts</h3>
              <PlanAnswers answers={visibleDeep(step.answers)} />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
