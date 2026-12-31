import { BUILTIN_PRESETS, isTimeZone, LOW_COST_LIMIT_NOTE, MAX_COST_LIMIT_USD, projectsHolding, SCHEDULE_LIMITS, ScheduleInput, type Schedule, type ScheduleHistoryEntry, type ScheduleOutcome, type Settings } from "@brt/protocol";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { createSchedule, deleteSchedule, fetchScheduleHistory, fetchSchedules, HttpError, replaceSchedule, runSchedule, switchSchedule } from "../../api.ts";
import { useNow } from "../../feed/react.tsx";
import { agoLong, sentence } from "../../format.ts";
import { runHref } from "../../route.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { List } from "../../components/app/list.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Section } from "../../components/app/section.tsx";
import { IsolatedText, UntrustedText } from "../../components/app/untrusted.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { Dialog, useReturnFocus } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const REFRESH_MS = 10_000;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function daysText(days: readonly number[]): string {
  const text = days.join("");
  if (text === "1234567") return "every day";
  if (text === "12345") return "Monday to Friday";
  return days.map((day) => DAYS[day - 1]).join(", ");
}

// The year only when it is not this one. A zone that this browser does not know shows the time in UTC.
function dateIn(iso: string, zone: string): string {
  const known = isTimeZone(zone);
  const date = new Date(iso);
  const year = date.getUTCFullYear() === new Date().getUTCFullYear() ? {} : { year: "numeric" as const };
  const text = new Intl.DateTimeFormat("en-GB", { timeZone: known ? zone : "UTC", weekday: "short", day: "numeric", month: "short", ...year, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  return known ? text : `${text} UTC`;
}

const OUTCOME: Record<ScheduleOutcome, string> = {
  checking: "Checking for tickets",
  started: "Started",
  nothing_new: "Nothing new",
  skipped: "Skipped",
  missed: "Missed",
  failed: "Failed",
  paused: "Switched off",
  interrupted: "Interrupted",
};
const HELD: ReadonlySet<ScheduleOutcome> = new Set(["skipped", "missed", "failed", "paused", "interrupted"]);

// The schedules of the server. Every action here is sent at once, not with "Save settings".
export function SchedulesSection({ settings, repos }: { settings: Settings; repos: string[] }) {
  const [list, setList] = useState<Schedule[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // "new", or the schedule that is edited.
  const [form, setForm] = useState<Schedule | "new" | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await fetchSchedules());
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof HttpError && err.status === 404 ? "This server is older than the page and has no schedules. Update the server." : message(err));
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <Section
      title="Schedules"
      description="Start runs for the tickets with a label at set times. A person approves every one of these runs."
      actions={
        list !== null && (
          <Button type="button" variant={list.length === 0 ? "default" : "outline"} disabled={list.length >= SCHEDULE_LIMITS.schedules} onClick={() => setForm("new")}>
            New schedule
          </Button>
        )
      }
    >
      {loadError !== null && <Notice>{loadError}</Notice>}
      {list === null && loadError === null && <Skeleton className="h-16 w-full" aria-label="Loading" />}
      {list?.length === 0 && <Sentence className="text-body text-muted">No schedule yet. Everybody who can set the label of a schedule on a ticket can start a run and spend money.</Sentence>}
      {list !== null && list.length > 0 && (
        <List aria-label="Schedules">
          {list.map((schedule) => (
            <Row key={schedule.id} schedule={schedule} reload={load} onEdit={() => setForm(schedule)} onDelete={() => setDeleting(schedule)} />
          ))}
        </List>
      )}
      {form !== null && (
        <ScheduleForm
          stored={form === "new" ? undefined : form}
          settings={settings}
          repos={repos}
          onClose={() => setForm(null)}
          onSaved={() => {
            setForm(null);
            void load();
          }}
        />
      )}
      {deleting !== null && (
        <DeleteDialog
          schedule={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void load();
          }}
        />
      )}
    </Section>
  );
}

