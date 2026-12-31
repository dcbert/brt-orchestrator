import { cutText, hasNoPlan, isVerifyOnly, type Run, type RunState } from "@brt/protocol";
import { needsYou, runTitle } from "./board/model.ts";
import { waitWord } from "./notify.ts";
import { resultText } from "./ui/evaluate/result.tsx";

const listeners = new Set<(text: string) => void>();

// One short sentence for a screen reader, in the one place of the page that announces (ui/shell/Announcer.tsx).
export function announce(text: string): void {
  for (const l of listeners) l(text);
}

export function onAnnounce(listener: (text: string) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export interface RunsBefore {
  states: ReadonlyMap<string, RunState>;
  // FeedState.snapshots when the states were taken; -1 while a snapshot was not complete.
  snapshot: number;
}

export interface SaidInput {
  before: RunsBefore | null;
  runs: Readonly<Record<string, Run>>;
  ready: boolean;
  snapshots: number;
  // The run whose page is open.
  open: string | null;
  // Runs that announce nothing here: another part of the page speaks for them, or the person does not want them.
  silent: (run: Run) => boolean;
}

const TITLE_MAX = 80;

// Only a change seen live is told, as for the notifications: a reconnect tells nothing late. How a run ends is told on
// its own page only; that it waits for a person is told everywhere.
export function saidOfRuns({ before, runs, ready, snapshots, open, silent }: SaidInput): { before: RunsBefore; said: string[] } {
  const states = new Map(Object.values(runs).map((run) => [run.id, run.state]));
  const next: RunsBefore = { states, snapshot: ready ? snapshots : -1 };
  if (!ready || before === null || before.snapshot !== snapshots) return { before: next, said: [] };
  const changed = Object.values(runs).filter((run) => {
    const state = before.states.get(run.id);
    return run.kind !== "terminal" && state !== undefined && state !== run.state && !silent(run);
  });
  const said: string[] = [];
  const here = changed.find((run) => run.id === open);
  if (here !== undefined && needsYou(here.state)) said.push(`This run needs you: ${wait(here)}.`);
  else if (here?.state === "delivered" && here.task !== undefined) said.push(`${resultText(here)}. Evaluate has the file and the commands.`);
  else if (here?.state === "discarded" && isVerifyOnly(here)) said.push("The run is closed.");
  else if (here?.state === "delivered" || here?.state === "discarded" || here?.state === "failed") said.push(`${resultText(here)}.`);
  const others = changed.filter((run) => run.id !== open && needsYou(run.state));
  const [first] = others;
  if (others.length > 1) said.push(`${others.length} other runs need you.`);
  else if (first !== undefined) said.push(`Another run needs you: ${wait(first)}, ${cutText(runTitle(first), TITLE_MAX)}.`);
  return { before: next, said };
}

const wait = (run: Run): string => (hasNoPlan(run) ? "no plan to read" : (waitWord(run) ?? "it waits").toLowerCase());
