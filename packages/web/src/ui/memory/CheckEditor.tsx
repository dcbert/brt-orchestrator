import { isComputed, type ConstraintCheck } from "@brt/protocol";
import { useId } from "react";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { CHECK_LABEL, MAX_PATTERNS, MODE_LABEL, checkModeText, checkProblems, type CheckDraft, type CheckField, type CheckType } from "../../memory/check.ts";
import { FieldHint } from "../shared/Notice.tsx";

const TYPE_HELP: Record<CheckType, string> = {
  none: "Agents can read the text. Nothing checks it.",
  protected_paths: "The check fails when a changed file matches a pattern.",
  paired_paths: "The check fails when the first files change and none of the second files does.",
  gate: "Nothing is checked here: the text explains a gate of agent-docs/gates.json.",
};

const PATTERN_FIELD: Record<Exclude<CheckField, "gateId">, { label: string; placeholder: string }> = {
  paths: { label: "Paths that must not change", placeholder: "migrations/**\n**/*.lock" },
  when: { label: "When one of these changes", placeholder: "src/api/**" },
  then: { label: "One of these must change too", placeholder: "docs/api.md" },
};

// The check of a constraint. The server computes it from the changed files of a run, never from the text of the note.
export function CheckEditor({ draft, onChange, error, workspace }: { draft: CheckDraft; onChange: (draft: CheckDraft) => void; error: string | null; workspace: boolean }) {
  const id = useId();
  const problems = checkProblems("constraint", draft);
  const set = (change: Partial<CheckDraft>) => onChange({ ...draft, ...change });
  // An empty field keeps the save button off and says why without a red text before the person typed.
  const problemOf = (field: CheckField) => problems.find((p) => p.field === field && !p.empty)?.text;
  const patterns = (field: Exclude<CheckField, "gateId">) => {
    const problem = problemOf(field);
    return (
      <div key={field}>
        <Label htmlFor={`${id}-${field}`} className="mb-1.5 text-body text-muted">
          {PATTERN_FIELD[field].label}
        </Label>
        <Textarea
          id={`${id}-${field}`}
          className="min-h-16 font-mono text-body"
          value={draft[field]}
          spellCheck={false}
          placeholder={PATTERN_FIELD[field].placeholder}
          aria-invalid={problem !== undefined}
          aria-describedby={problem === undefined ? `${id}-pattern-help` : `${id}-${field}-error ${id}-pattern-help`}
          onChange={(e) => set({ [field]: e.target.value })}
        />
        {problem !== undefined && (
          <FieldHint id={`${id}-${field}-error`} error>
            {problem}
          </FieldHint>
        )}
      </div>
    );
  };
  const computed = draft.type === "protected_paths" || draft.type === "paired_paths";
  const gateProblem = problemOf("gateId");

  return (
    <fieldset className="space-y-4 border-t border-line pt-3" data-testid="check-editor">
      <legend className="px-1 text-body font-medium text-fg">Check on the change of a run</legend>
      <div>
        <Label htmlFor={`${id}-type`} className="mb-1.5 text-body text-muted">
          What to check
        </Label>
        <NativeSelect id={`${id}-type`} className="h-9 text-body" wrapperClassName="w-full" value={draft.type} onChange={(e) => set({ type: e.target.value as CheckType })} aria-describedby={`${id}-type-help`}>
          {(Object.keys(CHECK_LABEL) as CheckType[]).map((type) => (
            <NativeSelectOption key={type} value={type}>
              {CHECK_LABEL[type]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <p id={`${id}-type-help`} className="mt-1.5 text-body text-muted">
          {TYPE_HELP[draft.type]}
        </p>
      </div>
      {draft.type === "protected_paths" && patterns("paths")}
      {draft.type === "paired_paths" && [patterns("when"), patterns("then")]}
      {computed && (
        <>
          <p id={`${id}-pattern-help`} className="text-body text-muted">
            One pattern per line, at most {MAX_PATTERNS}, {workspace ? "starting with the name of the repo" : "relative to the repo"}. * and ? stay inside one folder, ** crosses folders. A folder is {workspace ? "repo/folder/**" : "folder/**"}.
          </p>
          <div>
            <Label htmlFor={`${id}-mode`} className="mb-1.5 text-body text-muted">
              When the check fails
            </Label>
            <NativeSelect id={`${id}-mode`} className="h-9 text-body" wrapperClassName="w-full" value={draft.mode} onChange={(e) => set({ mode: e.target.value as CheckDraft["mode"] })} aria-describedby={`${id}-mode-help`}>
              <NativeSelectOption value="warn">{MODE_LABEL.warn}</NativeSelectOption>
              <NativeSelectOption value="block">{MODE_LABEL.block}</NativeSelectOption>
            </NativeSelect>
            <p id={`${id}-mode-help`} className="mt-1.5 text-body text-muted">
              {draft.mode === "block" ? "The gate round fails and the session has to repair it." : "The gate round still passes and the result is shown."} Either way, the run is not delivered without a person. Runs that already had their first gate round keep the old check.
            </p>
          </div>
        </>
      )}
      {draft.type === "gate" && (
        <div>
          <Label htmlFor={`${id}-gate`} className="mb-1.5 text-body text-muted">
            Gate id
          </Label>
          <Input
            id={`${id}-gate`}
            className="font-mono text-body"
            value={draft.gateId}
            spellCheck={false}
            autoComplete="off"
            placeholder="architecture"
            aria-invalid={gateProblem !== undefined}
            {...(gateProblem !== undefined ? { "aria-describedby": `${id}-gate-error` } : {})}
            onChange={(e) => set({ gateId: e.target.value })}
          />
          {gateProblem !== undefined && (
            <FieldHint id={`${id}-gate-error`} error>
              {gateProblem}
            </FieldHint>
          )}
        </div>
      )}
      {error !== null && <FieldHint error>{error}</FieldHint>}
    </fieldset>
  );
}

const Patterns = ({ label, globs }: { label: string; globs: readonly string[] }) => (
  <div>
    <p className="text-muted">{label}</p>
    <ul className="space-y-0.5">
      {globs.map((glob) => (
        <li key={glob} className="font-mono break-all">
          {glob}
        </li>
      ))}
    </ul>
  </div>
);

// The rule of a check in words, for the note and for the evidence of a run.
export function CheckRule({ check }: { check: ConstraintCheck }) {
  if (check.type === "gate") {
    return (
      <p>
        Explains the gate <span className="font-mono break-all">{check.gate_id}</span>
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      {check.type === "protected_paths" ? (
        <Patterns label="Must not change" globs={check.paths} />
      ) : (
        <>
          <Patterns label="When one of these changes" globs={check.when} />
          <Patterns label="one of these must change too" globs={check.then} />
        </>
      )}
      {isComputed(check) && <p className="text-muted">{checkModeText(check)}.</p>}
    </div>
  );
}

export const CheckBadge = ({ check }: { check: ConstraintCheck }) => <StatusBadge tone="neutral">{!isComputed(check) ? "Explains a gate" : check.mode === "block" ? "Check: blocks" : "Check: warns"}</StatusBadge>;
