import { DEFAULT_AGENT, ticketLabel, type Machine, type MachineAgent, type MachineTraffic, type Project, type Run } from "@brt/protocol";
import { Fragment, useEffect, useRef, useState } from "react";
import { TerminalIcon } from "lucide-react";
import { agentTitle, otherAgent } from "../../agents/title.ts";
import { DetailPanel } from "../../components/app/detail-panel.tsx";
import { FactList, type Fact } from "../../components/app/fact-list.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Section } from "../../components/app/section.tsx";
import { Suggestion, type SuggestionProps } from "../../components/app/suggestion.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import type { HealthMarker, MachineHealth } from "../../fleet/health.ts";
import { NO_GATES, gatesInitCommand, isCompose, gatesNameProblem, repoGates } from "../../fleet/preflight.ts";
import { machineProjects } from "../../fleet/projects.ts";
import { doesTicketRuns, effectiveSlots, neverConnected, queuedOnlyFor, type ReposOf } from "../../fleet/queue.ts";
import { NOT_CONFINED, confines, sandboxItems } from "../../fleet/sandbox.ts";
import { agoLong, firstLine } from "../../format.ts";
import { runHref } from "../../route.ts";
import { ADD_A_WORKER_DOC, HOW_TO_ADD_REPOS } from "./Enrol.tsx";
import { CutList, Share } from "./FleetProjects.tsx";
import { DoctorFacts } from "./GatesDoctor.tsx";
import { useGatesSetup } from "./GatesSetup.tsx";
import { Hint } from "../shared/Hint.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MachineBadges, Marker, plural, SlotMeter, type Asked, type MachineActions } from "./MachineParts.tsx";
import { PreflightFacts } from "./MachinePreflight.tsx";
import { Notice } from "../shared/Notice.tsx";
import { StateBadge, isFinal } from "../shared/state.tsx";

const REMOVE_RULE = "A machine can be removed when it is offline and has no run that is not final.";

function ResumeButton({ asked, busy, disabled, onPress }: { asked: boolean; busy: boolean; disabled: boolean; onPress: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asked) button.current?.focus();
  }, [asked]);
  return (
    // The key that followed the link can still be down when the focus arrives here.
    <Button ref={button} type="button" variant="outline" size="sm" onClick={onPress} onKeyDown={(e) => e.repeat && e.preventDefault()} disabled={disabled}>
      {busy && <SpinnerIcon size={13} />}
      Resume
    </Button>
  );
}

