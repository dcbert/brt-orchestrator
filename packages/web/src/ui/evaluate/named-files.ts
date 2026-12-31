import type { FileEntry } from "./path.ts";

const IN_NAME = /[\p{L}\p{N}_/\\-]/u;

// The name stands alone in the text: it is not a part of a longer path or word. A dot can end the sentence.
function stands(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
    const before = text[at - 1] ?? " ";
    const after = text[at + name.length] ?? " ";
    const dotted = after === "." && IN_NAME.test(text[at + name.length + 1] ?? " ");
    if (!IN_NAME.test(before) && before !== "." && !IN_NAME.test(after) && !dotted) return true;
  }
  return false;
}

/**
 * The changed files that a text names itself: by the whole path, or by a file name that only one changed file has.
 * Nothing is guessed from the words around it.
 */
export function namedFiles(text: string, files: readonly FileEntry[]): FileEntry[] {
  const last = (f: FileEntry) => f.path.split("/").pop() ?? f.path;
  const count = new Map<string, number>();
  for (const f of files) count.set(last(f), (count.get(last(f)) ?? 0) + 1);
  return files.filter((f) => stands(text, f.path) || (last(f).includes(".") && count.get(last(f)) === 1 && stands(text, last(f))));
}
