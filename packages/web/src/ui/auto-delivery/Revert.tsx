import { MergeTurn } from "./MergeTurn.tsx";
import { AutoDeliveryPersonName, changeRequestWords, revertCanRepeat, revertText, revertsEarlier, type RevertPreview, type Run } from "@brt/protocol";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { fetchRevertPreview, requestRevert } from "../../api.ts";
import { revertMark, takeBackTitle, takesBackEarlier } from "../../auto-delivery/merge.ts";
import { NAME_HINT, userHint } from "../../auto-delivery/model.ts";
import { actorText, exactTime } from "../../auto-delivery/settings-model.ts";
import { FactList, type Fact } from "../../components/app/fact-list.tsx";
import type { MarkKind } from "../../components/app/mark.tsx";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { webUrl } from "../../format.ts";
import { shortSha } from "../../transcript/build.ts";
import { useReturnFocus } from "../shared/Dialog.tsx";
import { ApiErrorLine } from "../evaluate/shared.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { useAuth } from "../shared/useAuth.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint } from "../shared/Notice.tsx";
import { ForgeStatus, prTitle } from "../shared/PrState.tsx";

const mono = (text: string): ReactNode => <span className="font-mono [overflow-wrap:anywhere]">{text}</span>;

// The one action that takes an automatic delivery back, and what became of it. repo: that repo of a workspace run, which
// has a revert of its own.
export function RevertSection({ run, repo }: { run: Run; repo?: string }) {
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const [open, setOpen] = useState(false);
  const revert = repo === undefined ? run.revert : run.change_requests?.find((cr) => cr.repo === repo)?.revert;
  const Heading = repo === undefined ? "h2" : "h4";
  const can = revertCanRepeat(revert);
  const online = useFeed((s) => (run.machine_id === null ? false : s.machines[run.machine_id]?.online === true));
  const stopped = useFeed((s) => s.settings?.auto_delivery?.stopped?.at);
  const query = useQuery({ queryKey: ["revert", run.id, repo, run.state, revert?.attempt, revert?.state, online, stopped], queryFn: () => fetchRevertPreview(run.id, repo), enabled: can, staleTime: 0, retry: 1 });
  const preview = query.data;
  const words = changeRequestWords(run.forge);
  const mark = revert === undefined ? null : revertMark(revert, run.forge, revertsEarlier(run, repo));
  // The rows of several repos do not repeat what the dialog says.
  const quiet = repo !== undefined && preview?.allowed === true && query.error === null;
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3" data-testid={repo === undefined ? "revert" : `revert-${repo}`} data-state={revert?.state ?? "none"}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Heading ref={title} tabIndex={-1} id={`${id}-title`} className={`rounded-sm text-ink ${repo === undefined ? "text-title font-bold" : "text-body font-semibold"}`}>
          {repo === undefined ? takeBackTitle(run) : <>Take <span className="font-mono">{repo}</span> back</>}
        </Heading>
        {mark !== null && (
          <StatusBadge tone={mark.tone}>{mark.label}</StatusBadge>
        )}
        {can && preview?.allowed === true && (
          <Button
            variant="outline"
            size="sm"
            className="sm:ml-auto"
            onClick={() => {
              void query.refetch();
              setOpen(true);
            }}
            data-testid="revert-open"
          >
            {revert === undefined ? "Revert" : "Ask again"}
            {repo !== undefined && ` ${repo}`}…
          </Button>
        )}
      </div>
      {revert !== undefined && <RevertState run={run} revert={revert} earlier={revertsEarlier(run, repo)} />}
      {can && !quiet && (
        <div className="space-y-1 text-body text-muted">
          {preview !== undefined && !preview.allowed ? (
            <p data-testid="revert-off" className="[overflow-wrap:anywhere]">
              Not possible now: <IsolatedText value={preview.reason ?? "the server gave no reason"} />.
            </p>
          ) : query.error !== null ? (
            <div>
              <ApiErrorLine message={`Cannot read whether a revert is possible: ${query.error.message}`} />
              <Button variant="outline" size="sm" className="mt-2" onClick={() => void query.refetch()}>
                Try again
              </Button>
            </div>
          ) : preview === undefined ? (
            <p aria-busy="true">Reading whether a revert is possible…</p>
          ) : (
            revert === undefined && <p>The runner makes a new commit that undoes the merge, and opens a {words.long} for it. Nothing is rewritten or deleted.</p>
          )}
          {preview?.allowed === false && preview.merge_commit !== undefined && <p className="text-body">Merge commit to revert by hand: {mono(preview.merge_commit)}</p>}
        </div>
      )}
      {open && (
        <RevertDialog
          run={run}
          repo={repo}
          preview={preview}
          reading={query.isFetching}
          onClose={() => setOpen(false)}
          fallbackFocus={() => title.current}
        />
      )}
    </section>
  );
}

