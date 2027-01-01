import type { Run, Usage } from "@brt/protocol";
import { agentProgram } from "./agents/title.ts";

export function relativeTime(iso: string, now: number): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

const COUNT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const DOLLARS = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// A whole count with thousands separators: "1,000".
export const count = (n: number): string => COUNT.format(n);

export function cost(usd: number | undefined): string | null {
  if (usd === undefined) return null;
  return usd < 0.01 ? "<$0.01" : `$${DOLLARS.format(usd)}`;
}

// A session ended in the middle of a turn, before its agent reported it: the real figures are higher.
export const usageIncomplete = (usage: Usage | undefined): boolean => usage?.incomplete === true;
export const atLeast = (usage: Usage | undefined): string => (usageIncomplete(usage) ? "at least " : "");
export const incompleteNote = (of: Pick<Run, "agent">): string => `A turn was cut before ${agentProgram(of)} reported its usage: the real cost is higher.`;

// An agent reports the cost of a turn only when the turn ends. None has a turn in the stages that are only
// code, and a terminal session never reports a cost.
export const turnOpen = (run: Pick<Run, "kind" | "state" | "stage">): boolean =>
  run.kind !== "terminal" && run.state === "running" && run.stage !== "baseline" && run.stage !== "gates" && run.stage !== "deliver";

export const COST_NOT_COUNTED = "cost not counted yet";
export const TURN_NOT_COUNTED = "this turn not counted yet";

// `shown` is the amount as the place writes it. With a turn open and no amount before it, no figure is honest.
export const withOpenTurn = (shown: string | null, open: boolean, usd: number | null | undefined): string | null =>
  !open ? shown : shown === null || !usd ? COST_NOT_COUNTED : `${shown}, ${TURN_NOT_COUNTED}`;

export function tokens(usage: Usage | undefined): string | null {
  if (!usage) return null;
  const total = usage.input_tokens + usage.output_tokens + usage.cache_read_tokens + usage.cache_creation_tokens;
  if (total < 1000) return `${total} tokens`;
  return `${(total / 1000).toFixed(total >= 100_000 ? 0 : 1)}k tokens`;
}

export const firstLine = (text: string | undefined): string => (text ?? "").trim().split("\n", 1)[0] ?? "";

// One line of model text for a small label: the first non-empty line without markdown markers.
export const plainLine = (text: string): string =>
  (text.split("\n").find((l) => l.trim() !== "") ?? "")
    .replace(/\*\*|`|^#+\s*|^[-*]\s+/g, "")
    .trim();

// The server writes its reasons to stand inside a sentence: here they stand alone. A name keeps its spelling:
// "atlas is at its limit of 3 slots".
export const sentence = (text: string): string => (/^\S+ is at its limit\b/.test(text) ? text : text.charAt(0).toUpperCase() + text.slice(1));

// For a sentence such as "last seen 3 min ago".
export function agoLong(iso: string, now: number): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// Only web links are rendered as links: a javascript: or data: URL from a runner or a forge must not become one.
export const webUrl = (url: string | undefined): string | undefined => (url !== undefined && /^https?:\/\//i.test(url) ? url : undefined);

// A folder as the page shows it: a path in a home folder starts with "~", so the user name is not on screen. The
// full path stays in the title (tooltip) of the element.
export function shownFolder(path: string): string {
  return path.replace(/^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/]|$)/, "~");
}

// A workspace run whose picked repos leave out the repo that has the issue: no change request names it to close.
export const issueNotPicked = (repo: string, number: number): string => `${repo} has the issue but is not picked: no change request will close #${number}.`;
