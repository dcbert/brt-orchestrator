import type { AutoDeliveryState, Project, ProjectBinding, ProjectBindingCandidate } from "@brt/protocol";
import { useEffect, useRef, useState } from "react";
import { fetchProjectBinding, setProjectDeliveryEnabled } from "../../api.ts";
import { elsewhereText, heldMembers, membersText, projectEntryOf, unboundMembers } from "../../auto-delivery/projects.ts";
import type { Target } from "../../auto-delivery/model.ts";
import { actorText, exactTime } from "../../auto-delivery/settings-model.ts";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { useFeed } from "../../feed/react.tsx";
import { cn } from "../../lib/utils.ts";
import { markClass } from "../../projects/model.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { Notice } from "../shared/Notice.tsx";
import { DeliberateDialog, RefusalNotice, refusalOf, type Refusal } from "./dialogs.tsx";
import { AutoDeliveryLog } from "./LogList.tsx";
import type { useAutoDeliveryWrite } from "./Section.tsx";

const EMPTY: readonly Project[] = [];
const targets = (b: ProjectBinding): Target[] => [...b.repos.map((name) => ({ scope: "repo" as const, name })), ...b.workspaces.map((name) => ({ scope: "workspace" as const, name }))];

// One switch per saved project. A project only restricts, so one without a stored switch is off.
export function ProjectRows({ loginRequired, write }: { loginRequired: boolean; write: ReturnType<typeof useAutoDeliveryWrite> }) {
  const projects = useFeed((s) => s.settings?.projects) ?? EMPTY;
  const [asking, setAsking] = useState<string | null>(null);
  const asked = projects.find((p) => p.id === asking);
  if (projects.length === 0) return null;
  return (
    <div>
      <h3 className="text-body font-medium text-fg">Projects</h3>
      <p className="mt-0.5 mb-2 max-w-prose text-body text-muted">
        A run started for a project needs the switch of that project on too. A run for no project needs the switch of every project that holds its repo. A project never lets more through than the repo's own switch.
      </p>
      <ul className="divide-y divide-line border-y border-line" aria-label="Automatic delivery per project">
        {projects.map((p) => (
          <ProjectRow key={p.id} project={p} projects={projects} loginRequired={loginRequired} write={write} onSwitchOn={() => setAsking(p.id)} />
        ))}
      </ul>
      {asked !== undefined && (
        <SwitchOnProjectDialog
          project={asked}
          onDone={(state) => {
            write.apply(state);
            setAsking(null);
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </div>
  );
}

function ProjectRow({ project, projects, loginRequired, write, onSwitchOn }: { project: Project; projects: readonly Project[]; loginRequired: boolean; write: ReturnType<typeof useAutoDeliveryWrite>; onSwitchOn: () => void }) {
  const settings = useFeed((s) => s.settings?.auto_delivery);
  const [open, setOpen] = useState(false);
  const entry = projectEntryOf(settings, project.id);
  const enabled = entry?.enabled === true;
  const key = `project:${project.id}`;
  const busy = write.pending !== null;
  const waiting = unboundMembers(settings, project);
  const elsewhere = elsewhereText(settings, projects, project.id, heldMembers(settings, project));
  const empty = project.repos.length + project.workspaces.length === 0;
  const confirmed = entry?.binding === undefined ? [] : targets(entry.binding);
  return (
    <li className="py-3" data-testid={`auto-row-${key}`} data-state={enabled ? (loginRequired ? "on" : "no_login") : "off"}>
      <div className="flex items-start gap-x-4">
        <span aria-hidden="true" className={cn("mt-1.5 inline-block size-2.5 shrink-0 rounded-full", markClass(project.colour))} />
        <div className="min-w-0 flex-1 text-body [overflow-wrap:anywhere]">
          <p className="text-body font-medium text-fg">
            <UntrustedText value={project.name} max={60} />
          </p>
          {entry !== undefined && enabled ? (
            <>
              {loginRequired ? (
                <p className="mt-0.5 text-fg" data-testid="row-state">
                  On since {exactTime(entry.changed_at)}, by {actorText(entry.changed_by)}
                </p>
              ) : (
                <p className="text-body text-fg [overflow-wrap:anywhere] mt-0.5" data-testid="row-state">
                  Switched on, but counts as off while the server runs without login.
                </p>
              )}
              <p className="mt-0.5 text-muted" data-testid="row-binding">
                {confirmed.length === 0 ? "No member is confirmed." : `Confirmed for ${membersText(confirmed)}.`}
              </p>
              {waiting.length > 0 && (
                <MarkedLine className="mt-0.5" data-testid="row-unbound">
                  Not confirmed: {membersText(waiting)}. {waiting.length === 1 ? "Its" : "Their"} runs started for this project, or for no project, wait for a person until you confirm the members again.
                  {elsewhere}
                </MarkedLine>
              )}
              {waiting.length > 0 && loginRequired && (
                <Button type="button" variant="outline" size="sm" className="mt-1.5" onClick={onSwitchOn} disabled={busy}>
                  Confirm members…
                </Button>
              )}
            </>
          ) : (
            <p className="mt-0.5 text-muted" data-testid="row-state">
              {empty ? "No repo or workspace yet, so there is nothing to switch on." : `Runs of its members started for this project, or for no project, wait for a person.${elsewhere}`}
              {!empty && !loginRequired && " Switching on needs the login."}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Switch
            checked={enabled}
            disabled={busy || (!enabled && (!loginRequired || empty))}
            aria-label={`Automatic delivery for project ${project.name}`}
            onCheckedChange={(next) => {
              if (next) onSwitchOn();
              else write.send(key, () => setProjectDeliveryEnabled(project.id, { enabled: false }));
            }}
          />
          <span className={cn("w-7 text-body", enabled ? "text-fg" : "text-muted")}>{enabled ? "On" : "Off"}</span>
        </div>
      </div>
      {write.error?.key === key && (
        <p role="alert" className="mt-1 text-body text-failed">
          The server did not accept it: <UntrustedText value={write.error.text} max={300} />
        </p>
      )}
      <Disclosure label="Log" open={open} onOpenChange={setOpen} className="mt-1">
        <AutoDeliveryLog target={{ scope: "project", name: project.id }} label={project.name} version={JSON.stringify(entry ?? null)} open={open} />
      </Disclosure>
    </li>
  );
}

// Shows the members that will count and sends exactly them back, so a save in between cannot add one unseen.
function SwitchOnProjectDialog({ project, onDone, onClose }: { project: Project; onDone: (state: AutoDeliveryState) => void; onClose: () => void }) {
  const entry = useFeed((s) => projectEntryOf(s.settings?.auto_delivery, project.id));
  const [candidate, setCandidate] = useState<ProjectBindingCandidate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readAt, setReadAt] = useState<string | null>(entry?.changed_at ?? null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [conflicts, setConflicts] = useState(0);
  const latest = useRef(entry);
  latest.current = entry;
  const again = entry?.enabled === true;
  const load = async () => {
    setError(null);
    try {
      setCandidate(await fetchProjectBinding(project.id));
    } catch (err) {
      setCandidate(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void load();
  });
  const bind = candidate?.bind ?? null;
  const name = candidate?.name ?? project.name;
  return (
    <DeliberateDialog
      title={again ? `Confirm the members of project ${name}?` : `Switch on automatic delivery for project ${name}?`}
      expected={name}
      expectedLabel={
        <>
          Type the project name <span className="font-mono text-fg">{name}</span> to confirm
        </>
      }
      confirmLabel={again ? "Confirm the members" : "Switch on"}
      ready={bind !== null}
      testId="switch-on-dialog"
      retypeAfter={conflicts}
      refusal={refusal && <RefusalNotice refusal={refusal} />}
      onClose={onClose}
      onConfirm={async (typed, person) => {
        if (bind === null) return;
        try {
          onDone(await setProjectDeliveryEnabled(project.id, { enabled: true, confirm: typed, name: person, if_changed_at: readAt, bind }));
        } catch (err) {
          const r = refusalOf(err);
          setRefusal(r);
          if (!r.conflict) return;
          await load();
          setReadAt(latest.current?.changed_at ?? null);
          setConflicts((n) => n + 1);
        }
      }}
    >
      <p className="text-fg">This project then no longer makes a person approve. A run for no project still needs every other project that holds its repo. A member whose own switch is off still waits for a person, and every check still applies.</p>
      <div>
        <p className="font-medium text-fg">Members that will count</p>
        {error !== null ? (
          <Notice>
            Could not read the members: {error}
            <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void load()}>
              Read again
            </Button>
          </Notice>
        ) : candidate === null ? (
          <p className="flex items-center gap-2">
            <SpinnerIcon size={13} /> Reading the members…
          </p>
        ) : bind === null ? (
          <p className="text-fg">{candidate.problem ?? "Nothing can be switched on."}</p>
        ) : (
          <div className="mt-1 space-y-2" data-testid="binding-shown">
            <ul className="list-disc space-y-0.5 pl-5">
              {targets(bind).map((t) => (
                <li key={`${t.scope}:${t.name}`}>
                  <span className="font-mono break-all text-fg">{t.name}</span>
                  {t.scope === "workspace" && " (workspace)"}
                </li>
              ))}
            </ul>
            <p className="text-body">A repo or workspace that joins the project later is not confirmed: its runs for this project, or for no project, wait for a person until someone confirms the members again.</p>
          </div>
        )}
      </div>
    </DeliberateDialog>
  );
}
