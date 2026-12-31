import {
  MEMORY_LIMITS,
  defaultAnchors,
  memoryEnabled,
  memoryRepos,
  memoryTargets,
  unusableAnchorPath,
  type EvaluationMemory,
  type EvidencePack,
  type MemoryAnchor,
  type MemoryMatch,
  type MemoryScope,
  type MemorySettings,
  type Run,
} from "@brt/protocol";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { fetchMemoryMatches, rememberEvaluation } from "../../api.ts";
import { Mark } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { useFeed } from "../../feed/react.tsx";
import { cn } from "../../lib/utils.ts";
import { memoryHref } from "../../memory/model.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { useOnce } from "./confirm.tsx";
import type { DecisionDraft } from "./draft.ts";

export type RememberDraft = { title: string; anchors: MemoryAnchor[]; known?: MemoryMatch };

const MATCH_PAUSE_MS = 500;

// The name of the memory a run writes to: its repo, or its workspace.
export const memoryName = (run: Run) => run.workspace ?? run.repo;
const scopeName = (scope: MemoryScope) => scope.repo ?? scope.workspace;
const runRepos = (run: Run) => memoryRepos(run);

// On for a one-repo run when its repo has memory. A workspace run writes to its repos, or to the workspace.
export function useMemoryOn(run: Run): boolean {
  const memory = useFeed((s) => s.settings)?.memory;
  if (run.workspace === undefined) return memoryEnabled(memory, { repo: run.repo });
  return memoryEnabled(memory, { workspace: run.workspace }) || runRepos(run).some((repo) => memoryEnabled(memory, { repo }));
}

// The changed paths, folded to at most the anchor limit. A workspace run names the repo first.
export function changedPaths(pack: EvidencePack): { anchors: MemoryAnchor[]; left_out: number } {
  const paths = pack.repos !== undefined ? pack.repos.flatMap((r) => (r.diff?.files ?? []).map((f) => `${r.repo}/${f.path}`)) : (pack.diff?.files ?? []).map((f) => f.path);
  return defaultAnchors(paths);
}

