import type { DiffFile } from "./pipeline.ts";

// Reads the patch of an evidence pack. The web shows it with these blocks, and the warnings of the pack
// (evidenceWarnings) count what it cannot show, so the page and the automatic delivery decision read it the same way.

// line: the number in the new file (added and context lines). oldLine: in the old file (removed and context lines).
export type PatchLine = { kind: "add" | "del" | "ctx"; text: string; line?: number; oldLine?: number };

export type PatchFile = {
  path: string;
  // What the change is, for example "new file", "renamed from x".
  title: string;
  lines: PatchLine[];
  added: number;
  removed: number;
  numbered: boolean;
  // Set by the Evaluate page: the id of this block.
  anchor?: string;
  oldPath: string | null;
  binary: boolean;
  unusualContent?: boolean;
  // The old or the new mode is 120000 (a symbolic link) or 160000 (a submodule): what it points to is not in the patch.
  special?: "symlink" | "submodule";
};

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
const utf8 = new TextEncoder();

// Reads one name that git wrote in C-style quotes, starting at the opening quote. Octal escapes are bytes of
// the UTF-8 name. Returns the decoded name and the index after the closing quote, or null when it is not closed.
function readQuoted(s: string, start: number): [string, number] | null {
  const bytes: number[] = [];
  let i = start + 1;
  while (i < s.length) {
    const c = s.charAt(i);
    if (c === '"') return [new TextDecoder().decode(new Uint8Array(bytes)), i + 1];
    if (c !== "\\") {
      const cp = s.codePointAt(i) ?? 0;
      const ch = String.fromCodePoint(cp);
      bytes.push(...utf8.encode(ch));
      i += ch.length;
      continue;
    }
    const next = s.charAt(i + 1);
    const octal = /^[0-7]{3}/.exec(s.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[0], 8) & 0xff);
      i += 4;
    } else if (next in ESCAPES) {
      bytes.push(ESCAPES[next] ?? 0);
      i += 2;
    } else {
      bytes.push(...utf8.encode(next));
      i += 2;
    }
  }
  return null;
}

export function decodeGitPath(p: string): string {
  if (!p.startsWith('"')) return p;
  const read = readQuoted(p, 0);
  return read && read[1] === p.length ? read[0] : p;
}

