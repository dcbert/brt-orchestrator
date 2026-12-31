import { changeRequestWords, CHECKS_ACCESS_HELP, CHECKS_UNKNOWN_WORDS, cleanMerge, LOOK_WORDS, lookTitle, WATCH_LIMITS, type ChangeFacts, type ChecksUnknown, type LookReason, type MergeForgeRead, type Run, type RunChangeRequest } from "@brt/protocol";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { agoLong, webUrl } from "../../format.ts";
import { Hint } from "./Hint.tsx";

type PrState = NonNullable<Run["pr_state"]>;
type PrChecks = NonNullable<Run["pr_checks"]>;

type Words = { label: string; className: string; mark?: MarkKind };

const STATE: Record<PrState, Words> = {
  open: { label: "Open", className: "text-fg" },
  merged: { label: "Merged", className: "text-fg", mark: "merged" },
  closed: { label: "Closed", className: "text-muted" },
};

const CHECKS: Record<PrChecks, Words> = {
  none: { label: "no checks", className: "text-muted" },
  pending: { label: "checks pending", className: "text-muted" },
  passing: { label: "checks passing", className: "text-muted" },
  failing: { label: "checks failing", className: "text-fg", mark: "failed" },
};

const Said = ({ label, className, mark }: Words) => (
  <span className={`inline-flex items-center gap-1.5 ${className}`}>
    {mark && <Mark kind={mark} />}
    {label}
  </span>
);

// What the poll stored about one change request: the pr_ fields of a run, or an entry of change_requests.
type StatusFields = {
  state?: PrState | undefined;
  checks?: PrChecks | undefined;
  checks_unknown?: ChecksUnknown | undefined;
  checked_at?: string | undefined;
  not_found_since?: string | undefined;
  // Why a read of the merge step has no checks.
  checks_not_read?: "merge_step" | "head_moved" | undefined;
};

type MergeWithRead = { forge_read?: MergeForgeRead | undefined; earlier?: true | undefined };

// What the merge step read, where a page shows it: not after the merge step, and never of an earlier change.
export const mergeReadOf = (run: Run, merge: MergeWithRead | undefined): MergeForgeRead | undefined =>
  (run.state === "merging" || run.state === "needs_attention") && merge?.earlier === undefined ? merge?.forge_read : undefined;

// The poll leaves a run alone while it merges, and mostly after the merge stopped: then the merge step read last.
// Both times are the server's.
function newest(run: Run, polled: StatusFields, merge: MergeWithRead | undefined): StatusFields {
  const read = mergeReadOf(run, merge);
  if (read === undefined || (polled.checked_at !== undefined && polled.checked_at >= read.checked_at)) return polled;
  const unread = read.state === "open" && read.checks === undefined;
  return { ...read, checks_not_read: unread ? (read.head_moved ? "head_moved" : "merge_step") : undefined };
}

