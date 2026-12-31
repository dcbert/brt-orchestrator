import { hasNoPlan, runCost, type Machine, type Run } from "@brt/protocol";
import { columnOf, countNeedsYou } from "../board/model.ts";
import { effectiveSlots, fleetSlots, machineName, runsHolding } from "../fleet/queue.ts";
import { count, turnOpen, usageIncomplete } from "../format.ts";
import { BOARD_HREF, FLEET_HREF, runHref } from "../route.ts";

export type PartId = "idle" | "working" | "needs" | "elsewhere" | "queued" | "slots" | "cost";

export type LinePart =
  | { id: "idle" | "working" | "needs" | "elsewhere" | "queued" | "slots"; text: string; href?: string }
  // The sum of the cost estimates of the working runs. `atLeast`: one of them has an incomplete usage.
  // `open`: the sum does not hold the open turn of one of them.
  | { id: "cost"; usd: number; atLeast: boolean; open: boolean };

const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

// "1 needs you", "3 need you": the words of the top bar, the Board and the scene.
export const needYou = (n: number) => `${count(n)} ${n === 1 ? "needs" : "need"} you`;

// A session that a person works on in a terminal is not on the line of the Board, so it is counted apart.
function workingText(working: readonly Run[]): string {
  const terminals = working.filter((r) => r.kind === "terminal").length;
  const runs = working.length - terminals;
  return [runs > 0 ? `${plural(runs, "run")} working` : "", terminals > 0 ? `${count(terminals)} in a terminal` : ""].filter((t) => t !== "").join(", ");
}

// A project in focus: the runs of the project, and how many runs wait for a person in the other projects.
export interface LineScope {
  runs: readonly Run[];
  needsElsewhere: number;
  // Where "need you in other projects" leads.
  elsewhereHref: string;
}

// What the whole system does now, in a fixed order. The counts use the functions of the top bar, the Board and the
// Fleet page, so the line cannot show other numbers than they do. With a project in focus the run counts and the cost
// are of that project; the slots stay of the whole fleet, because machines are shared.
export function statusLine(all: readonly Run[], machines: readonly Machine[], scope?: LineScope): LinePart[] {
  const runs = scope?.runs ?? all;
  const working = runs.filter((r) => columnOf(r.state) === "working");
  const needs = countNeedsYou(runs);
  const queued = runs.filter((r) => columnOf(r.state) === "queued").length;
  const elsewhere = scope?.needsElsewhere ?? 0;
  const parts: LinePart[] = [];

  if (working.length > 0) parts.push({ id: "working", text: workingText(working), href: BOARD_HREF });
  if (needs > 0) {
    const one = needs === 1 ? runs.find((r) => columnOf(r.state) === "needs_you") : undefined;
    parts.push({ id: "needs", text: one?.state === "needs_input" ? `${needYou(needs)}: ${hasNoPlan(one) ? "no plan to read" : "plan to approve"}` : needYou(needs), href: one ? runHref(one.id) : BOARD_HREF });
  }
  if (working.length === 0 && needs === 0 && queued === 0) parts.push({ id: "idle", text: scope ? "Nothing is running in this project" : "Nothing is running" });
  if (scope && elsewhere > 0) parts.push({ id: "elsewhere", text: `${needYou(elsewhere)} in other projects`, href: scope.elsewhereHref });
  if (queued > 0) parts.push({ id: "queued", text: `${count(queued)} queued`, href: BOARD_HREF });
  parts.push({ id: "slots", text: slotsText(all, machines), href: FLEET_HREF });

  const usd = working.reduce((sum, r) => sum + runCost(r), 0);
  if (usd >= 0.01) parts.push({ id: "cost", usd, atLeast: working.some((r) => usageIncomplete(r.usage)), open: working.some(turnOpen) });
  return parts;
}

// "Slots in use" as the Fleet page counts it (fleetSlots). A draining machine is named, because its free slots take
// no new run. A load above the limit (a person lowered a slot limit) is said in words, never as "3 of 1".
function slotsText(runs: readonly Run[], machines: readonly Machine[]): string {
  if (machines.length === 0) return "No machine yet";
  const online = machines.filter((m) => m.online).length;
  if (online === 0) return "No machine online";
  const { used, capacity, counted, draining } = fleetSlots(machines, runs);
  if (counted.length === 0) return "No machine takes work";
  const note = draining > 0 ? `, ${count(draining)} draining` : "";
  const only = counted.length === 1 ? counted[0] : undefined;
  if (used > capacity) {
    if (only) return `${machineName(only)} over its limit: ${count(runsHolding(only, runs).length)} working, limit ${count(effectiveSlots(only))}${note}`;
    return `Over the slot limit: ${count(used)} working, limit ${count(capacity)}${note}`;
  }
  if (used === 0) return `${plural(online, "machine")} online, ${plural(capacity, "slot")} free${note}`;
  if (only) return `${machineName(only)} at ${count(used)} of ${plural(capacity, "slot")}${note}`;
  return `${count(used)} of ${plural(capacity, "slot")} in use${note}`;
}

export const sameLine = (a: readonly LinePart[], b: readonly LinePart[]): boolean => JSON.stringify(a) === JSON.stringify(b);
