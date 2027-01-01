import { BUILTIN_PRESETS, findPreset, MAX_COST_LIMIT_USD, MAX_FIX_ROUNDS, MAX_REVIEW_ROUNDS, Preset, PRESET_LIMITS, presetNameError, presetText, type Project, type RunTemplate } from "@brt/protocol";
import { useInfiniteQuery } from "@tanstack/react-query";
import { CopyIcon, Ellipsis as IconEllipsis } from "lucide-react";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { fetchPresetLog } from "../../api.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { exactTime } from "../../auto-delivery/settings-model.ts";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Section } from "../../components/app/section.tsx";
import { IsolatedText, UntrustedText } from "../../components/app/untrusted.tsx";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui/dropdown-menu.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { presetDiff, presetExtras, presetHoldText, projectsWithDefault, templatesWith } from "../../presets/model.ts";
import { newProjectId } from "../../projects/model.ts";
import { Dialog } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";

type Editing = { from: Preset; id: string | null };
const NEW: Preset = { id: "new", name: "", review: true, fix_rounds: MAX_FIX_ROUNDS, review_rounds: MAX_REVIEW_ROUNDS };

// The presets of the Settings form. Changes go into the form and are stored with its Save, like every other setting.
export function PresetsSection({
  presets,
  projects,
  templates,
  loading,
  placeholder,
  version,
  onChange,
}: {
  presets: readonly Preset[];
  // The ones of the form: they can name a preset.
  projects: readonly Project[];
  templates: readonly RunTemplate[];
  loading: boolean;
  placeholder: ReactNode;
  // Of the saved settings: after a save the change log is read again.
  version: number;
  onChange: (next: Preset[]) => void;
}) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<Preset | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const newButton = useRef<HTMLButtonElement>(null);
  const full = presets.length >= PRESET_LIMITS.saved;
  const copy = (p: Preset) => setEditing({ from: { ...p, name: `${p.name} copy` }, id: null });
  const inProjects = deleting === null ? [] : projectsWithDefault(projects, deleting.id);
  const inTemplates = deleting === null ? [] : templatesWith(templates, deleting.id);
  const names = (list: readonly { name: string }[]) => list.map((x) => `“${x.name}”`).join(", ");

  return (
    <Section
      title="Presets"
      description="How much checking a ticket run gets. Saved presets belong to everybody who can open this page. A preset never turns off a gate."
      actions={
        !loading ? (
          <Button ref={newButton} type="button" variant="outline" size="sm" disabled={full} onClick={() => setEditing({ from: NEW, id: null })}>
            New preset
          </Button>
        ) : undefined
      }
    >
      {loading ? (
        placeholder
      ) : (
        <ul className="divide-y divide-line border-y border-line" aria-label="Presets">
          {[...BUILTIN_PRESETS, ...presets].map((p) => {
            const builtin = findPreset(p.id, undefined) !== undefined;
            const defaultOf = projectsWithDefault(projects, p.id);
            return (
              <li key={p.id} className="flex items-center gap-4 py-3" data-testid="preset-row" data-preset-id={p.id}>
                <div className="min-w-0 flex-1">
                  <p className="text-body font-medium text-fg">
                    <UntrustedText value={p.name} max={PRESET_LIMITS.name} />
                    {builtin && <span className="ml-1 text-body font-normal text-muted"> built in</span>}
                  </p>
                  <p className="text-body text-muted">{presetText(p)}</p>
                  {presetExtras(p).length > 0 && <p className="text-body text-muted [overflow-wrap:anywhere]">With {presetExtras(p).join(", ")}.</p>}
                  {defaultOf.length > 0 && <p className="text-body text-muted [overflow-wrap:anywhere]">Default of {names(defaultOf)}</p>}
                </div>
                {p.id === "verify" ? null : builtin ? (
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Copy the preset ${p.name}`} disabled={full} onClick={() => copy(p)}>
                    <CopyIcon size={14} />
                  </Button>
                ) : (
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Actions for the preset ${p.name}`}>
                        <IconEllipsis className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-40">
                      <DropdownMenuItem onSelect={() => setEditing({ from: p, id: p.id })}>
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={full} onSelect={() => copy(p)}>
                        Copy
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(p)}>
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {full && <p className="text-body text-muted">At most {PRESET_LIMITS.saved} saved presets. Delete one to add another.</p>}
      {!loading && (
        <Disclosure label="Change log" open={logOpen} onOpenChange={setLogOpen}>
          <PresetLog open={logOpen} version={version} />
        </Disclosure>
      )}

      {editing !== null && (
        <PresetEditor
          editing={editing}
          presets={presets}
          onClose={() => setEditing(null)}
          fallbackFocus={() => newButton.current}
          onApply={(next) => {
            onChange(editing.id === null ? [...presets, next] : presets.map((p) => (p.id === next.id ? next : p)));
            setEditing(null);
          }}
        />
      )}

      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent
          onCloseAutoFocus={(e) => {
            if (!newButton.current?.isConnected) return;
            e.preventDefault();
            newButton.current.focus();
          }}
          className="gap-0 rounded-lg border-line-strong bg-pop p-0 shadow-pop sm:max-w-md"
        >
          <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
            <AlertDialogTitle className="text-title [overflow-wrap:anywhere]">
              Delete the preset <UntrustedText value={deleting?.name ?? ""} max={PRESET_LIMITS.name} />?
            </AlertDialogTitle>
          </AlertDialogHeader>
          <div className="px-5 py-4">
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-body text-muted [overflow-wrap:anywhere]">
                {inProjects.length > 0 && (
                  <p className="text-body text-fg [overflow-wrap:anywhere]" data-testid="preset-default-of">
                    It is the default of {inProjects.length === 1 ? "the project" : "the projects"} {names(inProjects)}. {inProjects.length === 1 ? "The project goes" : "They go"} back to “Full”.
                  </p>
                )}
                {inTemplates.length > 0 && (
                  <p className="text-body text-fg [overflow-wrap:anywhere]">
                    {inTemplates.length === 1 ? "The template" : "The templates"} {names(inTemplates)} {inTemplates.length === 1 ? "uses" : "use"} it. The New run form then asks for another preset.
                  </p>
                )}
                <p>Runs that have it keep their own copy. The deletion is stored when you save the settings, and it is for everybody.</p>
              </div>
            </AlertDialogDescription>
            <AlertDialogFooter className="mt-5">
              <AlertDialogCancel variant="ghost" className="text-body">
                Keep the preset
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                className="text-body"
                onClick={() => {
                  if (deleting !== null) onChange(presets.filter((p) => p.id !== deleting.id));
                  setDeleting(null);
                }}
              >
                Delete preset
              </AlertDialogAction>
            </AlertDialogFooter>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}

const presetFullText = (p: Preset) => [presetText(p), presetExtras(p).length > 0 ? `With ${presetExtras(p).join(", ")}.` : ""].join(" ").trim();

function PresetLog({ open, version }: { open: boolean; version: number }) {
  const query = useInfiniteQuery({
    queryKey: ["presets", "log", version],
    queryFn: ({ pageParam }) => fetchPresetLog(pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.next_before ?? undefined,
    enabled: open,
    staleTime: 0,
  });
  const entries = query.data?.pages.flatMap((p) => p.entries) ?? [];
  return (
    <div className="mt-2 space-y-2">
      <Sentence className="text-body text-muted">Newest first. The log does not say who made a change.</Sentence>
      {query.error && <Notice>Could not load the change log: {query.error.message}</Notice>}
      {query.isPending && open ? (
        <p className="flex items-center gap-2 text-body text-muted">
          <SpinnerIcon size={13} /> Loading the change log…
        </p>
      ) : entries.length === 0 && !query.error ? (
        <p className="text-body text-muted">No change yet.</p>
      ) : entries.length > 0 ? (
        <ul className="divide-y divide-line border-y border-line" aria-label="Change log of the presets" data-testid="preset-log">
          {entries.map((e) => (
            <li key={e.seq} className="grid gap-x-4 py-2 text-body sm:grid-cols-[10rem_minmax(0,1fr)]">
              <span className="text-count text-muted tabular-nums">{exactTime(e.at)}</span>
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="text-fg">
                  {e.action === "default" ? (
                    <>
                      Default of <IsolatedText value={e.project?.name ?? "a project"} className="font-medium" /> changed
                    </>
                  ) : (
                    <>
                      <IsolatedText value={e.name} className="font-medium" /> {e.action}
                    </>
                  )}
                </p>
                {e.action === "default" && (
                  <p className="text-body text-muted">
                    <IsolatedText value={e.old_default?.name ?? "none"} /> → <IsolatedText value={e.new_default?.name ?? "none"} className="text-fg" />
                  </p>
                )}
                {e.action === "changed" && (e.old === undefined || e.new === undefined) && <p className="text-body text-muted">The logged values cannot be read.</p>}
                {e.old !== undefined &&
                  e.new !== undefined &&
                  presetDiff(e.old, e.new).map((d) => (
                    <p key={d.field} className="text-body text-muted">
                      {d.field}: <IsolatedText value={d.from} /> → <IsolatedText value={d.to} className="text-fg" />
                    </p>
                  ))}
                {e.action !== "changed" && (e.new ?? e.old) !== undefined && <p className="text-body text-muted">{presetFullText((e.new ?? e.old) as Preset)}</p>}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {query.hasNextPage && (
        <Button type="button" variant="outline" size="sm" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage && <SpinnerIcon size={13} />}
          Show older changes
        </Button>
      )}
    </div>
  );
}

const fieldLabel = "mb-1.5 text-body text-muted";

function PresetEditor({ editing, presets, onClose, onApply, fallbackFocus }: { editing: Editing; presets: readonly Preset[]; onClose: () => void; onApply: (preset: Preset) => void; fallbackFocus: () => HTMLElement | null }) {
  const { from, id } = editing;
  const formId = useId();
  const [name, setName] = useState(from.name);
  const [review, setReview] = useState(from.review);
  const [fixRounds, setFixRounds] = useState(from.fix_rounds);
  // A copy of a preset without a review starts with the review rounds of "Full" when the review is switched on.
  const [reviewRounds, setReviewRounds] = useState(from.review ? from.review_rounds : MAX_REVIEW_ROUNDS);
  const [cost, setCost] = useState(from.max_cost_usd === undefined ? "" : String(from.max_cost_usd));
  const [model, setModel] = useState(from.model ?? "");
  const [reviewModel, setReviewModel] = useState(from.review_model ?? "");
  const [implement, setImplement] = useState(from.implement_instructions ?? "");
  const [reviewer, setReviewer] = useState(from.review_instructions ?? "");
  const [plan, setPlan] = useState(from.plan === true);
  const [tried, setTried] = useState(false);

  const costNumber = cost.trim() === "" ? undefined : Number(cost.trim());
  const tooLong = (text: string, max: number) => (text.trim().length > max ? `Too long: ${text.trim().length} of at most ${max} characters.` : null);
  const nameProblem = id !== null && name.trim() === from.name ? null : presetNameError(name, presets.filter((p) => p.id !== id).map((p) => p.name));
  const errors = {
    name: nameProblem === null ? null : `${nameProblem.charAt(0).toUpperCase()}${nameProblem.slice(1)}.`,
    cost: costNumber === undefined || (Number.isFinite(costNumber) && costNumber > 0 && costNumber <= MAX_COST_LIMIT_USD) ? null : `Write a number above 0 and at most ${MAX_COST_LIMIT_USD}, or leave it empty.`,
    model: tooLong(model, PRESET_LIMITS.model),
    reviewModel: review ? tooLong(reviewModel, PRESET_LIMITS.model) : null,
    implement: tooLong(implement, PRESET_LIMITS.instructions),
    reviewer: review ? tooLong(reviewer, PRESET_LIMITS.instructions) : null,
  };
  const text = (key: string, value: string) => (value.trim() === "" ? {} : { [key]: value.trim() });
  const draft = {
    id: id ?? "new",
    name: name.trim(),
    review,
    fix_rounds: fixRounds,
    review_rounds: review ? reviewRounds : 0,
    ...(costNumber === undefined ? {} : { max_cost_usd: costNumber }),
    ...text("model", model),
    ...text("implement_instructions", implement),
    ...(review ? { ...text("review_model", reviewModel), ...text("review_instructions", reviewer) } : {}),
    ...(plan ? { plan: true } : {}),
  } as Preset;
  const hold = presetHoldText(draft);

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (Object.values(errors).some((x) => x !== null)) return;
    const taken = new Set([...BUILTIN_PRESETS, ...presets].map((p) => p.id));
    onApply(Preset.parse({ ...draft, id: id ?? newProjectId(name.trim(), taken) }));
  };

  // The name error waits for the first try: an empty new form is not wrong yet.
  const hint = (key: keyof typeof errors, words?: string) => {
    const error = key === "name" && !tried ? null : errors[key];
    if (error === null && words === undefined) return null;
    return (
      <FieldHint id={`${formId}-${key}-hint`} error={error !== null} className={error === null ? "text-muted" : ""}>
        {error ?? words}
      </FieldHint>
    );
  };
  const wrong = (key: keyof typeof errors) => ({ "aria-invalid": (key !== "name" || tried) && errors[key] !== null, "aria-describedby": `${formId}-${key}-hint` });
  const rounds = (key: string, label: string, value: number, max: number, set: (n: number) => void, words: string) => (
    <div className="min-w-0">
      <Label htmlFor={`${formId}-${key}`} className={fieldLabel}>
        {label}
      </Label>
      <NativeSelect id={`${formId}-${key}`} wrapperClassName="w-full" value={String(value)} onChange={(e) => set(Number(e.target.value))} aria-describedby={`${formId}-${key}-hint`}>
        {Array.from({ length: max + 1 }, (_, i) => (
          <NativeSelectOption key={i} value={String(i)}>
            {i === 0 ? "0: ask a person at once" : `at most ${i}`}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <FieldHint id={`${formId}-${key}-hint`} className="text-muted">
        {words}
      </FieldHint>
    </div>
  );

  return (
    <Dialog
      title={id === null ? "New preset" : "Edit preset"}
      onClose={onClose}
      fallbackFocus={fallbackFocus}
      wide
      footer={
        <>
          <p className="mb-3 text-body text-muted" aria-live="polite" data-testid="preset-effect">
            {presetText(draft)}
            {hold !== null && review && ` It ${hold}, so a person must approve.`}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-body text-muted">For everybody. Stored with “Save settings” on the page.</p>
            <div className="flex gap-2">
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" form={`${formId}-form`}>
                {id === null ? "Add preset" : "Apply"}
              </Button>
            </div>
          </div>
        </>
      }
    >
      <form id={`${formId}-form`} onSubmit={apply} className="space-y-5" noValidate>
        <div>
          <Label htmlFor={`${formId}-name`} className={fieldLabel}>
            Name
          </Label>
          <Input id={`${formId}-name`} data-autofocus value={name} onChange={(e) => setName(e.target.value)} {...wrong("name")} />
          {hint("name")}
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {rounds("fix", "Fix rounds", fixRounds, MAX_FIX_ROUNDS, setFixRounds, "How often failed gates go back to the session.")}
          <div className="min-w-0">
            <Label htmlFor={`${formId}-cost`} className={fieldLabel}>
              Cost limit in USD (optional)
            </Label>
            <Input id={`${formId}-cost`} className="font-mono" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} {...wrong("cost")} />
            {hint("cost", "The form of a run fills it in instead of the default limit.")}
          </div>
        </div>
        <div>
          <Label htmlFor={`${formId}-model`} className={fieldLabel}>
            Model (optional)
          </Label>
          <Input id={`${formId}-model`} className="font-mono" spellCheck={false} value={model} onChange={(e) => setModel(e.target.value)} {...wrong("model")} />
          {hint("model", "A model of Claude. Used when the form of the run has no model; another agent does not use it.")}
        </div>
        <div>
          <Label htmlFor={`${formId}-implement`} className={fieldLabel}>
            Instructions for the implement session (optional)
          </Label>
          <Textarea id={`${formId}-implement`} className="min-h-20 resize-y" value={implement} onChange={(e) => setImplement(e.target.value)} {...wrong("implement")} />
          {hint("implement", "They cannot change the rules of the run. The evidence shows them; the pull request does not.")}
        </div>
        <Label className="items-start gap-2.5 text-body font-normal text-fg">
          <Checkbox className="mt-0.5" checked={plan} onCheckedChange={(on) => setPlan(on === true)} aria-describedby={`${formId}-plan-hint`} />
          <span className="leading-snug">
            <span className="font-medium">Approve a plan first</span>
            <span id={`${formId}-plan-hint`} className="mt-1 block text-muted">
              Ticks the box in New run, where the person can untick it. A request to the API that says nothing about a plan gets one too. A schedule has a box of its own.
            </span>
          </span>
        </Label>
        <div className="flex items-start gap-3 border-t border-line pt-5">
          <Switch id={`${formId}-review`} checked={review} onCheckedChange={setReview} aria-describedby={`${formId}-review-hint`} />
          <div className="min-w-0">
            <Label htmlFor={`${formId}-review`} className="text-body font-medium text-fg">
              Review
            </Label>
            <p id={`${formId}-review-hint`} className="mt-0.5 text-body text-muted">
              {review ? "A second, read-only session reads the change." : "No session reads the change. A person must approve, also when automatic delivery is on."}
            </p>
          </div>
        </div>
        {review && (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {rounds("review-rounds", "Review rounds", reviewRounds, MAX_REVIEW_ROUNDS, setReviewRounds, "How often blockers of the reviewer go back to the session.")}
              <div className="min-w-0">
                <Label htmlFor={`${formId}-review-model`} className={fieldLabel}>
                  Model of the review (optional)
                </Label>
                <Input id={`${formId}-review-model`} className="font-mono" spellCheck={false} value={reviewModel} onChange={(e) => setReviewModel(e.target.value)} {...wrong("reviewModel")} />
                {hint("reviewModel", "Empty: the model of the run.")}
              </div>
            </div>
            <div>
              <Label htmlFor={`${formId}-reviewer`} className={fieldLabel}>
                Instructions for the reviewer (optional)
              </Label>
              <Textarea id={`${formId}-reviewer`} className="min-h-20 resize-y" value={reviewer} onChange={(e) => setReviewer(e.target.value)} {...wrong("reviewer")} />
              {hint("reviewer", "With them a person must approve, because they can make the review less careful.")}
            </div>
          </>
        )}
      </form>
    </Dialog>
  );
}
