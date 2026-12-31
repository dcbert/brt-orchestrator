import { changeRequestWords, type Run } from "@brt/protocol";
import { ArrowUpRightIcon } from "lucide-react";
import { Mark } from "../../components/app/mark.tsx";
import { webUrl } from "../../format.ts";
import { ChangeRequestStatus, prLabel, PrStatus } from "./PrState.tsx";

// Each change request of a run with its link and its state on the forge.
export function ChangeRequests({ run, now, linkId }: { run: Run; now: number; linkId?: string }) {
  const words = changeRequestWords(run.forge);
  const prUrl = webUrl(run.pr_url);
  return (
    <dl className="relative grid min-w-0 basis-full grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-body text-fg max-md:grid-cols-1 max-md:gap-y-1">
      {prUrl && (
        <div className="contents">
          <dt className="text-muted max-md:sr-only">{words.title}</dt>
          <dd className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-0.5 [overflow-wrap:anywhere]">
            <ChangeLink url={prUrl} run={run} {...(linkId === undefined ? {} : { testId: linkId })} />
            <PrStatus run={run} now={now} />
          </dd>
        </div>
      )}
      {(run.change_requests ?? []).map((cr) => {
        const url = webUrl(cr.url);
        return (
          <div key={cr.repo} className="contents">
            <dt className="text-muted max-md:mt-1">
              <span className="max-md:sr-only">{words.title} of </span>
              {cr.repo}
            </dt>
            <dd className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-0.5 [overflow-wrap:anywhere]">
              {url ? <ChangeLink url={url} run={run} /> : <span className="text-muted">link not shown</span>}
              {(run.state === "delivered" || cr.merge !== undefined) && <ChangeRequestStatus run={run} cr={cr} now={now} />}
              {cr.no_longer_changed && (
                <span className="inline-flex items-center gap-1.5">
                  <Mark kind="need" />
                  not part of the change any more
                </span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function ChangeLink({ url, run, testId }: { url: string; run: Run; testId?: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 link" data-testid={testId}>
      {prLabel(url, run.forge)}
      <ArrowUpRightIcon size={12} aria-hidden="true" />
    </a>
  );
}
