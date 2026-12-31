import { adviceFor, FLEET_ADVICE, type Machine, type MachineToken, type Project } from "@brt/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchMachines } from "../../api.ts";
import { fleetFacts } from "../../advice/queue.ts";
import { useFetchFailures } from "../../advice/history.ts";
import { useAdvice } from "../../advice/use-advice.ts";
import { byQueueOrder, fleetSlots, machineNames, neverConnected, queuedOnlyFor, reposWithMemory, sortMachines } from "../../fleet/queue.ts";
import { projectsAtLimit, showsSlotsByProject, slotsByProject } from "../../fleet/projects.ts";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { FLEET_HREF, hashParam, replaceHash, useHash } from "../../route.ts";
import { EmptyState, ListSkeleton } from "../../components/app/empty-state.tsx";
import { Page } from "../../components/app/page.tsx";
import { Suggestion, type SuggestionProps } from "../../components/app/suggestion.tsx";
import { Button } from "../../components/ui/button.tsx";
import { machineHealth, type MachineHealth } from "../../fleet/health.ts";
import { cn } from "../../lib/utils.ts";
import { ADD_A_WORKER_DOC, EnrolDialog, TokenPanel, UPGRADE_DOC } from "./Enrol.tsx";
import { ProjectLines } from "./FleetProjects.tsx";
import { Waiting } from "./FleetQueue.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Hint } from "../shared/Hint.tsx";
import { plural, type Asked } from "./MachineParts.tsx";
import { MachineRow } from "./MachineRow.tsx";
import { Notice } from "../shared/Notice.tsx";

type Secret = { machine: Machine; token: string; isNew: boolean; workspaceRoot: string };

const NO_PROJECTS: readonly Project[] = [];

