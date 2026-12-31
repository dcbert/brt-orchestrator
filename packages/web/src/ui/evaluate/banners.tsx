import {
  TICKET_COMMENT_RETRY_DAYS,
  changeRequestWords,
  commentRetryRefusal,
  localCopyRefusal,
  mergeCodeText,
  remoteBranchRefusal,
  revertText,
  revertsEarlier,
  runBranchProblem,
  stoppedByCostLimit,
  type EvidencePack,
  type Run,
} from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";
import { evaluateRun, retryComment } from "../../api.ts";
import { settingText } from "../../auto-delivery/evidence.ts";
import { baseMergeText, deliveryStoppedText, mergeHistory, NO_PERSON_APPROVED, takeBackTitle } from "../../auto-delivery/merge.ts";
import { NO_INDEPENDENT_CHECK } from "../../auto-delivery/protection.ts";
import { isMixed, repoStates } from "../../auto-delivery/repos.ts";
import { Mark } from "../../components/app/mark.tsx";
import { AlertDialogDescription } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { sentence, webUrl } from "../../format.ts";
import { approveRequest, isWorkspacePack, overrideWords } from "../../pipeline/evidence.ts";
import { shortSha } from "../../transcript/build.ts";
import { RaiseCostLimit } from "../run/CostLimit.tsx";
import { useSendBack } from "../run/follow-work.ts";
import { ArrowUpRightIcon } from "lucide-react";
import { MergeTurn } from "../auto-delivery/MergeTurn.tsx";
import { KeptChange } from "./kept.tsx";
import { ChangeRequests } from "../shared/ChangeRequests.tsx";
import { hasChangeRequest } from "../../board/model.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { ChangeRequestStatus } from "../shared/PrState.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Confirm, RefreshingLine, keepFocus, subjectOf, useConfirmStep, useOnce, useQuestion } from "./confirm.tsx";
import { dropSent, readDraft, type SentDraft } from "./draft.ts";
import { ApiErrorLine, canDecide, useApproveError } from "./shared.tsx";
import { OpenItems, openCount, openItems, openText, type Warning } from "./warnings.tsx";

const failedStep = (step: string, forge: string | undefined): string =>
  ({
    commit_msg: "the commit message check (the commit-msg hook refused the title)",
    commit: "the commit",
    push: "the push",
    pr: `opening the ${changeRequestWords(forge).long}`,
  })[step] ?? step;

const MARK_OF = { attention: "need", failed: "failed" } as const;

// Without a title it is the text under a heading that says it already. It is no live region: a screen reader would read
// all of it with every command and button. announce.ts says the change in one sentence.
function Banner({ tone, title, testId, children }: { tone?: keyof typeof MARK_OF; title?: string; testId?: string; children: ReactNode }) {
  if (title === undefined || tone === undefined)
    return (
      <div className="max-w-3xl min-w-0 space-y-1 text-body text-fg" data-testid={testId}>
        {children}
      </div>
    );
  const mark = MARK_OF[tone];
  return (
    <div className="flex items-start gap-2.5 pb-1" data-testid={testId}>
      <Mark kind={mark} className="mt-[5px]" />
      <div className="max-w-3xl min-w-0 flex-1 text-body text-fg">
        <p className="text-title font-bold text-ink">{title}</p>
        <div className="mt-1">{children}</div>
      </div>
    </div>
  );
}

// Shown for good on every automatic delivery without a known required check of the forge.
function NoIndependentCheck({ run }: { run: Run }) {
  if (run.merge?.no_independent_check !== true) return null;
  return (
    <MarkedLine kind="need" className="mt-1" data-testid="no-independent-check">
      {NO_INDEPENDENT_CHECK}
    </MarkedLine>
  );
}

function BaseMerged({ run }: { run: Run }) {
  const texts = [baseMergeText(run), deliveryStoppedText(run)].filter((text) => text !== null);
  return texts.length === 0 ? null : (
    <p className="mt-1 text-body text-muted [overflow-wrap:anywhere]" data-testid="base-merged">
      {texts.join(" ")}
    </p>
  );
}

