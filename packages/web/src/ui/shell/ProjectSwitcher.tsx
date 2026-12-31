import { OTHER_PROJECT, projectIdOf, type Project, type Run } from "@brt/protocol";
import { BellOffIcon, ChevronsUpDownIcon, EyeIcon, LayersIcon } from "lucide-react";
import { useId, useRef, useState, type MouseEvent } from "react";
import { cleanText } from "../../auto-delivery/text.ts";
import { MarkCount } from "../../components/app/mark.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu.tsx";
import { Label } from "../../components/ui/label.tsx";
import { count } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { ALL_PROJECTS, withProject } from "../../projects/focus.ts";
import { markClass } from "../../projects/model.ts";
import { setProjectMuted, useMutedProjects } from "../../projects/mute.ts";
import { notifyEnabled } from "../../notify.ts";
import { navigate, NEEDS_YOU_HREF, SETTINGS_HREF } from "../../route.ts";
import { Dialog } from "../shared/Dialog.tsx";
import { Notice } from "../shared/Notice.tsx";
import { dismissMissingFocus, switchFocus, useFocusScope, useProjectFocus } from "./useProjectFocus.ts";

// The dot of a project; "Other" gets a ring. Never alone: the name is next to it or read by screen readers.
export function ProjectMark({ project, className }: { project: Project | null; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2.5 shrink-0 rounded-full", project ? markClass(project.colour) : "border border-control", className)}
      data-slot="project-mark"
    />
  );
}

// A name a person typed, cleaned and cut by the line it sits on. The full name is in the switcher.
export function ProjectName({ project, className }: { project: Project | null; className?: string }) {
  return <bdi className={cn("inline-block max-w-full min-w-0 truncate align-bottom", className)}>{project ? cleanText(project.name) : "Other"}</bdi>;
}

const projectFor = (run: Run, projects: readonly Project[]): Project | null => {
  const id = projectIdOf(run, projects);
  return id === OTHER_PROJECT ? null : (projects.find((p) => p.id === id) ?? null);
};

// Mark and name of a run's project, for a card or a row while "All projects" is in focus. Nothing otherwise.
export function useRunProject(): ((run: Run) => Project | null) | null {
  const { projects, focus } = useProjectFocus();
  if (projects.length === 0 || focus !== ALL_PROJECTS) return null;
  return (run) => projectFor(run, projects);
}

function NeedsCount({ n }: { n: number }) {
  if (n === 0) return null;
  return (
    <span className="ml-auto pl-2">
      <MarkCount kind="need" n={count(n)} words={n === 1 ? "needs you" : "need you"} />
    </span>
  );
}

// Not by colour: an icon, and words for screen readers.
function MutedMark() {
  return (
    <>
      <BellOffIcon className="mt-0.5 size-3.5 text-muted" aria-hidden="true" data-slot="project-muted" />
      <span className="sr-only">, notifications muted</span>
    </>
  );
}

