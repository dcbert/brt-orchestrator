import { REDACTED, showHidden } from "@brt/protocol";
import type { DiffLine } from "../transcript/diff.ts";

// The rows of the whole file: the changed lines as the patch marks them, and every other line between them.

function fileLines(text: string): { lines: string[]; unusual: boolean } {
  // A last line that ends in CR has none in the patch.
  const lines = text.replace(/\r\n/g, "\n").replace(/\r$/, "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  let unusual = false;
  const shown = lines.map((line) => {
    const read = showHidden(line);
    unusual ||= read.unusual;
    return read.text;
  });
  return { lines: shown, unusual };
}

// The redaction writes a JSON pair back with its own spacing.
const pairs = (text: string) => text.replace(/"\s*:\s*"/g, '":"');

// Whether `text` is `shown` with something else at each [redacted]. In one pass over the text: the file comes from a
// machine, and a pattern made of it could hold the page for minutes.
function fits(text: string, shown: string | undefined): boolean {
  if (shown === undefined) return false;
  if (text === shown) return true;
  if (!shown.includes(REDACTED)) return false;
  const whole = pairs(text);
  const pieces = pairs(shown).split(REDACTED);
  const first = pieces[0] as string;
  const last = pieces.at(-1) as string;
  if (!whole.startsWith(first) || !whole.endsWith(last)) return false;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = whole.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return at <= whole.length - last.length;
}

export type WholeFile = { rows: DiffLine[]; unusual: boolean };

/**
 * The rows of the patch keep the text of the patch; only the unchanged lines outside it are those of the file.
 *
 * null when the file does not hold the patch: a line of the patch is not at its place, or the two versions differ
 * where the patch shows no change. The page then shows the patch.
 */
export function wholeFile(patch: readonly DiffLine[], oldText: string, newText: string): WholeFile | null {
  const a = fileLines(oldText);
  const b = fileLines(newText);
  const rows: DiffLine[] = [];
  let i = 0;
  let j = 0;
  const context = (text: string) => {
    rows.push({ kind: "ctx", text, oldLine: i + 1, line: j + 1 });
    i++;
    j++;
  };
  // The unchanged lines up to the next line of the patch, which are the same number in both versions. A key block
  // can be replaced in one version and not in the other; the replaced line is shown then.
  const fill = (count: number): boolean => {
    if (!Number.isInteger(count) || count < 0 || i + count > a.lines.length || j + count > b.lines.length) return false;
    for (let k = 0; k < count; k++) {
      const before = a.lines[i] as string;
      const after = b.lines[j] as string;
      if (fits(before, after)) context(after);
      else if (fits(after, before)) context(before);
      else return false;
    }
    return true;
  };
  for (const line of patch) {
    const gap = line.kind === "add" ? (line.line ?? NaN) - 1 - j : (line.oldLine ?? NaN) - 1 - i;
    if (!fill(gap)) return null;
    if (line.kind !== "add" && !fits(line.text, a.lines[i])) return null;
    if (line.kind !== "del" && (line.line !== j + 1 || !fits(line.text, b.lines[j]))) return null;
    if (line.kind === "ctx") context(line.text);
    else if (line.kind === "add") rows.push({ kind: "add", text: line.text, line: ++j });
    else rows.push({ kind: "del", text: line.text, oldLine: ++i });
  }
  if (a.lines.length - i !== b.lines.length - j || !fill(a.lines.length - i)) return null;
  return { rows, unusual: a.unusual || b.unusual };
}

// Unchanged lines this far from a change stay in view, as in the patch.
const CONTEXT = 3;

export type Segment = { from: number; to: number; folded: boolean };

// The rows as runs that are shown and runs of unchanged lines that are folded. `to` is not part of a run.
export function foldRows(rows: readonly DiffLine[]): Segment[] {
  const near = new Array<boolean>(rows.length).fill(false);
  rows.forEach((row, i) => {
    if (row.kind !== "ctx") for (let k = Math.max(0, i - CONTEXT); k <= Math.min(rows.length - 1, i + CONTEXT); k++) near[k] = true;
  });
  const segments: Segment[] = [];
  near.forEach((shown, i) => {
    const last = segments.at(-1);
    if (last && last.folded === !shown) last.to = i + 1;
    else segments.push({ from: i, to: i + 1, folded: !shown });
  });
  // One hidden line takes as much room as the button that opens it.
  return segments.map((s) => (s.folded && s.to - s.from === 1 ? { ...s, folded: false } : s));
}

export type Pair = { left: number | null; right: number | null };

// Side by side: a removed line stands beside the added line that follows it, an unchanged line on both sides.
export function pairRows(rows: readonly DiffLine[], from: number, to: number): Pair[] {
  const pairs: Pair[] = [];
  let dels: number[] = [];
  let adds: number[] = [];
  const flush = () => {
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) pairs.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    dels = [];
    adds = [];
  };
  for (let i = from; i < to; i++) {
    const kind = rows[i]?.kind;
    if (kind === "del") {
      if (adds.length > 0) flush();
      dels.push(i);
    } else if (kind === "add") adds.push(i);
    else {
      flush();
      pairs.push({ left: i, right: i });
    }
  }
  flush();
  return pairs;
}

// The rows that are on the page before "more lines": the first `budget` of them, where a fold takes one. `end` is the
// number of rows of `rows` that they cover, `changed` the added and removed rows left out.
export function limitRows(rows: readonly DiffLine[], segments: readonly Segment[], budget: number): { segments: Segment[]; end: number; changed: number } {
  const shown: Segment[] = [];
  let used = 0;
  for (const s of segments) {
    if (used >= budget) break;
    const to = s.folded ? s.to : Math.min(s.to, s.from + budget - used);
    used += s.folded ? 1 : to - s.from;
    shown.push({ ...s, to });
  }
  const end = shown.at(-1)?.to ?? 0;
  return { segments: shown, end, changed: rows.slice(end).filter((r) => r.kind !== "ctx").length };
}
