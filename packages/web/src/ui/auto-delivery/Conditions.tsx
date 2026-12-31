import { AUTO_DELIVERY_LIMITS, BUILTIN_PROTECTED_PATHS, isLooserCondition, MergeMethod, protectedPathProblem, type AutoDeliveryCondition, type AutoDeliveryRepo } from "@brt/protocol";
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { setAutoDeliveryCondition } from "../../api.ts";
import { useFeed } from "../../feed/react.tsx";
import { modeWords } from "../../auto-delivery/model.ts";
import { exactTime, repoDefaults } from "../../auto-delivery/settings-model.ts";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint } from "../shared/Notice.tsx";
import { LoosenDialog } from "./dialogs.tsx";
import type { useAutoDeliveryWrite } from "./Section.tsx";

export function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <h4 className="text-body font-semibold text-ink">{title}</h4>
      {children}
    </div>
  );
}

type Loosen = { field: AutoDeliveryCondition; value: number | string[] | MergeMethod; what: string; before: string; after: string };

const pathsText = (paths: readonly string[]) => (paths.length === 0 ? "none" : paths.join(", "));

export function limitProblem(text: string, max: number): string | null {
  const t = text.trim();
  if (t === "") return "Write a whole number.";
  return /^\d+$/.test(t) && Number(t) >= 1 && Number(t) <= max ? null : `Write a whole number from 1 to ${max}.`;
}