const STATE_MARK = { making: "works", waiting: "works", failed: "failed", open: "need", unknown: "need", merged: "approved" } as const satisfies Record<NonNullable<Run["revert"]>["state"], MarkKind>;

function RevertState({ run, revert, earlier }: { run: Run; earlier: boolean; revert: NonNullable<Run["revert"]> }) {
  const now = useNow(30_000);
  const mark = (revert.state === "waiting" && revert.pr_state === "closed") || (revert.state === "merged" && revert.code !== undefined) ? STATE_MARK.open : STATE_MARK[revert.state];
  const url = webUrl(revert.pr_url);
  const facts: Fact[] = [
    { label: "Asked for", value: <span className="[overflow-wrap:anywhere]">{`${exactTime(revert.requested_at)} by ${actorText(revert.requested_by)}`}</span> },
    { label: "Reverts", value: mono(shortSha(revert.merge_commit)) },
    { label: "Branch", value: mono(revert.branch) },
    ...(revert.merged_commit === undefined ? [] : [{ label: "Merged as", value: mono(shortSha(revert.merged_commit)) }]),
  ];
  return (
    <div className="space-y-3">
      <MarkedLine kind={mark} role="status" data-testid="revert-state">
        <IsolatedText value={revertText(revert, run.forge, earlier).text} />
      </MarkedLine>
      {revert.waits_for !== undefined && <MergeTurn behind={revert.waits_for} />}
      {url !== undefined && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body">
          <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 link" data-testid="revert-link">
            {prTitle(url, run.forge)}
            <ArrowUpRightIcon size={11} className="shrink-0" aria-hidden="true" />
          </a>
          <ForgeStatus fields={{ state: revert.pr_state ?? (revert.state === "merged" ? "merged" : undefined), checks: revert.pr_checks, checks_unknown: revert.pr_checks_unknown, checked_at: revert.pr_checked_at }} forge={run.forge} branch={revert.branch} now={now} showChecked testId="revert-pr-status" />
        </div>
      )}
      <FactList facts={facts} />
    </div>
  );
}