function Row({ schedule, reload, onEdit, onDelete }: { schedule: Schedule; reload: () => Promise<void>; onEdit: () => void; onDelete: () => void }) {
  const now = useNow(60_000);
  const [busy, setBusy] = useState<"switch" | "run" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const act = async (what: "switch" | "run", work: () => Promise<unknown>) => {
    if (busy !== null) return;
    setBusy(what);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(message(err));
    }
    await reload();
    setBusy(null);
  };
  const checking = busy === "run" || schedule.checking;
  const { last } = schedule;
  return (
    <li className="space-y-1.5 py-3" data-testid="schedule-row">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-body font-semibold break-words text-ink">
            <IsolatedText value={schedule.name} />
          </p>
          <p className="text-body break-words text-muted">
            <IsolatedText value={schedule.repo} />, label <IsolatedText value={schedule.label} className="font-mono" />, {daysText(schedule.days)} at {schedule.time} ({schedule.time_zone})
            {schedule.plan === true && ", with a plan to approve first"}
          </p>
          <p className="text-body text-muted">
            {schedule.next_at === undefined ? "Off" : <span className="text-fg">Next: {dateIn(schedule.next_at, schedule.time_zone)}</span>}
            {" · "}
            ${schedule.spent_today_usd.toFixed(2)} of ${schedule.daily_limit_usd} counted today
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Switch checked={schedule.enabled} disabled={busy !== null} onCheckedChange={(enabled) => void act("switch", () => switchSchedule(schedule.id, enabled))} aria-label={`Schedule ${schedule.name} is on`} />
        </div>
      </div>
      {schedule.plans_waiting !== undefined && (
        <p className="flex items-start gap-2 text-body text-fg" data-testid="schedule-plans">
          <Mark kind="need" className="mt-0.5" />
          <span className="min-w-0">
            {schedule.plans_waiting.length === 1 ? "A plan waits for you: " : `${schedule.plans_waiting.length} plans wait for you: `}
            {schedule.plans_waiting.map((run, i) => (
              <span key={run.run_id}>
                {i > 0 && ", "}
                <a href={runHref(run.run_id)} className="link">
                  {run.key ?? `#${run.ticket}`}
                </a>
              </span>
            ))}
          </span>
        </p>
      )}
      {schedule.unavailable !== undefined && (
        <p className="flex items-start gap-2 text-body text-fg">
          <Mark kind="need" className="mt-0.5" />
          <span className="min-w-0">
            Cannot look for tickets now: <UntrustedText value={schedule.unavailable} max={300} />
          </span>
        </p>
      )}
      {schedule.tracker_check !== undefined && (
        <p className="flex items-start gap-2 text-body text-fg">
          <Mark kind="need" className="mt-0.5" />
          <span className="min-w-0">
            The last check of machine <IsolatedText value={schedule.tracker_check.machine_id} />, {agoLong(schedule.tracker_check.at, now)}, found a problem: <UntrustedText value={sentence(schedule.tracker_check.message)} max={300} />. The
            schedule still tries.
          </span>
        </p>
      )}
      {checking ? (
        <p role="status" className="flex items-center gap-2 text-body text-muted">
          <SpinnerIcon size={14} />
          Checking for tickets…
        </p>
      ) : (
        last !== undefined && (
          <p className="text-body text-muted" data-testid="schedule-last">
            Last time, {agoLong(last.at, now)}: <Entry entry={last} />
          </p>
        )
      )}
      {error !== null && <Notice>{error}</Notice>}
      <div className="flex flex-wrap items-center gap-x-1 gap-y-2">
        <Button type="button" variant="outline" size="sm" className="h-8 text-body" disabled={busy !== null || schedule.checking} onClick={() => void act("run", () => runSchedule(schedule.id))}>
          Run now
        </Button>
        <Button type="button" variant="ghost" size="sm" className="h-8 text-body" onClick={onEdit} aria-label={`Edit schedule ${schedule.name}`}>
          Edit
        </Button>
        <Button type="button" variant="ghost" size="sm" className="h-8 text-body hover:text-failed" onClick={onDelete} aria-label={`Delete schedule ${schedule.name}`}>
          Delete
        </Button>
      </div>
      <Disclosure label="History" open={open} onOpenChange={setOpen}>
        {open && <History id={schedule.id} zone={schedule.time_zone} changed={last?.at} />}
      </Disclosure>
    </li>
  );
}

function Entry({ entry }: { entry: ScheduleHistoryEntry }) {
  return (
    <span className="[overflow-wrap:anywhere]">
      <span className={HELD.has(entry.outcome) ? "font-medium text-fg" : undefined}>{OUTCOME[entry.outcome]}</span>
      {entry.runs.length > 0 && (
        <>
          {" "}
          {entry.runs.map((run, i) => (
            <span key={run.run_id}>
              {i > 0 && ", "}
              <a href={runHref(run.run_id)} className="link">
                {run.key ?? `#${run.ticket}`}
              </a>
            </span>
          ))}
        </>
      )}
      {entry.reason !== undefined && (
        <>
          {". "}
          <UntrustedText value={sentence(entry.reason)} max={300} />
        </>
      )}
    </span>
  );
}

