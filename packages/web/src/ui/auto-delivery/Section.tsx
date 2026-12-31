import { AUTO_DELIVERY_UNREADABLE_STOP, PROTECTION_CHECK_EVERY_MS, forgeProjectText, type AutoDeliveryRepo, type AutoDeliveryState } from "@brt/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { checkAutoDeliveryProtection, removeAutoDeliveryMachine, setAutoDeliveryEnabled, stopAutoDelivery } from "../../api.ts";
import { EMPTY_SETTINGS, entryOf, entryState, mergeMethodMovedText, PROTECTION_EXPLAIN, PROTECTION_WORKSPACE, sectionWords, stopState, type Entry, type EntryState, type Target } from "../../auto-delivery/model.ts";
import { actorText, exactTime, repoDefaults } from "../../auto-delivery/settings-model.ts";
import { holdingBack } from "../../auto-delivery/projects.ts";
import { NOT_LOOKED_AT } from "../../auto-delivery/merge.ts";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Section } from "../../components/app/section.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { checkReadyAt, entryProtectionView } from "../../auto-delivery/protection.ts";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { autoCounts, NO_FILTER, withFilter } from "../../fleet/filters.ts";
import { reposWithMemory } from "../../fleet/queue.ts";
import { cn } from "../../lib/utils.ts";
import { ALL_PROJECTS, withProject } from "../../projects/focus.ts";
import { BOARD_HREF } from "../../route.ts";
import { useAuth } from "../shared/useAuth.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { Block, Conditions } from "./Conditions.tsx";
import { AddMachineDialog, ReleaseDialog, scopeWord, SwitchOnDialog } from "./dialogs.tsx";
import { LastDeliveries } from "./Deliveries.tsx";
import { AutoDeliveryLog } from "./LogList.tsx";
import { MachineName, UntrustedText } from "../../components/app/untrusted.tsx";
import { ProjectRows } from "./ProjectRows.tsx";
import { ProtectionLine } from "./Protection.tsx";

const LOGIN_OFF = "This server runs without login (BRT_AUTH=off), so nothing counts as on. Switching on, starting again and loosening a condition are refused; switching off, tightening, removing a machine and the stop still work.";

// One request at a time over the whole section; the answer of a route is the new setting.
export function useAutoDeliveryWrite() {
  const store = useFeedStore();
  const sending = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<{ key: string; text: string } | null>(null);
  const apply = (state: AutoDeliveryState) => {
    const current = store.getState().settings;
    if (current) store.setSettings({ ...current, auto_delivery: state.auto_delivery });
  };
  const send = (key: string, request: () => Promise<AutoDeliveryState>) => {
    if (sending.current) return;
    sending.current = true;
    setPending(key);
    setError(null);
    request()
      .then(apply)
      .catch((err: unknown) => setError({ key, text: err instanceof Error ? err.message : String(err) }))
      .finally(() => {
        sending.current = false;
        setPending(null);
      });
  };
  return { send, apply, pending, error };
}

type Dialog = { kind: "on"; target: Target } | { kind: "add"; target: Target } | { kind: "release"; at: string };

