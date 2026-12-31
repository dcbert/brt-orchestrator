import { CUT_MARK, HIDDEN_VALUE, PUSH_BRANCH, REDACTED, mayBeOnRemote, isVerifyOnly, changeRequestWords, isFinalRunState, redactTokens, runBranchProblem, type BranchPush, type EvidencePack, type Run } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { pushBranch } from "../../api.ts";
import { Section } from "../../components/app/section.tsx";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { useFeed } from "../../feed/react.tsx";
import { isWorkspacePack } from "../../pipeline/evidence.ts";
import { matchPatch, splitPatch } from "../../pipeline/patch.ts";
import { shortSha } from "../../transcript/build.ts";
import { CopyLine } from "../fleet/Enrol.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { unreadableText } from "./change.tsx";
import { ApiErrorLine } from "./shared.tsx";
import { AsWritten, MarkdownLine } from "../shared/Markdown.tsx";
import { Shown, visible } from "./shown.tsx";

const EFFECTS = [
  "Everybody with access to the repo can see code that no person has approved. A secret in it would be on the remote.",
  "A push of a branch can start CI or a deployment in a repo that is set up that way.",
  "No change request is opened. If you discard the run, the branch stays on the remote.",
  "After this, a person approves the delivery of this run: it is never delivered automatically.",
];

export const hasTryIt = (run: Run, pack: EvidencePack): boolean =>
  run.kind === "ticket" && !isVerifyOnly(run) && (run.state === "to_evaluate" || pack.branch_push !== undefined || pack.try_commands?.some((entry) => entry.start !== undefined) === true || pack.report?.how_to_try !== undefined);

const names = (repos: readonly (string | undefined)[]): string => visible(repos.filter((repo) => repo !== undefined).join(", "));

// What a push left on the remote, said where the person ends the run.
export function leftOnRemote(run: Run, pack: EvidencePack | null | undefined): string | undefined {
  const push = pack?.branch_push;
  const branch = visible(run.branch ?? "");
  if (push === undefined) return undefined;
  if (push.pushed.length > 0) {
    const where = names(push.pushed.map((entry) => entry.repo)) || visible(run.repo);
    return `The branch ${branch} stays on the remote of ${where}; BRT deletes nothing.`;
  }
  return push.pushing === true || push.unknown === true || (push.error !== undefined && mayBeOnRemote(push.error)) ? `The push may have put the branch ${branch} on the remote; BRT deletes nothing.` : undefined;
}

// Before the run ends its delivery pushes this branch, and never by force. After that, where a commit of a person goes
// depends on the pull requests of the run: a discarded run can leave one open.
function branchAdvice(run: Run, pack: EvidencePack): string {
  if (!isFinalRunState(run.state)) return "Do not commit on this branch: the delivery never forces a push, so it would fail.";
  const words = changeRequestWords(run.forge);
  const workspace = isWorkspacePack(pack);
  const states = workspace ? (run.change_requests ?? []).map((cr) => cr.state) : run.pr_url === undefined && run.pr_state === undefined ? [] : [run.pr_state];
  if (states.length > 0 && states.every((state) => state === "merged" || state === "closed")) return `This run has ended and its ${words.long} is ${states.every((state) => state === "merged") ? "merged" : "closed"}. For more work, start from the default branch.`;
  const goes = states.length === 0 ? "the branch only" : workspace ? `the ${words.long} of its repo where that one is open, else into the branch only` : `the ${words.long}`;
  return `This run has ended and pushes nothing more. A commit of yours on this branch goes into ${goes}; no gate and no review of this run sees it.`;
}