export function FleetPage() {
  const machinesById = useFeed((s) => s.machines);
  const runsById = useFeed((s) => s.runs);
  const known = useFeed((s) => s.knownRepos);
  const settings = useFeed((s) => s.settings);
  const projects = settings?.projects ?? NO_PROJECTS;
  const machines = useMemo(() => sortMachines(Object.values(machinesById)), [machinesById]);
  const runs = useMemo(() => Object.values(runsById), [runsById]);
  const reposOf = useMemo(() => reposWithMemory(known), [known]);
  const [enrolling, setEnrolling] = useState(false);
  // The only place a token lives in this page. Closing the panel drops it.
  const [secret, setSecret] = useState<Secret | null>(null);

  const showToken = (result: MachineToken, isNew: boolean, workspaceRoot = "") => setSecret({ machine: result.machine, token: result.token, isNew, workspaceRoot });
  const refresh = useRefresh();

  const online = machines.filter((m) => m.online).length;
  const { used, capacity } = fleetSlots(machines, runs);
  const queued = useMemo(() => runs.filter((r) => r.state === "queued").sort(byQueueOrder), [runs]);
  const healthOf = useMemo(() => {
    const map = new Map<string, MachineHealth>();
    for (const m of machines) map.set(m.id, machineHealth(m, reposOf(m), queuedOnlyFor(m, machines, runs, reposOf)));
    return map;
  }, [machines, runs, reposOf]);
  const look = machines.filter((m) => healthOf.get(m.id)?.needsLook);
  const offline = machines.filter((m) => m.enabled && !m.online && !neverConnected(m));
  const shares = useMemo(() => slotsByProject(machines, runs, projects), [machines, runs, projects]);
  const atLimit = useMemo(() => projectsAtLimit(runs, projects, machines), [runs, projects, machines]);

  // The machine and the control that a suggestion of this page asked to open, or a link to this page.
  const hash = useHash();
  const [suggested, setAsked] = useState<AskedMachine | null>(null);
  const linked = useMemo(() => askedIn(hash), [hash]);
  const asked = suggested ?? linked;
  const endAsked = () => {
    setAsked(null);
    if (askedIn(window.location.hash) !== null) replaceHash(FLEET_HREF);
  };

  const only = useMemo(() => onlyIn(hash), [hash]);
  const chosen = only === null ? machines : machines.filter((m) => (only.what === "repo" ? reposOf(m).includes(only.name) : m.workspace === only.name));
  const shown = chosen.length === 0 ? machines : machines.filter((m) => chosen.includes(m) || m.id === asked?.machine_id);
  const sectionRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const onlyRef = useRef<HTMLParagraphElement>(null);
  const wasOnly = useRef(false);
  useEffect(() => {
    if (only !== null) {
      onlyRef.current?.focus({ preventScroll: true });
      sectionRef.current?.scrollIntoView?.({ block: "nearest" });
      // The link that showed every machine is gone, and the focus with it.
    } else if (wasOnly.current && document.activeElement === document.body) listRef.current?.focus({ preventScroll: true });
    wasOnly.current = only !== null;
  }, [only]);
  const now = useNow(15_000);
  const fetchFailures = useFetchFailures(settings?.advice, settings !== undefined, runs, now);
  const list = useMemo(
    () => (settings ? adviceFor(FLEET_ADVICE, fleetFacts({ machines, runs, repos: reposOf, repoLimits: settings.repo_limits, projects: settings.projects, fetchFailures }, now), settings.advice) : []),
    [settings, machines, runs, reposOf, fetchFailures, now],
  );
  const { advice, accept, dismiss, dismissing, error: dismissError } = useAdvice(list);
  const action = advice?.action;
  const adviceMachine = action !== undefined && "machine_id" in action ? action.machine_id : null;
  const suggestion: SuggestionProps | null = advice
    ? {
        advice,
        dismissing,
        error: dismissError?.message,
        href: action?.kind === "open_upgrade_guide" ? UPGRADE_DOC : undefined,
        onUse: () => {
          accept(advice);
          if (action?.kind === "open_slot_limit") setAsked({ machine_id: action.machine_id, what: "slots" });
          else if (action?.kind === "open_preflight") setAsked({ machine_id: action.machine_id, what: "preflight" });
        },
        onDismiss: () =>
          dismiss(advice, () => {
            const panel = document.querySelector<HTMLElement>('[data-slot="detail-panel"]');
            (panel ?? document.getElementById("page"))?.focus();
          }),
      }
    : null;

  const names = machineNames(machines);
  const nameOf = (m: Machine) => names.get(m.id) ?? m.id;

  return (
    <Page>
      <div className={cn("grid min-h-full grow content-start", machines.length > 0 && "bg-floor lg:grid-cols-[19rem_minmax(0,1fr)] lg:grid-rows-[auto_1fr]")}>
        <header data-slot="page-header" className={cn("min-w-0 bg-canvas px-6 pt-6 pb-4 max-sm:px-4", machines.length > 0 ? "lg:col-start-2 lg:row-start-1 lg:rounded-tl-lg" : "mx-auto w-full max-w-6xl")}>
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="min-w-0">
              <h1 className="text-page font-extrabold">
                {machines.length > 0 && online === 0 ? (
                  "No machine is online"
                ) : machines.length === 0 ? (
                  "Fleet"
                ) : (
                  <>
                    <span className="sr-only">Fleet: </span>
                    {used > capacity ? `${plural(used, "run")} on ${plural(capacity, "slot")}, ${used - capacity} over the limit` : `${used} of ${capacity} slots in use`}
                  </>
                )}
              </h1>
              {machines.length > 0 && (
                <p className="mt-1 text-body text-fg" data-testid="fleet-summary">
                  {online} of {plural(machines.length, "machine")} online.{" "}
                  {look.length === 0 ? (online > 0 && "No online machine needs a look.") : `${namesOrCount(look.map(nameOf))} ${look.length === 1 ? "needs" : "need"} a look.`}
                  {online === 0
                    ? "Waiting runs start by themselves when the runner on a machine connects."
                    : offline.length > 0 && ` ${namesOrCount(offline.map(nameOf), "enabled ")} ${offline.length === 1 ? "is" : "are"} offline.`}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Hint text="Load the list of machines from the server again">
                <Button type="button" variant="ghost" onClick={refresh.run} disabled={refresh.pending}>
                  {refresh.pending && <SpinnerIcon size={14} />}
                  Refresh
                </Button>
              </Hint>
              <Button type="button" variant={machines.length === 0 ? "outline" : "default"} onClick={() => setEnrolling(true)}>
                Enrol a machine
              </Button>
            </div>
          </div>
          {(showsSlotsByProject(shares) || atLimit.length > 0) && (
            <div className="mt-2">
              <ProjectLines shares={shares} atLimit={atLimit} />
            </div>
          )}
        </header>

        {machines.length > 0 && <Waiting runs={queued} machines={machines} />}

        <div className={cn("min-w-0 space-y-4 bg-canvas px-6 pb-12 max-sm:px-4", machines.length > 0 ? "max-lg:pt-4 lg:col-start-2 lg:row-start-2" : "mx-auto w-full max-w-6xl")}>
          {refresh.error && <Notice>Could not load the machines: {refresh.error}</Notice>}
          {suggestion && <Suggestion key={`${suggestion.advice.rule} ${suggestion.advice.subject}`} line {...suggestion} />}

          {machines.length === 0 && refresh.pending ? (
            <ListSkeleton rows={3} label="Loading the machines" />
          ) : machines.length === 0 ? (
            <EmptyState
              title="Enrol your first worker machine"
              body="A machine runs the BRT runner. It takes runs for the repos it has checked out, up to its number of slots."
              action={
                <>
                  <Button type="button" onClick={() => setEnrolling(true)}>
                    Enrol the first machine
                  </Button>
                  <Button asChild variant="link" size="sm">
                    <a href={ADD_A_WORKER_DOC.replace(/#.*$/, "")} target="_blank" rel="noreferrer">
                      Read how to add a worker
                    </a>
                  </Button>
                </>
              }
            />
          ) : (
            <section ref={sectionRef} aria-labelledby="fleet-machines" className="@container scroll-mt-4">
              <h2 id="fleet-machines" className="sr-only">
                Machines
              </h2>
              {only !== null && (
                <p ref={onlyRef} tabIndex={-1} className="flex flex-wrap items-center gap-x-3 pb-3 text-body text-fg outline-none" data-testid="fleet-only">
                  {chosen.length === 0 ? (
                    `No machine has the ${only.what} ${only.name}.`
                  ) : (
                    <>
                      {chosen.length} of {plural(machines.length, "machine")} {chosen.length === 1 ? "has" : "have"} the {only.what} {only.name}.
                      <a href={FLEET_HREF} className="link">
                        Show every machine
                      </a>
                    </>
                  )}
                </p>
              )}
              <ul ref={listRef} tabIndex={-1} className="divide-y divide-line border-t border-line outline-none" aria-label="Machines">
                {shown.map((m) => (
                  <MachineRow
                    key={m.id}
                    machine={m}
                    machines={machines}
                    runs={runs}
                    runsById={runsById}
                    reposOf={reposOf}
                    projects={projects}
                    health={healthOf.get(m.id) ?? { live: false, markers: [], needsLook: false }}
                    onToken={(r) => showToken(r, false)}
                    suggestion={adviceMachine === m.id ? suggestion : null}
                    asked={asked?.machine_id === m.id ? asked : null}
                    onAskedEnd={endAsked}
                  />
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>

      {enrolling && (
        <EnrolDialog
          onClose={() => setEnrolling(false)}
          onEnrolled={(result, workspaceRoot) => {
            setEnrolling(false);
            showToken(result, true, workspaceRoot);
          }}
        />
      )}
      {secret && <TokenPanel machine={secret.machine} token={secret.token} isNew={secret.isNew} workspaceRoot={secret.workspaceRoot} onClose={() => setSecret(null)} />}
    </Page>
  );
}

const namesOrCount = (names: readonly string[], kind = "") =>
  names.length <= 2 ? names.join(" and ") : `${names.length} ${kind}machines`;

// A machine enrolled with the server CLI reaches no feed, so the page loads the list itself on open and on Refresh.
function useRefresh() {
  const store = useFeedStore();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    setPending(true);
    fetchMachines()
      .then((list) => {
        store.setMachines(list);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setPending(false));
  };
  const [initial] = useState(() => run);
  useEffect(initial, [initial]);
  return { run, pending, error };
}

type AskedMachine = Asked & { machine_id: string };

function askedIn(hash: string): AskedMachine | null {
  const slots = hashParam(hash, "slot_limit");
  if (slots !== null) return { machine_id: slots, what: "slots" };
  const resume = hashParam(hash, "resume");
  return resume === null ? null : { machine_id: resume, what: "resume" };
}

function onlyIn(hash: string): { what: "repo" | "workspace"; name: string } | null {
  const repo = hashParam(hash, "with_repo");
  if (repo !== null) return { what: "repo", name: repo };
  const workspace = hashParam(hash, "with_workspace");
  return workspace === null ? null : { what: "workspace", name: workspace };
}