export default function AutoDeliverySection({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const mode = useFeed((s) => s.autoDeliveryMode);
  const settingsFrame = useFeed((s) => s.settings);
  const machinesById = useFeed((s) => s.machines);
  const known = useFeed((s) => s.knownRepos);
  const { required: loginRequired } = useAuth();
  const settings = settingsFrame?.auto_delivery ?? EMPTY_SETTINGS;
  const words = sectionWords(settings, loginRequired, mode);
  const write = useAutoDeliveryWrite();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dirtyRows, setDirtyRows] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => onDirtyChange?.(dirtyRows.size > 0), [dirtyRows, onDirtyChange]);

  const hostnames = useMemo(() => new Map(Object.values(machinesById).map((m) => [m.id, m.hostname])), [machinesById]);
  const reposOf = useMemo(() => reposWithMemory(known), [known]);
  const repos = useMemo(() => [...new Set([...Object.values(machinesById).flatMap((m) => reposOf(m)), ...Object.values(known).flat(), ...Object.keys(settings.repos)])].sort(), [machinesById, reposOf, known, settings.repos]);
  const workspaces = useMemo(
    () => [...new Set([...Object.values(machinesById).flatMap((m) => (m.workspace !== undefined && m.capabilities.includes("workspace") ? [m.workspace] : [])), ...Object.keys(settings.workspaces)])].sort(),
    [machinesById, settings.workspaces],
  );
  const setRowDirty = (key: string, dirty: boolean) =>
    setDirtyRows((prev) => {
      if (prev.has(key) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });

  const done = (state: AutoDeliveryState) => {
    write.apply(state);
    setDialog(null);
  };
  const all: Target[] = [...repos.map((name) => ({ scope: "repo" as const, name })), ...workspaces.map((name) => ({ scope: "workspace" as const, name }))];
  // Rows that are switched on come first; the order is kept while the page is open, so a row does not jump on a click.
  const switchedOn = (t: Target) => entryOf(settings, t)?.enabled === true;
  const onCount = all.filter(switchedOn).length;
  const firstOnRef = useRef<ReadonlySet<string> | null>(null);
  if (firstOnRef.current === null && settingsFrame !== null) firstOnRef.current = new Set(all.filter(switchedOn).map((t) => `${t.scope}:${t.name}`));
  const firstOn = firstOnRef.current ?? new Set<string>();
  const targets = [...all.filter((t) => firstOn.has(`${t.scope}:${t.name}`)), ...all.filter((t) => !firstOn.has(`${t.scope}:${t.name}`))];
  const dialogEntry = dialog !== null && dialog.kind !== "release" ? entryOf(settings, dialog.target) : undefined;

  return (
    <div id="settings-auto-delivery" className="scroll-mt-24">
      <Section title="Automatic delivery">
        <p className="max-w-prose text-body font-semibold text-ink" data-testid="shadow-note">
          {words.title}
        </p>
        <NotLookedAt />
        {!loginRequired && (
          <MarkedLine role="note">{LOGIN_OFF}</MarkedLine>
        )}
        <StopRow
          settings={settings}
          loginRequired={loginRequired}
          pending={write.pending === "stop"}
          error={write.error?.key === "stop" ? write.error.text : null}
          onStop={() => write.send("stop", stopAutoDelivery)}
          onRelease={(at) => setDialog({ kind: "release", at })}
        />
        {settingsFrame === null ? null : targets.length === 0 ? (
          <p className="text-body text-muted">No repo or workspace is known yet. They appear here when a runner connects.</p>
        ) : (
          <div>
          <p className="mb-1.5 text-body text-muted" data-testid="auto-count">
            {onCount} on · {all.length - onCount} off
          </p>
          <ul className="divide-y divide-line border-y border-line" aria-label="Automatic delivery per repo and workspace">
            {targets.map((target) => {
              const key = `${target.scope}:${target.name}`;
              return (
                <ScopeRow
                  key={key}
                  target={target}
                  entry={entryOf(settings, target)}
                  loginRequired={loginRequired}
                  hostnames={hostnames}
                  write={write}
                  onSwitchOn={() => setDialog({ kind: "on", target })}
                  onAddMachine={() => setDialog({ kind: "add", target })}
                  onDirtyChange={(dirty) => setRowDirty(key, dirty)}
                />
              );
            })}
          </ul>
          </div>
        )}
        <ProjectRows loginRequired={loginRequired} write={write} />
        <Explain lead={words.lead} detail={words.detail} />
      </Section>
      {dialog?.kind === "on" && (
        <SwitchOnDialog
          target={dialog.target}
          entry={dialogEntry}
          conditions={dialog.target.scope === "repo" ? conditionsOf(dialogEntry as AutoDeliveryRepo | undefined) : null}
          onDone={done}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "add" && dialogEntry !== undefined && <AddMachineDialog target={dialog.target} entry={dialogEntry} onDone={done} onClose={() => setDialog(null)} />}
      {dialog?.kind === "release" && <ReleaseDialog stoppedAt={dialog.at} onDone={done} onClose={() => setDialog(null)} />}
    </div>
  );
}

const conditionsOf = (entry: AutoDeliveryRepo | undefined) => ({
  lines: entry?.max_changed_lines ?? repoDefaults.max_changed_lines,
  files: entry?.max_files ?? repoDefaults.max_files,
  paths: (entry?.protected_paths ?? repoDefaults.protected_paths).length,
});

// Over every repo and project, also of repos that are switched off now.
function NotLookedAt() {
  const { all, open } = autoCounts(Object.values(useFeed((s) => s.runs)), { repo: null, machine: null });
  if (all === 0) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-3 text-body" data-testid="not-looked-at">
      <span className={cn("inline-flex items-center gap-2", open > 0 ? "font-semibold text-ink" : "text-muted")}>
        {open > 0 && <Mark kind="need" />}
        {NOT_LOOKED_AT}: {open}
      </span>
      <a href={withProject(withFilter(BOARD_HREF, { ...NO_FILTER, auto: open > 0 ? "open" : "all" }), ALL_PROJECTS)} className="link">
        {open > 0 ? "Show them on the Board" : "Show all of them on the Board"}
      </a>
    </p>
  );
}

