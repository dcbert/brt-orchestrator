import { useMemo, useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { cn } from "../../lib/utils.ts";
import type { TranscriptItem } from "../../transcript/build.ts";
import { fullToolInput } from "../../transcript/denials.ts";
import { editDiffs } from "../../transcript/diff.ts";
import { DiffView } from "../shared/DiffView.tsx";

const OUTPUT_LINES = 40;
const TALL_LINES = 400;

// A long output shows its first lines and a button for the rest. tall: the panel around it scrolls, not the output.
export function OutputText({ text, error = false, tall = false, className }: { text: string; error?: boolean; tall?: boolean; className?: string }) {
  const [all, setAll] = useState(false);
  const lines = useMemo(() => text.split("\n"), [text]);
  const most = tall ? TALL_LINES : OUTPUT_LINES;
  const cut = !all && lines.length > most;
  return (
    <div className={className}>
      <pre className={cn("overflow-auto px-3 py-2 font-mono text-body whitespace-pre-wrap break-words", !tall && "max-h-96", error ? "text-ink" : "text-fg")}>
        {cut ? lines.slice(0, most).join("\n") : text}
      </pre>
      {cut && (
        <div className="border-t border-line px-3 py-1">
          <Button type="button" variant="link" size="xs" className="h-6 px-0 text-body" onClick={() => setAll(true)}>
            Show all {lines.length} lines
          </Button>
        </div>
      )}
    </div>
  );
}

// The input, the change and the output of one call in full.
export function ToolBody({ item, tall = false }: { item: Extract<TranscriptItem, { kind: "tool" }>; tall?: boolean }) {
  const isError = item.status === "error";
  const hasOutput = item.output !== undefined && item.output !== "";
  const diffs = useMemo(() => editDiffs(item.name, item.input), [item.name, item.input]);
  return (
    <>
      {item.input !== undefined && !(tall && diffs) && (
        <p className="px-3 py-1.5 font-mono text-body break-all whitespace-pre-wrap text-muted" data-testid="tool-input">
          {fullToolInput(item.name, item.input)}
        </p>
      )}
      {diffs && <DiffView diffs={diffs} />}
      {hasOutput ? (
        <OutputText tall={tall} text={item.output ?? ""} error={isError} className={cn((diffs || item.input !== undefined) && "border-t border-line")} />
      ) : (
        <p className="border-t border-line px-3 py-2 text-body text-muted">{item.status === "running" ? "Waiting for output…" : "No output."}</p>
      )}
      {item.truncated && <p className="border-t border-line px-3 py-1 text-body text-fg">Output truncated by the runner.</p>}
    </>
  );
}
