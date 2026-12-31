import { GATE_TEMPLATES, type Machine } from "@brt/protocol";
import { Trash2Icon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { Sentence } from "../../components/app/sentence.tsx";
import { Section } from "../../components/app/section.tsx";
import { useUnsentText } from "../../unsent-text.ts";
import { Button } from "../../components/ui/button.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { useFeed, useNow } from "../../feed/react.tsx";
import { doctorCommand, repoDoctor } from "../../fleet/doctor.ts";
import { addedEntryText, DEFAULT_SECONDS, entryOf, errorKey, formErrors, formOf, newFileText, newRow, type CommandRow, type FormErrors, type GatesForm, type RowField } from "../../fleet/gates-setup.ts";
import { isCompose, repoGates } from "../../fleet/preflight.ts";
import { doesTicketRuns, machineName } from "../../fleet/queue.ts";
import { Dialog } from "../shared/Dialog.tsx";
import { CopyButton } from "./Enrol.tsx";
import { DoctorLine, resultText } from "./GatesDoctor.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";

const GUIDE = "https://github.com/dcbert/brt-orchestrator/blob/main/docs/guides/gates-from-a-template.md";

const Code = ({ children }: { children: ReactNode }) => <code className="rounded-sm bg-canvas px-1 font-mono break-words text-fg">{children}</code>;
const names = (machines: readonly Machine[]) => machines.map(machineName).join(", ");

// For a repo that no template fits. The empty gate shows what is missing until its command is there.
const OTHER = "other";
const CHOICES = [...GATE_TEMPLATES.map((t) => ({ name: t.name, title: t.title, hint: `For a repo with ${t.markers.join(" or ")} at its root.`, entry: t.entry })), { name: OTHER, title: "Other: write the commands", hint: "For PHP, Ruby, C, C# and everything else. The worker needs the programs that the commands call.", entry: { setup: [], gates: [{ id: "test", cmd: "" }] } }];

type FileState = "new" | "existing";

// Another repo of the machine has an entry, so the file is there.
const hasGatesFile = (machine: Machine) => machine.repos.some((r) => ["ok", "invalid"].includes(repoGates(machine, r).state));

// The dialog is held by the page and not by the note with its button: the note goes away when the gates are there.
export function useGatesSetup(fallbackFocus?: () => HTMLElement | null) {
  const [target, setTarget] = useState<{ repo: string; machineIds: string[] } | null>(null);
  const machinesById = useFeed((s) => s.machines);
  return {
    button: (repo: string, machines: readonly Machine[], label = "Set up gates") => (
      <Button type="button" variant="outline" size="sm" className="text-body text-fg" aria-label={`Set up gates for ${repo}`} onClick={() => setTarget({ repo, machineIds: machines.map((m) => m.id) })}>
        {label}
      </Button>
    ),
    dialog: target && (
      <GatesSetupDialog
        repo={target.repo}
        machines={target.machineIds.flatMap((id) => machinesById[id] ?? [])}
        onClose={() => setTarget(null)}
        {...(fallbackFocus ? { fallbackFocus } : {})}
      />
    ),
  };
}

function GatesSetupDialog({ repo, machines, onClose, fallbackFocus }: { repo: string; machines: readonly Machine[]; onClose: () => void; fallbackFocus?: () => HTMLElement | null }) {
  const [name, setName] = useState("");
  // Per template, so a look at another template loses nothing.
  const [edited, setEdited] = useState<Record<string, GatesForm>>({});
  useUnsentText(Object.keys(edited).length > 0);
  const [originals] = useState(() => Object.fromEntries(CHOICES.map((t) => [t.name, formOf(t.entry)])));
  const [target, setTarget] = useState<FileState>(() => (machines.some(hasGatesFile) ? "existing" : "new"));
  const id = useId();
  const template = CHOICES.find((t) => t.name === name);
  const form = edited[name] ?? originals[name];
  const change = (next: GatesForm) => setEdited((all) => ({ ...all, [name]: next }));

  return (
    <Dialog title={`Set up gates for ${repo}`} onClose={onClose} wide
      footer={
        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={onClose}>
            Done
          </Button>
        </div>
      }
      dismissable={Object.keys(edited).length === 0} {...(fallbackFocus ? { fallbackFocus } : {})}>
      <div className="relative space-y-6">
        <MarkedLine role="note">
          <span className="block">
            <span className="font-semibold text-ink">These commands run on the worker.</span> Read each of them before you put the text in place: the runner runs them for its gates check and in the runs of {repo}.
          </span>
          <span className="block">This page only makes the text. It changes nothing on the worker.</span>
        </MarkedLine>

        <Section title="1. Template" level={3}>
          <Label htmlFor={`${id}-template`} className="mb-2 text-body text-muted">
            What builds and tests {repo}
          </Label>
          <NativeSelect id={`${id}-template`} data-autofocus wrapperClassName="w-full" value={name} onChange={(e) => setName(e.target.value)} aria-describedby={`${id}-template-hint`}>
            <NativeSelectOption value="" disabled>
              Choose a template
            </NativeSelectOption>
            {CHOICES.map((t) => (
              <NativeSelectOption key={t.name} value={t.name}>
                {t.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
            <FieldHint id={`${id}-template-hint`} className="mt-0">
              {template ? template.hint : "A template is a start: you can change every command."}
            </FieldHint>
            {edited[name] && (
              <Button type="button" variant="ghost" size="xs" onClick={() => setEdited((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== name)))}>
                Undo my changes
              </Button>
            )}
          </div>
        </Section>

        {form && <FormAndText key={name} repo={repo} machines={machines} form={form} onChange={change} target={target} onTarget={setTarget} />}
      </div>
    </Dialog>
  );
}

function FormAndText({
  repo,
  machines,
  form,
  onChange,
  target,
  onTarget,
}: {
  repo: string;
  machines: readonly Machine[];
  form: GatesForm;
  onChange: (form: GatesForm) => void;
  target: FileState;
  onTarget: (target: FileState) => void;
}) {
  const errors = formErrors(form);
  return (
    <>
      <Section title="2. Setup steps" level={3} description="Run once in a new clone, before the gates, with the network. Install everything here.">
        <Rows kind="setup" rows={form.setup} errors={errors} onChange={(setup) => onChange({ ...form, setup })} />
      </Section>
      <Section title="3. Gates" level={3} description="The checks that decide if a change passes. Remove each one that the repo does not have.">
        <Rows kind="gates" rows={form.gates} errors={errors} onChange={(gates) => onChange({ ...form, gates })} />
        {form.gates.length === 0 && <MarkedLine role="status">Without a gate, the runs of {repo} are still not verified.</MarkedLine>}
      </Section>
      <ResultText repo={repo} machines={machines} form={form} errors={errors} target={target} onTarget={onTarget} />
      <AfterCopy repo={repo} machines={machines} noGate={form.gates.length === 0} />
    </>
  );
}

function Rows({ kind, rows, errors, onChange }: { kind: "setup" | "gates"; rows: CommandRow[]; errors: FormErrors; onChange: (rows: CommandRow[]) => void }) {
  const add = useRef<HTMLButtonElement>(null);
  const [added, setAdded] = useState<string | null>(null);
  const noun = kind === "setup" ? "setup step" : "gate";
  return (
    <div className="space-y-3">
      {rows.length > 0 && (
        <ul className="divide-y divide-line border-y border-line" aria-label={kind === "setup" ? "Setup steps" : "Gates"}>
          {rows.map((row, i) => (
            <li key={row.key}>
              <Row
                row={row}
                gate={kind === "gates"}
                name={`${kind === "setup" ? "Setup step" : "Gate"} ${i + 1}`}
                errors={errors}
                focus={row.key === added}
                onChange={(over) => onChange(rows.map((r) => (r.key === row.key ? { ...r, ...over } : r)))}
                onRemove={() => {
                  add.current?.focus();
                  onChange(rows.filter((r) => r.key !== row.key));
                }}
              />
            </li>
          ))}
        </ul>
      )}
      <Button
        ref={add}
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          const row = newRow();
          setAdded(row.key);
          onChange([...rows, row]);
        }}
      >
        Add a {noun}
      </Button>
    </div>
  );
}

function Row({
  row,
  gate,
  name,
  errors,
  focus,
  onChange,
  onRemove,
}: {
  row: CommandRow;
  gate: boolean;
  name: string;
  errors: FormErrors;
  focus: boolean;
  onChange: (over: Partial<CommandRow>) => void;
  onRemove: () => void;
}) {
  const field = (key: RowField) => {
    const error = errors[errorKey(row, key)];
    return { error, props: { id: `${row.key}-${key}`, value: row[key], "aria-invalid": error ? (true as const) : undefined, "aria-describedby": `${row.key}-${key}-hint`, spellCheck: false, autoComplete: "off" } };
  };
  const [id, cmd, cwd, seconds] = [field("id"), field("cmd"), field("cwd"), field("seconds")];
  const label = (key: string, text: string) => (
    <Label htmlFor={`${row.key}-${key}`} className="mb-1.5 text-body text-muted">
      {text}
    </Label>
  );
  const hint = (key: RowField, error: string | undefined, text = "") => (
    <FieldHint id={`${row.key}-${key}-hint`} error={error !== undefined} className={error === undefined && text === "" ? "hidden" : ""}>
      {error ?? text}
    </FieldHint>
  );
  return (
    <fieldset className="min-w-0 py-4">
      <legend className="sr-only">{name}</legend>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span aria-hidden="true" className="text-body font-medium text-fg">
          {name}
        </span>
        <Button type="button" variant="ghost" size="icon-sm" className="-my-1 text-muted" aria-label={`Remove ${name.toLowerCase()}`} onClick={onRemove}>
          <Trash2Icon size={14} />
        </Button>
      </div>
      <div className="space-y-3">
        {gate && (
          <div>
            {label("id", "Id")}
            <Input {...id.props} className="font-mono" autoFocus={focus} onChange={(e) => onChange({ id: e.target.value })} placeholder="test" />
            {hint("id", id.error)}
          </div>
        )}
        <div>
          {label("cmd", "Command")}
          <Textarea {...cmd.props} rows={1} className="min-h-9 font-mono" autoFocus={focus && !gate} onChange={(e) => onChange({ cmd: e.target.value })} />
          {hint("cmd", cmd.error)}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            {label("cwd", "Folder (optional)")}
            <Input {...cwd.props} className="font-mono placeholder:font-sans" onChange={(e) => onChange({ cwd: e.target.value })} placeholder="root of the repo" />
            {hint("cwd", cwd.error)}
          </div>
          <div>
            {label("seconds", "Timeout in seconds (optional)")}
            <Input {...seconds.props} className="font-mono" inputMode="numeric" onChange={(e) => onChange({ seconds: e.target.value })} placeholder={String(DEFAULT_SECONDS)} />
            {hint("seconds", seconds.error)}
          </div>
          {gate && (
            <>
              <div>
                {label("parser", "Passed when")}
                <NativeSelect id={`${row.key}-parser`} wrapperClassName="w-full" value={row.junit ? "junit" : ""} onChange={(e) => onChange({ junit: e.target.value === "junit" })} aria-describedby={`${row.key}-parser-hint`}>
                  <NativeSelectOption value="">The command ends with code 0</NativeSelectOption>
                  <NativeSelectOption value="junit">The JUnit report has no new failing test</NativeSelectOption>
                </NativeSelect>
                <FieldHint id={`${row.key}-parser-hint`} className={row.junit ? "" : "hidden"}>
                  The command must write $BRT_OUT/junit.xml.
                </FieldHint>
              </div>
              <Label className="items-start gap-2 text-body font-normal sm:pt-7">
                <Checkbox className="mt-0.5" checked={row.required} onCheckedChange={(checked) => onChange({ required: checked === true })} />
                <span>
                  Required
                  <span className="block text-body text-muted">Without it, a failure is shown and does not block.</span>
                </span>
              </Label>
            </>
          )}
        </div>
      </div>
    </fieldset>
  );
}

function ResultText({
  repo,
  machines,
  form,
  errors,
  target,
  onTarget,
}: {
  repo: string;
  machines: readonly Machine[];
  form: GatesForm;
  errors: FormErrors;
  target: FileState;
  onTarget: (target: FileState) => void;
}) {
  const count = Object.keys(errors).length;
  const noWorkspace = machines.filter((m) => !doesTicketRuns(m));
  const entry = entryOf(form);
  const text = target === "new" ? newFileText(repo, entry) : addedEntryText(repo, entry);
  return (
    <Section title="4. Put the text in place" level={3}>
      <p className="text-body text-muted">
        The file is <Code>agent-docs/gates.json</Code> in the workspace folder of the runner (<Code>BRT_WORKSPACE_ROOT</Code>), on{" "}
        <span className="font-medium text-fg">{machines.length === 0 ? "the worker" : names(machines)}</span>
        {machines.length > 1 && ", on each of them"}. It is not a file of the repo {repo}.
      </p>
      {noWorkspace.length > 0 && (
        <MarkedLine role="note">
          The runner on {names(noWorkspace)} takes no ticket runs. If it has no workspace folder, set <Code>BRT_WORKSPACE_ROOT</Code> first.
        </MarkedLine>
      )}
      <ToggleGroup type="single" variant="outline" size="sm" value={target} onValueChange={(v) => v !== "" && onTarget(v as FileState)} aria-label="Is there a gates.json on the worker?">
        <ToggleGroupItem value="new" className="text-body">
          No file yet
        </ToggleGroupItem>
        <ToggleGroupItem value="existing" className="text-body">
          The file exists
        </ToggleGroupItem>
      </ToggleGroup>
      <div className="text-body text-muted" data-testid="gates-merge">
        {target === "new" ? (
          <p>Make the file with exactly this text. Use it also when the file is empty or has only <Code>{"{}"}</Code>.</p>
        ) : (
          <ul className="list-disc space-y-1 pl-5">
            <li>
              If the file is empty or has only <Code>{"{}"}</Code>, choose <span className="font-medium text-fg">No file yet</span> and replace the whole file with that text. The comma at the end of this one makes such a file invalid.
            </li>
            <li>
              Paste this text right after the first <Code>{"{"}</Code> of the file. The other repos keep their entries.
            </li>
            <li>
              If the file has an entry <Code>{JSON.stringify(repo)}</Code> already, copy its <Code>sandbox</Code> settings into the new entry first, then remove the old one. With two, the last one in the file counts.
            </li>
            <li>A mistake in this file stops the ticket runs of every repo with that file, until you correct it.</li>
          </ul>
        )}
        <p className="mt-2">
          This form does not have the <Code>sandbox</Code> settings of a repo. When the repo needs them, add them to the entry by hand.
        </p>
      </div>
      {count > 0 ? (
        <Notice>
          {count === 1 ? "One field above is" : `${count} fields above are`} not correct. The text appears when you correct {count === 1 ? "it" : "them"}.
        </Notice>
      ) : (
        <div className="overflow-hidden rounded-md border border-line bg-canvas">
          <div className="flex items-center justify-between gap-2 border-b border-line py-1.5 pr-1.5 pl-3">
            <span className="min-w-0 truncate font-mono text-body text-muted">agent-docs/gates.json</span>
            <CopyButton key={target} text={text} label="Copy the gates text" />
          </div>
          <pre tabIndex={0} aria-label="The gates text" className="max-h-80 overflow-auto px-3 py-2 font-mono text-body text-fg focus-visible:-outline-offset-2" data-testid="gates-text">
            {text}
          </pre>
        </div>
      )}
    </Section>
  );
}

function AfterCopy({ repo, machines, noGate }: { repo: string; machines: readonly Machine[]; noGate: boolean }) {
  const now = useNow(15_000);
  const command = doctorCommand(repo, isCompose(machines));
  const reported = noGate ? [] : machines;
  const waits = reported.filter((m) => m.doctor?.enabled === true);
  const off = reported.filter((m) => m.doctor?.enabled === false);
  const old = reported.filter((m) => m.doctor === undefined);
  return (
    <Section title="5. See the result" level={3}>
      <div className="space-y-2 text-body text-muted" data-testid="gates-after">
        {noGate && <Sentence>The runner does not check an entry without a gate, so no result appears here. Add a gate first.</Sentence>}
        {waits.length > 0 && (
          <p>
            The runner on {names(waits)} looks at the file every minute. When it is connected and has no work, it runs the new entry once on a new clone. The result then appears here, and on the Fleet page under Gates check.
          </p>
        )}
        {off.length > 0 && <p>The gates check of the runner is off on {names(off)} (BRT_IDLE_DOCTOR), so no result appears here. Use the command below.</p>}
        {old.length > 0 && <p>The runner on {names(old)} does not report a gates check, so no result appears here. Use the command below.</p>}
        {waits.length > 0 && (
          <ul className="space-y-1" aria-label="Last gates check" aria-live="polite">
            {waits.map((m) => {
              const found = repoDoctor(m, repo);
              return (
                <li key={m.id}>
                  <DoctorLine found={found}>
                    {machineName(m)}: {found.state === "unknown" ? "no result yet" : resultText(found, now)}
                    {!m.online && " (offline now)"}
                  </DoctorLine>
                </li>
              );
            })}
          </ul>
        )}
        {command !== null && !noGate && (
          <>
            <Sentence>To run the check yourself and see the output of the commands, run this on the worker, in the checkout of the runner:</Sentence>
            <div className="flex min-w-0 items-center gap-2 rounded-md border border-line bg-canvas py-1 pr-1 pl-3 text-fg">
              <code className="min-w-0 flex-1 py-1 font-mono text-body break-all text-fg select-all">{command}</code>
              <CopyButton text={command} label="Copy the doctor command" />
            </div>
          </>
        )}
        <p>
          <a href={GUIDE} target="_blank" rel="noreferrer" className="link">
            Guide: add gates from a template
          </a>
        </p>
      </div>
    </Section>
  );
}