function StopRow({
  settings,
  loginRequired,
  pending,
  error,
  onStop,
  onRelease,
}: {
  settings: typeof EMPTY_SETTINGS;
  loginRequired: boolean;
  pending: boolean;
  error: string | null;
  onStop: () => void;
  onRelease: (at: string) => void;
}) {
  const stop = stopState(settings);
  const text =
    stop.kind === "running"
      ? "Not stopped. The stop needs nothing else and works at once, everywhere."
      : stop.kind === "person"
        ? `Stopped since ${exactTime(stop.at)}, by ${actorText(stop.by)}. Every run waits for you.`
        : stop.kind === "server"
          ? "Stopped by the server's operator: the server runs with BRT_AUTO_DELIVERY=off. Only the operator can start it again, by removing that variable."
          : "The stored stop switch cannot be read, so all automatic delivery counts as stopped.";
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-line py-3" data-testid="stop-row">
      <div className="flex min-w-0 flex-1 items-start gap-2 text-body">
        <p className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-medium text-fg">{stop.kind === "running" ? "Stop all automatic deliveries" : "All automatic delivery is stopped"}</span>
          <span className="block text-muted">{text}</span>
        </p>
      </div>
      {stop.kind === "running" ? (
        <Button type="button" variant="outline" onClick={onStop} disabled={pending} data-testid="stop-all">
          Stop all
        </Button>
      ) : stop.kind === "server" ? null : (
        <div className="flex items-center gap-2">
          {!loginRequired && <span className="text-body text-muted">Starting again needs the login.</span>}
          <Button type="button" variant="outline" onClick={() => onRelease(stop.kind === "person" ? stop.at : AUTO_DELIVERY_UNREADABLE_STOP)} disabled={!loginRequired} data-testid="release">
            Start again…
          </Button>
        </div>
      )}
      {error && (
        <MarkedLine kind="failed" role="alert" className="w-full">
          <span className="font-semibold">Stop failed: automatic delivery is still on.</span> <UntrustedText value={error} max={300} /> Press Stop all again.
        </MarkedLine>
      )}
    </div>
  );
}

function Explain({ lead, detail }: { lead: string; detail: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure label="How it works, and what stays a risk" open={open} onOpenChange={setOpen}>
      <div className="max-w-prose space-y-2 text-body text-muted">
        <p>{lead}</p>
        <p>{detail}</p>
        <p>
          For every ticket run that reaches the Evaluate page after a review without blockers, the server records a decision from stored facts; no model takes part. It
          counts as “would qualify” only when all eight checks pass: the setting is on and bound to the run's machine and forge project, the run is a ticket run whose
          change was made after any action of a person on it (a request for changes, a message, a raised cost limit), nobody approved or discarded it or chose its branch
          before, and no request for changes is still open, its runner is online and able to merge (a runner of this version says so; an older one does not), the gates passed, a required gate of the repo's own passed, no warning is open, the change is within the size limit, and no
          protected path changed.
        </p>
        <p>
          Gate results, the change and the gate sandbox report are what the runner of the machine reports: the server cannot check them itself. The gates file of each
          worker is the duty of its operator. {PROTECTION_EXPLAIN}
        </p>
        <p>
          When the server acts on decisions (BRT_AUTO_DELIVERY=on), the runner asks the forge to merge only after at least one check of the forge passed and every
          check passed at that moment. Whatever else happens, the run waits for you. A person can ask for a revert of an automatic delivery on its Evaluate page; it is merged the same way.
        </p>
      </div>
    </Disclosure>
  );
}