export function MachineDetails({
  open,
  onOpenChange,
  returnFocus,
  machine: m,
  name,
  now,
  runs,
  runsById,
  holding,
  reposOf,
  projects,
  machines,
  health,
  actions,
  error,
  suggestion,
  preflightAsked,
  resumeAsked,
  slots,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus: () => HTMLElement | null;
  machine: Machine;
  name: string;
  now: number;
  runs: readonly Run[];
  runsById: Readonly<Record<string, Run>>;
  holding: readonly string[];
  reposOf: ReposOf;
  projects: readonly Project[];
  machines: readonly Machine[];
  health: MachineHealth;
  actions: MachineActions;
  error: string | null;
  suggestion: SuggestionProps | null;
  preflightAsked: Asked | null;
  resumeAsked: boolean;
  slots: { editing: boolean; setEditing: (on: boolean) => void; save: (limit: number | null) => void };
}) {
  const [showAllRepos, setShowAllRepos] = useState(false);
  const fresh = neverConnected(m);
  const repos = reposOf(m);
  const onlyHere = queuedOnlyFor(m, machines, runs, reposOf);
  const terminals = runs.filter((r) => r.machine_id === m.id && !isFinal(r.state) && r.kind === "terminal");
  const shownRepos = showAllRepos || repos.length <= 4 ? repos : repos.slice(0, 3);
  const off = actions.busy !== null;
  const has = (id: HealthMarker["id"]) => health.markers.some((marker) => marker.id === id);
  const working = machineProjects(m, runs, projects);

  const reposFact: Fact = {
    label: "Repos",
    value: (
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {repos.length === 0 ? (
          m.online ? (
            <span className="text-body text-fg" data-testid="no-repos">
              <Mark kind="need" className="mr-1.5 align-[-2px]" />
              none: this machine takes no run.{" "}
              <Hint text={HOW_TO_ADD_REPOS}>
                <a href={ADD_A_WORKER_DOC} target="_blank" rel="noreferrer" className="link">
                  How to add repos
                </a>
              </Hint>
            </span>
          ) : (
            <span className="text-body text-muted">{fresh ? "known when the runner connects" : "not known while offline"}</span>
          )
        ) : (
          <>
            {shownRepos.map((r) => (
              <RepoName key={r} machine={m} repo={r} />
            ))}
            {repos.length > 4 && (
              <Button type="button" variant="link" className="h-auto px-1 py-0 text-body" onClick={() => setShowAllRepos((v) => !v)} aria-expanded={showAllRepos}>
                {showAllRepos ? "show less" : `+${repos.length - 3} more`}
              </Button>
            )}
          </>
        )}
        <NoGatesNote machine={m} repos={repos} />
      </span>
    ),
  };
  const sandboxFact: Fact = { label: "Sandbox", value: <SandboxFacts machine={m} fresh={fresh} />, testId: "machine-sandbox" };
  const preflightFact: Fact = { label: "Preflight", value: <PreflightFacts machine={m} fresh={fresh} now={now} asked={preflightAsked} />, testId: "machine-preflight" };
  const doctorFact: Fact = {
    label: "Gates check",
    testId: "machine-doctor",
    value: fresh ? <span className="text-body text-muted">reported by the runner when it connects</span> : <DoctorFacts machine={m} repos={repos} now={now} />,
  };
  const runsFact: Fact = {
    label: "Runs",
    testId: "machine-runs",
    value: fresh ? (
      <span className="text-body text-muted">known when the runner connects</span>
    ) : doesTicketRuns(m) ? (
      <span>
        <span>ticket runs</span>, <span>prompt runs</span>
      </span>
    ) : (
      <span className="text-body text-muted">prompt runs only</span>
    ),
  };
  // Only when there is more to say than the version of Claude Code.
  const agents = m.agents?.some((one) => one.name !== DEFAULT_AGENT || !one.ready) ? m.agents : [];
  const agentsFact: Fact[] = agents.length === 0 ? [] : [{ label: "Agents", testId: "machine-agents", value: <AgentList agents={agents} /> }];
  const labelsFact: Fact = {
    label: "Labels",
    value: <span className="flex flex-wrap gap-x-3 gap-y-1">{m.labels.length === 0 ? <span className="text-muted">none</span> : m.labels.map((l) => <span key={l} className="font-mono [overflow-wrap:anywhere]">{l}</span>)}</span>,
  };
  const versionsFact: Fact = {
    label: "Versions",
    value: fresh ? (
      <span className="text-body text-muted">known when the runner connects</span>
    ) : (
      <span className="text-body text-muted">
        runner <span className="font-mono text-fg">{m.runner_version || "?"}</span>
        {agents.length === 0 && (
          <>
            <span className="text-muted"> · </span>
            Claude Code <span className="font-mono text-fg">{m.claude_code_version ?? "unknown"}</span>
          </>
        )}
      </span>
    ),
  };
  const sandboxProblem = has("not_confined") || has("sandbox_not_reported");
  const preflightProblem = has("preflight_failed") || has("preflight_warn") || preflightAsked !== null;
  const trafficFact: Fact[] = m.traffic === undefined ? [] : [{ label: "Events", testId: "machine-traffic", value: <TrafficNote traffic={m.traffic} now={now} /> }];
  const setup = [...(has("traffic") ? trafficFact : []), reposFact, doctorFact, runsFact, ...agentsFact, labelsFact, ...(sandboxProblem ? [sandboxFact] : []), ...(preflightProblem ? [preflightFact] : [])];
  const more = [...(sandboxProblem ? [] : [sandboxFact]), ...(preflightProblem ? [] : [preflightFact]), ...(has("traffic") ? [] : trafficFact), versionsFact];

  return (
    <DetailPanel
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      title={name}
      header={
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
          <MachineBadges machine={m} now={now} />
          {m.id !== name && <span className="font-mono text-body text-muted">{m.id}</span>}
        </div>
      }
      footer={
        <>
          {m.draining ? (
            <ResumeButton asked={resumeAsked} busy={actions.busy === "resume"} disabled={off} onPress={actions.resume} />
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={() => actions.ask("drain")} disabled={off || !m.enabled}>
              Drain
            </Button>
          )}
          {m.enabled ? (
            <Button type="button" variant="outline" size="sm" onClick={() => actions.ask("disable")} disabled={off}>
              Disable
            </Button>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={actions.enable} disabled={off}>
              {actions.busy === "enable" && <SpinnerIcon size={13} />}
              Enable
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" onClick={() => actions.ask("labels")} disabled={off}>
            Edit labels
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => actions.ask("token")} disabled={off}>
            New token
          </Button>
          <span className="flex-1" />
          {actions.canRemove ? (
            <Button type="button" variant="ghost" size="sm" className="hover:text-failed" onClick={() => actions.ask("remove")} disabled={off}>
              Remove
            </Button>
          ) : (
            <p className="w-full text-body text-muted">{REMOVE_RULE}</p>
          )}
        </>
      }
    >
      {error && <Notice>{error}</Notice>}
      {health.markers.length > 0 && (
        <Section title={health.live ? "Needs a look" : "Last report"} level={3}>
          <ul className="space-y-1.5" aria-label="Problems">
            {health.markers.map((marker) => (
              <li key={marker.id}>
                <Marker marker={marker} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      {suggestion && <Suggestion key={`${suggestion.advice.rule} ${suggestion.advice.subject}`} {...suggestion} />}

      <Section title="Work now" level={3}>
        <FactList
          facts={[
            ...(fresh ? [] : [{ label: "Slots", value: <SlotMeter used={holding.length} capacity={effectiveSlots(m)} /> }]),
            ...(working.length > 0
              ? [
                  {
                    label: "Working now",
                    testId: "machine-projects",
                    value: (
                      <span className="text-body text-muted">
                        <CutList items={working} keyOf={(s) => s.id} render={(s) => <Share share={s} />} separator=", " />
                      </span>
                    ),
                  },
                ]
              : []),
            {
              label: "Slots used by",
              value:
                holding.length === 0 ? (
                  <span className="text-body text-muted">no run</span>
                ) : (
                  <ul className="space-y-1">
                    {holding.map((id) => (
                      <ActiveRun key={id} id={id} run={runsById[id]} />
                    ))}
                  </ul>
                ),
            },
            ...(terminals.length > 0
              ? [
                  {
                    label: "Watching",
                    value: (
                      <>
                        <ul className="space-y-1" aria-label="Terminal sessions">
                          {terminals.map((r) => (
                            <ActiveRun key={r.id} id={r.id} run={r} />
                          ))}
                        </ul>
                        <p className="mt-1 text-body text-muted">Terminal sessions use no slot.</p>
                      </>
                    ),
                  },
                ]
              : []),
            ...(onlyHere > 0 && !has("blocked_queue")
              ? [
                  {
                    label: "Queue",
                    value: (
                      <span className="text-body text-muted">
                        {plural(onlyHere, "queued run")} can only run on this machine
                      </span>
                    ),
                  },
                ]
              : []),
            {
              label: "Slot limit",
              value: slots.editing ? (
                <SlotLimitForm machine={m} busy={actions.busy === "slots"} onCancel={() => slots.setEditing(false)} onSave={slots.save} />
              ) : (
                <span className="flex items-center gap-2 text-body">
                  <span className={m.slot_limit == null ? "text-muted" : "text-fg"} data-testid="slot-limit">
                    {m.slot_limit == null ? "no limit" : `at most ${m.slot_limit}`}
                  </span>
                  <span className="text-muted">{fresh ? "" : `· the runner offers ${m.capacity}`}</span>
                  <Button type="button" variant="link" className="h-auto px-1 py-0 text-body" onClick={() => slots.setEditing(true)} disabled={off}>
                    Change
                  </Button>
                </span>
              ),
            },
          ]}
        />
      </Section>

      <Section title="Setup" level={3}>
        <FactList facts={setup} more={more} />
      </Section>
    </DetailPanel>
  );
}

function SlotLimitForm({ machine, busy, onCancel, onSave }: { machine: Machine; busy: boolean; onCancel: () => void; onSave: (limit: number | null) => void }) {
  const [text, setText] = useState(machine.slot_limit == null ? "" : String(machine.slot_limit));
  // Another person can change the limit while the form is open. A field nobody typed in follows; else a line says it.
  const [known, setKnown] = useState(machine.slot_limit ?? null);
  const [changed, setChanged] = useState(false);
  const current = machine.slot_limit ?? null;
  if (current !== known) {
    if (text === String(known ?? "")) setText(String(current ?? ""));
    setKnown(current);
    setChanged(true);
  }
  const value = text.trim();
  const valid = value === "" || (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 1000);
  return (
    <form
      className="space-y-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onSave(value === "" ? null : Number(value));
      }}
    >
      <span className="flex flex-wrap items-center gap-1.5">
        <Input
          aria-label="Slot limit"
          className="h-8 w-20 shrink-0 px-2 font-mono text-body"
          value={text}
          onChange={(e) => setText(e.target.value)}
          inputMode="numeric"
          placeholder="no limit"
          aria-invalid={!valid}
          aria-describedby={`slot-limit-hint-${machine.id}`}
          autoFocus
        />
        <Button type="submit" size="sm" className="text-body" disabled={busy || !valid}>
          {busy ? <SpinnerIcon size={12} /> : null}
          Save
        </Button>
        <Button type="button" variant="ghost" size="sm" className="px-2 text-body" onClick={() => setText("")} disabled={busy}>
          No limit
        </Button>
        <Button type="button" variant="ghost" size="sm" className="px-2 text-body" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </span>
      <span id={`slot-limit-hint-${machine.id}`} className={`block text-body ${valid ? "text-muted" : "text-failed"}`}>
        {valid ? `Empty means no limit: the runner's ${machine.capacity} slots count. A lower number keeps slots free.` : "Write a whole number from 1, or leave it empty."}
      </span>
      <span role="status" className="block text-body text-fg">
        {changed && `The limit was changed ${current === null ? "to no limit" : `to ${current}`} while this was open.`}
      </span>
    </form>
  );
}

function RepoName({ machine, repo }: { machine: Machine; repo: string }) {
  const gates = repoGates(machine, repo);
  if (gates.state !== "none" && gates.state !== "invalid") {
    return (
      <Hint text={gates.state === "unknown" ? "Gates: unknown, the runner did not report them" : "Gates: defined"}>
        <span data-gates={gates.state} className="font-mono [overflow-wrap:anywhere]">
          {repo}
        </span>
      </Hint>
    );
  }
  return (
    <Hint text={gates.state === "none" ? NO_GATES : (gates.message ?? "gates.json is refused")}>
      <span tabIndex={0} className="inline-flex cursor-help items-center gap-1.5 rounded-sm font-mono text-fg" data-gates={gates.state}>
        <Mark kind={gates.state === "none" ? "need" : "failed"} />
        {repo}
        <span className="sr-only">: {gates.state === "none" ? "no gates" : "gates refused"}</span>
      </span>
    </Hint>
  );
}

// Repos whose runs nothing mechanical checks on this machine, with the two ways to start their gates.json entry.
function NoGatesNote({ machine, repos }: { machine: Machine; repos: readonly string[] }) {
  const setup = useGatesSetup(() => document.querySelector<HTMLElement>('[data-slot="detail-panel"]'));
  const none = repos.filter((r) => repoGates(machine, r).state === "none");
  const usable = none.filter((r) => gatesNameProblem(r) === null);
  return (
    <>
      {none.length > 0 && (
        <>
          <p className="mt-1 w-full text-body text-fg" data-testid="no-gates-repos">
            No gates defined for {none.join(", ")}: runs will not be verified.
            {usable.length > 0 && (
              <>
                {" "}
                On this machine run{" "}
                <code className="rounded-sm bg-raised px-1 font-mono break-all text-fg">{gatesInitCommand(usable.length === 1 ? usable[0] : undefined, isCompose([machine]))}</code> to start
                from a template.
              </>
            )}
            {none.map((r) => gatesNameProblem(r)).map((problem) => problem !== null && ` ${problem}`)}
          </p>
          <span className="mt-1 flex w-full flex-wrap gap-2">
            {usable.map((r) => (
              <Fragment key={r}>{setup.button(r, [machine], none.length === 1 ? undefined : `Set up gates for ${r}`)}</Fragment>
            ))}
          </span>
        </>
      )}
      {setup.dialog}
    </>
  );
}

export function SandboxFacts({ machine: m, fresh }: { machine: Machine; fresh: boolean }) {
  if (fresh && !m.sandbox) return <span className="text-body text-muted">reported by the runner when it connects</span>;
  if (!confines(m.sandbox)) {
    return (
      <p className="flex items-start gap-2 text-body text-fg" data-testid="sandbox-none">
        <Mark kind="need" className="mt-0.5" />
        <span>{NOT_CONFINED}</span>
      </p>
    );
  }
  return (
    <ul className="space-y-0.5 text-body" aria-label="What confines runs here">
      {sandboxItems(m.sandbox).map((item) => (
        <li key={item.key} className={item.on ? "text-fg" : "text-muted"}>
          {item.label}: {item.word}
        </li>
      ))}
    </ul>
  );
}

function AgentList({ agents }: { agents: readonly MachineAgent[] }) {
  return (
    <ul className="space-y-1">
      {agents.map((one) => (
        <li key={one.name}>
          {agentTitle(one.name)}
          {one.version !== undefined && (
            <>
              {" "}
              <UntrustedText value={one.version} className="font-mono" />
            </>
          )}
          {!one.ready && (
            <span className="block text-muted">
              Not ready
              {one.problem !== undefined && (
                <>
                  : <UntrustedText value={one.problem} max={300} />
                </>
              )}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function TrafficNote({ traffic, now }: { traffic: MachineTraffic; now: number }) {
  const over = traffic.ended_at !== undefined;
  const what = traffic.state === "slowed" ? "Slowed by the server" : "Disconnected by the server";
  return (
    <p className="text-body text-muted">
      {!over && <Mark kind="need" className="mr-1.5 align-[-2px]" />}
      <span className={over ? "text-muted" : "font-medium text-ink"}>
        {what} {agoLong(traffic.since, now)}
        {over ? ", over now" : ""}.
      </span>{" "}
      {traffic.reason}
    </p>
  );
}

function ActiveRun({ id, run }: { id: string; run: Run | undefined }) {
  const title = run ? (run.kind === "terminal" ? (run.prompt ? firstLine(run.prompt) : "Terminal session") : run.prompt ? firstLine(run.prompt) : run.ticket ? ticketLabel(run.ticket) : (run.ticket_title ?? run.id)) : id;
  return (
    <li>
      <a href={runHref(id)} className="flex min-w-0 items-center gap-2 rounded-md text-body hover:text-ink">
        {run && <StateBadge run={run} compact />}
        {run?.kind === "terminal" && (
          <Hint text="Terminal session, read-only">
            <span className="shrink-0 text-muted">
              <TerminalIcon size={12} />
              <span className="sr-only">Terminal session:</span>
            </span>
          </Hint>
        )}
        <span className="truncate text-fg hover:text-ink">{title}</span>
        {run && <span className="shrink-0 font-mono text-body text-muted">{run.repo}</span>}
        {run && otherAgent(run) !== null && <span className="shrink-0 text-muted">{otherAgent(run)}</span>}
      </a>
    </li>
  );
}
