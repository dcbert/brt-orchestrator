import { AUTO_DELIVERY_LIMITS, cleanMerge, followUpRefusal, hasAutomaticMerge, REDACTED, type EvidencePack, type Run } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { markLookedAt } from "../../api.ts";
import { decisionView, packFileName, type ReasonContext } from "../../auto-delivery/decision.ts";
import { checkValue, claimText, levelRows, mergeDelay, noteProblem, settingText, sizeRows, sizeText } from "../../auto-delivery/evidence.ts";
import { LOOK_APPROVES_NOTHING } from "../../auto-delivery/merge.ts";
import { userHint } from "../../auto-delivery/model.ts";
import { NO_INDEPENDENT_CHECK } from "../../auto-delivery/protection.ts";
import { isMixed, repoStates } from "../../auto-delivery/repos.ts";
import { actorText, exactTime } from "../../auto-delivery/settings-model.ts";
import { FactList, type Fact } from "../../components/app/fact-list.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { useFeedStore } from "../../feed/react.tsx";
import { followUpHref } from "../../route.ts";
import { ApiErrorLine } from "../evaluate/shared.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { useAuth } from "../shared/useAuth.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { LookMark } from "./Marks.tsx";
import { RepoStates } from "./RepoStates.tsx";
import { RevertSection } from "./Revert.tsx";
import { CheckRow } from "./WhyWaits.tsx";

// What an automatic merge left behind and what it was decided on. No person approved it, so there is no decision here.
export function AutomaticEvidence({ run, pack }: { run: Run; pack: EvidencePack }) {
  return (
    <div className="space-y-10" data-testid="automatic-evidence">
      {(run.state === "merging" || !isMixed(repoStates(run))) && <RepoStates run={run} />}
      {hasAutomaticMerge(run) && <LookedAt run={run} />}
      {run.workspace === undefined && (run.delivered_by === "auto" || cleanMerge(run) !== undefined) && <RevertSection run={run} />}
      <ServerDecision run={run} pack={pack} />
    </div>
  );
}