function stateWords(state: EntryState): { text: string; tone: "off" | "on" | "warn" } {
  switch (state.kind) {
    case "off":
      return { text: "A person approves", tone: "off" };
    case "on":
      return { text: `On since ${exactTime(state.entry.changed_at)}, by ${actorText(state.entry.changed_by)}`, tone: "on" };
    case "unbound":
      return { text: "Switched on, but not bound to a forge project and machines: counts as off. Bind it to count.", tone: "warn" };
    case "no_machines":
      return { text: "Switched on, but no machine is bound any more: counts as off. Add a machine or switch it off.", tone: "warn" };
    case "no_login":
      return { text: "Switched on, but counts as off while the server runs without login.", tone: "off" };
  }
}

function ScopeRow({
  target,
  entry,
  loginRequired,
  hostnames,
  write,
  onSwitchOn,
  onAddMachine,
  onDirtyChange,
}: {
  target: Target;
  entry: Entry | undefined;
  loginRequired: boolean;
  hostnames: ReadonlyMap<string, string>;
  write: ReturnType<typeof useAutoDeliveryWrite>;
  onSwitchOn: () => void;
  onAddMachine: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const now = useNow(60_000);
  const state = entryState(entry, loginRequired);
  const words = stateWords(state);
  const key = `${target.scope}:${target.name}`;
  const enabled = entry?.enabled === true;
  const word = scopeWord(target);
  const binding = entry?.binding;
  const project = binding !== undefined && "project" in binding ? forgeProjectText(binding.project) : null;
  const busy = write.pending !== null;
  const repo = target.scope === "repo" ? (entry as AutoDeliveryRepo | undefined) : undefined;
  const detailsLabel = target.scope === "repo" ? "Conditions, deliveries, machines and log" : "Machines and log";
  const summary =
    target.scope === "repo"
      ? `${repo?.max_changed_lines ?? repoDefaults.max_changed_lines} lines, ${repo?.max_files ?? repoDefaults.max_files} files, ${(repo?.protected_paths ?? []).length} own protected paths`
      : undefined;
  const details = (
    <div className="space-y-5">
      {target.scope === "repo" && <Conditions alias={target.name} entry={repo} loginRequired={loginRequired} write={write} onDirtyChange={onDirtyChange} />}
      {target.scope === "workspace" && <p className="text-body text-muted">The conditions of each repo of a workspace run apply: its own switch, its size limit, its protected paths and its merge method. When every check passes in each repo, the runner checks all of them on the forge and then merges them one after the other. If one is refused after another was merged, the merged ones stay merged and the run waits for you.</p>}
      {target.scope === "repo" && <LastDeliveries repo={target.name} open={open} />}
      <Machines target={target} entry={entry} hostnames={hostnames} loginRequired={loginRequired} write={write} onAdd={onAddMachine} />
      <AutoDeliveryLog target={target} version={entry?.changed_at ?? ""} open={open} />
    </div>
  );
  const toggle = (
    <div className="flex shrink-0 items-center gap-2">
      {(state.kind === "unbound" || state.kind === "no_machines") && loginRequired && (
        <Button type="button" variant="outline" size="sm" onClick={state.kind === "unbound" ? onSwitchOn : onAddMachine} disabled={busy}>
          {state.kind === "unbound" ? "Bind…" : "Add a machine…"}
        </Button>
      )}
      <Switch
        checked={enabled}
        disabled={busy || (!enabled && !loginRequired)}
        aria-label={`Automatic delivery for ${word} ${target.name}`}
        onCheckedChange={(next) => {
          if (next) onSwitchOn();
          else write.send(key, () => setAutoDeliveryEnabled(target, { enabled: false }));
        }}
      />
      <span className={cn("w-7 text-body", enabled ? "text-fg" : "text-muted")}>{enabled ? "On" : "Off"}</span>
    </div>
  );
  const name = (
    <span className="min-w-0 text-body">
      <span className="font-mono break-all text-fg">{target.name}</span>
      {target.scope === "workspace" && <span className="ml-1 text-body text-muted"> workspace</span>}
    </span>
  );
  const refused = write.error?.key === key && (
    <p role="alert" className="mt-1 text-body text-failed">
      The server did not accept it: <UntrustedText value={write.error.text} max={300} />
    </p>
  );

  // A row that is off is one line; its details open on demand.
  if (!enabled) {
    return (
      <li className="py-2" data-testid={`auto-row-${key}`} data-state="off">
        <div className="flex min-h-8 items-center gap-x-4">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
            {name}
            <Button type="button" variant="link" size="xs" className="h-auto px-0 text-body text-muted" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? `Hide the ${detailsLabel.toLowerCase()}` : detailsLabel}
            </Button>
          </div>
          {toggle}
        </div>
        {!loginRequired && <p className="text-body text-muted">Switching on needs the login.</p>}
        {refused}
        {open && <div className="mt-2 mb-2">{details}</div>}
      </li>
    );
  }

  return (
    <li className="py-3" data-testid={`auto-row-${key}`} data-state={state.kind}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-1">
        <div className="min-w-0 flex-1">
          <p>{name}</p>
          {words.tone === "warn" ? (
            <MarkedLine className="mt-0.5" data-testid="row-state">
              {words.text}
            </MarkedLine>
          ) : (
            <p className="mt-0.5 text-body text-fg [overflow-wrap:anywhere]" data-testid="row-state">
              {words.text}
            </p>
          )}
          <HeldNote target={target} />
          {binding !== undefined && (
            <p className="mt-0.5 text-body text-muted" data-testid="row-binding">
              Bound to {project !== null && <UntrustedText value={project} max={120} className="font-mono text-fg" />}
              {project !== null ? " on " : ""}
              {binding.machines.length === 0
                ? "no machine"
                : binding.machines.map((m, i) => (
                    <span key={m.id}>
                      {i > 0 && (i === binding.machines.length - 1 ? " and " : ", ")}
                      <MachineName id={m.id} hostname={hostnames.get(m.id)} />
                    </span>
                  ))}
              .
            </p>
          )}
          {repo?.merge_method_changed_by_server !== undefined && (
            <p className="mt-0.5 text-body text-muted" data-testid="row-merge-method-moved">
              {mergeMethodMovedText(repo.merge_method_changed_by_server.from, repo.merge_method)}
            </p>
          )}
          {state.kind === "on" && target.scope === "repo" && (
            <div className="mt-1 flex flex-wrap items-start gap-x-3 gap-y-1">
              <ProtectionLine view={entryProtectionView(repo, now)} hostnames={hostnames} className="min-w-0 flex-1" />
              <CheckNow
                readyAt={checkReadyAt(repo)}
                pending={write.pending === `protection:${target.name}`}
                disabled={busy}
                name={target.name}
                onCheck={() => write.send(`protection:${target.name}`, async () => (await checkAutoDeliveryProtection(target.name)).state)}
              />
              {write.error?.key === `protection:${target.name}` && (
                <p role="alert" className="w-full text-body text-failed">
                  The protection could not be read: <UntrustedText value={write.error.text} max={300} />
                </p>
              )}
            </div>
          )}
          {state.kind === "on" && target.scope === "workspace" && (
            <MarkedLine className="mt-1" data-testid="row-protection">
              {PROTECTION_WORKSPACE}
            </MarkedLine>
          )}
        </div>
        {toggle}
      </div>
      {refused}
      <Disclosure label={detailsLabel} summary={summary} open={open} onOpenChange={setOpen} className="mt-2">
        {details}
      </Disclosure>
    </li>
  );
}