function History({ id, zone, changed }: { id: string; zone: string; changed: string | undefined }) {
  const [entries, setEntries] = useState<ScheduleHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetchScheduleHistory(id).then(setEntries, (err: unknown) => setError(message(err)));
  }, [id, changed]);
  if (error !== null) return <Notice>{error}</Notice>;
  if (entries === null) return <Skeleton className="h-8 w-full" aria-label="Loading" />;
  if (entries.length === 0) return <p className="text-body text-muted">Nothing yet.</p>;
  return (
    <List aria-label="History">
      {entries.map((entry, i) => (
        <li key={`${entry.at}-${i}`} className="py-1.5 text-body text-muted">
          <span className="tabular-nums">{dateIn(entry.at, zone)}</span>
          {entry.trigger === "run_now" && ", run now"}
          {": "}
          <Entry entry={entry} />
        </li>
      ))}
    </List>
  );
}

type Fields = { name: string; repo: string; label: string; project: string; days: string[]; time: string; zone: string; preset: string; plan: boolean; cost: string; runs: string; daily: string };

const browserZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

function fieldsOf(stored: Schedule | undefined, repos: string[]): Fields {
  return {
    name: stored?.name ?? "",
    repo: stored?.repo ?? repos[0] ?? "",
    label: stored?.label ?? "brt",
    project: stored?.project ?? "",
    days: (stored?.days ?? [1, 2, 3, 4, 5]).map(String),
    time: stored?.time ?? "02:00",
    zone: stored?.time_zone ?? browserZone(),
    preset: stored?.preset ?? "",
    plan: stored?.plan === true,
    cost: String(stored?.cost_limit_usd ?? 5),
    runs: String(stored?.max_runs ?? 3),
    daily: String(stored?.daily_limit_usd ?? 20),
  };
}

// A comma before one or two digits is a decimal point in many countries.
const number = (text: string): number => (text.trim() === "" ? Number.NaN : Number(text.trim().replace(/^(\d+),(\d{1,2})$/, "$1.$2")));

// What each field of the form is called in a refusal.
const FIELD: Record<string, string> = {
  name: "Give the schedule a name without hidden characters.",
  repo: "Choose a repo.",
  label: "Give one label, without a comma.",
  days: "Choose at least one day.",
  time: "Give a time.",
  time_zone: "Choose a time zone.",
  cost_limit_usd: `The cost limit per run is above 0, at most ${MAX_COST_LIMIT_USD} USD.`,
  max_runs: `The runs per time are 1 to ${SCHEDULE_LIMITS.runsPerTime}.`,
  daily_limit_usd: "The limit per day is at least the cost limit per run.",
  plan: "A verify-only run writes no code: untick the plan or choose another preset.",
};

