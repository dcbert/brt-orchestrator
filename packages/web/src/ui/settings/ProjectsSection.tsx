import { BUILTIN_PRESETS, findPreset, FULL_PRESET, OTHER_PROJECT, PROJECT_COLOURS, projectMemberError, projectNameError, type AutoDeliverySettings, type Preset, type Project, type Settings } from "@brt/protocol";
import { Ellipsis as IconEllipsis } from "lucide-react";
import { lazy, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { elsewhereText, guardedChanges, heldMembers, heldText, looseningRemovals, memberText, membersText, type GuardedChange } from "../../auto-delivery/projects.ts";
import { cleanText } from "../../auto-delivery/text.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Section } from "../../components/app/section.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui/dropdown-menu.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { cn } from "../../lib/utils.ts";
import { COST_NOTE, costText, type PeriodCost } from "../../projects/cost.ts";
import { colourName, defaultFor, holdersOf, limitState, markClass, move, newProjectId, slotLimitError, type MemberKind } from "../../projects/model.ts";
import { Dialog } from "../shared/Dialog.tsx";
import { Hint } from "../shared/Hint.tsx";
import { LazyBoundary } from "../shared/LazyBoundary.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";

const GuardedChangeDialog = lazy(() => import("../auto-delivery/GuardedChangeDialog.tsx"));

export const NOT_REPORTED = "not reported by any machine";
const DEFAULT_TEXT = "Default for runs started without a choice";

function ProjectDot({ colour, className }: { colour: string; className?: string }) {
  return <span aria-hidden="true" className={cn("inline-block size-2.5 shrink-0 rounded-full", markClass(colour), className)} />;
}

// The projects of the Settings form. Changes go into the form and are stored with its Save, like every other setting.
export function ProjectsSection({
  projects,
  repos,
  workspaces,
  loading,
  onChange,
  placeholder,
  working,
  costs,
  costsAsOf,
  auto,
  stored,
  version,
  onGuarded,
  presets,
}: {
  // The saved presets of the form.
  presets: readonly Preset[];
  projects: readonly Project[];
  // The automatic delivery setting and the projects as saved: what leaves a saved project while it is switched on needs
  // a confirmation of its own.
  auto: AutoDeliverySettings | undefined;
  stored: readonly Project[];
  // The version the form started from.
  version: number;
  // A confirmed change is stored: the settings of the server now.
  onGuarded: (change: GuardedChange, settings: Settings) => void;
  // What the machines report now.
  repos: readonly string[];
  workspaces: readonly string[];
  loading: boolean;
  onChange: (next: Project[]) => void;
  placeholder: ReactNode;
  // Per project id: the runs that hold a slot now (projectLoads).
  working: ReadonlyMap<string, number>;
  // Per saved project id and "other": the cost of the last 7 and 30 days. Absent until every run is known.
  costs?: ReadonlyMap<string, PeriodCost> | undefined;
  // The time of the last frame while the feed reconnects: the costs are of then.
  costsAsOf?: string | null;
}) {
  const [editing, setEditingState] = useState<Project | "new" | null>(null);
  // The row whose name gets the focus back when the editor closes and its opener is gone.
  const lastApplied = useRef<string | null>(null);
  const setEditing = (next: Project | "new" | null) => {
    if (next !== null) lastApplied.current = next === "new" ? null : next.id;
    setEditingState(next);
  };
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [confirming, setConfirming] = useState<GuardedChange | null>(null);
  const guarded = loading ? [] : guardedChanges(looseningRemovals(auto, stored, projects));
  const newButton = useRef<HTMLButtonElement>(null);
  const reported = { repos: new Set(repos), workspaces: new Set(workspaces) };
  const withCost = !loading && [...projects.map((p) => p.id), OTHER_PROJECT].some((id) => costText(costs?.get(id)) !== null);
  const stale = withCost && costsAsOf != null;
  const unreported = (p: Project) => p.repos.filter((r) => !reported.repos.has(r)).length + p.workspaces.filter((w) => !reported.workspaces.has(w)).length;

  return (
    <Section
      title="Projects"
      description={
        <>
          A project is a named group of repos and workspaces. A repo or workspace can be in several projects.
          {withCost && ` ${COST_NOTE}`}
          {stale && <span data-testid="project-cost-stale"> Reconnecting. Costs as of {costsAsOf}.</span>}
        </>
      }
      actions={
        !loading && projects.length > 0 ? (
          <Button ref={newButton} type="button" variant="outline" size="sm" onClick={() => setEditing("new")}>
            New project
          </Button>
        ) : undefined
      }
    >
      {loading ? (
        placeholder
      ) : projects.length === 0 ? (
        <div className="text-body text-muted">
          <Sentence>No project yet. Every run is in “Other”.</Sentence>
          <Button ref={newButton} type="button" variant="outline" size="sm" className="mt-3" onClick={() => setEditing("new")}>
            New project
          </Button>
        </div>
      ) : (
        <ul className="divide-y divide-line border-y border-line" aria-label="Projects">
          {projects.map((p, i) => {
            const members = [...p.repos, ...p.workspaces.map((w) => `${w} (workspace)`)];
            const missing = unreported(p);
            const first = defaultFor(projects, p);
            return (
              <li key={p.id} className="flex items-center gap-4 py-3" data-testid="project-row" data-project-id={p.id}>
                <ProjectDot colour={p.colour} />
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="max-w-full truncate rounded-sm text-left text-body font-medium text-fg hover:text-ink"
                    onClick={() => setEditing(p)}
                    aria-label={`Edit the project ${p.name}`}
                  >
                    <UntrustedText value={p.name} max={60} />
                  </button>
                  <p className="truncate text-body text-muted">
                    {members.length === 0 ? "No repo or workspace yet" : members.join(", ")}
                  </p>
                  {(missing > 0 || first.length > 0 || p.slot_limit !== undefined || p.default_preset !== undefined) && (
                    <p className="flex flex-wrap gap-x-3 text-body text-muted">
                      {p.slot_limit !== undefined && <SlotLimitNote limit={p.slot_limit} working={working.get(p.id) ?? 0} />}
                      <DefaultPresetNote id={p.default_preset} presets={presets} />
                      {first.length > 0 && (
                        <Hint text={`${DEFAULT_TEXT}: ${first.join(", ")}. The first project in this list that holds a repo or workspace is its default.`}>
                          <span tabIndex={0} className="rounded-sm">
                            Default for {first.join(", ")}
                          </span>
                        </Hint>
                      )}
                      {missing > 0 && <span>{missing} {NOT_REPORTED}</span>}
                    </p>
                  )}
                  <CostNote period={costs?.get(p.id)} stale={stale} />
                  <HeldRowNote auto={auto} project={p} projects={projects} />
                </div>
                <RowMenu
                  name={p.name}
                  first={i === 0}
                  last={i === projects.length - 1}
                  onEdit={() => setEditing(p)}
                  onMove={(by) => onChange(move(projects, i, by))}
                  onDelete={() => {
                    const change = guardedChanges(looseningRemovals(auto, stored, projects.filter((x) => x.id !== p.id))).find((c) => c.project.id === p.id);
                    if (change === undefined) setDeleting(p);
                    else setConfirming(change);
                  }}
                />
              </li>
            );
          })}
        </ul>
      )}
      {guarded.length > 0 && (
        <Notice tone="warning" className="mt-3">
          <p className="font-medium">{guarded.length === 1 ? "One change needs" : `${guarded.length} changes need`} a confirmation before you can save.</p>
          <ul className="mt-2 w-full space-y-2" aria-label="Changes that need a confirmation" data-testid="guarded-changes">
            {guarded.map((c) => (
              <li key={`${c.project.id} ${c.member?.scope ?? ""} ${c.member?.name ?? ""}`} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">
                  {c.member === null ? `Deleting the project ${c.project.name}` : `Removing ${memberText(c.member)} from the project ${c.project.name}`} can make delivery less strict, because automatic delivery is on for {membersText(c.on)}.
                </span>
                <span className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => {
                      onChange(keepGuarded(projects, stored, c));
                      newButton.current?.focus();
                    }}>
                    {c.member === null ? "Keep the project" : "Keep it"}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(c)}>
                    Confirm…
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {!loading && projects.length > 0 && <CostNote period={costs?.get(OTHER_PROJECT)} stale={stale} lead="Other (runs in no project): cost" className="mt-2" />}

      {confirming !== null && (
        <LazyBoundary what="The confirmation" fallback={null}>
          <GuardedChangeDialog
            change={confirming}
            version={version}
            fallbackFocus={() => newButton.current}
            onDone={(settings) => {
              onGuarded(confirming, settings);
              setConfirming(null);
            }}
            onClose={() => setConfirming(null)}
          />
        </LazyBoundary>
      )}

      {editing !== null && (
        <ProjectEditor
          presets={presets}
          auto={auto}
          stored={stored}
          project={editing === "new" ? null : editing}
          projects={projects}
          repos={repos}
          workspaces={workspaces}
          onClose={() => setEditing(null)}
          fallbackFocus={() => (lastApplied.current === null ? newButton.current : document.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(lastApplied.current)}"] button`))}
          onApply={(next) => {
            lastApplied.current = next.id;
            const at = projects.findIndex((p) => p.id === next.id);
            onChange(at < 0 ? [...projects, next] : projects.map((p) => (p.id === next.id ? next : p)));
            setEditing(null);
          }}
        />
      )}

      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent
          onCloseAutoFocus={(e) => {
            const target = newButton.current;
            if (!target?.isConnected) return;
            e.preventDefault();
            target.focus();
          }}
          className="gap-0 rounded-lg border-line-strong bg-pop p-0 shadow-pop sm:max-w-md"
        >
          <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
            <AlertDialogTitle className="text-title [overflow-wrap:anywhere]">
              Delete the project <UntrustedText value={deleting?.name ?? ""} max={60} />?
            </AlertDialogTitle>
          </AlertDialogHeader>
          <div className="px-5 py-4">
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-body text-muted">
                <p>Its runs move to the next project that holds their repo or workspace, or to “Other”. No run, repo or setting is removed.</p>
                <p>
                  The deletion is stored when you save the settings. A new project can take the name again, not the id{" "}
                  <span className="font-mono text-fg">{deleting?.id}</span>.
                </p>
              </div>
            </AlertDialogDescription>
            <AlertDialogFooter className="mt-5">
              <AlertDialogCancel variant="ghost" className="text-body">
                Keep the project
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                className="text-body"
                onClick={() => {
                  if (deleting !== null) onChange(projects.filter((p) => p.id !== deleting.id));
                  setDeleting(null);
                }}
              >
                Delete project
              </AlertDialogAction>
            </AlertDialogFooter>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}

// The change taken back: the member, or the project, is in the form again.
export function keepGuarded(projects: readonly Project[], stored: readonly Project[], { project, member }: GuardedChange): Project[] {
  const at = stored.findIndex((p) => p.id === project.id);
  const back = stored[at];
  if (member !== null) {
    const kind = member.scope === "repo" ? "repos" : "workspaces";
    // In the saved order, so taking everything back leaves nothing to save.
    const add = (list: readonly string[]) => [...(back?.[kind] ?? []).filter((x) => x === member.name || list.includes(x)), ...list.filter((x) => back?.[kind].includes(x) !== true)];
    return projects.map((p) => (p.id === project.id ? { ...p, [kind]: add(p[kind]) } : p));
  }
  return back === undefined ? [...projects] : [...projects.slice(0, at), back, ...projects.slice(at)];
}

function HeldRowNote({ auto, project, projects }: { auto: AutoDeliverySettings | undefined; project: Project; projects: readonly Project[] }) {
  const held = heldMembers(auto, project);
  if (held.length === 0) return null;
  return (
    <p className="text-body text-fg [overflow-wrap:anywhere] mt-1" data-testid="project-holds">
      Automatic delivery is on for {membersText(held)}, but {held.length === 1 ? "its" : "their"} runs started for this project, or for no project, wait for a person.{elsewhereText(auto, projects, project.id, held)}
    </p>
  );
}

function CostNote({ period, stale, lead = "Cost:", className }: { period: PeriodCost | undefined; stale: boolean; lead?: string; className?: string }) {
  const shown = costText(period);
  if (shown === null) return null;
  return (
    <p className={cn("text-body text-muted", className)} data-testid="project-cost" data-stale={stale ? "" : undefined}>
      <span aria-hidden="true">
        {lead} {shown}
      </span>
      <span className="sr-only">
        {lead} {costText(period, "about ")}
      </span>
    </p>
  );
}

function DefaultPresetNote({ id, presets }: { id: string | undefined; presets: readonly Preset[] }) {
  if (id === undefined || id === FULL_PRESET.id) return null;
  const preset = findPreset(id, presets);
  if (preset === undefined)
    return (
      <span className="inline-flex items-center gap-1.5 text-fg">
        <Mark kind="need" />
        Its default preset cannot be found: “Full” is used
      </span>
    );
  return (
    <span>
      Default preset: <UntrustedText value={preset.name} max={60} />
    </span>
  );
}

function SlotLimitNote({ limit, working }: { limit: number; working: number }) {
  const where = limitState(working, limit);
  return (
    <span className={where === "under" ? undefined : "text-fg"}>
      {working} run{working === 1 ? "" : "s"} working, {where} the limit of {limit}
    </span>
  );
}

function RowMenu({ name, first, last, onEdit, onMove, onDelete }: { name: string; first: boolean; last: boolean; onEdit: () => void; onMove: (by: -1 | 1) => void; onDelete: () => void }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={`Actions for ${name}`}>
          <IconEllipsis className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem onSelect={onEdit}>
          Edit
        </DropdownMenuItem>
        <DropdownMenuItem disabled={first} onSelect={() => onMove(-1)}>
          Move up
        </DropdownMenuItem>
        <DropdownMenuItem disabled={last} onSelect={() => onMove(1)}>
          Move down
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={onDelete}>
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProjectEditor({
  project,
  projects,
  repos,
  workspaces,
  onClose,
  onApply,
  fallbackFocus,
  auto,
  stored,
  presets,
}: {
  presets: readonly Preset[];
  auto: AutoDeliverySettings | undefined;
  stored: readonly Project[];
  project: Project | null;
  projects: readonly Project[];
  repos: readonly string[];
  workspaces: readonly string[];
  onClose: () => void;
  onApply: (project: Project) => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const nameId = useId();
  const [name, setName] = useState(project?.name ?? "");
  const [colour, setColour] = useState<string>(project?.colour ?? PROJECT_COLOURS[projects.length % PROJECT_COLOURS.length] ?? "blue");
  const [members, setMembers] = useState({ repos: project?.repos ?? [], workspaces: project?.workspaces ?? [] });
  const [limitText, setLimitText] = useState(project?.slot_limit === undefined ? "" : String(project.slot_limit));
  const [preset, setPreset] = useState(project?.default_preset ?? FULL_PRESET.id);
  const [tried, setTried] = useState(false);
  const [extraOpen, setExtraOpen] = useState(false);
  const [extra, setExtra] = useState("");
  const [extraKind, setExtraKind] = useState<MemberKind>("repos");
  const [extraError, setExtraError] = useState<string | null>(null);

  const others = projects.filter((p) => p.id !== project?.id);
  const unchangedName = project !== null && name.trim() === project.name;
  const nameError = unchangedName ? null : projectNameError(name, others.map((p) => p.name));
  const limitError = slotLimitError(limitText);
  const draft: Project = {
    id: project?.id ?? "",
    name: name.trim(),
    colour,
    repos: members.repos,
    workspaces: members.workspaces,
    ...(limitError === null && limitText.trim() !== "" ? { slot_limit: Number(limitText.trim()) } : {}),
    // "Full" is what a project without a default has.
    ...(preset === FULL_PRESET.id ? {} : { default_preset: preset }),
  };
  const held = heldMembers(auto, draft);
  const leaving = guardedChanges(looseningRemovals(auto, stored.filter((p) => p.id === draft.id), [draft]));
  // The list as it would be: this project in its place, a new one at the end.
  const after = project === null ? [...projects, draft] : projects.map((p) => (p.id === project.id ? draft : p));
  const listed = (kind: MemberKind, reported: readonly string[]) => [...new Set([...reported, ...members[kind]])].sort();
  const reportedSet = { repos: new Set(repos), workspaces: new Set(workspaces) };

  const toggle = (kind: MemberKind, item: string, on: boolean) =>
    setMembers((m) => ({ ...m, [kind]: on ? (m[kind].includes(item) ? m[kind] : [...m[kind], item]) : m[kind].filter((x) => x !== item) }));

  const addExtra = () => {
    const value = extra.trim();
    const error = value === "" ? "Write a name." : projectMemberError(extraKind, value);
    if (error !== null) {
      setExtraError(value === "" ? error : `This name ${error}.`);
      return;
    }
    toggle(extraKind, value, true);
    setExtra("");
    setExtraError(null);
  };

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (nameError !== null || limitError !== null) return;
    const id = project?.id ?? newProjectId(name.trim(), new Set(projects.map((p) => p.id)));
    onApply({ ...draft, id });
  };

  const group = (kind: MemberKind, title: string, reported: readonly string[]) => {
    const items = listed(kind, reported);
    return (
      <fieldset className="space-y-2">
        <legend className="mb-2 text-body font-medium text-muted">{title}</legend>
        {items.length === 0 ? (
          <p className="text-body text-muted">{kind === "repos" ? "No machine reports a repo yet." : "No machine reports a workspace yet."}</p>
        ) : (
          <ul className="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
            {items.map((item, index) => {
              const checked = members[kind].includes(item);
              const holders = holdersOf(after, kind, item);
              const id = `${nameId}-${kind}-${index}`;
              const notes = [
                ...(reportedSet[kind].has(item) ? [] : [NOT_REPORTED]),
                ...(checked && holders.length > 1 ? [`${DEFAULT_TEXT}: ${holders[0]?.name || "this project"}`] : []),
                ...(!checked && holders.length > 0 ? [`In ${holders.map((h) => h.name).join(", ")}`] : []),
              ];
              return (
                <li key={item} className="flex items-start gap-2">
                  <Checkbox id={id} className="mt-0.5" checked={checked} onCheckedChange={(on) => toggle(kind, item, on === true)} aria-describedby={notes.length > 0 ? `${id}-notes` : undefined} />
                  <div className="min-w-0">
                    <Label htmlFor={id} className="font-mono text-body font-normal break-all text-fg">
                      <UntrustedText value={item} max={60} />
                    </Label>
                    {notes.length > 0 && (
                      <p id={`${id}-notes`} className="text-body text-muted">
                        {notes.join(" · ")}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
    );
  };

  return (
    <Dialog
      title={project === null ? "New project" : "Edit project"}
      onClose={onClose}
      fallbackFocus={fallbackFocus}
      wide
      footer={
        <>
          <div aria-live="polite" className="mb-3 space-y-2 empty:hidden">
            {held.length > 0 && (
              <Notice tone="warning" live={false}>
                <p data-testid="project-holds-warning">{heldText(auto, draft, held, after)}</p>
              </Notice>
            )}
            {leaving.length > 0 && (
              <Notice tone="warning" live={false}>
                <p data-testid="project-leaving-warning">
                  Automatic delivery is on for {membersText(leaving.flatMap((c) => c.on))}. Taking a member that is on out of the project can make delivery less strict, so it needs a confirmation after you apply this.
                </p>
              </Notice>
            )}
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="text-body text-muted">Stored with “Save settings” on the page.</p>
            <div className="flex gap-2">
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" form={`${nameId}-form`}>
                {project === null ? "Add project" : "Apply"}
              </Button>
            </div>
          </div>
        </>
      }
    >
      <form id={`${nameId}-form`} onSubmit={apply} className="space-y-5" noValidate>
        <div>
          <Label htmlFor={nameId} className="mb-1.5 text-body text-muted">
            Name
          </Label>
          <Input
            id={nameId}
            data-autofocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={tried && nameError !== null}
            {...(tried && nameError !== null ? { "aria-describedby": `${nameId}-error` } : {})}
          />
          {tried && nameError !== null && (
            <FieldHint id={`${nameId}-error`} error>
              {nameError.charAt(0).toUpperCase() + nameError.slice(1)}.
            </FieldHint>
          )}
        </div>
        <div>
          <p id={`${nameId}-colour`} className="mb-1.5 text-body font-medium text-muted">
            Colour: <span className="text-fg">{colourName(colour)}</span>
          </p>
          <ToggleGroup type="single" variant="outline" size="sm" value={colour} onValueChange={(v) => v !== "" && setColour(v)} aria-labelledby={`${nameId}-colour`}>
            {PROJECT_COLOURS.map((c) => (
              <ToggleGroupItem key={c} value={c} aria-label={colourName(c)} className="px-2.5">
                <ProjectDot colour={c} className="size-3" />
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        <div>
          <Label htmlFor={`${nameId}-limit`} className="mb-1.5 text-body text-muted">
            Slot limit
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id={`${nameId}-limit`}
              className="h-8 w-20 font-mono text-body"
              inputMode="numeric"
              value={limitText}
              onChange={(e) => setLimitText(e.target.value)}
              aria-invalid={tried && limitError !== null}
              aria-describedby={`${nameId}-limit-hint`}
            />
            <FieldHint id={`${nameId}-limit-hint`} error={tried && limitError !== null} className="mt-0">
              {tried && limitError !== null ? limitError : "At most this many runs of the project work at the same time, on all machines. Empty: no limit."}
            </FieldHint>
          </div>
        </div>
        <div>
          <Label htmlFor={`${nameId}-preset`} className="mb-1.5 text-body text-muted">
            Default preset
          </Label>
          <NativeSelect id={`${nameId}-preset`} wrapperClassName="w-full" value={preset} onChange={(e) => setPreset(e.target.value)} aria-describedby={`${nameId}-preset-hint`}>
            {findPreset(preset, presets) === undefined && <NativeSelectOption value={preset}>a preset that cannot be found</NativeSelectOption>}
            {[...BUILTIN_PRESETS, ...presets].map((p) => (
              <NativeSelectOption key={p.id} value={p.id}>
                {cleanText(p.name)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldHint id={`${nameId}-preset-hint`} className="text-muted">
            The New run form starts with it for ticket runs of this project. A run started over the API without a preset is “Full”.
          </FieldHint>
        </div>
        {group("repos", "Repos", repos)}
        {group("workspaces", "Workspaces", workspaces)}
        <Disclosure label="Add a name that no machine reports" open={extraOpen} onOpenChange={setExtraOpen}>
          <div className="mt-2 flex flex-wrap items-start gap-2">
            <NativeSelect size="sm" aria-label="Kind of name" value={extraKind} onChange={(e) => setExtraKind(e.target.value as MemberKind)}>
              <NativeSelectOption value="repos">Repo</NativeSelectOption>
              <NativeSelectOption value="workspaces">Workspace</NativeSelectOption>
            </NativeSelect>
            <div className="min-w-48 flex-1">
              <Input
                aria-label="Name of the repo or workspace"
                className="h-8 font-mono"
                value={extra}
                onChange={(e) => setExtra(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  addExtra();
                }}
                aria-invalid={extraError !== null}
                {...(extraError !== null ? { "aria-describedby": `${nameId}-extra-error` } : {})}
              />
              {extraError !== null && (
                <FieldHint id={`${nameId}-extra-error`} error>
                  {extraError}
                </FieldHint>
              )}
            </div>
            <Button type="button" variant="outline" size="sm" onClick={addExtra}>
              Add
            </Button>
          </div>
        </Disclosure>
      </form>
    </Dialog>
  );
}
