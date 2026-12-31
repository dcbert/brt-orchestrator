import type { MemoryAnchor, MemoryMatch } from "@brt/protocol";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { PlanDrafts } from "../../plan/draft.ts";
import type { PathDraft } from "./path.ts";

// What a person typed for a decision and did not send yet. null: not touched, so the default applies.
export type DecisionDraft = { text: string; box: boolean | null; title: string; anchors: MemoryAnchor[] | null; known?: MemoryMatch | undefined; path?: PathDraft; plan?: PlanDrafts };

const EMPTY: DecisionDraft = { text: "", box: null, title: "", anchors: null };
const PREFIX = "brt.decision-draft.";
const key = (runId: string) => `${PREFIX}${runId}`;

const listeners = new Set<() => void>();
// Used when the browser refuses the session storage (blocked, or full), so that typing always works.
const refused = new Map<string, string>();

const subscribe = (changed: () => void) => {
  listeners.add(changed);
  return () => void listeners.delete(changed);
};

function read(runId: string): string | null {
  try {
    return refused.get(runId) ?? sessionStorage.getItem(key(runId));
  } catch {
    return null;
  }
}

function write(runId: string, value: string | null) {
  refused.delete(runId);
  try {
    if (value === null) sessionStorage.removeItem(key(runId));
    else sessionStorage.setItem(key(runId), value);
  } catch {
    if (value !== null) refused.set(runId, value);
  }
  for (const changed of listeners) changed();
}

function parse(stored: string | null): DecisionDraft {
  if (stored === null) return EMPTY;
  try {
    return { ...EMPTY, ...(JSON.parse(stored) as Partial<DecisionDraft>) };
  } catch {
    return EMPTY;
  }
}

export const dropDraft = (runId: string) => write(runId, null);

export const readDraft = (runId: string): DecisionDraft => parse(read(runId));

const stringsOf = (value: unknown): string[] =>
  typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(stringsOf) : [];

// true: the draft of this run holds exactly this text in the session storage, so it is there again after a reload.
export function draftHolds(runId: string, text: string): boolean {
  try {
    return !refused.has(runId) && stringsOf(parse(sessionStorage.getItem(key(runId)))).includes(text);
  } catch {
    return false;
  }
}

// What one request took with it. `text` is absent when the typed request was not part of it.
export type SentDraft = { text?: string; changes: NonNullable<PathDraft["changes"]>; blockers: NonNullable<PathDraft["blockers"]>; problems: NonNullable<PathDraft["problems"]> };

// Removes what was sent from the draft as it is stored now. What was typed or edited after the send stays.
export function dropSent(runId: string, sent: SentDraft) {
  const now = readDraft(runId);
  const left = <T,>(all: Record<string, T> | undefined, gone: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(all ?? {}).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(gone[key])));
  const changes = left(now.path?.changes, sent.changes);
  const blockers = left(now.path?.blockers, sent.blockers);
  const problems = left(now.path?.problems, sent.problems);
  const textSent = sent.text !== undefined && now.text === sent.text;
  const text = textSent ? "" : now.text;
  if (text === "" && Object.keys(changes).length === 0 && Object.keys(blockers).length === 0 && Object.keys(problems).length === 0) return dropDraft(runId);
  const fresh = textSent ? { box: null, title: "", anchors: null, known: undefined } : {};
  write(runId, JSON.stringify({ ...now, ...fresh, text, path: { ...now.path, changes, blockers, problems } }));
}

// The next person who logs in on this browser tab must not see them.
export function dropAllDrafts() {
  refused.clear();
  try {
    for (const name of Object.keys(sessionStorage)) if (name.startsWith(PREFIX)) sessionStorage.removeItem(name);
  } catch {
    // Blocked storage holds no draft.
  }
  for (const changed of listeners) changed();
}

/** The draft of a run. It is kept in this browser tab, also while its page is closed or loads again. */
export function useDraft(runId: string): [DecisionDraft, (part: Partial<DecisionDraft> | ((now: DecisionDraft) => Partial<DecisionDraft>)) => void] {
  const stored = useSyncExternalStore(subscribe, () => read(runId));
  const draft = useMemo(() => parse(stored), [stored]);
  // A function gets the draft as it is stored now, for a change that lands after a request.
  const change = useCallback(
    (part: Partial<DecisionDraft> | ((now: DecisionDraft) => Partial<DecisionDraft>)) => {
      const now = parse(read(runId));
      write(runId, JSON.stringify({ ...now, ...(typeof part === "function" ? part(now) : part) }));
    },
    [runId],
  );
  return [draft, change];
}