// How a person tries the change before the approval.
export function TryIt({ run, pack, refreshing }: { run: Run; pack: EvidencePack; refreshing: boolean }) {
  const steps = pack.report?.how_to_try ?? [];
  // Without a start command the setup only prepares the worker: on another computer it helps nobody.
  const commands = (pack.try_commands ?? []).filter((entry) => entry.start !== undefined);
  const hidden = [HIDDEN_VALUE, REDACTED].filter((sign) => commands.some((entry) => [...entry.setup, entry.start ?? ""].some((cmd) => cmd.includes(sign))));
  return (
    <Section title="Try it on your machine" description="Optional. You can approve without it.">
      <div className="space-y-4" data-testid="try-it">
        {steps.length > 0 ? (
          <AsWritten lines={steps.map((s) => s.replaceAll("\n", " "))}>
            <p className="text-body text-muted">How to try it, written by the agent. It is only text: it decides nothing.</p>
            <ol className="list-decimal space-y-3 pt-1 pl-6 text-body text-fg [overflow-wrap:anywhere]" data-testid="how-to-try">
              {steps.map((step, i) => (
                <li key={i} className="max-w-prose pl-1 whitespace-pre-wrap marker:text-muted">
                  <MarkdownLine text={step} />
                </li>
              ))}
            </ol>
          </AsWritten>
        ) : (
          <p className="text-body text-muted" data-testid="how-to-try-none">
            The agent listed no steps to try by hand.
          </p>
        )}
        <Push run={run} pack={pack} refreshing={refreshing} />
        {commands.length > 0 && (
          <div className="space-y-2" data-testid="try-commands">
            <p className="text-body text-muted">
              Commands of gates.json, written by the operator: first how the worker prepares the repo, then the start command, which BRT never runs. A path in them can be one of the worker.
              {hidden.length > 0 && ` A secret value shows as ${hidden.join(" or ")}: put yours there.`}
            </p>
            {commands.map((entry) => (
              <div key={entry.repo ?? ""} className="space-y-1.5">
                {entry.repo !== undefined && <p className="text-body font-semibold text-ink">{entry.repo}</p>}
                {entry.setup.map((cmd, i) => (
                  <CommandLine key={i} command={cmd} label={`Copy setup command ${i + 1}${entry.repo === undefined ? "" : ` of ${entry.repo}`}`} />
                ))}
                {entry.start !== undefined && <CommandLine command={entry.start} label={`Copy the start command${entry.repo === undefined ? "" : ` of ${entry.repo}`}`} />}
              </div>
            ))}
          </div>
        )}
      </div>
    </Section>
  );
}

function CommandLine({ command, label }: { command: string; label: string }) {
  if (!command.endsWith(CUT_MARK)) return <CopyLine text={visible(command)} label={label} />;
  return (
    <div className="space-y-1" data-testid="command-cut">
      <code className="block rounded-lg border border-line bg-canvas px-3 py-2 font-mono text-body leading-relaxed break-all whitespace-pre-wrap text-fg">{visible(command)}</code>
      <p className="text-body text-muted">This command is cut here, so it cannot be copied. Read it whole in gates.json.</p>
    </div>
  );
}

// The push sends the whole change, also what the page could not show.
function notShown(pack: EvidencePack): string[] {
  const of = (diff: EvidencePack["diff"], prefix: string): string[] => {
    const text = diff ? unreadableText(diff, matchPatch(diff.files, splitPatch(diff.patch))) : null;
    return text === null ? [] : [`${prefix}${text} The push sends all of it.`];
  };
  return isWorkspacePack(pack) ? (pack.repos ?? []).flatMap((repo) => of(repo.diff, `Repo ${repo.repo}: `)) : of(pack.diff, "");
}

// A push publishes a credential: who reads the repo can then read it.
function published(pack: EvidencePack): string[] {
  const found = (pack.credentials?.found ?? []).filter((hit) => hit.earlier_round === undefined);
  if (found.length === 0) return [];
  const places = found.slice(0, 3).map((hit) => `${hit.repo === undefined ? "" : `${hit.repo}: `}${visible(redactTokens(hit.path))}, line ${hit.line} (${hit.kind})`);
  const more = found.length - places.length + (pack.credentials?.left_out ?? 0);
  return [`A changed line holds what looks like a credential: ${places.join("; ")}${more > 0 ? `; and ${more} more` : ""}. The push publishes it. Change it where it was made before you push.`];
}

