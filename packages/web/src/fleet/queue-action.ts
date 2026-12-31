import type { Machine, Run } from "@brt/protocol";
import { machinesOfHref, repoLimitHref, resumeHref, SETTINGS_HREF, slotLimitHref } from "../route.ts";
import { machineName } from "./queue.ts";

export type QueueAction = { label: string; href: string };

// The one thing a person can do about a waiting run, read from the words of its reason. An unknown reason gets none.
export function queueAction(run: Run, machines: readonly Machine[]): QueueAction | null {
  const reason = run.queued_reason ?? "";
  if (/^the project .* is at its limit of \d+ runs?/.test(reason)) return { label: "Change the limit of the project", href: `${SETTINGS_HREF}?section=projects` };
  const repo = /^the repo (\S+)(?: of the workspace \S+)? is at its limit of \d+ runs?/.exec(reason)?.[1];
  if (repo !== undefined) return { label: `Change the limit of ${repo}`, href: repoLimitHref(repo) };
  const limited = /^(?:machine )?(.+?) is at its limit of \d+ slots?/.exec(reason)?.[1];
  const machine = machines.find((m) => m.id === limited || machineName(m) === limited);
  if (machine !== undefined) return { label: `Change the limit of ${machineName(machine)}`, href: slotLimitHref(machine.id) };
  if (/\bbusy\b|\bslots\b.*\b(in use|full)\b/.test(reason)) return { label: "See what runs there", href: machinesOfHref(run) };
  // The words name it by its id or its name, or say only that it is the one with the repo.
  const draining = /\bdraining\b/.test(reason) ? machines.filter((m) => m.draining && m.enabled && (run.workspace === undefined ? m.repos.includes(run.repo) : m.workspace === run.workspace)) : [];
  const named = draining.find((m) => [m.id, machineName(m)].some((name) => reason.includes(`${name} is draining`))) ?? draining[0];
  if (named !== undefined) return { label: `Resume ${machineName(named)}`, href: resumeHref(named.id) };
  return null;
}