function LookedAt({ run }: { run: Run }) {
  const store = useFeedStore();
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const [note, setNote] = useState("");
  const [name, setName] = useState("");
  const { user } = useAuth();
  const problem = noteProblem(note);
  const mark = useMutation({
    mutationFn: () => markLookedAt(run.id, { ...(name.trim() === "" ? {} : { name: name.trim() }), ...(note.trim() === "" ? {} : { note: note.trim() }) }),
    onSuccess: (next) => {
      store.upsertRun(next);
      // The form goes away; the keyboard stays in this section.
      title.current?.focus();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (problem === null && !mark.isPending) mark.mutate();
  };
  const look = run.looked_at;
  const redacted = mark.data?.looked_at !== undefined && `${mark.data.looked_at.actor.name} ${mark.data.looked_at.note}`.includes(REDACTED) && !`${name} ${note}`.includes(REDACTED);
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3" data-testid="looked-at">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 ref={title} tabIndex={-1} id={`${id}-title`} className="rounded-sm text-title font-bold text-ink">
          Look at this delivery
        </h2>
        <LookMark run={run} />
        {followUpRefusal(run) !== null && (
          <Button asChild variant="outline" size="sm" className="sm:ml-auto">
            <a href={followUpHref(run)} data-testid="new-run-ticket">
              Start a new run on this ticket
            </a>
          </Button>
        )}
      </div>
      {look !== undefined ? (
        <div className="space-y-1 text-body text-fg" role="status" data-testid="looked-at-by">
          <p className="[overflow-wrap:anywhere]">
            Looked at {exactTime(look.at)} by {actorText(look.actor)}. This is not an approval.
          </p>
          {look.note !== undefined && (
            <p className="whitespace-pre-wrap text-muted">
              Note: <UntrustedText value={look.note} max={AUTO_DELIVERY_LIMITS.lookNote} />
            </p>
          )}
          {redacted && (
            <p className="text-body text-fg [overflow-wrap:anywhere]" data-testid="look-redacted">
              A part of what you wrote looked like a credential. It was replaced by {REDACTED} before the mark was stored.
            </p>
          )}
        </div>
      ) : (
        <form className="space-y-3" onSubmit={submit}>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
            <div className="space-y-1">
              <Label htmlFor={`${id}-note`} className="text-body text-muted">
                Note (optional)
              </Label>
              <Textarea
                id={`${id}-note`}
                rows={1}
                className="min-h-9 text-body"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                aria-invalid={problem !== null}
                aria-describedby={problem !== null ? `${id}-problem` : `${id}-help`}
              />
            </div>
            {user === undefined ? (
              <div className="space-y-1">
                <Label htmlFor={`${id}-name`} className="text-body text-muted">
                  Your name (optional)
                </Label>
                <Input id={`${id}-name`} className="text-body" value={name} maxLength={AUTO_DELIVERY_LIMITS.name} autoComplete="name" onChange={(e) => setName(e.target.value)} />
              </div>
            ) : (
              <p className="self-end text-body text-muted [overflow-wrap:anywhere]">{userHint(user)}</p>
            )}
          </div>
          {problem !== null && (
            <MarkedLine kind="failed" id={`${id}-problem`} role="alert">
              {problem}
            </MarkedLine>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button type="submit" size="sm" disabled={mark.isPending || problem !== null} data-testid="mark-looked-at">
              {mark.isPending && <SpinnerIcon size={14} />}
              Mark as looked at
            </Button>
            <p id={`${id}-help`} className="min-w-0 flex-1 basis-60 text-body text-muted">
              {LOOK_APPROVES_NOTHING}
            </p>
          </div>
          {mark.error && <ApiErrorLine message={mark.error.message} />}
        </form>
      )}
    </section>
  );
}

function ServerDecision({ run, pack }: { run: Run; pack: EvidencePack }) {
  const id = useId();
  const decision = pack.delivery_decision;
  const ctx = useMemo<ReasonContext>(() => ({ fileName: packFileName(pack) }), [pack]);
  const view = decision === undefined ? null : decisionView(decision);
  const repos = run.workspace === undefined ? [] : (decision?.policy?.limits ?? []).flatMap((l) => l.repo ?? []);
  const claims = decision === undefined ? [] : repos.length === 0 ? [{ repo: undefined, ...claimText(decision, pack.delivery_decided_at) }] : repos.map((repo) => ({ repo, ...claimText(decision, pack.delivery_decided_at, repo) }));
  const delay = mergeDelay(pack, run);
  const size = sizeText(decision);
  const mergedAt = run.merge?.at === undefined || run.merge.state === "partial" ? null : [exactTime(run.merge.at), ...(delay === null ? [] : [`${delay} after the decision`])].join(", ");
  const facts: Fact[] = [
    ...(run.workspace !== undefined ? levelRows(decision).map((l) => ({ label: `Setting of ${l.label}`, value: <span className="[overflow-wrap:anywhere]">{l.changed === "" ? "on" : l.changed}</span> })) : [{ label: "Setting", value: <span className="[overflow-wrap:anywhere]">{settingText(decision, run.repo).replace(/^under the setting of /, "")}</span> }]),
    ...(pack.delivery_decided_at === undefined ? [] : [{ label: "Decided", value: exactTime(pack.delivery_decided_at) }]),
    ...(mergedAt === null ? [] : [{ label: "Merged", value: mergedAt, testId: "merged-at" }]),
    ...(run.merge?.commit === undefined ? [] : [{ label: "Merge commit", value: <span className="font-mono break-all">{run.merge.commit}</span> }]),
    ...(run.merge === undefined || run.workspace !== undefined ? [] : [{ label: "Method", value: run.merge.method }]),
    ...sizeRows(run.workspace === undefined ? undefined : decision).map((r) => ({ label: `Size of ${r.repo}`, value: r.text })),
    ...(size === null || run.workspace !== undefined ? [] : [{ label: "Size", value: size }]),
  ];
  return (
    <section aria-labelledby={id} className="space-y-3" data-testid="server-decision">
      <h2 id={id} className="text-title font-bold text-ink">
        What the server decided on
      </h2>
      <FactList facts={facts} />
      {claims.map((claim) => (
        <div key={claim.repo ?? ""} data-testid="decision-protection" data-protected={claim.protected}>
          <ProtectionClaim protected={claim.protected}>
            {claim.repo !== undefined && <span className="font-mono">{claim.repo}: </span>}
            {claim.text}
            {!claim.protected && run.merge?.no_independent_check !== true && ` ${NO_INDEPENDENT_CHECK}`}
          </ProtectionClaim>
        </div>
      ))}
      {decision === undefined || view === null || view.kind === "error" ? (
        <p className="text-body text-fg [overflow-wrap:anywhere]" data-testid="no-decision">
          The recorded decision for this change is not in the evidence, so its checks cannot be shown.
        </p>
      ) : (
        <ul className="divide-y divide-line border-y border-line" aria-label="Checks of the delivery decision">
          {view.checks.map((check) => (
            <CheckRow key={check.id} check={check} ctx={ctx} value={checkValue(decision, check.id)} />
          ))}
        </ul>
      )}
      <p className="text-body text-muted">The server decided from stored facts; no model took part. Checks marked “the runner's report” rest on what the runner of the machine reported.</p>
    </section>
  );
}

function ProtectionClaim({ protected: ok, children }: { protected: boolean; children: ReactNode }) {
  return ok ? <p className="text-body text-muted [overflow-wrap:anywhere]">{children}</p> : <MarkedLine kind="need">{children}</MarkedLine>;
}