function Push({ run, pack, refreshing }: { run: Run; pack: EvidencePack; refreshing: boolean }) {
  const machine = useFeed((s) => (run.machine_id ? s.machines[run.machine_id] : undefined));
  const push: BranchPush | undefined = pack.branch_push;
  const [asked, setAsked] = useState(false);
  const request = useMutation({
    mutationFn: () => pushBranch(run.id, { round: pack.latest?.round ?? 0, ...(isWorkspacePack(pack) ? { trees: pack.trees ?? [] } : { tree: pack.tree ?? "" }) }),
    onSettled: () => setAsked(false),
  });
  const branch = run.branch;
  if (run.task !== undefined) {
    return pack.branch_push_refusal === undefined ? null : (
      <p className="text-body text-muted" data-testid="push-why-not">
        <Shown value={pack.branch_push_refusal} />
      </p>
    );
  }
  const pushed = push?.pushed ?? [];
  const canPush = run.state === "to_evaluate";
  const captured = isWorkspacePack(pack) ? (pack.trees?.length ?? 0) > 0 : pack.tree !== undefined;
  const why = !canPush
    ? undefined
    : (pack.branch_push_refusal ??
      (!captured
        ? "There is no captured change to push."
        : machine?.online !== true
          ? `The machine ${machine?.hostname || run.machine_id} is offline.`
          : !machine.capabilities.includes(PUSH_BRANCH)
            ? `The runner of machine ${machine.hostname || run.machine_id} cannot push a branch before the approval. Update the runner.`
            : undefined));
  const current = pushed.length > 0 && push?.old !== true && push?.error === undefined && push?.unknown !== true && push?.missing === undefined;
  const offered = canPush && why === undefined && push?.pushing !== true && !current;
  const label = push?.error !== undefined || push?.unknown === true ? "Try the push again" : pushed.length > 0 ? "Push the new version" : "Push the branch to test it";

  return (
    <div className="space-y-3" data-testid="branch-push">
      {push?.pushing === true && (
        <p className="flex items-center gap-2 text-body text-fg" role="status">
          <SpinnerIcon />
          {machine?.online === true ? "Pushing the branch…" : "The machine is offline. The push goes on when it connects again."}
        </p>
      )}
      {push?.error !== undefined && (
        <MarkedLine kind="failed" role="alert" data-testid="push-error">
          The push did not work: <Shown value={push.error} />
        </MarkedLine>
      )}
      {push?.unknown === true && (
        <MarkedLine kind="need" data-testid="push-unknown">
          The result of the last push is not known. Look at the branch on the forge.
        </MarkedLine>
      )}
      {pushed.length > 0 && (
        <div className="space-y-2" data-testid="pushed">
          {push?.old === true && (
            <MarkedLine kind="need" data-testid="push-old">
              The pushed version is old: the run has a newer change than the branch on the remote.
            </MarkedLine>
          )}
          {push?.missing !== undefined && (
            <MarkedLine kind="need" data-testid="push-missing">
              Not pushed: {names(push.missing)}.
            </MarkedLine>
          )}
          {push?.dropped !== undefined && (
            <MarkedLine kind="need" data-testid="push-dropped">
              No longer part of the change: {names(push.dropped)}. The pushed branch stays on the remote there.
            </MarkedLine>
          )}
          <p className="text-body text-fg [overflow-wrap:anywhere]">
            On the remote: branch <code className="font-mono">{visible(branch ?? "")}</code>
            {pushed.map((entry) => (
              <span key={entry.repo ?? ""}>
                , {entry.repo === undefined ? "" : `${entry.repo} `}at commit <code className="font-mono">{shortSha(entry.commit_sha)}</code>
              </span>
            ))}
            .
          </p>
          {branch !== undefined && runBranchProblem(branch) === null && (
            <div className="space-y-1.5">
              <p className="text-body text-muted">
                Run {isWorkspacePack(pack) ? "these in the checkout of each of these repos" : "these in your checkout of the repo"}. The last one gets a later push.
              </p>
              <CopyLine text={`git fetch origin ${branch}`} label="Copy the fetch command" />
              <CopyLine text={`git switch ${branch}`} label="Copy the switch command" />
              <CopyLine text="git pull --ff-only" label="Copy the pull command" />
              <p className="text-body text-muted" data-testid="branch-advice">{branchAdvice(run, pack)}</p>
            </div>
          )}
        </div>
      )}
      {why !== undefined && (
        <p className="text-body text-muted" data-testid="push-why-not">
          The branch cannot be pushed now. <Shown value={why} />
        </p>
      )}
      {request.error && <ApiErrorLine message={request.error.message} />}
      {offered && (
        <AlertDialog open={asked} onOpenChange={(open) => !request.isPending && setAsked(open)}>
          <AlertDialogTrigger asChild>
            <Button type="button" variant="outline" disabled={refreshing || request.isPending}>
              {request.isPending && <SpinnerIcon />}
              {label}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent data-testid="push-dialog">
            <AlertDialogHeader>
              <AlertDialogTitle className="[overflow-wrap:anywhere]">Push {visible(branch ?? "the run branch")} before you approve?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <ul className="list-disc space-y-1.5 pl-5 text-left text-body text-muted [overflow-wrap:anywhere]">
                  {published(pack).map((warning) => (
                    <li key={warning} className="font-semibold text-fg">{warning}</li>
                  ))}
                  {[...notShown(pack), ...EFFECTS].map((effect) => (
                    <li key={effect}>{effect}</li>
                  ))}
                </ul>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={request.isPending || refreshing}
                onClick={(e) => {
                  e.preventDefault();
                  request.mutate();
                }}
              >
                Push the branch
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