// A project of the repo or workspace that makes a person approve, although this row is on.
function HeldNote({ target }: { target: Target }) {
  const settings = useFeed((s) => s.settings);
  const projects = settings?.projects ?? [];
  const holding = holdingBack(settings?.auto_delivery, projects, target);
  if (holding.length === 0) return null;
  const allowing = projects.filter((p) => (target.scope === "repo" ? p.repos : p.workspaces).includes(target.name) && !holding.includes(p));
  return (
    <MarkedLine className="mt-0.5" data-testid="row-held">
      {holding.length === 1 ? "The project" : "The projects"}{" "}
      {holding.map((p, i) => (
        <span key={p.id}>
          {i > 0 && (i === holding.length - 1 ? " and " : ", ")}
          <UntrustedText value={p.name} max={60} />
        </span>
      ))}{" "}
      {holding.length === 1 ? "does" : "do"} not allow it: runs started for {holding.length === 1 ? "it" : "them"}, or for no project, wait for a person.
      {allowing.map((p) => (
        <span key={p.id}>
          {" "}
          Runs started for the project <UntrustedText value={p.name} max={60} /> follow that project, which is on.
        </span>
      ))}{" "}
      See Projects below.
    </MarkedLine>
  );
}

function Machines({
  target,
  entry,
  hostnames,
  loginRequired,
  write,
  onAdd,
}: {
  target: Target;
  entry: Entry | undefined;
  hostnames: ReadonlyMap<string, string>;
  loginRequired: boolean;
  write: ReturnType<typeof useAutoDeliveryWrite>;
  onAdd: () => void;
}) {
  const binding = entry?.binding;
  if (binding === undefined) {
    return (
      <Block title="Machines">
        <p className="text-body text-muted">No machine is bound. Switching on binds the machines that report the {scopeWord(target)} at that moment, after you saw them.</p>
      </Block>
    );
  }
  const busy = write.pending !== null;
  return (
    <Block title="Machines">
      <ul className="space-y-1" aria-label={`Machines bound to ${target.name}`}>
        {binding.machines.map((m) => {
          const host = hostnames.get(m.id);
          const key = `machine:${target.scope}:${target.name}:${m.id}`;
          return (
            <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body">
              <span className="min-w-0">
                <MachineName id={m.id} hostname={host} />
                <span className="ml-1 text-body text-muted"> enrolled {exactTime(m.enrolled_at)}</span>
              </span>
              <Button type="button" variant="ghost" size="sm" className="h-7 text-body" onClick={() => write.send(key, () => removeAutoDeliveryMachine(target, m.id))} disabled={busy} aria-label={`Remove machine ${m.id} from ${target.name}`}>
                Remove
              </Button>
              {write.error?.key === key && (
                <span role="alert" className="w-full text-body text-failed">
                  <UntrustedText value={write.error.text} max={300} />
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {binding.machines.length === 0 && <p className="text-body text-muted">No machine is bound: it counts as off.</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" onClick={onAdd} disabled={busy || !loginRequired || entry?.enabled !== true}>
          Add a machine…
        </Button>
        <span className="text-body text-muted">Removing needs nothing more. Adding asks as switching on does.</span>
      </div>
    </Block>
  );
}

// The server allows one read of a repo's protection a minute; the button counts down instead of answering with a refusal.
function CheckNow({ readyAt, pending, disabled, name, onCheck }: { readyAt: number; pending: boolean; disabled: boolean; name: string; onCheck: () => void }) {
  const now = useNow(1_000);
  const left = Math.min(PROTECTION_CHECK_EVERY_MS / 1000, Math.ceil(Math.max(0, readyAt - now) / 1000));
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      onClick={onCheck}
      disabled={disabled || left > 0}
      aria-label={`Check the protection of the default branch of ${name} now`}
      data-testid="protection-check"
    >
      {pending && <SpinnerIcon size={12} />}
      {left > 0 ? `Check again in ${left} s` : "Check now"}
    </Button>
  );
}