// The list of projects to mute, in a dialog: it fits a phone, and each row has a real check box.
function MuteDialog({ projects, onClose, fallbackFocus }: { projects: readonly Project[]; onClose: () => void; fallbackFocus: () => HTMLElement | null }) {
  const muted = useMutedProjects(projects);
  const [failed, setFailed] = useState(false);
  const baseId = useId();
  return (
    <Dialog
      title="Mute notifications"
      onClose={onClose}
      fallbackFocus={fallbackFocus}
      footer={
        <div className="flex justify-end">
          <Button type="button" onClick={onClose} data-autofocus>
            Done
          </Button>
        </div>
      }
    >
      <p className="text-body text-muted">A muted project gives no browser notification in this browser. Its runs still count in the app.</p>
      {!notifyEnabled() && (
        <p className="mt-2 text-body text-muted" data-testid="mute-notify-off">
          Browser notifications are off in this browser. Turn them on in{" "}
          <a href={SETTINGS_HREF} onClick={onClose} className="link">
            Settings, Browser notifications
          </a>
          .
        </p>
      )}
      {failed && <Notice className="mt-3">The mute could not be saved in this browser: its storage is blocked.</Notice>}
      <ul className="mt-3 space-y-2" aria-label="Projects">
        {projects.map((p, i) => {
          const id = `${baseId}-${i}`;
          return (
            <li key={p.id} className="flex items-start gap-2">
              <Checkbox id={id} className="mt-0.5" checked={muted.has(p.id)} onCheckedChange={(on) => setFailed(!setProjectMuted(p.id, on === true, projects))} />
              <Label htmlFor={id} className="flex min-w-0 items-start gap-2 text-body font-normal text-fg">
                <ProjectMark project={p} className="mt-1" />
                <bdi className="min-w-0 [overflow-wrap:anywhere]">{cleanText(p.name)}</bdi>
              </Label>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

// One quiet control in the top bar: the project in focus, and the list to change it.
export function ProjectSwitcher() {
  const scope = useFocusScope();
  const { projects, focus, project, needsBy, runsBy } = scope;
  const muted = useMutedProjects(projects);
  const [muting, setMuting] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (projects.length === 0) return null;
  const everywhere = [...needsBy.values()].reduce((a, b) => a + b, 0);
  const label = focus === ALL_PROJECTS ? "All projects" : project ? cleanText(project.name) : "Other";
  const mark = focus === ALL_PROJECTS ? <LayersIcon size={15} className="shrink-0 text-muted" aria-hidden="true" /> : <ProjectMark project={project} />;
  const showOther = (runsBy.get(OTHER_PROJECT) ?? 0) > 0 || focus === OTHER_PROJECT;

  const trigger = (
    <DropdownMenuTrigger asChild>
      <Button ref={triggerRef} type="button" variant="ghost" className="min-w-0 shrink justify-start gap-2 px-2 max-sm:max-w-full" data-testid="project-switcher">
        <span className="sr-only">Project: </span>
        {mark}
        <bdi className="min-w-0 truncate">{label}</bdi>
        <ChevronsUpDownIcon size={14} className="shrink-0 text-muted" aria-hidden="true" />
        <span className="sr-only">. Change the project</span>
      </Button>
    </DropdownMenuTrigger>
  );

  return (
    <>
      <DropdownMenu>
        {trigger}
        <DropdownMenuContent align="start" side="bottom" className="w-72" data-testid="project-menu">
          <DropdownMenuItem className="text-body" onSelect={() => navigate(NEEDS_YOU_HREF)}>
            <EyeIcon className="size-4 text-muted" aria-hidden="true" />
            Needs you everywhere
            <NeedsCount n={everywhere} />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup value={focus} onValueChange={(next) => switchFocus(next)} aria-label="Project in focus">
            <DropdownMenuRadioItem value={ALL_PROJECTS} className="text-body">
              All projects
            </DropdownMenuRadioItem>
            {projects.map((p) => (
              <DropdownMenuRadioItem key={p.id} value={p.id} className="items-start text-body" textValue={cleanText(p.name)}>
                <ProjectMark project={p} className="mt-1.5" />
                <bdi className="min-w-0 flex-1 [overflow-wrap:anywhere]">{cleanText(p.name)}</bdi>
                {muted.has(p.id) && <MutedMark />}
                <NeedsCount n={needsBy.get(p.id) ?? 0} />
              </DropdownMenuRadioItem>
            ))}
            {showOther && (
              <DropdownMenuRadioItem value={OTHER_PROJECT} className="text-body" textValue="Other">
                <ProjectMark project={null} />
                <span className="flex-1">Other</span>
                <NeedsCount n={needsBy.get(OTHER_PROJECT) ?? 0} />
              </DropdownMenuRadioItem>
            )}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-body" onSelect={() => setMuting(true)} data-testid="project-mute">
            <BellOffIcon className="size-4 text-muted" aria-hidden="true" />
            Mute notifications…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {muting && <MuteDialog projects={projects} onClose={() => setMuting(false)} fallbackFocus={() => triggerRef.current} />}
    </>
  );
}

// One line when a link or the remembered focus names a project that does not exist now.
export function MissingFocusNote() {
  const { missing, missingName } = useProjectFocus();
  if (missing === null) return null;
  return (
    <div role="status" className="flex min-h-9 shrink-0 items-center gap-2 border-t border-line bg-floor px-6 text-body text-fg max-sm:px-4" data-testid="project-missing">
      <span className="min-w-0 truncate">
        The project{" "}
        {missingName !== null ? <UntrustedText value={missingName} max={40} className="text-fg" /> : <UntrustedText value={missing} max={40} className="font-mono text-fg" />} does
        not exist. Showing all projects.
      </span>
      <Button type="button" variant="ghost" size="xs" className="ml-auto text-body font-normal" onClick={dismissMissingFocus}>
        Dismiss
      </Button>
    </div>
  );
}

// The run header's project. A run of another project than the one in focus says so, with a link that moves the focus.
export function RunProject({ run }: { run: Run }) {
  const { projects, focus } = useProjectFocus();
  if (projects.length === 0) return null;
  const id = projectIdOf(run, projects);
  const project = projects.find((p) => p.id === id) ?? null;
  const elsewhere = focus !== ALL_PROJECTS && focus !== id;
  const href = withProject(window.location.hash, id);
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    switchFocus(id);
  };
  return (
    <div className="flex min-w-0 items-center gap-1.5" data-testid="run-project">
      <dt className="sr-only">Project</dt>
      <dd className="flex min-w-0 items-center gap-1.5">
        <ProjectMark project={project} />
        {elsewhere ? (
          <a href={href} onClick={go} className="min-w-0 text-fg underline decoration-control underline-offset-2 hover:decoration-fg" data-testid="run-project-link">
            In {project ? "project " : ""}
            <bdi className="[overflow-wrap:anywhere]">{project ? cleanText(project.name) : "Other"}</bdi>
          </a>
        ) : (
          <UntrustedText value={project ? project.name : "Other"} max={60} className="text-fg" />
        )}
      </dd>
    </div>
  );
}