function RevertDialog({ run, repo, preview, reading, onClose, fallbackFocus }: { run: Run; repo: string | undefined; preview: RevertPreview | undefined; reading: boolean; onClose: () => void; fallbackFocus: () => HTMLElement | null }) {
  const store = useFeedStore();
  const id = useId();
  const [name, setName] = useState("");
  const { user } = useAuth();
  const returnFocus = useReturnFocus(fallbackFocus);
  const words = changeRequestWords(run.forge);
  const parsed = AutoDeliveryPersonName.safeParse(name);
  const problem = name.trim() === "" || parsed.success ? null : (parsed.error.issues[0]?.message ?? "the name is not valid");
  const ask = useMutation({
    mutationFn: () => requestRevert(run.id, { ...(parsed.success ? { name: parsed.data } : {}), ...(repo === undefined ? {} : { repo }) }),
    onSuccess: (next) => {
      done.current = true;
      store.upsertRun(next);
      onClose();
    },
  });
  // Two activations in one frame both see the button before it is off.
  const sent = useRef(false);
  // After a revert the button that opened the dialog goes away, sometimes only after it got the focus back.
  const done = useRef(false);
  const onCloseFocus = (event: Event) => {
    if (!done.current) return returnFocus(event);
    event.preventDefault();
    fallbackFocus()?.focus();
  };
  const ready = preview?.allowed === true && !reading && problem === null && !ask.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || sent.current) return;
    sent.current = true;
    ask.mutate(undefined, { onSettled: () => void (sent.current = false) });
  };
  return (
    <AlertDialog open onOpenChange={(next) => !next && !ask.isPending && onClose()}>
      <AlertDialogContent aria-modal="true" onCloseAutoFocus={onCloseFocus} className="gap-0 rounded-lg border-line-strong bg-pop p-0 shadow-pop sm:max-w-xl" data-testid="revert-dialog">
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-title leading-snug">{repo !== undefined ? `Revert the automatic merge of ${repo}?` : takesBackEarlier(run) ? "Revert the earlier change of this run?" : "Revert this automatic delivery?"}</AlertDialogTitle>
        </AlertDialogHeader>
        <form className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4" onSubmit={submit}>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-body text-muted">
              <p>
                The runner makes a new commit that undoes the merge, pushes it to a new branch and opens a {words.long}. No session takes part, and no approval is asked for.{repo !== undefined && " Only this repo is taken back: the other repos of the run stay as they are."}
              </p>
              {preview?.allowed === false ? (
                <MarkedLine kind="need" role="alert">
                  Not possible now: <IsolatedText value={preview.reason ?? "the server gave no reason"} />.
                </MarkedLine>
              ) : preview?.person_merges !== undefined ? (
                <MarkedLine kind="need" data-testid="revert-person-merges">
                  BRT will not merge it, because <IsolatedText value={preview.person_merges} />. You merge the {words.long} on the forge.
                </MarkedLine>
              ) : (
                <p data-testid="revert-brt-merges">BRT merges it when the checks of the forge pass. If they do not, or if you stop automatic delivery, you merge it on the forge.</p>
              )}
            </div>
          </AlertDialogDescription>
          {preview?.merge_commit !== undefined && (
            <FactList
              facts={[
                { label: "Reverts", value: mono(preview.merge_commit) },
                ...(preview.branch === undefined ? [] : [{ label: "New branch", value: mono(preview.branch) }]),
                ...(preview.title === undefined ? [] : [{ label: "Title", value: mono(preview.title) }]),
              ]}
            />
          )}
          {user === undefined ? (
            <div>
              <Label htmlFor={`${id}-name`} className="mb-1.5 text-body text-muted">
                Your name (optional)
              </Label>
              <Input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} autoComplete="name" maxLength={80} aria-invalid={problem !== null} aria-describedby={`${id}-hint`} />
              <FieldHint id={`${id}-hint`} error={problem !== null} className={problem === null ? "text-muted" : ""}>
                {problem ?? NAME_HINT}
              </FieldHint>
            </div>
          ) : (
            <p className="text-body text-muted [overflow-wrap:anywhere]">{userHint(user)}</p>
          )}
          {ask.error && <ApiErrorLine message={ask.error.message} />}
          <AlertDialogFooter className="sticky -bottom-4 -mx-5 -mb-4 border-t border-line bg-pop px-5 py-3">
            <AlertDialogCancel variant="ghost" type="button" disabled={ask.isPending}>
              Cancel
            </AlertDialogCancel>
            <Button type="submit" variant="destructive" disabled={!ready} data-testid="revert-confirm">
              {(ask.isPending || reading) && <SpinnerIcon size={14} />}
              {repo !== undefined ? `Revert ${repo}` : takesBackEarlier(run) ? "Revert the earlier change" : "Revert the delivery"}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