// State and checks of one change request as the forge gave them.
export function ForgeStatus({ fields, forge, branch, now, showChecked, testId }: { fields: StatusFields; forge: string | undefined; branch: string | undefined; now: number; showChecked: boolean; testId: string }) {
  const checked = showChecked && fields.checked_at && <span className="text-muted max-sm:sr-only">checked {agoLong(fields.checked_at, now)}</span>;
  if (fields.not_found_since) {
    const what = branch ? `the branch ${branch}` : "the branch of this run";
    const words = changeRequestWords(forge);
    return (
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-body" data-testid={testId}>
        <Hint text={`No ${words.long} has ${what} since ${fields.not_found_since}. The state is read less often, up to once per hour.`}>
          <span tabIndex={0} className="relative z-10 inline-flex items-center gap-1.5 font-medium text-fg">
            <Mark kind="need" />
            No {words.short} found
          </span>
        </Hint>
        {showChecked && <span className="text-muted">first missed {agoLong(fields.not_found_since, now)}</span>}
        {checked}
      </span>
    );
  }
  if (!fields.state) {
    return (
      <span className="text-body text-muted" data-testid={testId}>
        state not read yet
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5 text-body" data-testid={testId}>
      <Said {...STATE[fields.state]} />
      {fields.checks && <Said {...CHECKS[fields.checks]} />}
      {fields.checks === undefined && fields.checks_unknown && <ChecksNotKnown reason={fields.checks_unknown} state={fields.state} details={showChecked} />}
      {fields.checks_not_read && <ChecksNotKnown reason={fields.checks_not_read} state={fields.state} details={showChecked} />}
      {checked}
    </span>
  );
}

// The reason and what helps: a line of its own on the run page, a hint on a card. A merged or closed one is not read again.
function ChecksNotKnown({ reason, state, details }: { reason: ChecksUnknown | NonNullable<StatusFields["checks_not_read"]>; state: PrState; details: boolean }) {
  const why =
    reason === "merge_step"
      ? "The merge step stopped before it read them. Look at the checks on the forge."
      : reason === "head_moved"
        ? "The change request has another commit than the delivered one, and BRT did not read its checks. Look at them on the forge."
        : `${CHECKS_UNKNOWN_WORDS[reason]} ${reason === "no_access" ? CHECKS_ACCESS_HELP : state === "open" ? "BRT asks again at each read. When this stays, look at the checks on the forge." : ""}`.trim();
  if (!details) {
    return (
      <Hint text={why}>
        <span tabIndex={0} className="relative z-10 text-muted underline decoration-dotted">
          checks not known
        </span>
      </Hint>
    );
  }
  return (
    <>
      <span className="text-muted">checks not known</span>
      <span className="order-last min-w-0 basis-full text-muted" data-testid="checks-unknown">
        {why}
        {reason === "no_access" && state === "open" && " BRT does not merge it automatically."}
      </span>
    </>
  );
}

type LookFields = StatusFields & { facts?: ChangeFacts | undefined; look?: readonly LookReason[] | undefined };

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function lookReasonText(reason: LookReason, facts: ChangeFacts | undefined, checks: PrChecks | undefined): string {
  if (reason === "checks" && checks === undefined) return "checks failed when the forge last said so";
  if (reason === "conflict" && facts?.mergeable !== "conflict") return "it had a conflict with its base branch when the forge last said so";
  const asks = facts?.changes_requested ?? 0;
  if (reason === "changes_requested" && facts?.changes_requested === undefined) return "a review asked for changes when the forge last said so";
  if (reason === "changes_requested" && asks > 1) return `${asks} reviews ask for changes`;
  return LOOK_WORDS[reason];
}

// Why an open change request of a delivered run needs a look, and on the run page (`details`) what else the last read
// said. conflictUrl: where a person solves a conflict, for a run that can have a follow-up run. The names of checks are text of the forge: always rendered as text. Nothing without facts and without a reason.
function ChangeLook({ fields, forge, now, details, conflictUrl, testId }: { fields: LookFields; forge: string | undefined; now: number; details: boolean; conflictUrl?: string | undefined; testId: string }) {
  const { facts, look = [] } = fields;
  if (fields.state !== "open" || fields.not_found_since) return null;
  const marked = look.length > 0;
  const names = look.includes("checks") ? (facts?.failing_checks ?? []) : [];
  const missing = facts === undefined ? [] : [facts.mergeable === undefined || facts.mergeable === "unknown" ? "conflicts" : null, facts.changes_requested === undefined ? "reviews" : null].filter((what) => what !== null);
  const extra = details ? [facts?.comments === undefined ? null : plural(facts.comments, "comment", "comments"), missing.length > 0 ? `${missing.join(" and ")} not known` : null].filter((part) => part !== null) : [];
  if (!marked && extra.length === 0) return null;
  return (
    <span className="flex min-w-0 basis-full flex-wrap items-start gap-x-2 gap-y-0.5 text-body" data-testid={testId}>
      {marked && (
        <>
          <span className="inline-flex items-center gap-1.5 font-medium text-fg">
            <Mark kind="need" />
            {lookTitle(forge)}
          </span>
          <span className="min-w-0 text-fg">{look.map((reason) => lookReasonText(reason, facts, fields.checks)).join(", ")}</span>
          {!details && fields.checked_at && <span className="text-muted">checked {agoLong(fields.checked_at, now)}</span>}
        </>
      )}
      {extra.length > 0 && <span className="text-muted">{extra.join(", ")}</span>}
      {details && conflictUrl !== undefined && look.includes("conflict") && (
        <span className="min-w-0 basis-full text-muted" data-testid="conflict-help">
          A follow-up run cannot merge the default branch into this branch.{" "}
          <a href={conflictUrl} target="_blank" rel="noreferrer" className="link">
            Solve the conflict on the forge
          </a>
        </span>
      )}
      {details && names.length > 0 && (
        <span className="min-w-0 basis-full text-muted [overflow-wrap:anywhere]">
          {names.length >= WATCH_LIMITS.checks ? `The first ${names.length} failing checks: ` : "Failing: "}
          {names.map((name, i) => (
            <span key={i}>
              {i > 0 && ", "}
              <bdi className="font-mono text-fg">{name}</bdi>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

// State and checks of a delivered run's PR. Nothing for a run without a PR.
export function PrStatus({ run, now, showChecked = true }: { run: Run; now: number; showChecked?: boolean }) {
  if (!run.pr_url) return null;
  // A merge by brt is known before the first read of the forge.
  const state = run.pr_state ?? (run.delivered_by === "auto" || cleanMerge({ merge: run.merge }) !== undefined ? "merged" : undefined);
  const fields = newest(run, { state, checks: run.pr_checks, checks_unknown: run.pr_checks_unknown, checked_at: run.pr_checked_at, not_found_since: run.pr_not_found_since }, run.merge);
  return (
    <>
      <ForgeStatus fields={fields} forge={run.forge} branch={run.branch} now={now} showChecked={showChecked} testId="pr-status" />
      <ChangeLook fields={{ ...fields, facts: run.pr_facts, look: run.pr_look }} forge={run.forge} now={now} details={showChecked} conflictUrl={webUrl(run.pr_url)} testId="pr-look" />
    </>
  );
}

// The same for one change request of a workspace run.
export function ChangeRequestStatus({ run, cr, now, showChecked = true }: { run: Run; cr: RunChangeRequest; now: number; showChecked?: boolean }) {
  const polled = { ...cr, state: cr.state ?? (cr.merge?.state === "merged" && (cr.merge.earlier === undefined || cr.merge.pr_url === cr.url) ? ("merged" as const) : undefined) };
  const fields: LookFields = { ...newest(run, polled, cr.merge), facts: cr.facts, look: cr.look };
  return (
    <>
      <ForgeStatus fields={fields} forge={run.forge} branch={run.branch} now={now} showChecked={showChecked} testId={`cr-status-${cr.repo}`} />
      <ChangeLook fields={fields} forge={run.forge} now={now} details={showChecked} testId={`cr-look-${cr.repo}`} />
    </>
  );
}

// A workspace run is done on the forge when every change request is merged or closed.
export const changeRequestsDone = (run: Run): boolean =>
  (run.change_requests?.length ?? 0) > 0 && (run.change_requests ?? []).every((cr) => cr.state === "merged" || cr.state === "closed");

const NUMBER: Record<string, { pattern: RegExp; mark: string }> = {
  github: { pattern: /\/pull\/(\d+)/, mark: "#" },
  gitlab: { pattern: /\/-\/merge_requests\/(\d+)/, mark: "!" },
};

const changeRequestNumber = (url: string, forge: string | undefined): string | null => {
  const shape = NUMBER[forge ?? "github"];
  const m = shape?.pattern.exec(url);
  return shape && m ? `${shape.mark}${m[1]}` : null;
};

// "PR #12" for a GitHub pull request, "MR !12" for a GitLab merge request, else "Pull request" or "Merge request".
export const prLabel = (url: string, forge: string | undefined) => {
  const words = changeRequestWords(forge);
  const number = changeRequestNumber(url, forge);
  return number ? `${words.short} ${number}` : words.title;
};

// "Pull request #12", "Merge request !12", or the words alone.
export const prTitle = (url: string, forge: string | undefined) => {
  const words = changeRequestWords(forge);
  const number = changeRequestNumber(url, forge);
  return number ? `${words.title} ${number}` : words.title;
};