// The value after it stayed the same for `ms`; `start` until then.
function useDebounced<T>(value: T, start: T, ms: number): T {
  const [out, setOut] = useState(start);
  useEffect(() => {
    const timer = setTimeout(() => setOut(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return out;
}

// Where a workspace run keeps the note, as the server decides it (memoryTargets), and which of those have memory off.
function places(run: Run, anchors: readonly MemoryAnchor[], memory: MemorySettings | undefined) {
  if (run.workspace === undefined) return null;
  const { targets, left_out } = memoryTargets(run.workspace, runRepos(run), anchors);
  const on = targets.filter((t) => memoryEnabled(memory, t.scope)).map((t) => scopeName(t.scope));
  const off = targets.filter((t) => !memoryEnabled(memory, t.scope)).map((t) => scopeName(t.scope));
  return { workspace: targets[0]?.scope.workspace !== undefined ? run.workspace : undefined, on, off, left_out };
}

function targetsLine(run: Run, anchors: readonly MemoryAnchor[], memory: MemorySettings | undefined): string | null {
  const p = places(run, anchors, memory);
  if (p === null) return null;
  const where = p.workspace !== undefined ? `the workspace ${p.workspace}` : p.on.length > 0 ? `the repo${p.on.length === 1 ? "" : "s"} ${p.on.join(", ")}` : "no repo";
  const parts = [`Kept in the memory of ${p.on.length > 0 ? where : "no repo or workspace"}.`];
  if (p.off.length > 0) parts.push(`Not kept for ${p.off.join(", ")}: memory is off there.`);
  if (p.left_out.length > 0) parts.push(`${p.left_out.length} path${p.left_out.length === 1 ? " names" : "s name"} no repo of the run and ${p.left_out.length === 1 ? "is" : "are"} left out.`);
  return parts.join(" ");
}

// The one-line form of the note for the compact state; the details are behind "Edit title and paths".
function summaryLine(run: Run, draft: RememberDraft, leftOut: number, memory: MemorySettings | undefined): string {
  if (draft.known) return `No new note: this run is counted as a repeat of “${draft.known.title}”.`;
  const title = draft.title.trim() !== "" ? `Title “${draft.title.trim()}”` : "Titled by the first line of the text";
  const parts = [title, draft.anchors.length === 0 ? "no paths" : `${draft.anchors.length} path${draft.anchors.length === 1 ? "" : "s"}`];
  const p = places(run, draft.anchors, memory);
  if (p !== null) parts.push(p.on.length === 0 ? "kept nowhere" : `for ${p.workspace ?? p.on.join(", ")}`);
  if (p !== null && p.off.length > 0) parts.push(`off for ${p.off.join(", ")}`);
  if (leftOut > 0) parts.push(`${leftOut} left out`);
  return `${parts.join(", ")}.`;
}

// A scroll area that marks the side where content is cut with a border, and rests on a row boundary.
function ScrollBox({ className, children, ...rest }: { className: string; children: ReactNode; "data-testid"?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState({ top: false, bottom: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (el === null) return;
    const next = { top: el.scrollTop > 0, bottom: el.scrollTop + el.clientHeight < el.scrollHeight - 1 };
    setCut((c) => (c.top === next.top && c.bottom === next.bottom ? c : next));
  }, []);
  useEffect(() => {
    measure();
    const el = ref.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [measure]);
  return (
    <div
      ref={ref}
      onScroll={measure}
      data-cut-top={cut.top}
      data-cut-bottom={cut.bottom}
      className={`snap-y snap-mandatory overflow-y-auto border-y ${cut.top ? "border-t-line-strong" : "border-t-transparent"} ${cut.bottom ? "border-b-line-strong" : "border-b-transparent"} ${className}`}
      {...rest}
    >
      {children}
    </div>
  );
}

// Keys inside a popover stay there: Escape closes the popover, not the open step under it.
const keepKeys = (e: KeyboardEvent) => e.key === "Escape" && e.stopPropagation();

/**
 * "Remember this", under the reason of a request changes or a discard. The default of the box is set by the caller
 * and applies only until the person touches it. The anchors start as the changed paths; the person can change them.
 */
export function RememberFields({
  run,
  on,
  checked,
  onChecked,
  text,
  draft,
  leftOut,
  onDraft,
  wrap = false,
}: {
  run: Run;
  on: boolean;
  checked: boolean;
  onChecked: (checked: boolean) => void;
  text: string;
  draft: RememberDraft;
  leftOut: number;
  onDraft: (draft: RememberDraft) => void;
  // In a dialog the parts take as many lines as they need; in the decision bar they share one line.
  wrap?: boolean;
}) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const memory = useFeed((s) => s.settings)?.memory;
  const name = memoryName(run);
  const hasText = text.trim() !== "";
  if (!on) {
    return (
      <p className="text-body text-muted" data-testid="memory-off">
        Memory is off for {name}, so this is not kept for later runs.{" "}
        <a href={memoryHref({ scope: run.workspace !== undefined ? { workspace: run.workspace } : { repo: run.repo } })} className="link">
          Switch it on on the Memory page
        </a>
      </p>
    );
  }
  const where = targetsLine(run, draft.anchors, memory);
  return (
    <div className={cn("flex min-w-0 items-center gap-2", wrap ? "flex-wrap" : "h-6")} data-testid="remember">
      <Checkbox id={`${id}-box`} checked={checked} onCheckedChange={(v) => onChecked(v === true)} aria-describedby={checked ? `${id}-hint` : undefined} />
      <label htmlFor={`${id}-box`} className={cn("text-body text-fg", wrap ? "min-w-0 flex-1 break-words" : "shrink-0")}>
        Remember this for later runs of {name}
      </label>
      {checked && (
        <span id={`${id}-hint`} className={cn("min-w-0 text-body text-muted", wrap ? "basis-full" : "truncate")} data-testid={hasText ? "remember-summary" : "remember-hint"}>
          {hasText ? summaryLine(run, draft, leftOut, memory) : "Write a reason to keep it in memory."}
        </span>
      )}
      {checked && hasText && !draft.known && (
        <Popover open={editing} onOpenChange={setEditing}>
          <PopoverTrigger asChild>
            <Button type="button" variant="link" size="xs" className="h-auto shrink-0 px-0 text-body">
              Edit title and paths
            </Button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" className="w-[min(36rem,90vw)] border-line-strong p-0" aria-label="Title and paths of the note" onKeyDown={keepKeys}>
            <ScrollBox className="max-h-[min(50vh,360px)] space-y-2 p-3" data-testid="remember-details">
              <div className="flex snap-start flex-wrap items-center gap-2">
                <label htmlFor={`${id}-title`} className="text-body text-muted">
                  Title
                </label>
                <Input
                  id={`${id}-title`}
                  value={draft.title}
                  maxLength={MEMORY_LIMITS.title}
                  onChange={(e) => onDraft({ ...draft, title: e.target.value })}
                  onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
                  placeholder="Optional. The first line of the text by default."
                  className="h-8 min-w-0 flex-1 text-body"
                  autoFocus
                />
              </div>
              <AnchorEditor anchors={draft.anchors} onChange={(anchors) => onDraft({ ...draft, anchors })} />
              {leftOut > 0 && (
                <p className="snap-start text-body text-muted">
                  {leftOut} changed path{leftOut === 1 ? " was" : "s were"} left out: {leftOut === 1 ? "it looks" : "they look"} like a credential or {leftOut === 1 ? "is" : "are"} not a repo path.
                </p>
              )}
              {where && (
                <p className="snap-start text-body text-muted" data-testid="remember-targets">
                  {where}
                </p>
              )}
            </ScrollBox>
          </PopoverContent>
        </Popover>
      )}
      {checked && hasText && <Matches wrap={wrap} run={run} text={text} anchors={draft.anchors} known={draft.known} onKnown={(known) => onDraft(known ? { ...draft, known } : { title: draft.title, anchors: draft.anchors })} />}
    </div>
  );
}

// "Already in memory?": up to three notes of the run's own repo or workspace that may say the same. The lookup waits for
// a pause in typing, is dropped when the text changes again, and shows nothing when it fails. It takes one line of a
// fixed height until the person opens the list, so nothing moves when an answer arrives.
function Matches({ wrap, run, text, anchors, known, onKnown }: { wrap: boolean; run: Run; text: string; anchors: MemoryAnchor[]; known: MemoryMatch | undefined; onKnown: (known: MemoryMatch | undefined) => void }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const typed = useDebounced(text.trim(), "", MATCH_PAUSE_MS);
  const query = useQuery({
    queryKey: ["memory-matches", run.id, typed, anchors.map((a) => a.path).join("\n")],
    queryFn: ({ signal }) => fetchMemoryMatches(run.id, { text: typed.slice(0, MEMORY_LIMITS.body * 4), anchors }, signal),
    enabled: typed !== "",
    retry: false,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
  const matches = query.isError ? [] : (query.data?.matches ?? []);
  const count = matches.length;
  // The live region holds only this line, and it changes only with the count.
  const line = count === 0 ? "" : `${count} note${count === 1 ? "" : "s"} may already say this.`;
  return (
    <section aria-labelledby={`${id}-line`} className={cn("flex h-6 items-center gap-1.5", wrap ? "basis-full" : "ml-auto shrink-0")} data-testid="memory-matches-part">
      <p id={`${id}-line`} aria-live="polite" className="text-body text-muted" data-testid="memory-matches-line">
        {line}
      </p>
      {count > 0 && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="link" size="xs" className="h-auto px-0 text-body">
              Show them
            </Button>
          </PopoverTrigger>
          <PopoverContent side="top" align="end" className="w-[min(32rem,90vw)] border-line-strong p-0" aria-label="Notes that may already say this" onKeyDown={keepKeys}>
            <ScrollBox className="max-h-[min(50vh,360px)] p-2">
              <ul className="space-y-1" data-testid="memory-matches">
                {matches.map((m) => {
                  const picked = known?.id === m.id;
                  return (
                    <li key={m.id} className="flex snap-start flex-wrap items-start gap-x-2 gap-y-0.5 border-b border-line px-2 py-1.5 last:border-b-0">
                      <div className="min-w-0 flex-1">
                        <p className="text-body break-words text-fg">
                          {m.title}
                          {run.workspace !== undefined && <span className="text-muted">, {m.repo ?? m.workspace}</span>}
                        </p>
                        {m.excerpt !== "" && <p className="line-clamp-2 text-body break-words text-muted">{m.excerpt}</p>}
                      </div>
                      <Button type="button" variant={picked ? "secondary" : "ghost"} size="xs" className="text-body" aria-pressed={picked} onClick={() => onKnown(picked ? undefined : m)}>
                        This was already known
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </ScrollBox>
          </PopoverContent>
        </Popover>
      )}
    </section>
  );
}

function anchorProblem(path: string, anchors: readonly MemoryAnchor[]): string | null {
  if (path === "") return null;
  if (anchors.length >= MEMORY_LIMITS.anchors) return `At most ${MEMORY_LIMITS.anchors} paths.`;
  if (unusableAnchorPath(path)) return "Give a path relative to the repo, with / between folders, without .. and without a credential.";
  if (anchors.some((a) => a.path === path)) return "This path is already in the list.";
  return null;
}

// The paths of the note: remove one, edit one (it moves into the field), or add one. The server checks the same rules.
function AnchorEditor({ anchors, onChange }: { anchors: readonly MemoryAnchor[]; onChange: (anchors: MemoryAnchor[]) => void }) {
  const id = useId();
  const [path, setPath] = useState("");
  const trimmed = path.trim();
  const problem = anchorProblem(trimmed, anchors);
  const add = () => {
    if (trimmed === "" || problem !== null) return;
    onChange([...anchors, { path: trimmed }]);
    setPath("");
  };
  return (
    <div className="space-y-1.5">
      {anchors.length === 0 ? (
        <p className="text-body text-muted">No paths: the note is about the whole repo.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="remember-anchors">
          <span className="text-body text-muted">Paths</span>
          <ul className="contents">
            {anchors.map((a) => (
              <li key={a.path} className="flex max-w-full snap-start items-center rounded-md bg-raised text-body">
                <Button type="button" variant="ghost" size="xs" className="h-6 min-w-0 px-2 font-mono text-body break-all whitespace-normal text-fg" aria-label={`Edit the path ${a.path}`} onClick={() => (setPath(a.path), onChange(anchors.filter((b) => b.path !== a.path)))}>
                  {a.path}
                </Button>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`Remove the path ${a.path}`} onClick={() => onChange(anchors.filter((b) => b.path !== a.path))}>
                  <XIcon size={12} />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-path`} className="text-body text-muted">
          Add a path
        </label>
        <Input
          id={`${id}-path`}
          value={path}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            add();
          }}
          placeholder="src/queue/ or src/queue/retry.ts"
          aria-describedby={problem !== null ? `${id}-problem` : undefined}
          aria-invalid={problem !== null || undefined}
          className="h-8 min-w-0 flex-1 font-mono text-body"
          disabled={anchors.length >= MEMORY_LIMITS.anchors && trimmed === ""}
        />
        <Button type="button" variant="outline" size="sm" onClick={add} disabled={trimmed === "" || problem !== null}>
          Add
        </Button>
      </div>
      {problem !== null && (
        <MarkedLine kind="failed" id={`${id}-problem`}>
          {problem}
        </MarkedLine>
      )}
      {anchors.length >= MEMORY_LIMITS.anchors && trimmed === "" && <p className="text-body text-muted">At most {MEMORY_LIMITS.anchors} paths. Remove one to add another.</p>}
    </div>
  );
}

// `memory` absent: the server answered without it, so it does not know "Remember this" (an older server).
export type MemoryOutcomeState = { memory?: EvaluationMemory; draft: { title: string; anchors: MemoryAnchor[]; body: string } };

const resultLine = (r: EvaluationMemory["results"][number]): string => {
  const where = r.repo ?? r.workspace ?? "";
  if (r.error !== undefined) return `Not kept for ${where}: ${r.error}.`;
  if (r.repeated) return `Counted as a repeat of a note of ${where}.`;
  return `Kept in the memory of ${where}.${r.notice ? ` ${r.notice}` : ""}`;
};

/**
 * What became of "Remember this" after the decision was recorded, per repo or workspace. A failed save can be tried
 * again with the text the person wrote; the server makes at most one node per evaluation and repo, so trying again
 * makes only the missing ones.
 */
export function MemoryOutcome({ run, outcome, onChange }: { run: Run; outcome: MemoryOutcomeState; onChange: (next: MemoryOutcomeState | null) => void }) {
  const id = useId();
  const once = useOnce();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(outcome.draft.title);
  const [body, setBody] = useState(outcome.draft.body);
  const [anchors, setAnchors] = useState(outcome.draft.anchors);
  const memory = outcome.memory;
  const retry = useMutation({
    mutationFn: (evaluation: number) => rememberEvaluation(run.id, { evaluation, body: body.trim(), anchors, ...(title.trim() !== "" ? { title: title.trim() } : {}) }),
    onSuccess: (saved) => {
      setEditing(false);
      onChange({ memory: saved, draft: { title, body, anchors } });
    },
  });
  const tooLong = body.trim().length > MEMORY_LIMITS.body;
  const lines =
    memory === undefined
      ? ["Your decision is recorded. The note was not kept: the server did not say anything about memory, so it may be older than this page."]
      : memory.error !== undefined
        ? [`Your decision is recorded. The note was not kept in memory: ${memory.error}.`]
        : memory.results.length === 0
          ? ["Your decision is recorded. The note was not kept: no repo or workspace was named."]
          : memory.results.map(resultLine);
  if (memory?.left_out !== undefined && memory.left_out.length > 0) lines.push(`Left out, because they name no repo of the run: ${memory.left_out.join(", ")}.`);
  const failed = memory !== undefined && (memory.error !== undefined || memory.results.some((r) => r.error !== undefined && !r.error.startsWith("memory is off")));
  const ok = memory !== undefined && memory.error === undefined && memory.results.length > 0 && memory.results.every((r) => r.error === undefined);
  return (
    <div className="space-y-2" data-testid="memory-outcome">
      <div role="status" className="flex items-start gap-2 text-body text-fg">
        {!ok && <Mark kind="need" className="mt-[3px]" />}
        <div className="min-w-0 space-y-0.5 break-words">
          {lines.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
        {failed && !editing && (
          <Button type="button" variant="link" size="xs" className="h-auto shrink-0 px-0 text-body" onClick={() => setEditing(true)}>
            Try again…
          </Button>
        )}
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Close this message" className="ml-auto shrink-0" onClick={() => onChange(null)}>
          <XIcon size={12} />
        </Button>
      </div>
      {failed && editing && memory !== undefined && (
        <form
          className="space-y-2"
          aria-label="Try again to keep the note in memory"
          onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setEditing(false))}
          onSubmit={(e) => {
            e.preventDefault();
            if (body.trim() !== "" && !tooLong) once(() => retry.mutateAsync(memory.evaluation).catch(() => undefined));
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`${id}-title`} className="text-body text-muted">
              Title
            </label>
            <Input id={`${id}-title`} value={title} maxLength={MEMORY_LIMITS.title} onChange={(e) => setTitle(e.target.value)} placeholder="Optional. The first line of the text by default." className="h-8 min-w-0 flex-1 text-body" autoFocus />
          </div>
          <label htmlFor={`${id}-body`} className="block text-body text-muted">
            Text of the note
          </label>
          <Textarea id={`${id}-body`} rows={3} value={body} onChange={(e) => setBody(e.target.value)} className="max-h-[20vh] min-h-16 resize-y text-body" aria-describedby={`${id}-error`} />
          <AnchorEditor anchors={anchors} onChange={setAnchors} />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="outline" size="sm" disabled={body.trim() === "" || tooLong || retry.isPending}>
              {retry.isPending && <SpinnerIcon size={14} />}
              Keep in memory
            </Button>
          </div>
          <div id={`${id}-error`} role="status">
            {(tooLong || retry.error) && <MarkedLine kind="failed">{tooLong ? `The text has ${body.trim().length} characters; memory keeps at most ${MEMORY_LIMITS.body}.` : retry.error?.message}</MarkedLine>}
          </div>
        </form>
      )}
    </div>
  );
}

export function useRememberDraft(pack: EvidencePack, stored: DecisionDraft, change: (part: Partial<DecisionDraft>) => void) {
  const paths = useMemo(() => changedPaths(pack), [pack]);
  const { box, title, anchors, known } = stored;
  const draft: RememberDraft = { title, anchors: anchors ?? paths.anchors, ...(known ? { known } : {}) };
  return {
    box,
    setBox: (next: boolean) => change({ box: next }),
    draft,
    leftOut: anchors === null ? paths.left_out : 0,
    setDraft: (next: RememberDraft) => change({ title: next.title, anchors: next.anchors, known: next.known }),
  };
}