// The result of a delivery that came after the server had stopped to wait for it. The reason of a run that needs attention can
// say it already.
export function LateDelivery({ run }: { run: Run }) {
  const late = run.late_delivery;
  if (late === undefined || run.state === "delivered") return null;
  return (
    <Banner tone="attention" title="The result of the delivery came late" testId="late-delivery">
      {run.attention_reason?.includes(late.text) !== true && <p className="break-words">{late.text}.</p>}
      {late.links.map(({ repo, url }) => webUrl(url) !== undefined && (
        <span key={url} className="flex flex-wrap items-center gap-x-2">
          {repo !== undefined && <span className="font-mono text-fg">repo {repo}</span>}
          <ChangeRequestLink url={url} />
        </span>
      ))}
    </Banner>
  );
}

const allOpen = (run: Run): boolean => run.change_requests !== undefined && run.change_requests.length > 0 && run.change_requests.every((cr) => cr.state === "open");

// What an automatic merge step left behind; also after new work on the run.
function MergeAftermath({ run }: { run: Run }) {
  const history = mergeHistory(run);
  if (history === null) return null;
  const earlierUrl = webUrl(run.earlier_merge?.pr_url);
  return (
    <span className={`mt-1 block text-body ${history.landed ? "text-fg" : "text-muted"}`} data-testid="merge-aftermath">
      {history.text}
      {earlierUrl !== undefined && earlierUrl !== webUrl(run.pr_url) && (
        <span className="block">
          <ChangeRequestLink url={earlierUrl} testId="earlier-pr-link" />
        </span>
      )}
    </span>
  );
}

function approveText(run: Run): string {
  if (run.delivery_stopped === undefined) return "Approve ends the run as delivered and merges nothing.";
  const { long } = changeRequestWords(run.forge);
  const doubt = "BRT never pushes with force, so the push is refused while the run branch has a commit that BRT did not make.";
  if (run.merge?.code === "not_open") {
    if (run.delivery_stopped.other_commit === true) return `The ${long} was merged at another commit than the one that BRT delivered before. If BRT did not make that commit, Approve cannot deliver the new one while the run branch has it: BRT never pushes with force. Delete the run branch on the forge first, or take that commit off it. Approve then opens a new ${long}, and BRT merges nothing.`;
    return `Approve delivers the new commit in a new ${long}, and BRT merges nothing. ${doubt}`;
  }
  if (run.merge?.code === "head_moved") return `Approve cannot deliver the new commit while the run branch has a commit that BRT did not make: BRT never pushes with force. Take that commit off the branch first, or go on in the ${long} yourself.`;
  return `Approve delivers the new commit: a new ${long} is opened when the earlier one is closed or merged, and BRT merges nothing.`;
}

// The question of a stopped run comes first: it is the one thing that lets the run go on.
export function AttentionBanner({ run }: { run: Run }) {
  return (
    <Banner tone="attention" title="The run needs your attention" testId="attention">
      <p className="break-words">{sentence(run.attention_reason ?? "The pipeline stopped and cannot go on alone.")}</p>
      {stoppedByCostLimit(run) ? (
        <RaiseCostLimit run={run} />
      ) : run.base_not_fetched === true ? (
        <ContinueFromLocalCopy run={run} />
      ) : run.remote_branch_found === true ? (
        <RemoteBranchChoice run={run} />
      ) : run.base_merge?.unchecked === true ? (
        <>
          <BaseMerged run={run} />
          <MergeAftermath run={run} />
          <p className="mt-1 text-body text-muted">The server asks for no merge any more. Discard closes nothing on the forge.</p>
        </>
      ) : run.merge !== undefined && isMixed(repoStates(run)) ? (
        <>
          <NoIndependentCheck run={run} />
          <p className="mt-1 text-body text-muted">
            “What is live” below shows each repo and what to do next. Approve ends the run as delivered and merges nothing. Request changes starts new work, and a person decides on it. Discard closes nothing on the forge.
          </p>
        </>
      ) : run.merge !== undefined ? (
        <>
          <NoIndependentCheck run={run} />
          <BaseMerged run={run} />
          <MergeAftermath run={run} />
          <p className="mt-1 text-body text-muted">
            The server asks for no merge any more. {approveText(run)} Request changes starts new work on it{run.delivery_stopped === undefined ? "" : ", and a person approves that too"}. Discard closes nothing on the forge.
          </p>
        </>
      ) : (
        <>
          <MergeAftermath run={run} />
          <p className="mt-1 text-body text-muted">The pipeline stopped. You can approve, request changes, send a message to the agent, or discard.</p>
        </>
      )}
    </Banner>
  );
}

