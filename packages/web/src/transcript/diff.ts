// line and oldLine: the numbers in the new and the old file of a line of a patch (splitPatch). Absent elsewhere.
export type DiffLine = { kind: "add" | "del" | "ctx"; text: string; line?: number; oldLine?: number };

export type FileDiff = {
  path: string;
  // What the change is, for example "edit", "edit 2 of 3", "new file content".
  title: string;
  lines: DiffLine[];
  added: number;
  removed: number;
  // Line numbers are real only for a whole new file. An edit does not say where in the file it is.
  numbered: boolean;
  // Set by the Evaluate page: the id of this block. Each line with a number gets `<anchor>-L<line>`.
  anchor?: string;
};

// Above this many cells the LCS table costs too much; the diff falls back to "all removed, all added".
const MAX_CELLS = 2_000_000;

// A final newline ends the last line; it does not start an empty one.
const splitLines = (text: string): string[] => (text === "" ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"));

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const out: DiffLine[] = a.slice(0, head).map((text) => ({ kind: "ctx", text }));
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const n = midA.length;
  const m = midB.length;

  if (n * m > MAX_CELLS) {
    for (const text of midA) out.push({ kind: "del", text });
    for (const text of midB) out.push({ kind: "add", text });
  } else {
    // lcs[i * (m + 1) + j] = length of the longest common subsequence of midA[i..] and midB[j..].
    const lcs = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * (m + 1) + j] =
          midA[i] === midB[j]
            ? (lcs[(i + 1) * (m + 1) + j + 1] ?? 0) + 1
            : Math.max(lcs[(i + 1) * (m + 1) + j] ?? 0, lcs[i * (m + 1) + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        out.push({ kind: "ctx", text: midA[i] ?? "" });
        i++;
        j++;
      } else if (j < m && (i === n || (lcs[i * (m + 1) + j + 1] ?? 0) >= (lcs[(i + 1) * (m + 1) + j] ?? 0))) {
        out.push({ kind: "add", text: midB[j] ?? "" });
        j++;
      } else {
        out.push({ kind: "del", text: midA[i] ?? "" });
        i++;
      }
    }
    // Show removed lines before added ones inside each changed block, as `diff -u` does.
    reorderBlocks(out, head);
  }
  for (const text of b.slice(b.length - tail)) out.push({ kind: "ctx", text });
  return out;
}

function reorderBlocks(lines: DiffLine[], from: number) {
  let i = from;
  while (i < lines.length) {
    if (lines[i]?.kind === "ctx") {
      i++;
      continue;
    }
    let end = i;
    while (end < lines.length && lines[end]?.kind !== "ctx") end++;
    const block = lines.slice(i, end);
    const sorted = [...block.filter((l) => l.kind === "del"), ...block.filter((l) => l.kind === "add")];
    lines.splice(i, block.length, ...sorted);
    i = end;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function fileDiff(path: string, title: string, lines: DiffLine[], numbered = false): FileDiff {
  return {
    path,
    title,
    lines,
    added: lines.filter((l) => l.kind === "add").length,
    removed: lines.filter((l) => l.kind === "del").length,
    numbered,
  };
}

const added = (text: string): DiffLine[] => splitLines(text).map((t) => ({ kind: "add", text: t }));

/**
 * The file changes that an editing tool call asks for, from its input alone: Edit (old_string →
 * new_string), MultiEdit (a list of those), Write (whole new content) and NotebookEdit (new cell source).
 * Returns null for any other input, so the card shows the plain output instead.
 */
export function editDiffs(name: string, input: unknown): FileDiff[] | null {
  if (typeof input !== "object" || input === null) return null;
  const rec = input as Record<string, unknown>;
  const path = str(rec.file_path) ?? str(rec.notebook_path) ?? str(rec.path) ?? "";

  if (Array.isArray(rec.edits)) {
    const edits = rec.edits.filter(
      (e): e is { old_string: string; new_string: string } =>
        typeof e === "object" && e !== null && typeof e.old_string === "string" && typeof e.new_string === "string",
    );
    if (edits.length === 0) return null;
    return edits.map((e, i) => fileDiff(path, edits.length === 1 ? "edit" : `edit ${i + 1} of ${edits.length}`, lineDiff(e.old_string, e.new_string)));
  }
  const oldString = str(rec.old_string);
  const newString = str(rec.new_string);
  if (oldString !== null && newString !== null) {
    const title = rec.replace_all === true ? "edit, every occurrence" : "edit";
    return [fileDiff(path, title, lineDiff(oldString, newString))];
  }
  const content = str(rec.content);
  if (name === "Write" && content !== null) return [fileDiff(path, "new file content", added(content), true)];
  const source = str(rec.new_source);
  if (name === "NotebookEdit") {
    const cell = str(rec.cell_id);
    const where = cell ? ` cell ${cell}` : " cell";
    if (rec.edit_mode === "delete") return [fileDiff(path, `delete${where}`, [])];
    if (source !== null) return [fileDiff(path, `${rec.edit_mode === "insert" ? "insert" : "replace"}${where}`, added(source))];
  }
  return null;
}
