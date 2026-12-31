import { showHidden } from "@brt/protocol";
import { lineDiff, type DiffLine } from "../../transcript/diff.ts";

// A notebook as the text of its cells. It is a help to read; what is judged stays the patch.

export const isNotebook = (path: string): boolean => path.toLowerCase().endsWith(".ipynb");

const MAX_CHARS = 2_000_000;
const MAX_LINES = 5_000;

// What a cell holds beside its text. plain: nothing that a person would miss.
type Part = { text: string; json: string; plain: boolean };
// outputs: with the run numbers. own: settings, attachments and all other data of the cells. root: the same of the notebook.
type Cells = { lines: string[]; outputs: Part[]; own: Part[]; root: string; plainRoot: boolean };

const isEmpty = (value: unknown): boolean => value === undefined || JSON.stringify(value) === "{}";

const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

// JSON.parse keeps only the last of two equal keys, so what the first one holds would be on no line of the page.
function keysOf(value: unknown): number {
  const open = [value];
  let count = 0;
  while (open.length > 0) {
    const one = open.pop();
    if (typeof one !== "object" || one === null) continue;
    const values = Object.values(one);
    if (!Array.isArray(one)) count += values.length;
    for (const next of values) open.push(next);
  }
  return count;
}
const keysIn = (json: string): number => (json.match(/"[^"\\]*(?:\\.[^"\\]*)*"(?:\s*:)?/gs) ?? []).filter((token) => token.endsWith(":")).length;

function cellsOf(text: string): Cells | null {
  if (text === "") return { lines: [], outputs: [], own: [], root: "", plainRoot: true };
  let root: Record<string, unknown> | null;
  try {
    root = record(JSON.parse(text));
  } catch {
    return null;
  }
  if (root === null || !Array.isArray(root.cells) || keysIn(text) !== keysOf(root)) return null;
  const { cells, ...rest } = root;
  const lines: string[] = [];
  const outputs: Part[] = [];
  const own: Part[] = [];
  const { metadata: about, nbformat, nbformat_minor, ...unknown } = rest;
  const plainRoot = isEmpty(about) && isEmpty(unknown) && [nbformat, nbformat_minor].every((n) => n === undefined || typeof n === "number");
  for (const entry of cells as unknown[]) {
    const cell = record(entry);
    if (cell === null) return null;
    const { source, outputs: shown, execution_count, cell_type, ...other } = cell;
    const parts = typeof source === "string" ? [source] : source;
    if (!Array.isArray(parts) || !parts.every((part) => typeof part === "string")) return null;
    const type = cell_type === "code" || cell_type === "markdown" || cell_type === "raw" ? cell_type : "unknown";
    // Only the head of a cell starts at the left, so the text of a cell cannot look like one.
    lines.push(`${type} cell`);
    // A JSON escape can carry a character that the patch showed as harmless text.
    for (const line of parts.join("").split(/\r\n|\n|\r/)) lines.push(`    ${showHidden(line).text}`);
    if (lines.length > MAX_LINES) return null;
    const saved = [shown ?? [], execution_count ?? null];
    const { id, metadata, ...data } = other;
    const text = parts.join("");
    outputs.push({ text, json: JSON.stringify(saved), plain: JSON.stringify(saved) === "[[],null]" });
    own.push({ text, json: JSON.stringify([other, cell_type]), plain: type !== "unknown" && isEmpty(metadata) && isEmpty(data) && (id === undefined || (typeof id === "string" && id.length <= 64)) });
  }
  return { lines, outputs, own, root: JSON.stringify(rest), plainRoot };
}

// With as many cells as before the place counts. Else a cell can have moved, and only its text says which one it is.
function differ(old: readonly Part[], now: readonly Part[]): boolean {
  if (old.length === now.length) return now.some((part, i) => part.json !== old[i]?.json);
  const list = (parts: readonly Part[]): string => JSON.stringify(parts.flatMap((part) => (part.plain ? [] : [[part.text, part.json]])));
  return list(old) !== list(now);
}

// isNew: there was no notebook before, so outputs and rest say what it holds.
export type NotebookDiff = { isNew: boolean; lines: DiffLine[]; outputs: boolean; rest: boolean };

/** null: too large, or not a notebook with cells that can be read. */
export function notebookDiff(before: string, after: string): NotebookDiff | null {
  if (before.length + after.length > MAX_CHARS) return null;
  const old = cellsOf(before);
  const now = cellsOf(after);
  if (old === null || now === null) return null;
  return {
    lines: lineDiff(old.lines.join("\n"), now.lines.join("\n")),
    isNew: before === "",
    outputs: differ(old.outputs, now.outputs),
    rest: differ(old.own, now.own) || (before === "" ? !now.plainRoot : old.root !== now.root),
  };
}
