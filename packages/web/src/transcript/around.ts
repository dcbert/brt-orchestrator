import type { Chapter } from "./chapters.ts";
import { editDiffs } from "./diff.ts";
import type { TranscriptItem } from "./build.ts";

type Of<K extends TranscriptItem["kind"]> = Extract<TranscriptItem, { kind: K }>;

const BUILDS: ReadonlySet<string> = new Set(["implement", "fix"]);
const isBuild = (c: Chapter) => BUILDS.has(c.stage ?? "");

const captured = (c: Chapter) => c.items.filter((i): i is Of<"diff"> => i.kind === "diff");

// The change that a chapter is about: the one captured in it, for a build the one captured after it, for a later
// station the last one before it.
export function changeAt(chapters: readonly Chapter[], at: number): Of<"diff">[] {
  const chapter = chapters[at];
  if (chapter === undefined) return [];
  const own = captured(chapter);
  if (own.length > 0) return own;
  if (isBuild(chapter)) {
    for (const next of chapters.slice(at + 1)) {
      if (isBuild(next)) return [];
      const found = captured(next);
      if (found.length > 0) return found;
    }
    return [];
  }
  return captured(chapters.slice(0, at).findLast((c) => captured(c).length > 0) ?? chapter);
}

// What Check and Review said of a build, up to the next build.
export function judgedAfter(chapters: readonly Chapter[], at: number): Chapter[] {
  const chapter = chapters[at];
  if (chapter === undefined || !isBuild(chapter)) return [];
  const rest = chapters.slice(at + 1);
  const end = rest.findIndex(isBuild);
  return (end < 0 ? rest : rest.slice(0, end)).filter((c) => c.stage === "gates" || c.stage === "review");
}

// Every tool call of a list, those of subagents too.
export const callsOf = (items: readonly TranscriptItem[]): Of<"tool">[] => items.flatMap((i) => (i.kind === "tool" ? [i] : i.kind === "agent" ? callsOf(i.items) : []));

export function findItem(items: readonly TranscriptItem[], key: string): TranscriptItem | undefined {
  for (const item of items) {
    if (item.key === key) return item;
    const inside = item.kind === "agent" ? findItem(item.items, key) : undefined;
    if (inside !== undefined) return inside;
  }
  return undefined;
}

export type Edited = { path: string; added: number; removed: number; last: string };

// The files that editing calls asked for, for a build whose change is not captured yet. `last`: the key of the last call.
export function editedIn(items: readonly TranscriptItem[]): Edited[] {
  const files = new Map<string, Edited>();
  for (const call of callsOf(items)) {
    if (call.status !== "ok") continue;
    for (const d of editDiffs(call.name, call.input) ?? []) {
      const known = files.get(d.path) ?? { path: d.path, added: 0, removed: 0, last: call.key };
      files.set(d.path, { path: d.path, added: known.added + d.added, removed: known.removed + d.removed, last: call.key });
    }
  }
  return [...files.values()].filter((f) => f.path !== "");
}
