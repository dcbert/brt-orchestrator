import { changeRequestWords, followUpRefusal, type Run } from "@brt/protocol";
import { runTitle } from "../../board/model.ts";
import { Button } from "../../components/ui/button.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { useFeed } from "../../feed/react.tsx";
import { followUpHref, runHref } from "../../route.ts";
import { StateBadge } from "../shared/state.tsx";

// What a follow-up run does with the branch of the delivered run, as far as the last read of the forge says.
export function followUpNext(delivered: Pick<Run, "forge" | "pr_state">): string {
  const { long } = changeRequestWords(delivered.forge);
  if (delivered.pr_state === "merged" || delivered.pr_state === "closed") {
    return `That ${long} is ${delivered.pr_state} already, so the delivery opens a new one. When its branch is still on the remote, the run stops and asks you whether to continue it. When the branch is gone, the run starts from the default branch.`;
  }
  return `When its branch is still on the remote, the run stops and asks you. “Continue from the remote branch” then updates the same ${long}, once you approve the change.`;
}

// After a merge commit, git counts the commits of the old branch as merged, so its change stays out. After a squash merge
// it does not, and the same change is new again.
export function followUpReverted(delivered: Pick<Run, "revert" | "merge" | "earlier_merge">): string | null {
  const { revert } = delivered;
  if (revert?.state !== "merged") return null;
  const method = [delivered.merge, delivered.earlier_merge].find((m) => m?.commit === revert.merge_commit)?.method;
  return method === "squash"
    ? "That delivery was reverted. It was merged as one commit (squash), so the reverted change comes back when you continue its old branch."
    : "That delivery was reverted, and the reverted change does not come back when you continue its old branch. To have it again, choose another branch name when the run asks, and ask for the change under Instructions.";
}

function RunLink({ run, id }: { run: Run | undefined; id: string }) {
  return (
    <a href={runHref(id)} className="min-w-0 link [overflow-wrap:anywhere]">
      {run === undefined ? <span className="font-mono">{id}</span> : <IsolatedText value={runTitle(run)} />}
    </a>
  );
}

// On a delivered ticket run on one repo. A person starts the run; the form is only opened here.
export function FollowUpAction({ run }: { run: Run }) {
  if (followUpRefusal(run) !== null) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <Button asChild variant="outline" size="sm">
        <a href={followUpHref(run, run.id)} data-testid="follow-up">
          Start a follow-up run
        </a>
      </Button>
      <span className="min-w-0 flex-1 basis-60 text-body text-muted">A new run on this ticket, with what you write. It can go on with the branch of this run.</span>
    </div>
  );
}

// The links between a delivered run and its follow-up runs, on both pages.
export function FollowUpLinks({ run }: { run: Run }) {
  const runs = useFeed((s) => s.runs);
  const later = Object.values(runs)
    .filter((r) => r.follow_up_of === run.id)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  if (run.follow_up_of === undefined && later.length === 0) return null;
  return (
    <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-body" data-testid="follow-up-links">
      {run.follow_up_of !== undefined && (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <dt className="text-muted">Follow-up of</dt>
          <dd className="min-w-0">
            <RunLink run={runs[run.follow_up_of]} id={run.follow_up_of} />
          </dd>
        </div>
      )}
      {later.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <dt className="text-muted">{later.length === 1 ? "Follow-up run" : "Follow-up runs"}</dt>
          {later.map((r) => (
            <dd key={r.id} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
              <RunLink run={r} id={r.id} />
              <StateBadge run={r} compact />
            </dd>
          ))}
        </div>
      )}
    </dl>
  );
}