// git ends a ---/+++ name that has a space with a tab.
const fileName = (p: string) => decodeGitPath(p.replace(/\t$/, ""));
const stripPrefix = (p: string) => fileName(p).replace(/^[ab]\//, "");

// "a/x b/y" of a diff --git line. Unquoted names with spaces are only exact when both are the same, so
// ---/+++ and rename lines win when present.
function gitPaths(line: string): [string, string] {
  const rest = line.slice("diff --git ".length);
  const strip = (p: string) => p.replace(/^[ab]\//, "");
  if (rest.startsWith('"')) {
    const first = readQuoted(rest, 0);
    if (first && rest.charAt(first[1]) === " ") {
      const second = rest.slice(first[1] + 1);
      return [strip(first[0]), strip(decodeGitPath(second))];
    }
    return [rest, rest];
  }
  const quotedSecond = / ("b\/.*")$/.exec(rest);
  if (quotedSecond?.[1] !== undefined) return [strip(rest.slice(0, quotedSecond.index)), strip(decodeGitPath(quotedSecond[1]))];
  const half = (rest.length - 5) / 2;
  if (Number.isInteger(half) && half > 0) {
    const a = rest.slice(2, 2 + half);
    if (rest === `a/${a} b/${a}`) return [a, a];
  }
  const m = /^a\/(\S+) b\/(.+)$/.exec(rest);
  if (!m) return [rest, rest];
  return [m[1] ?? rest, m[2] ?? rest];
}

/**
 * Splits a unified git patch into one FileDiff per file, for DiffView. Hunk headers become no line;
 * "\ No newline at end of file" is dropped. A patch cut at a size limit can end in the middle of a hunk:
 * the last file then simply has fewer lines.
 */
export function splitPatch(patch: string): PatchFile[] {
  // The number in the new file of the next added or context line; NaN until a hunk header gives it.
  let newLine = NaN;
  let oldLine = NaN;
  const files: PatchFile[] = [];
  let file: PatchFile | null = null;
  let inHunk = false;
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();

  const start = (path: string, oldPath: string | null): PatchFile => {
    const f: PatchFile = { path, oldPath, title: "", lines: [], added: 0, removed: 0, numbered: false, binary: false };
    files.push(f);
    inHunk = false;
    return f;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const [a, b] = gitPaths(line);
      file = start(b, a === b ? null : a);
      continue;
    }
    if (!file || !inHunk) {
      if (line.startsWith("--- ")) {
        const p = line.slice(4);
        if (!file) file = start(stripPrefix(p), null);
        if (p !== "/dev/null") file.oldPath = stripPrefix(p) === file.path ? null : stripPrefix(p);
        else file.title = file.title || "new file";
        continue;
      }
      if (file && line.startsWith("+++ ")) {
        const p = line.slice(4);
        if (p === "/dev/null") file.title = file.title || "deleted";
        else file.path = stripPrefix(p);
        if (file.oldPath === file.path) file.oldPath = null;
        continue;
      }
      const mode = file ? /^(?:(?:new file|deleted file|old|new) mode|index \S+) (120000|160000)$/.exec(line)?.[1] : undefined;
      if (file && mode !== undefined) file.special = mode === "120000" ? "symlink" : "submodule";
      if (file && line.startsWith("new file mode")) file.title = line.endsWith(" 120000") ? "new symlink, the line below is its target" : line.endsWith(" 160000") ? "new submodule" : line.endsWith("755") ? "new file, executable" : "new file";
      else if (file && line.startsWith("deleted file mode")) file.title = line.endsWith(" 160000") ? "submodule removed" : "deleted";
      else if (file && line.startsWith("old mode ")) file.title = `mode ${line.slice("old mode ".length)}`;
      else if (file && line.startsWith("new mode ")) file.title = `${file.title ?? "mode"} → ${line.slice("new mode ".length)}${line.endsWith("755") ? " (executable)" : ""}`;
      else if (file && /^index \S+ 120000$/.test(line)) file.title = "symlink, the lines below are its target";
      else if (file && line.startsWith("rename from ")) file.oldPath = fileName(line.slice("rename from ".length));
      else if (file && line.startsWith("rename to ")) file.path = fileName(line.slice("rename to ".length));
      else if (file && (line.startsWith("Binary files ") || line === "GIT binary patch")) file.binary = true;
    }
    if (!file) continue;
    if (line.startsWith("@@")) {
      inHunk = true;
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      oldLine = Number(header?.[1] ?? NaN);
      newLine = Number(header?.[2] ?? NaN);
      continue;
    }
    if (!inHunk) continue;
    const kind: PatchLine["kind"] | null = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith(" ") || line === "" ? "ctx" : null;
    if (kind === null) continue;
    const { text: shown, unusual } = showHidden(line.slice(1));
    if (unusual) file.unusualContent = true;
    const parsed: PatchLine = { kind, text: shown };
    if (kind !== "del" && Number.isSafeInteger(newLine)) parsed.line = newLine++;
    if (kind !== "add" && Number.isSafeInteger(oldLine)) parsed.oldLine = oldLine++;
    file.lines.push(parsed);
    if (kind === "add") file.added += 1;
    if (kind === "del") file.removed += 1;
  }
  for (const f of files) {
    if (f.oldPath && !f.title) f.title = `renamed from ${f.oldPath}`;
    if (f.unusualContent) f.title = `${f.title ? `${f.title} · ` : ""}invisible or direction characters in the content, shown as \\uXXXX`;
  }
  return files;
}

// A line of content as the page shows it, so a hidden character cannot make it read differently.
export function showHidden(line: string): { text: string; unusual: boolean } {
  let unusual = false;
  const text = line.replace(HIDDEN_IN_CONTENT, (c) => {
    if (c === "\t" || c === "\r") return c;
    unusual = true;
    return `\\u${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
  });
  return { text, unusual };
}

// Characters that can make a name look like another one: bidi controls, zero-width and other format
// characters, control characters, line and paragraph separators.
const UNUSUAL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
// Direction and invisible characters can make a line read differently from what it does. Tab and CR stay.
const HIDDEN_IN_CONTENT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export type SafeName = { text: string; unusual: boolean };

export function safeName(name: string): SafeName {
  let unusual = false;
  const text = name.replace(UNUSUAL, (c) => {
    unusual = true;
    return `\\u${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
  });
  return { text, unusual };
}

// One row of the change: a file of the list with its patch block, a file whose content is not in the patch,
// or a patch block that matches no file of the list. No block is ever dropped.
export type ChangeRow = { file: DiffFile | null; block: PatchFile | null };

export type MatchedPatch = {
  rows: ChangeRow[];
  // Files of the list without a block.
  missing: number;
  // Blocks that match no file of the list.
  extra: number;
};

export function matchPatch(files: readonly DiffFile[], blocks: readonly PatchFile[]): MatchedPatch {
  const unused = new Set(blocks.map((_, i) => i));
  const take = (match: (b: PatchFile) => boolean): PatchFile | null => {
    for (const i of unused) {
      const block = blocks[i];
      if (block && match(block)) {
        unused.delete(i);
        return block;
      }
    }
    return null;
  };
  const rows: ChangeRow[] = files.map((file) => ({ file, block: take((b) => b.path === file.path) ?? take((b) => b.oldPath === file.path) }));
  const missing = rows.filter((r) => r.block === null).length;
  const extra = [...unused].flatMap((i) => {
    const block = blocks[i];
    return block ? [{ file: null, block }] : [];
  });
  return { rows: [...rows, ...extra], missing, extra: extra.length };
}

// Why a row of the change shows fewer lines than the file list says, or no line at all. A problem is something a
// person cannot read on the page; the other reasons are harmless and only label the row.
export type RowReason = { mark: string; text: string; problem: boolean; partial?: boolean };

const lineCount = (x: { added: number; removed: number }) => x.added + x.removed;

function rowReason(row: ChangeRow, truncated: boolean, cut: PatchFile | undefined): RowReason | null {
  const { file, block } = row;
  if (block === null) {
    return truncated
      ? { mark: "not shown: patch cut", text: "Not shown: the patch was cut at the size limit before this file.", problem: true }
      : { mark: "not shown: content not in the patch", text: "The content of this file is not in the patch.", problem: true };
  }
  // The patch is cut at a number of characters, so the last block of a cut patch may stop anywhere, even in its header.
  const isCut = cut !== undefined && block.path === cut.path && block.oldPath === cut.oldPath;
  const shown = lineCount(block);
  const binary = file?.binary === true || block.binary;
  const expected = file && !binary ? lineCount(file) : undefined;
  if (expected !== undefined && shown < expected) {
    if (shown === 0) {
      return isCut
        ? { mark: "not shown: patch cut", text: "Not shown: the patch was cut at the size limit in the header of this file.", problem: true }
        : { mark: "not shown: content not in the patch", text: "The changed lines of this file are not in the patch.", problem: true };
    }
    return {
      mark: `cut: ${shown} of ${expected} lines shown`,
      text: isCut ? `The patch was cut at the size limit in this file: ${shown} of ${expected} changed lines are shown.` : `Only ${shown} of ${expected} changed lines of this file are in the patch.`,
      problem: true,
      partial: true,
    };
  }
  if (isCut && (block.lines.length === 0 || file === null)) return { mark: "not shown: patch cut", text: "The patch was cut at the size limit in this file, so it may not be complete.", problem: true, partial: block.lines.length > 0 };
  if (block.lines.length > 0) return null;
  if (binary) return { mark: "", text: "A binary file: the patch has no text to show.", problem: false };
  if (block.oldPath) return { mark: "renamed, no line changed", text: "The file was renamed. No line in it changed.", problem: false };
  if (file?.status === "deleted" || file?.status === "added") return { mark: "empty file", text: "An empty file: there is no line to show.", problem: false };
  return { mark: "no line changed", text: "No line changed: only the file mode or an empty file.", problem: false };
}

type PackDiff = { files: DiffFile[]; patch: string; truncated: boolean };

export function rowReasons(diff: PackDiff, matched: MatchedPatch): (RowReason | null)[] {
  const cut = diff.truncated ? splitPatch(diff.patch).at(-1) : undefined;
  return matched.rows.map((row) => rowReason(row, diff.truncated, cut));
}

// The rows a person cannot read in full on the page.
export const unreadableCount = (diff: PackDiff | undefined, matched: MatchedPatch | null): number => (diff && matched ? rowReasons(diff, matched).filter((r) => r?.problem).length : 0);