// Tightening goes out at once with the version read; loosening asks first, as switching on does.
export function Conditions({
  alias,
  entry,
  loginRequired,
  write,
  onDirtyChange,
}: {
  alias: string;
  entry: AutoDeliveryRepo | undefined;
  loginRequired: boolean;
  write: ReturnType<typeof useAutoDeliveryWrite>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const words = modeWords(useFeed((s) => s.autoDeliveryMode));
  const lines = entry?.max_changed_lines ?? repoDefaults.max_changed_lines;
  const files = entry?.max_files ?? repoDefaults.max_files;
  const paths = entry?.protected_paths ?? repoDefaults.protected_paths;
  const method = entry?.merge_method ?? repoDefaults.merge_method;
  const moved = entry?.merge_method_changed_by_server;
  const [linesText, setLinesText] = useState(String(lines));
  const [filesText, setFilesText] = useState(String(files));
  const [newPath, setNewPath] = useState("");
  const [loosen, setLoosen] = useState<Loosen | null>(null);
  const [shownBuiltin, setShownBuiltin] = useState(false);
  const ids = { lines: useId(), files: useId(), path: useId() };
  const key = `condition:${alias}`;
  const busy = write.pending !== null;
  const off = !loginRequired;

  // A stored value that changed elsewhere replaces a field nobody typed in.
  const [seen, setSeen] = useState({ lines, files });
  if (seen.lines !== lines || seen.files !== files) {
    if (linesText === String(seen.lines)) setLinesText(String(lines));
    if (filesText === String(seen.files)) setFilesText(String(files));
    setSeen({ lines, files });
  }
  const dirty = linesText.trim() !== String(lines) || filesText.trim() !== String(files) || newPath.trim() !== "";
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const send = (field: AutoDeliveryCondition, value: number | string[] | MergeMethod, extra: { confirm?: string; name?: string } = {}) =>
    setAutoDeliveryCondition(alias, { [field]: value, if_changed_at: entry?.changed_at ?? null, ...extra });
  const change = (field: AutoDeliveryCondition, value: number | string[] | MergeMethod, old: unknown, words: Omit<Loosen, "field" | "value">, after?: () => void) => {
    if (isLooserCondition(field, old, value)) {
      setLoosen({ field, value, ...words });
      return;
    }
    write.send(key, async () => {
      const state = await send(field, value);
      after?.();
      return state;
    });
  };

  const linesProblem = limitProblem(linesText, AUTO_DELIVERY_LIMITS.maxChangedLines);
  const filesProblem = limitProblem(filesText, AUTO_DELIVERY_LIMITS.maxFiles);
  const typedPath = newPath.trim();
  const pathProblem =
    typedPath === "" ? null : paths.includes(typedPath) ? "This path is in the list already." : BUILTIN_PROTECTED_PATHS.includes(typedPath) ? "This path is in the built-in list already." : protectedPathProblem(typedPath);
  const full = paths.length >= AUTO_DELIVERY_LIMITS.protectedPaths;
  const addPath = () => {
    if (typedPath === "" || pathProblem !== null || full) return;
    change("protected_paths", [...paths, typedPath], paths, { what: "Protected paths", before: pathsText(paths), after: pathsText([...paths, typedPath]) }, () => setNewPath(""));
  };
  const onPathKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") e.preventDefault();
  };

  return (
    <>
      <Block title="Size limit">
        <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
          <LimitField id={ids.lines} label="Changed lines at most" text={linesText} problem={linesProblem} disabled={off} onChange={setLinesText} />
          <LimitField id={ids.files} label="Files at most" text={filesText} problem={filesProblem} disabled={off} onChange={setFilesText} />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-6"
            disabled={off || busy || linesProblem !== null || filesProblem !== null || (Number(linesText) === lines && Number(filesText) === files)}
            onClick={() => {
              if (Number(linesText) !== lines) change("max_changed_lines", Number(linesText), lines, { what: "Changed lines at most", before: String(lines), after: linesText.trim() });
              else change("max_files", Number(filesText), files, { what: "Files at most", before: String(files), after: filesText.trim() });
            }}
          >
            Save the limit
          </Button>
        </div>
        <p className="text-body text-muted">
          Defaults {repoDefaults.max_changed_lines} lines and {repoDefaults.max_files} files. A lower limit is saved at once; a higher one asks first. One limit is saved at a time.
        </p>
      </Block>

      <Block title="Protected paths">
        <p className="text-body text-muted">A run that changes a matching file waits for a person. `*` stays inside one folder, `**` is any number of folders.</p>
        <Disclosure label={`${BUILTIN_PROTECTED_PATHS.length} built-in paths, always protected`} open={shownBuiltin} onOpenChange={setShownBuiltin}>
          <ul className="flex flex-wrap gap-1.5" aria-label="Built-in protected paths">
            {BUILTIN_PROTECTED_PATHS.map((p) => (
              <li key={p} className="pr-2 font-mono text-body text-muted">
                {p}
              </li>
            ))}
          </ul>
        </Disclosure>
        {paths.length === 0 ? (
          <p className="text-body text-muted">This repo adds no paths of its own.</p>
        ) : (
          <ul className="space-y-1" aria-label={`Protected paths of ${alias}`}>
            {paths.map((p) => (
              <li key={p} className="flex items-center gap-2 text-body">
                <span className="min-w-0 font-mono text-fg [overflow-wrap:anywhere]">{p}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-body"
                  disabled={off || busy}
                  aria-label={`Remove the protected path ${p}`}
                  onClick={() => {
                    const next = paths.filter((x) => x !== p);
                    change("protected_paths", next, paths, { what: "Protected paths", before: pathsText(paths), after: pathsText(next) });
                  }}
                >
                  Remove…
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div>
          <Label htmlFor={ids.path} className="mb-1.5 text-body text-muted">
            Add a path
          </Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={ids.path}
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              onKeyDown={onPathKey}
              placeholder="package.json"
              maxLength={AUTO_DELIVERY_LIMITS.protectedPath + 20}
              spellCheck={false}
              disabled={off || full}
              aria-invalid={pathProblem !== null}
              {...(pathProblem !== null ? { "aria-describedby": `${ids.path}-error` } : {})}
              className="h-8 w-72 font-mono text-body"
            />
            <Button type="button" variant="outline" size="sm" onClick={addPath} disabled={off || busy || full || typedPath === "" || pathProblem !== null}>
              Add
            </Button>
          </div>
          {pathProblem !== null && (
            <FieldHint id={`${ids.path}-error`} error>
              {pathProblem}
            </FieldHint>
          )}
          <p className="mt-1.5 text-body text-muted">Adding a path is saved at once. Removing one asks first.{full ? ` At most ${AUTO_DELIVERY_LIMITS.protectedPaths} paths.` : ""}</p>
        </div>
      </Block>

      <Block title="Merge method">
        <div className="flex flex-wrap items-center gap-3">
          <NativeSelect
            aria-label={`Merge method of ${alias}`}
            size="sm"
            className="h-8 w-40 text-body"
            value={method}
            disabled={off || busy}
            onChange={(e) => {
              const next = MergeMethod.safeParse(e.target.value);
              if (next.success && next.data !== method) change("merge_method", next.data, method, { what: "Merge method", before: method, after: next.data });
            }}
          >
            {MergeMethod.options.map((m) => (
              <NativeSelectOption key={m} value={m}>
                {m}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <span className="text-body text-muted">{words.methodNote} Another method asks first.</span>
        </div>
        {moved !== undefined && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="merge-method-moved">
            <MarkedLine className="min-w-0 flex-1 basis-72">
              Changed by the server from {moved.from} to {method} on {exactTime(moved.at)}: the default changed. If you chose {moved.from} before, choose it again. Until a person sets the method, this note stays.
            </MarkedLine>
            <Button type="button" variant="outline" size="sm" disabled={off || busy} onClick={() => change("merge_method", method, method, { what: "Merge method", before: method, after: method })}>
              Keep {method}
            </Button>
          </div>
        )}
      </Block>

      {off && <p className="text-body text-muted">Conditions cannot be changed while the server runs without login.</p>}
      {write.error?.key === key && (
        <MarkedLine kind="failed" role="alert">
          The server did not save it: {write.error.text}
        </MarkedLine>
      )}

      {loosen !== null && (
        <LoosenDialog
          alias={alias}
          what={loosen.what}
          before={loosen.before}
          after={loosen.after}
          onClose={() => setLoosen(null)}
          onConfirm={async (typed, name) => {
            const state = await send(loosen.field, loosen.value, { confirm: typed, name });
            write.apply(state);
            if (loosen.field === "protected_paths") setNewPath("");
            setLoosen(null);
          }}
        />
      )}
    </>
  );
}

function LimitField({ id, label, text, problem, disabled, onChange }: { id: string; label: string; text: string; problem: string | null; disabled: boolean; onChange: (text: string) => void }) {
  return (
    <div>
      <Label htmlFor={id} className="mb-1.5 text-body text-muted">
        {label}
      </Label>
      <Input
        id={id}
        value={text}
        inputMode="numeric"
        disabled={disabled}
        aria-invalid={problem !== null}
        {...(problem !== null ? { "aria-describedby": `${id}-error` } : {})}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
        className="h-8 w-24 font-mono text-body"
      />
      {problem !== null && (
        <FieldHint id={`${id}-error`} error>
          {problem}
        </FieldHint>
      )}
    </div>
  );
}