function ContinueFromLocalCopy({ run }: { run: Run }) {
  const store = useFeedStore();
  const machine = useFeed((state) => (run.machine_id ? state.machines[run.machine_id] : undefined));
  const refusal = localCopyRefusal(run, machine);
  const reasonId = useId();
  const sendBack = useSendBack();
  const go = useMutation({
    mutationFn: () => evaluateRun(run.id, { decision: "use_local_copy" }),
    onMutate: sendBack,
    onSuccess: (next, _, accepted) => {
      accepted();
      store.upsertRun(next);
    },
  });
  return (
    <div className="mt-3 space-y-3" data-testid="local-copy">
      <p>
        You can continue this run from the local copy of the default branch on machine {machine?.hostname || run.machine_id}. That copy can be older than origin, and
        how much older cannot be known. The evidence lists the repos that started from it. Or discard the run.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" onClick={() => go.mutate()} disabled={refusal !== null || go.isPending} aria-describedby={refusal !== null ? reasonId : undefined} data-testid="use-local-copy">
          {go.isPending && <SpinnerIcon size={14} />}
          Continue from the local copy
        </Button>
        {refusal !== null && (
          <span id={reasonId} className="text-body text-muted">
            {refusal}
          </span>
        )}
      </div>
      {go.error && <ApiErrorLine message={go.error.message} />}
    </div>
  );
}

// The run branch is already on origin and nothing started yet: continue that branch, take another name, or stop.
function RemoteBranchChoice({ run }: { run: Run }) {
  const store = useFeedStore();
  const machine = useFeed((state) => (run.machine_id ? state.machines[run.machine_id] : undefined));
  const refusal = remoteBranchRefusal(run, machine);
  const followed = useFeed((state) => (run.follow_up_of === undefined ? undefined : state.runs[run.follow_up_of]));
  const words = changeRequestWords(followed?.forge);
  const reasonId = useId();
  const [name, setName] = useState("");
  const stop = useConfirmStep<"stop">();
  const once = useOnce();
  const typed = name.trim();
  const nameProblem = typed === "" ? null : runBranchProblem(typed);
  const sendBack = useSendBack();
  const go = useMutation({
    mutationFn: (body: { decision: "use_remote_branch" } | { decision: "use_other_branch"; branch: string } | { decision: "discard" }) => evaluateRun(run.id, body),
    onMutate: (body) => (body.decision === "discard" ? undefined : sendBack()),
    onSuccess: (next, _, accepted) => {
      accepted?.();
      store.upsertRun(next);
    },
  });
  const described = refusal !== null ? { "aria-describedby": reasonId } : {};
  return (
    <div className="mt-3 space-y-3" data-testid="remote-branch-choice">
      <p>No session started. Choose how the run goes on.</p>
      {followed !== undefined && run.follow_up_branch !== undefined && (
        <p className="text-body text-muted" data-testid="follow-up-choice">
          {followed.pr_state === "merged" || followed.pr_state === "closed"
            ? `The ${words.long} of the delivered run is ${followed.pr_state}. If you continue its branch, the delivery opens a new ${words.long}. With another name the run starts from the default branch.`
            : `To update the ${words.long} of the delivered run, continue from the remote branch. The run then waits for your approval, also when automatic delivery is on.`}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" className="h-auto min-h-8 max-w-full whitespace-normal" onClick={() => go.mutate({ decision: "use_remote_branch" })} disabled={refusal !== null || go.isPending} {...described} data-testid="use-remote-branch">
          {go.isPending && go.variables?.decision === "use_remote_branch" && <SpinnerIcon size={14} />}
          Continue from the remote branch
        </Button>
        <span className="text-body text-muted">The run starts from the commits of that branch. The delivery pushes on top of them, without force.</span>
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (typed !== "" && nameProblem === null) go.mutate({ decision: "use_other_branch", branch: typed });
        }}
      >
        <label className="text-body text-muted" htmlFor={`other-branch-${run.id}`}>
          Another branch name
        </label>
        <Input
          id={`other-branch-${run.id}`}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={run.ticket?.key !== undefined ? `feature/${run.ticket.key}-2` : "feature/GH-12-2"}
          maxLength={100}
          spellCheck={false}
          aria-invalid={nameProblem !== null}
          className="h-8 w-64 font-mono text-body"
          data-testid="other-branch-name"
        />
        <Button type="submit" variant="outline" size="sm" disabled={refusal !== null || go.isPending || typed === "" || nameProblem !== null} {...described} data-testid="use-other-branch">
          {go.isPending && go.variables?.decision === "use_other_branch" && <SpinnerIcon size={14} />}
          Use this name
        </Button>
        {nameProblem !== null && <MarkedLine kind="failed">{nameProblem}</MarkedLine>}
      </form>
      <div className="space-y-2">
        <Button ref={stop.opener("stop")} type="button" variant="ghost" size="sm" onClick={() => stop.open("stop")} disabled={go.isPending} aria-expanded={stop.step === "stop"} data-testid="stop-run">
          Stop the run
        </Button>
        {stop.step === "stop" && (
          <div role="group" aria-label="Confirm stop" onKeyDown={stop.onKeyDown}>
            <p className="text-body text-fg">The run ends here. Nothing is pushed. You cannot undo this.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={stop.close} autoFocus>
                Keep the run
              </Button>
              <Button type="button" variant="destructive" size="sm" {...stop.confirmProps(() => once(() => go.mutateAsync({ decision: "discard" }).catch(() => undefined)))} disabled={go.isPending} data-testid="confirm-stop-run">
                Stop for good
              </Button>
            </div>
          </div>
        )}
      </div>
      {refusal !== null && (
        <p id={reasonId} className="text-body text-muted">
          {refusal}
        </p>
      )}
      {go.error && <ApiErrorLine message={go.error.message} />}
    </div>
  );
}