function ScheduleForm({ stored, settings, repos, onClose, onSaved }: { stored: Schedule | undefined; settings: Settings; repos: string[]; onClose: () => void; onSaved: () => void }) {
  const id = useId();
  const [f, setF] = useState(() => fieldsOf(stored, repos));
  const [tried, setTried] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Fields>) => setF((old) => ({ ...old, ...patch }));

  const projects = f.repo === "" ? [] : projectsHolding({ repo: f.repo }, settings.projects);
  const project = projects.some((p) => p.id === f.project) ? f.project : "";
  const presets = [...BUILTIN_PRESETS, ...(settings.presets ?? [])];
  // A stored value that is not offered now stays chosen, so a save says what is wrong and changes nothing silently.
  const repoChoices = f.repo === "" || repos.includes(f.repo) ? repos : [...repos, f.repo];
  const zones = [...new Set(["UTC", ...Intl.supportedValuesOf("timeZone"), f.zone])];
  const input = ScheduleInput.safeParse({
    name: f.name,
    repo: f.repo,
    ...(project === "" ? {} : { project }),
    label: f.label,
    days: f.days.map(Number),
    time: f.time,
    // The server checks the zone: it can know one that this browser does not.
    time_zone: "UTC",
    ...(f.preset === "" ? {} : { preset: f.preset }),
    // false only to take back a stored plan step: a save without the field keeps it.
    ...(f.plan || stored?.plan === true ? { plan: f.plan } : {}),
    cost_limit_usd: number(f.cost),
    max_runs: number(f.runs),
    daily_limit_usd: number(f.daily),
    enabled: stored?.enabled ?? true,
  });
  const wrong = new Set(input.success ? [] : input.error.issues.map((issue) => String(issue.path[0])));
  const invalid = (field: string) => tried && wrong.has(field);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (sending || !input.success) return;
    setSending(true);
    setError(null);
    try {
      const body = { ...input.data, time_zone: f.zone };
      if (stored === undefined) await createSchedule(body);
      else await replaceSchedule(stored.id, { ...body, rev: stored.rev });
      onSaved();
    } catch (err) {
      setError(message(err));
      setSending(false);
    }
  };

  const field = (name: string, label: string, control: (inputId: string) => React.ReactNode) => (
    <div className="min-w-0">
      <Label htmlFor={`${id}-${name}`} className="mb-2 text-body text-muted">
        {label}
      </Label>
      {control(`${id}-${name}`)}
    </div>
  );
  const step = (title: string) => <legend className="mb-3 text-body font-semibold text-ink">{title}</legend>;

  return (
    <Dialog
      title={stored === undefined ? "New schedule" : "Edit schedule"}
      onClose={onClose}
      wide
      footer={
        <div className="space-y-3">
          {tried && !input.success && <Notice live={false}>{[...wrong].map((name) => FIELD[name] ?? name).join(" ")}</Notice>}
          {error !== null && <Notice>{error}</Notice>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={sending}>
              {sending && <SpinnerIcon size={14} />}
              {stored === undefined ? "Create schedule" : "Save schedule"}
            </Button>
          </div>
        </div>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} noValidate className="space-y-6">
        <fieldset className="min-w-0">
          {step("1. Which tickets")}
          <div className="grid gap-3 sm:grid-cols-2">
            {field("name", "Name", (inputId) => (
              <Input id={inputId} data-autofocus value={f.name} maxLength={SCHEDULE_LIMITS.name} aria-invalid={invalid("name")} placeholder="nightly" onChange={(e) => set({ name: e.target.value })} />
            ))}
            {field("repo", "Repo", (inputId) => (
              <NativeSelect id={inputId} wrapperClassName="w-full" value={f.repo} aria-invalid={invalid("repo")} onChange={(e) => set({ repo: e.target.value })}>
                {repoChoices.length === 0 && <NativeSelectOption value="">No machine reported a repo</NativeSelectOption>}
                {repoChoices.map((repo) => (
                  <NativeSelectOption key={repo} value={repo}>
                    {repo}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ))}
            {field("label", "Label of the tickets", (inputId) => (
              <Input id={inputId} value={f.label} maxLength={50} aria-invalid={invalid("label")} onChange={(e) => set({ label: e.target.value })} />
            ))}
            {projects.length > 0 &&
              field("project", "Project", (inputId) => (
                <NativeSelect id={inputId} wrapperClassName="w-full" value={project} onChange={(e) => set({ project: e.target.value })}>
                  <NativeSelectOption value="">The usual one</NativeSelectOption>
                  {projects.map((p) => (
                    <NativeSelectOption key={p.id} value={p.id}>
                      {p.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ))}
          </div>
          <p className="mt-2 text-body text-muted">Open GitHub issues or Jira tickets, from the tracker of the machine with the repo. A Jira label has no space. Everybody who can set this label can start a run.</p>
        </fieldset>

        <fieldset className="min-w-0">
          {step("2. When")}
          <div className="space-y-3">
            <ToggleGroup type="multiple" variant="outline" value={f.days} onValueChange={(days) => set({ days })} aria-label="Days" className="flex-wrap">
              {DAYS.map((day, i) => (
                <ToggleGroupItem key={day} value={String(i + 1)}>
                  {day}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <div className="grid gap-3 sm:grid-cols-2">
              {field("time", "Time", (inputId) => (
                <Input id={inputId} type="time" value={f.time} aria-invalid={invalid("time")} onChange={(e) => set({ time: e.target.value })} />
              ))}
              {field("zone", "Time zone", (inputId) => (
                <NativeSelect id={inputId} wrapperClassName="w-full" value={f.zone} onChange={(e) => set({ zone: e.target.value })}>
                  {zones.map((zone) => (
                    <NativeSelectOption key={zone} value={zone}>
                      {zone}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ))}
            </div>
            <p className="text-body text-muted">A time that the clock skips runs that much later. A time that comes twice runs once, the first time. A missed time is not made up.</p>
          </div>
        </fieldset>

        <fieldset className="min-w-0">
          {step("3. How much")}
          <div className="grid gap-3 sm:grid-cols-2">
            {field("preset", "Preset", (inputId) => (
              <NativeSelect id={inputId} wrapperClassName="w-full" value={f.preset} onChange={(e) => set({ preset: e.target.value })}>
                <NativeSelectOption value="">Default of the project</NativeSelectOption>
                {presets.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
                {f.preset !== "" && !presets.some((p) => p.id === f.preset) && <NativeSelectOption value={f.preset}>{f.preset} (does not exist)</NativeSelectOption>}
              </NativeSelect>
            ))}
            {field("runs", "Most runs per time", (inputId) => (
              <Input id={inputId} value={f.runs} inputMode="numeric" aria-invalid={invalid("max_runs")} onChange={(e) => set({ runs: e.target.value })} />
            ))}
            {field("cost", "Cost limit per run in USD", (inputId) => (
              <Input id={inputId} value={f.cost} inputMode="decimal" aria-invalid={invalid("cost_limit_usd")} onChange={(e) => set({ cost: e.target.value })} />
            ))}
            {field("daily", "Limit per day in USD", (inputId) => (
              <Input id={inputId} value={f.daily} inputMode="decimal" aria-invalid={invalid("daily_limit_usd")} onChange={(e) => set({ daily: e.target.value })} />
            ))}
          </div>
          <Label className="mt-3 items-start gap-2.5 text-body font-normal text-fg">
            <Checkbox className="mt-0.5" checked={f.plan} onCheckedChange={(on) => set({ plan: on === true })} aria-invalid={invalid("plan")} aria-describedby={`${id}-plan-hint`} />
            <span className="leading-snug">
              <span className="font-medium">Approve a plan first</span>
              <span id={`${id}-plan-hint`} className="mt-1 block text-muted">
                Plans are written at the planned time and wait for you.
                {presets.find((p) => p.id === f.preset)?.plan === true && !f.plan && " The preset has a plan step; a schedule does not take it over."}
              </span>
            </span>
          </Label>
          <p className="mt-2 text-body text-muted">Amounts are estimates of Claude Code, not a bill. A run starts only when its cost limit still fits into the day.</p>
          {number(f.cost) > 0 && number(f.cost) < 1 && <p className="mt-1 text-body text-fg">{LOW_COST_LIMIT_NOTE}</p>}
          {number(f.daily) > 0 && (
            <p className="mt-1 text-body text-fg" data-testid="schedule-most">
              Most on one day: ${number(f.daily)}, plus the last model call of each run. A raised limit or a run that you send back can add to it{f.plan ? ", and so can a plan that you approve later" : ""}.
            </p>
          )}
        </fieldset>
      </form>
    </Dialog>
  );
}

function DeleteDialog({ schedule, onClose, onDeleted }: { schedule: Schedule; onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const returnFocus = useReturnFocus();
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteSchedule(schedule.id);
      onDeleted();
    } catch (err) {
      // Deleted in another tab.
      if (err instanceof HttpError && err.status === 404) return onDeleted();
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent aria-modal="true" onCloseAutoFocus={returnFocus} className="gap-0 rounded-lg border-failed bg-pop p-0 shadow-pop sm:max-w-md">
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-title leading-snug break-words">
            Delete the schedule <IsolatedText value={schedule.name} />?
          </AlertDialogTitle>
        </AlertDialogHeader>
        <div className="px-5 py-4">
          <AlertDialogDescription className="text-body leading-relaxed text-muted">
            Its history goes too, and which tickets it started: a new schedule would start them again. Its runs stay, and what they cost today still counts for a schedule with the same repo and label. To stop it for a time, switch it off.
          </AlertDialogDescription>
          {error && <Notice className="mt-3">{error}</Notice>}
          <AlertDialogFooter className="mt-5">
            <AlertDialogCancel variant="ghost">Cancel</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={() => void remove()} disabled={busy}>
              {busy && <SpinnerIcon size={14} />}
              Delete schedule
            </Button>
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
