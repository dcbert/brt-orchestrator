import { MachineLabels } from "@brt/protocol";
import { useId, useState } from "react";
import { Badge } from "../../components/ui/badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Label } from "../../components/ui/label.tsx";
import { cn } from "../../lib/utils.ts";
import { XIcon } from "lucide-react";

const LABEL = /^[\w.:-]{1,40}$/;

// Why a label cannot be added, or null when it can.
export function labelProblem(labels: readonly string[], label: string): string | null {
  if (label === "") return null;
  if (!LABEL.test(label)) return "A label is 1 to 40 letters, digits, or the signs _ . : -";
  if (labels.includes(label)) return `“${label}” is already there.`;
  if (!MachineLabels.safeParse([...labels, label]).success) return "At most 20 labels.";
  return null;
}

export function LabelsInput({
  labels,
  onChange,
  label,
  hint,
  disabled = false,
  suggestions = [],
  onDraftChange,
}: {
  labels: readonly string[];
  onChange: (labels: string[]) => void;
  label: string;
  hint?: string;
  disabled?: boolean;
  suggestions?: readonly string[];
  // The text of the field that is not a label yet.
  onDraftChange?: (draft: string) => void;
}) {
  const id = useId();
  const [draft, setText] = useState("");
  const setDraft = (text: string) => {
    setText(text);
    onDraftChange?.(text);
  };
  const problem = labelProblem(labels, draft.trim());

  const commit = () => {
    const value = draft.trim();
    if (value === "" || problem) return;
    onChange([...labels, value]);
    setDraft("");
  };

  const optional = label.endsWith(" (optional)");
  const name = optional ? label.slice(0, -" (optional)".length) : label;

  return (
    <div>
      <Label htmlFor={id} className="mb-2 text-body text-muted">
        {name}
        {optional && " "}
        {optional && <span className="font-normal text-muted">(optional)</span>}
      </Label>
      <div
        className={cn(
          "flex min-h-9 flex-wrap items-center gap-1.5 rounded-md border border-input bg-canvas px-2 py-0.5 focus-within:outline-2 focus-within:-outline-offset-1 focus-within:outline-ink",
          problem && "border-destructive focus-within:border-destructive",
          disabled && "cursor-not-allowed border-line bg-raised",
        )}
      >
        {labels.map((l) => (
          <Badge key={l} variant="outline" className="gap-1 rounded-md border-line-strong bg-raised py-0.5 pr-0.5 pl-2 font-mono text-body font-normal break-all text-fg">
            {l}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-5 text-muted"
              onClick={() => onChange(labels.filter((x) => x !== l))}
              aria-label={`Remove label ${l}`}
              disabled={disabled}
            >
              <XIcon size={11} />
            </Button>
          </Badge>
        ))}
        <input
          id={id}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "," || e.key === " ") {
              // An empty Enter still submits the form around it.
              if (draft.trim() === "" && e.key === "Enter") return;
              e.preventDefault();
              commit();
            } else if (e.key === "Backspace" && draft === "" && labels.length > 0) {
              onChange(labels.slice(0, -1));
            }
          }}
          onBlur={commit}
          placeholder={labels.length === 0 ? "gpu, linux…" : ""}
          className="brt-no-picker h-7 min-w-24 flex-1 bg-transparent px-1 font-mono text-body text-fg outline-none placeholder:font-sans placeholder:text-muted"
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          aria-invalid={problem ? true : undefined}
          aria-describedby={`${id}-hint`}
          list={suggestions.length > 0 ? `${id}-list` : undefined}
        />
        {suggestions.length > 0 && (
          <datalist id={`${id}-list`}>
            {suggestions
              .filter((s) => !labels.includes(s))
              .map((s) => (
                <option key={s} value={s} />
              ))}
          </datalist>
        )}
      </div>
      <p id={`${id}-hint`} className={cn("mt-1.5 text-body", problem ? "text-failed" : "text-muted")} role={problem ? "alert" : undefined}>
        {problem ?? hint ?? "Press Enter, space or comma to add a label."}
      </p>
    </div>
  );
}
