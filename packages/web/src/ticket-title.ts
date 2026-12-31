import type { Run } from "@brt/protocol";

// The server has a ticket title only after a run fetched it. The title that the form looked up is kept in this
// browser, so a new run does not lose its name in between.
const KEY = "brt.ticketTitles";
const KEPT = 30;

function read(): [string, string][] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((e): e is [string, string] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string") : [];
  } catch {
    return [];
  }
}

export function rememberTitle(runId: string, title: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([...read().filter(([id]) => id !== runId), [runId, title]].slice(-KEPT)));
  } catch {
    // Without storage the run shows its number only.
  }
}

export function forgetTitles(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Blocked storage holds nothing.
  }
}

export function withKnownTitle(run: Run): Run {
  if (run.kind !== "ticket" || run.ticket_title !== undefined) return run;
  const title = read().find(([id]) => id === run.id)?.[1];
  return title === undefined ? run : { ...run, ticket_title: title };
}