// Workspace runs: the first line of the banner of a failed delivery.
function workspaceFailure(failedAt: string | undefined, long: string): string {
  if (failedAt === "links") return `Every repo has its ${long}, but the links between them could not be written.`;
  if (failedAt === "before_push") return "No repo was pushed, because one repo cannot be pushed.";
  if (failedAt === "ready") return `Every repo is pushed, but some ${long}s are still drafts.`;
  return "Some repos are not delivered yet.";
}

function ChangeRequestLink({ url, testId }: { url: string; testId?: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 break-all link" data-testid={testId}>
      {url}
      <ArrowUpRightIcon size={11} className="shrink-0" />
    </a>
  );
}

const Attention = ({ testId, children }: { testId?: string; children: ReactNode }) => (
  <span className="inline-flex min-w-0 items-start gap-1.5 text-fg" data-testid={testId}>
    <Mark kind="need" className="mt-[3px]" />
    <span className="min-w-0">{children}</span>
  </span>
);

const LINK_REFUSED = "The runner reported a link outside this repo's project; not shown.";

// Workspace runs: the delivery of each repo, with its change request link or where it failed.
function RepoDeliveries({ run, pack, now }: { run: Run; pack: EvidencePack; now?: number }) {
  const words = changeRequestWords(run.forge);
  const repos = (pack.repos ?? []).filter((repo) => repo.delivery !== undefined || repo.no_longer_changed === true);
  if (repos.length === 0) return null;
  return (
    <ul className="mt-1 space-y-1" data-testid="repo-deliveries">
      {repos.map((repo) => {
        const url = webUrl(repo.delivery?.pr_url);
        const stale = repo.delivery?.stale === true;
        const failed = repo.delivery?.ok === false && !stale;
        const cr = now === undefined ? undefined : run.change_requests?.find((c) => c.repo === repo.repo);
        return (
          <li key={repo.repo} className="flex flex-wrap items-center gap-x-2" data-testid={`repo-delivery-${repo.repo}`}>
            <span className="font-mono text-fg">repo {repo.repo}</span>
            {url ? (
              <ChangeRequestLink url={url} />
            ) : repo.delivery?.link_refused === true ? (
              <Attention testId="link-refused">{LINK_REFUSED}</Attention>
            ) : (
              <span className="text-muted">no {words.long} yet</span>
            )}
            {failed && (
              <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
                <Mark kind="failed" />
                failed at {failedStep(repo.delivery?.failed_step ?? "", run.forge)}: <span className="font-mono">{repo.delivery?.error ?? "no error given"}</span>
              </span>
            )}
            {cr && now !== undefined && (run.state === "delivered" || cr.merge !== undefined) && <ChangeRequestStatus run={run} cr={cr} now={now} />}
            {repo.delivery?.draft === true && !stale && <span className="text-muted">draft</span>}
            {stale && <span className="text-muted">from an earlier delivery; the change shown for this repo is not delivered yet</span>}
            {repo.no_longer_changed && <Attention>not part of the approved change any more; close it by hand</Attention>}
            {repo.branch_without_change_request && (
              <Attention>
                not part of the change any more; its branch was pushed with no {words.long}, delete it by hand if it is not needed
              </Attention>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function DeliveryStatus({ run, pack, refreshing, loading, cursor, warnings }: { run: Run; pack: EvidencePack | undefined; refreshing: boolean; loading: boolean; cursor: number; warnings: readonly Warning[] }) {
  const words = changeRequestWords(run.forge);
  const now = useNow(30_000);
  const machineGone = useFeed((state) => state.ready && run.machine_id !== null && state.machines[run.machine_id] === undefined);
  if (run.task !== undefined && run.state === "delivering") {
    return <Banner testId="delivering">The runner checks the commit title, makes the commit and writes it as a patch file. Nothing is pushed.</Banner>;
  }
  if (run.task !== undefined && run.state === "delivered") {
    return (
      <Banner testId="delivered">
        <KeptChange run={run} pack={pack} refreshing={refreshing} />
      </Banner>
    );
  }
  if (run.state === "delivering") {
    return (
      <Banner testId="delivering">
        {run.automatic_delivery === true ? (
          <>
            No person approved this change: every check of the server passed. The runner commits, pushes the branch{pack?.branch ? <span className="font-mono"> {pack.branch}</span> : null} and {(run.base_merge?.count ?? 0) === 0 ? `opens a ${words.long}` : `updates the ${words.long}`}. Then the server asks the forge to merge it.{pack && isWorkspacePack(pack) && ` This happens in each changed repo, and nothing is merged until every ${words.long} is ready.`}
          </>
        ) : pack && isWorkspacePack(pack) ? (
          <>
            The runner checks the commit title once, then commits and pushes the branch{pack.branch ? <span className="font-mono"> {pack.branch}</span> : null} in each changed repo, opens one {words.long} per repo and links them to each other. Nothing is merged.
          </>
        ) : (
          <>
            The runner checks the commit title, commits, pushes the branch{pack?.branch ? <span className="font-mono"> {pack.branch}</span> : null} and {run.merge === undefined ? `opens a ${words.long}` : `uses the ${words.long} that exists`}. This step merges nothing.
          </>
        )}
        <BaseMerged run={run} />
        <MergeAftermath run={run} />
      </Banner>
    );
  }
  const prUrl = webUrl(run.pr_url ?? pack?.delivery?.pr_url);
  if (run.state === "merging") {
    return (
      <Banner testId="merging">
        {hasChangeRequest(run) ? <ChangeRequests run={run} now={now} linkId="pr-link" /> : prUrl && <ChangeRequestLink url={prUrl} testId="pr-link" />}
        <p className="mt-1">No person approved this change: every check of the server passed. {run.workspace === undefined ? `The runner merges the ${words.long} once the forge's checks have passed.` : `The runner merges the ${words.long}s of all repos one after the other, once every one of them is ready.`}{run.merge?.waits_for === undefined && " After 60 minutes the run waits for you."}</p>
        {run.merge?.waits_for !== undefined && <MergeTurn behind={run.merge.waits_for} />}
        {run.merge?.code !== undefined && <p className="mt-1 text-body text-muted">Last answer: {mergeCodeText(run.merge.code)}.</p>}
        <NoIndependentCheck run={run} />
        <BaseMerged run={run} />
        <p className="mt-1 text-body text-muted">Stop the run, or stop automatic delivery in Settings, to prevent the merge.{run.workspace !== undefined && " A stop between two merges keeps the first one merged."}</p>
      </Banner>
    );
  }
  if (run.state === "delivered") {
    const automatic = run.delivered_by === "auto";
    const sha = pack?.delivery?.commit_sha;
    const comment = pack?.ticket_comment;
    return (
      <Banner testId="delivered">
        {automatic && (
          <p className="mb-1 [overflow-wrap:anywhere]">
            {NO_PERSON_APPROVED} Every check passed, and the server delivered it {settingText(pack?.delivery_decision, run.repo)}.
          </p>
        )}
        {pack && isWorkspacePack(pack) ? <RepoDeliveries run={run} pack={pack} now={now} /> : hasChangeRequest(run) ? (
          <ChangeRequests run={run} now={now} linkId="pr-link" />
        ) : prUrl ? (
          <ChangeRequestLink url={prUrl} testId="pr-link" />
        ) : pack?.delivery?.link_refused === true ? (
          <Attention testId="link-refused">{LINK_REFUSED}</Attention>
        ) : (
          `The ${words.long} link was not reported.`
        )}
        {sha && (
          <span className="mr-3 text-muted">
            commit <span className="font-mono text-fg">{shortSha(sha)}</span>
          </span>
        )}
        {automatic && run.workspace === undefined && run.merge?.commit !== undefined && (
          <span className="text-muted">
            merged as <span className="font-mono text-fg">{shortSha(run.merge.commit)}</span> (method {run.merge.method})
          </span>
        )}
        <NoIndependentCheck run={run} />
        {run.revert !== undefined && (
          <p className="mt-1 font-medium text-fg [overflow-wrap:anywhere]" data-testid="revert-banner">
            {revertText(run.revert, run.forge, revertsEarlier(run)).title}. The section “{takeBackTitle(run)}” says more.
          </p>
        )}
        {(run.change_requests ?? []).map((cr) => cr.revert !== undefined && (
          <p key={cr.repo} className="mt-1 font-medium text-fg [overflow-wrap:anywhere]" data-testid={`revert-banner-${cr.repo}`}>
            Repo {cr.repo}: {revertText(cr.revert, run.forge, revertsEarlier(run, cr.repo)).title}. The part “What is live” says more.
          </p>
        ))}
        <BaseMerged run={run} />
        <MergeAftermath run={run} />
        {!automatic && mergeHistory(run) === null && <span className="mt-1 block text-body text-muted">
          {pack && isWorkspacePack(pack)
            ? (run.change_requests ?? []).some((cr) => cr.state === "merged" || cr.state === "closed")
              ? `BRT merged nothing. The header shows the state of each ${words.long} on the forge.`
              : allOpen(run)
                ? `Each ${words.long} is open and lists the others. Nothing was merged.`
                : `Each ${words.long} lists the others. BRT merged nothing. The state on the forge is not read yet for all of them.`
            : run.pr_state === "merged"
              ? `The ${words.long} was merged on the forge. BRT did not merge it.`
              : run.pr_state === "closed"
                ? `The ${words.long} was closed on the forge without a merge.`
                : run.pr_state === "open"
                  ? `The ${words.long} is open. Nothing was merged.`
                  : run.pr_not_found_since !== undefined
                    ? `BRT merged nothing. The forge has no ${words.long} for the branch of this run.`
                    : `BRT merged nothing. The state of the ${words.long} on the forge is not read yet.`}
        </span>}
        {comment && (
          <span className={`mt-1 block text-body ${comment.ok ? "text-muted" : "text-fg"}`} data-testid="ticket-comment">
            {comment.ok ? (
              <>
                The runner added a comment with the {words.long} link to {comment.ticket}
                {webUrl(comment.url) ? (
                  <>
                    {" "}
                    (
                    <a href={webUrl(comment.url)} target="_blank" rel="noreferrer" className="link">
                      open
                    </a>
                    )
                  </>
                ) : null}
                .
              </>
            ) : comment.not_written === true ? (
              `The comment on ${comment.ticket} failed: ${comment.error ?? "no error given"}. Nothing was written on the ticket. Fix the cause, then comment again, or paste the links above into the ticket by hand. The delivery is not changed.`
            ) : (
              `The comment on ${comment.ticket} failed: ${comment.error ?? "no error given"}. BRT will not try again. You can paste the links above into the ticket by hand. The delivery is not changed.`
            )}
          </span>
        )}
        {comment && !comment.ok && comment.not_written === true && <CommentAgain run={run} comment={comment} cursor={cursor} />}
        {!comment && pack && run.ticket?.key && (
          <span className="mt-1 block text-body text-muted" data-testid="ticket-comment">
            {machineGone || Date.now() - Date.parse(run.updated_at) > TICKET_COMMENT_RETRY_DAYS * 86_400_000
              ? `The comment with the ${words.long} link on ${run.ticket.key} was not written, and BRT no longer asks for it. You can paste the links above into the ticket by hand.`
              : `The comment with the ${words.long} link on ${run.ticket.key} is pending. The server asks the runner again when its machine reconnects.`}
          </span>
        )}
      </Banner>
    );
  }
  if (run.state === "discarded") {
    return (
      <Banner testId="discarded">
        This run was stopped. {mergeHistory(run) === null ? (run.late_delivery === undefined ? "Nothing was delivered." : "BRT merged nothing.") : <MergeAftermath run={run} />}
        {(run.merge ?? run.earlier_merge) !== undefined && prUrl && (
          <span className="block">
            <ChangeRequestLink url={prUrl} testId="pr-link" />
          </span>
        )}
      </Banner>
    );
  }
  return canDecide(run) && pack ? <DeliveryRetry run={run} pack={pack} refreshing={refreshing} loading={loading} warnings={warnings} /> : null;
}

// An approval closes every question of the run, so it takes all that is typed at this moment.
const draftNow = (runId: string): SentDraft => {
  const { text, path } = readDraft(runId);
  return { text, changes: path?.changes ?? {}, blockers: path?.blockers ?? {}, problems: path?.problems ?? {} };
};

// Mounted while a decision is possible, also without a failed delivery: its open question can outlive the banner.
function DeliveryRetry({ run, pack, refreshing, loading, warnings }: { run: Run; pack: EvidencePack; refreshing: boolean; loading: boolean; warnings: readonly Warning[] }) {
  const store = useFeedStore();
  const words = changeRequestWords(run.forge);
  const delivery = run.stage === "deliver" && pack.delivery?.ok === false ? pack.delivery : null;
  const passed = pack.gates_passed;
  // The same questions as in the decision bar; a clean pack is delivered again with one click.
  const items = openItems(warnings);
  const step = !passed ? "override" : items.length > 0 ? "items" : null;
  const { confirm, question, over, asked, ask, refused, close, directProps } = useQuestion<"items" | "override">(pack, subjectOf(pack), (step) => delivery !== null && (step === "override" ? !passed : passed && items.length > 0));
  const once = useOnce();
  const onError = useApproveError(run.id);
  const retry = useMutation({
    mutationFn: ({ override, shown, confirmed }: { override: boolean; shown: EvidencePack; confirmed: boolean; sent: SentDraft }) => evaluateRun(run.id, approveRequest(shown, override, confirmed)),
    onSuccess: (next, { sent }) => {
      confirm.done();
      dropSent(run.id, sent);
      store.upsertRun(next);
    },
    onError: (error) => {
      onError(error);
      refused(error);
    },
  });
  const send = (override: boolean, shown: EvidencePack, confirmed: boolean) => once(() => retry.mutateAsync({ override, shown, confirmed, sent: draftNow(run.id) }).catch(() => undefined));
  const start = (next: "items" | "override") => {
    retry.reset();
    ask(next);
  };
  const errorLine = retry.error && <ApiErrorLine message={retry.error.message} />;
  const override = question === "override";
  const banner = delivery && (
    <Banner tone="failed" title="The delivery failed" testId="delivery-failed">
      {isWorkspacePack(pack) && delivery.failed_at !== "commit_msg" ? (
        <>
          <span className="block">{workspaceFailure(delivery.failed_at, words.long)}</span>
          <RepoDeliveries run={run} pack={pack} />
          {delivery.failed_at !== "repos" && <span className="mt-1 block font-mono break-words">{delivery.error ?? "No error text was reported."}</span>}
        </>
      ) : (
        <span className="block break-words">
          {delivery.failed_step ? `It failed at ${failedStep(delivery.failed_step, run.forge)}: ` : ""}
          <span className="font-mono">{delivery.error ?? "No error text was reported."}</span>
        </span>
      )}
      <span className="mt-3 flex flex-wrap items-center gap-3">
        <Button ref={confirm.opener(step ?? "items")} type="button" variant="outline" size="sm" {...(step === null ? directProps(() => send(false, pack, false)) : { onClick: () => start(step) })} disabled={retry.isPending || refreshing} aria-expanded={step === null ? undefined : question !== null}>
            {retry.isPending && <SpinnerIcon size={14} />}
            Retry the delivery
          </Button>
          <span className="text-body text-muted">
            {refreshing && loading ? "The run changed. Loading the new evidence first. " : ""}
            This approves again. Fix the cause first if it is on the forge (for example a branch protection).
            {isWorkspacePack(pack) ? ` What is delivered already is not done again, and no second ${words.long} is opened.` : ""}
          </span>
      </span>
      {question === null && errorLine}
    </Banner>
  );
  return (
    <>
      {banner}
      {question !== null && (
        <Confirm
          title={override ? `Deliver ${overrideWords(pack).title}?` : `Deliver with ${openText(openCount(warnings))}?`}
          testId="retry-confirm"
          tone={override ? "failed" : "attention"}
          busy={retry.isPending}
          ended={over}
          error={errorLine}
          onClose={close}
          onClosed={keepFocus}
          notes={refreshing && <RefreshingLine loading={loading} />}
          icon={retry.isPending && <SpinnerIcon size={14} />}
          label={override ? "Yes, deliver anyway" : "Yes, deliver"}
          action={{ ...(override ? { variant: "destructive" as const } : {}), ...confirm.confirmProps(() => send(override, asked, true)), disabled: retry.isPending || refreshing }}
        >
          <AlertDialogDescription className="text-body text-muted">
            {override ? `The ${words.long} is opened with ${overrideWords(pack).what}.${overrideWords(pack).more} Your choice is recorded as an override.` : `The ${words.long} is opened with them. Request changes instead if one must be fixed first.`}
          </AlertDialogDescription>
          {items.length > 0 && <OpenItems items={items} />}
        </Confirm>
      )}
    </>
  );
}

// Offered only when nothing reached the tracker; the server and the runner check that again.
function CommentAgain({ run, comment, cursor }: { run: Run; comment: NonNullable<EvidencePack["ticket_comment"]>; cursor: number }) {
  const machine = useFeed((state) => (run.machine_id ? state.machines[run.machine_id] : undefined));
  const refusal = commentRetryRefusal(run, comment, machine);
  const noteId = useId();
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const again = useMutation({ mutationFn: () => retryComment(run.id), onSuccess: () => setAskedAt(cursor) });
  const waiting = askedAt === cursor;
  return (
    <span className="mt-2 block">
      <span className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" onClick={() => again.mutate()} disabled={refusal !== null || again.isPending || waiting} aria-describedby={noteId} data-testid="comment-again">
          {(again.isPending || waiting) && <SpinnerIcon size={14} />}
          Comment again
        </Button>
        <span id={noteId} className="text-body text-muted" data-testid="comment-again-note">
          {waiting ? "The runner was asked to write the comment. Wait for the result." : (refusal ?? "The runner writes one comment on the ticket.")}
        </span>
      </span>
      {again.error && <ApiErrorLine message={again.error.message} />}
    </span>
  );
}
