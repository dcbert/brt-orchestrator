import { changeRequestWords, type Run } from "@brt/protocol";
import { ArrowUpRightIcon } from "lucide-react";
import { useId } from "react";
import { isMixed, mergedWords, repoStates, type RepoState } from "../../auto-delivery/repos.ts";
import { exactTime } from "../../auto-delivery/settings-model.ts";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { useNow } from "../../feed/react.tsx";
import { webUrl } from "../../format.ts";
import { shortSha } from "../../transcript/build.ts";
import { ForgeStatus, prTitle } from "../shared/PrState.tsx";
import { RevertSection } from "./Revert.tsx";

const LIVE = {
  yes: "On the default branch",
  no: "Not on the default branch",
  unknown: "Not known whether it is on the default branch",
  reverted: "Taken back from the default branch",
} as const;

// What the automatic merge did with each repo of a workspace run: what is live, what is not, and what to do next.
export function RepoStates({ run }: { run: Run }) {
  const id = useId();
  const states = repoStates(run);
  if (states.length === 0) return null;
  const mixed = isMixed(states);
  const { long } = changeRequestWords(run.forge);
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3" data-testid="repo-states" data-mixed={mixed}>
      <div className="space-y-1">
        <h2 id={`${id}-title`} className="text-title font-bold text-ink">
          {run.state === "merging" ? "The merge of each repo" : `What is live: ${mergedWords(states)}`}
        </h2>
        {run.state === "merging" ? (
          <p className="text-body text-muted">The runner merges nothing until every {long} is ready. Then it merges them one after the other, in this order.</p>
        ) : (
          mixed && <NextSteps run={run} states={states} />
        )}
      </div>
      <ul className="divide-y divide-line border-y border-line" aria-label="Repos of this run">
        {states.map((state) => (
          <RepoRow key={state.repo} run={run} state={state} />
        ))}
      </ul>
    </section>
  );
}

function NextSteps({ run, states }: { run: Run; states: readonly RepoState[] }) {
  const { long } = changeRequestWords(run.forge);
  const unknown = states.some((s) => s.live === "unknown");
  const elsewhere = states.some((s) => s.into !== undefined);
  const open = states.some((s) => s.live !== "yes" && s.live !== "reverted" && s.into === undefined && (s.by === null || s.earlier === true));
  const revertable = states.some((s) => s.by === "brt" && (s.earlier === true ? s.merge.code === undefined && s.cr?.revert?.state !== "merged" : s.live === "yes"));
  return (
    <div className="text-body text-muted" data-testid="repo-next">
      <p>The repos can now be out of step. BRT sends no second merge for this run. What to do next:</p>
      <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-fg">
        {unknown && <li>Look on the forge at each {long} whose state is not known.</li>}
        {elsewhere && <li>Look on the forge at the branch that got a change instead of the base branch that the run started from.</li>}
        {!open && revertable && <li>Keep what is on the default branch, or take it back with Revert below.</li>}
        {open && <li>
          {revertable ? `Either merge the other ${long}s on the forge, or take back what is on the default branch with Revert below.` : `Decide on the forge what to do with each ${long} that is not merged.`}
        </li>}
        {run.state === "needs_attention" && <li>Then end the run with Approve. It merges nothing and pushes nothing.</li>}
      </ol>
    </div>
  );
}

function RepoRow({ run, state }: { run: Run; state: RepoState }) {
  const now = useNow(30_000);
  const url = webUrl(state.cr?.url);
  // Only the forge can say that a change is not there: a person can merge it at any time.
  const liveText = state.into !== undefined ? (
    <>Merged into <IsolatedText value={state.into} className="font-mono [overflow-wrap:anywhere]" />, not the base branch that the run started from</>
  ) : state.merge.state === "waiting" ? "Not merged at the last answer of the runner" : state.live === "no" && state.cr?.state === undefined && state.merge.change_request === undefined ? "Not merged by BRT. The forge is not read yet" : LIVE[state.live];
  const { long } = changeRequestWords(run.forge);
  // The server refuses to revert a merge that is not as expected.
  const revert = state.by === "brt" && (state.merge.code === undefined || state.cr?.revert !== undefined);
  const forge = state.cr?.state ?? (state.by === null || (state.earlier === true && state.cr?.url !== state.merge.pr_url) ? undefined : ("merged" as const));
  return (
    <li className="space-y-2 py-4" data-testid={`repo-state-${state.repo}`} data-live={state.live}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="min-w-0 font-mono text-body font-semibold text-fg [overflow-wrap:anywhere]">{state.repo}</h3>
        <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
        <span className="min-w-0 text-body text-fg">{liveText}</span>
      </div>
      {state.why !== null && <p className="text-body text-muted [overflow-wrap:anywhere]">{state.why}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body">
        {url === undefined ? (
          <span className="text-muted">The {long} link is not shown.</span>
        ) : (
          <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 link">
            {prTitle(url, run.forge)}
            <span className="sr-only"> of {state.repo}</span>
            <ArrowUpRightIcon size={11} className="shrink-0" aria-hidden="true" />
          </a>
        )}
        <ForgeStatus fields={{ ...state.cr, state: forge }} forge={run.forge} branch={run.branch} now={now} showChecked testId={`repo-forge-${state.repo}`} />
        {state.merge.commit !== undefined && (
          <span className="text-body text-muted">
            {state.earlier === true ? "earlier change merged as" : "merged as"} <span className="font-mono text-fg">{shortSha(state.merge.commit)}</span>
            {state.merge.at !== undefined && <>, {exactTime(state.merge.at)}</>}
          </span>
        )}
      </div>
      {state.next !== null && run.state !== "merging" && <p className="text-body text-fg">{state.next}</p>}
      {revert && <RevertSection run={run} repo={state.repo} />}
    </li>
  );
}
