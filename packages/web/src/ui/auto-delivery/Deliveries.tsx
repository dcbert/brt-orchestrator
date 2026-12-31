import { AUTO_DELIVERY_LIMITS, changeRequestWords, inDeliveriesOf, ticketLabel, type AutomaticDelivery } from "@brt/protocol";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";
import { fetchAutomaticDeliveries } from "../../api.ts";
import { names } from "../../auto-delivery/model.ts";
import { branchName } from "../../auto-delivery/repos.ts";
import { actorText, exactTime } from "../../auto-delivery/settings-model.ts";
import { Mark } from "../../components/app/mark.tsx";
import { IsolatedText, UntrustedText } from "../../components/app/untrusted.tsx";
import { useFeed } from "../../feed/react.tsx";
import { webUrl } from "../../format.ts";
import { runTabHref } from "../../route.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { Notice } from "../shared/Notice.tsx";
import { prLabel } from "../shared/PrState.tsx";
import { isFinal, STATE_META } from "../shared/state.tsx";
import { Block } from "./Conditions.tsx";

// The last automatic deliveries of one repo, newest merge first. Loaded only while its part is open.
export function LastDeliveries({ repo, open }: { repo: string; open: boolean }) {
  // Changes with each new delivery and each new mark of the repo.
  const version = useFeed((s) => {
    let all = 0;
    let looked = 0;
    for (const run of Object.values(s.runs)) {
      if (!inDeliveriesOf(run, repo)) continue;
      all += 1;
      if (run.looked_at !== undefined) looked += 1;
    }
    return `${all}/${looked}`;
  });
  const query = useQuery({ queryKey: ["auto-delivery", "deliveries", repo, version], queryFn: () => fetchAutomaticDeliveries(repo), enabled: open, staleTime: 0 });
  const list = query.data?.deliveries ?? [];
  return (
    <Block title={`Last ${AUTO_DELIVERY_LIMITS.deliveries} automatic deliveries`}>
      {query.error && <Notice>Could not load the deliveries: {query.error.message}</Notice>}
      {query.isPending && open ? (
        <p className="flex items-center gap-2 text-body text-muted">
          <SpinnerIcon size={13} /> Loading the deliveries…
        </p>
      ) : list.length === 0 && !query.error ? (
        <p className="text-body text-muted">None yet.</p>
      ) : list.length > 0 ? (
        <>
          <p className="text-body text-muted" data-testid="deliveries-open">
            {query.data?.not_looked_at === 0 ? "A person looked at every one of this repo." : `${query.data?.not_looked_at} of this repo not looked at yet.`}
          </p>
          <ul className="divide-y divide-line border-y border-line" aria-label={`Last automatic deliveries of ${repo}`} data-testid="auto-deliveries">
            {list.map((d) => (
              <Delivery key={d.run_id} delivery={d} />
            ))}
          </ul>
        </>
      ) : null}
    </Block>
  );
}

// Every repo of the delivery once. The branch name is text of the forge.
function reposText(repos: NonNullable<AutomaticDelivery["repos"]>): string {
  const elsewhere = repos.filter((r) => r.other_base !== undefined);
  const parts: [string, string][] = [
    ["Merged:", names(repos.filter((r) => r.on_default === "yes").map((r) => r.repo))],
    ["Merged into another branch, not the base branch that the run started from:", names(elsewhere.map((r) => `${r.repo} (into ${branchName(r.other_base ?? "")})`))],
    ["Not merged:", names(repos.filter((r) => r.on_default === "no" && r.other_base === undefined).map((r) => r.repo))],
    ["Not known whether on the default branch:", names(repos.filter((r) => r.on_default === "unknown" && r.other_base === undefined).map((r) => r.repo))],
  ];
  return parts.flatMap(([words, list]) => (list === "" ? [] : [`${words} ${list}.`])).join(" ");
}

// What is not usual about a run that is not delivered_by "auto". The branch name is text of the forge.
function runText(d: AutomaticDelivery): string {
  const parts = [
    d.state === undefined ? "" : d.state === "discarded" ? "The run was stopped." : `State of the run: ${STATE_META[d.state].label}.`,
    d.earlier === true ? "BRT merged an earlier change of the run." : "",
    d.other_base !== undefined ? `Merged into another branch, not the base branch that the run started from: ${branchName(d.other_base)}.` : d.on_default === "unknown" ? "Not merged as expected: it is not known whether it is on the default branch." : "",
  ];
  return parts.filter((part) => part !== "").join(" ");
}

const asksForAPerson = (d: AutomaticDelivery): boolean => (d.state !== undefined && !isFinal(d.state)) || d.other_base !== undefined || d.on_default === "unknown";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function Delivery({ delivery: d }: { delivery: AutomaticDelivery }) {
  const url = webUrl(d.pr_url);
  const size = [d.changed_lines === undefined ? null : plural(d.changed_lines, "changed line"), d.files === undefined ? null : plural(d.files, "file")].filter((t) => t !== null).join(", ");
  return (
    <li className="grid gap-x-4 py-2 text-body sm:grid-cols-[10rem_minmax(0,1fr)]" data-testid={`auto-delivery-${d.run_id}`}>
      <span className="text-count text-muted tabular-nums sm:pt-px">{d.merged_at === undefined ? "Time not known" : exactTime(d.merged_at)}</span>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <a href={runTabHref(d.run_id, "evaluate")} className="link">
          {d.ticket !== undefined && <span className="font-mono">{ticketLabel(d.ticket)}</span>} <IsolatedText value={d.ticket_title ?? "Open the run"} />
        </a>
        <p className="flex flex-wrap items-center gap-x-3 text-body text-muted">
          {size !== "" && <span>{size}</span>}
          {url ? (
            <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 link">
              {prLabel(url, d.forge)}
              <ArrowUpRightIcon className="size-3" aria-hidden="true" />
            </a>
          ) : (
            <span>{changeRequestWords(d.forge).short} link not shown</span>
          )}
        </p>
        {runText(d) !== "" &&
          (asksForAPerson(d) ? (
            <MarkedLine data-testid={`delivery-run-${d.run_id}`}>{runText(d)}</MarkedLine>
          ) : (
            <p className="text-body text-fg" data-testid={`delivery-run-${d.run_id}`}>
              {runText(d)}
            </p>
          ))}
        {d.workspace !== undefined && d.repos !== undefined && (
          <p className="text-body text-muted" data-testid={`delivery-repos-${d.run_id}`}>
            Run of the workspace <IsolatedText value={d.workspace} />.{" "}
            {d.repos.every((r) => r.on_default === "yes") ? (
              `All ${d.repos.length} repos are merged.`
            ) : (
              <span className="text-fg">
                <Mark kind="need" className="mr-1.5 align-[-2px]" />
                {reposText(d.repos)}
              </span>
            )}
          </p>
        )}
        {d.looked_at === undefined ? (
          <MarkedLine className="font-semibold">Not looked at yet</MarkedLine>
        ) : (
          <p className="text-body text-muted">
            Looked at {exactTime(d.looked_at.at)} by {actorText(d.looked_at.actor)}
            {d.looked_at.note !== undefined && (
              <>
                : <UntrustedText value={d.looked_at.note} max={120} />
              </>
            )}
          </p>
        )}
      </div>
    </li>
  );
}
