import { z } from "zod";
import { ADVICE_DAYS, adviceRuleOn, cleanAdviceSubject, FETCH_FAILURE_DAYS, runSort, type AdviceKey, type AdviceSettings, type RunDigest } from "./advice.ts";
import { MEMORY, TICKET_COMMENT_MERGE, TICKET_COMMENT_RETRY, TICKET_LOOKUP, type Run } from "../wire/api.ts";
import { BASE_MERGE } from "../delivery/base-merge.ts";
import { PUSH_BRANCH } from "../delivery/branch-push.ts";
import { LOCAL_COPY_START, REMOTE_BRANCH_START, RESULT_ONLY, RESUME_SESSION } from "../wire/commands.ts";
import { CHANGE_REQUEST_CHECK } from "../delivery/earlier-delivery.ts";
import { MERGE, WORKSPACE_MERGE } from "../delivery/merge.ts";
import { isFinalRunState, type RunKind } from "../models.ts";
import { isAvailable, READ_ONLY_PROMPT, WORKSPACE_PICK, type PlacementMachine } from "../runs/placement.ts";
import { MAX_COST_LIMIT_USD } from "../projects/presets.ts";
import { takesDefaultCostLimit } from "../wire/api.ts";
import { FORGE_PROTECTION } from "../delivery/protection.ts";
import { FILE_READ } from "../wire/file-read.ts";
import { TYPED_TASK } from "../runs/typed-task.ts";
import { PLAN_STEP, PLAN_WORKSPACE } from "../runs/plan-step.ts";
import { REVERT } from "../delivery/revert.ts";

// The rules of the suggestions advisor: facts in, suggestions out, one per subject. Only a page reads them; no
// stage, gate, scheduler, evidence pack or delivery decision does.

// Everything a suggestion may do. Each one only fills a field or opens a control; the person saves or starts.
export const AdviceAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pin_machine"), machine_id: z.string() }).strict(),
  z.object({ kind: z.literal("set_cost_limit"), usd: z.number().int().positive().max(MAX_COST_LIMIT_USD) }).strict(),
  z.object({ kind: z.literal("focus_instructions") }).strict(),
  z.object({ kind: z.literal("open_run"), run_id: z.string(), tab: z.enum(["gates", "denials"]) }).strict(),
  z.object({ kind: z.literal("open_preflight"), machine_id: z.string() }).strict(),
  z.object({ kind: z.literal("open_slot_limit"), machine_id: z.string() }).strict(),
  z.object({ kind: z.literal("open_repo_limits"), repo: z.string() }).strict(),
  // machine_id: the machine the suggestion names.
  z.object({ kind: z.literal("open_upgrade_guide"), machine_id: z.string() }).strict(),
]);
export type AdviceAction = z.infer<typeof AdviceAction>;

export interface Advice extends AdviceKey {
  text: string;
  // The words of the button.
  label: string;
  action: AdviceAction;
}

export interface AdviceRule<Facts> {
  id: string;
  // Its name in Settings.
  name: string;
  // Every match, the most useful first: a person can dismiss one of them, and the next must still show.
  check: (facts: Facts) => Omit<Advice, "rule">[];
}

export const ADVICE_MIN_RUNS = 5;

export interface AdviceTarget {
  kind: RunKind;
  repo: string;
  workspace?: string | undefined;
}

// The finished runs of the same repo (or workspace) and kind that were created in the last ADVICE_DAYS days.
// updated_at would not do: reading the state of a change request changes it long after the run.
export function lastRuns(runs: Iterable<Run>, target: AdviceTarget, now: number): Run[] {
  const since = now - ADVICE_DAYS * 86_400_000;
  return [...runs].filter(
    (r) =>
      r.kind !== "terminal" &&
      r.kind === target.kind &&
      r.mode === undefined &&
      isFinalRunState(r.state) &&
      r.workspace === target.workspace &&
      (target.workspace !== undefined || r.repo === target.repo) &&
      Date.parse(r.created_at) >= since,
  );
}

const targetWords = (target: Pick<AdviceTarget, "repo" | "workspace">): string => (target.workspace === undefined ? target.repo : `workspace ${target.workspace}`);

interface AdviceMachine {
  id: string;
  name: string;
}

export interface NewRunFacts {
  now: number;
  target: AdviceTarget;
  verify: boolean;
  has_cost_limit: boolean;
  // The run has a review; it is a follow-up run.
  review: boolean;
  follow_up: boolean;
  // The limit the run will have in dollars, from the form or its preset; null: none, or not a valid number.
  cost_limit: number | null;
  // Whether the gates run in this run.
  uses_gates: boolean;
  // The ticket in the form, in words, when neither the form nor the preset has instructions.
  ticket_without_instructions: string | null;
  runs: readonly Run[];
  // The last finished runs of the target and kind, and those of the ticket, newest first. Empty: not known (yet).
  digests: readonly RunDigest[];
  ticket_digests: readonly RunDigest[];
  // For the cost: the last ones of the sort of this run (runSort). An older server gives those of every sort.
  cost_digests: readonly RunDigest[];
  // The machine that does not confine and on which the scheduler would start the run. null: it confines, the run waits, or the person
  // chose the machine.
  unconfined_guess: (AdviceMachine & { sandbox_reported: boolean }) | null;
  // A machine that confines and would start the run now if it were pinned to it.
  confined_free: AdviceMachine | null;
}

const confinedFree: AdviceRule<NewRunFacts> = {
  id: "placement.confined_free",
  name: "A machine that confines the run is free",
  check({ target, unconfined_guess: guess, confined_free: free }) {
    if (guess === null || free === null) return [];
    return [{
      subject: target.workspace === undefined ? `repo ${target.repo}` : `workspace ${target.workspace}`,
      text: `This run would start on ${guess.name}, which ${guess.sandbox_reported ? "does not confine the code the run executes" : "does not report a sandbox"}. ${free.name} confines it and can take the run now.`,
      label: `Pin to ${free.name}`,
      action: { kind: "pin_machine", machine_id: free.id },
    }];
  },
};

const sameCost = (a: Pick<RunDigest, "review" | "follow_up">, b: Pick<RunDigest, "review" | "follow_up">): boolean => a.review === b.review && a.follow_up === b.follow_up;
const costWords = ({ target, review, follow_up }: Pick<NewRunFacts, "target" | "review" | "follow_up">): string =>
  `${follow_up ? "follow-up" : target.kind} runs of ${targetWords(target)}${review ? "" : " without a review"}`;

const usd = (n: number): string => `~$${n.toFixed(2)}`;

const noCostLimit: AdviceRule<NewRunFacts> = {
  id: "cost.no_limit",
  name: "The run has no cost limit, and the cost of earlier runs is known",
  check(facts) {
    const { now, target, verify, has_cost_limit, runs } = facts;
    if (has_cost_limit || verify) return [];
    const costs = lastRuns(runs, target, now).filter((r) => sameCost(runSort(r), facts)).flatMap(({ usage }) => (usage?.cost_usd_estimate === undefined || usage.incomplete === true ? [] : [usage.cost_usd_estimate]));
    if (costs.length < ADVICE_MIN_RUNS) return [];
    const highest = Math.max(...costs);
    if (highest <= 0) return [];
    const lowest = Math.min(...costs);
    const limit = Math.min(MAX_COST_LIMIT_USD, Math.ceil(2 * highest));
    const range = usd(lowest) === usd(highest) ? usd(highest) : `${usd(lowest)} to ${usd(highest)}`;
    return [{
      subject: costWords(facts),
      text: `This run has no cost limit. ${costs.length} finished ${costWords(facts)} from the last ${ADVICE_DAYS} days cost ${range} each (estimate).${takesDefaultCostLimit(target) ? "" : " This run cannot raise a limit after a stop."}`,
      label: `Set the limit to $${limit}`,
      action: { kind: "set_cost_limit", usd: limit },
    }];
  },
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length / 2;
  return ((sorted[Math.ceil(half) - 1] ?? 0) + (sorted[Math.floor(half)] ?? 0)) / 2;
};
const dollars = (n: number): string => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const lastFinished = (n: number, { kind, ...target }: AdviceTarget): string => `${n} finished ${kind} runs of ${targetWords(target)} from the last ${ADVICE_DAYS} days`;

const limitOftenReached: AdviceRule<NewRunFacts> = {
  id: "cost.limit_often_reached",
  name: "The cost limit stopped many earlier runs, and it was raised each time",
  check(facts) {
    const { target, verify, cost_limit } = facts;
    const digests = facts.cost_digests.filter((d) => sameCost(d, facts));
    const others = digests.length < facts.cost_digests.length || lastRuns(facts.runs, target, facts.now).some((r) => !sameCost(runSort(r), facts));
    if (cost_limit === null || verify || target.kind !== "ticket") return [];
    const stopped = digests.filter((d) => d.cost_limit.stops > 0);
    if (stopped.some((d) => d.cost_limit.not_raised > 0)) return [];
    const known = stopped.flatMap(({ cost_limit: { first, last } }) => (first !== undefined && last !== undefined ? [{ first, last }] : []));
    if (known.length < 3) return [];
    const first = median(known.map((k) => k.first));
    const raised = median(known.map((k) => k.last));
    const limit = Math.min(MAX_COST_LIMIT_USD, Math.ceil(raised));
    if (cost_limit > first || limit <= cost_limit) return [];
    return [{
      subject: costWords(facts),
      text: `The cost limit stopped ${stopped.length} of the last ${digests.length} ${others ? "comparable " : ""}finished ${costWords(facts)} from the last ${ADVICE_DAYS} days, and it was raised each time. They started with a median limit of ${dollars(first)} and ended with ${dollars(raised)}.`,
      label: `Set the limit to $${limit}`,
      action: { kind: "set_cost_limit", usd: limit },
    }];
  },
};

type DigestGate = RunDigest["gates"][number];
const sameDigestGate = (a: DigestGate, b: DigestGate): boolean => a.gate_id === b.gate_id && a.repo === b.repo;

const baselineBroken: AdviceRule<NewRunFacts> = {
  id: "gate.baseline_broken",
  name: "A gate fails on the base commit in many runs",
  check({ target, uses_gates, follow_up, digests }) {
    if (!uses_gates || follow_up || target.kind !== "ticket") return [];
    // The base of a follow-up run is the branch of the earlier run, not the default branch.
    const last = digests.filter((d) => d.gates.length > 0 && !d.follow_up).slice(0, 5);
    const newest = last[0];
    if (newest === undefined) return [];
    return newest.gates
      .filter((gate) => gate.verdict === "baseline_broken")
      .map((gate) => ({ gate, n: last.filter((d) => d.gates.some((g) => sameDigestGate(g, gate) && g.verdict === "baseline_broken")).length }))
      .filter(({ n }) => n >= 3)
      .sort((a, b) => b.n - a.n)
      .map(({ gate, n }) => ({
        subject: `gate ${gate.gate_id} of ${gate.repo ?? targetWords(target)}`,
        text: `The gate ${gate.gate_id}${gate.repo === undefined ? "" : ` of ${gate.repo}`} failed also on the base commit in ${n} of the last ${lastFinished(last.length, target)} that ran gates${digests.some((d) => d.follow_up) ? " and are no follow-up runs" : ""}, the newest included. BRT could not tell there whether the run broke something new.`,
        label: "Open the gates of the newest one",
        action: { kind: "open_run", run_id: newest.run_id, tab: "gates" },
      }));
  },
};

const discardedBefore: AdviceRule<NewRunFacts> = {
  id: "ticket.discarded_before",
  name: "Earlier runs of the ticket were discarded, and the instructions are empty",
  check({ verify, ticket_without_instructions: ticket, ticket_digests }) {
    if (ticket === null || verify) return [];
    // A run that never left the queue says nothing about the instructions.
    const n = ticket_digests.filter((d) => d.state === "discarded" && d.ended_by === "person" && d.started).length;
    if (n < 2) return [];
    return [{
      subject: `ticket ${ticket}`,
      text: `${n} runs of ${ticket} were discarded in the last ${ADVICE_DAYS} days, and this run has no instructions. Instructions can say what to do differently.`,
      label: "Go to the instructions",
      action: { kind: "focus_instructions" },
    }];
  },
};

const sameDenial: AdviceRule<NewRunFacts> = {
  id: "policy.same_denial",
  name: "The policy refused the same tool in many runs",
  check({ target, verify, digests }) {
    if (verify) return [];
    const last = digests.slice(0, 5);
    const tools = new Map<string, { calls: number; runs: RunDigest[] }>();
    for (const run of last)
      for (const { tool, count } of run.denials) {
        const found = tools.get(tool) ?? { calls: 0, runs: [] };
        tools.set(tool, { calls: found.calls + count, runs: [...found.runs, run] });
      }
    return [...tools]
      .filter(([, { calls, runs }]) => runs.length >= 3 && calls >= 10)
      .sort(([, a], [, b]) => b.calls - a.calls)
      .flatMap(([tool, { calls, runs }]) => {
        const newest = runs[0];
        if (newest === undefined) return [];
        return [{
          subject: `tool ${tool} in ${target.kind} runs of ${targetWords(target)}`,
          text: `The policy refused calls of the tool ${tool} ${calls} times, in ${runs.length} of the last ${lastFinished(last.length, target)}. The list of a run shows what was asked and why it was refused.`,
          label: "Open the newest list",
          action: { kind: "open_run" as const, run_id: newest.run_id, tab: "denials" as const },
        }];
      });
  },
};

// In the order in which a page picks: the first one that holds is shown.
export const NEW_RUN_ADVICE: readonly AdviceRule<NewRunFacts>[] = [confinedFree, noCostLimit, limitOftenReached, baselineBroken, discardedBefore, sameDenial];

export const ADVICE_WAIT_MS = 5 * 60_000;

export interface WaitingRun {
  target: Pick<AdviceTarget, "repo" | "workspace">;
  // Since when it is in the queue (ms).
  since: number;
  // The machines that would start it now if only the slot limit of that machine were gone, and it would not start otherwise.
  slot_limited: readonly (AdviceMachine & { slot_limit: number; capacity: number })[];
  // The repos whose limit is the only thing that keeps it waiting, with the machine that would start it now without that limit.
  repo_limited: readonly { repo: string; limit: number; machine: AdviceMachine }[];
}

export interface QueueFacts {
  now: number;
  // In the order of the queue.
  waiting: readonly WaitingRun[];
}

export interface FleetFacts extends QueueFacts {
  machines: readonly (AdviceMachine & Pick<PlacementMachine, "online" | "enabled" | "draining"> & {
    capabilities: readonly string[];
    // The preflight can be started now, and when the last one ended (ms; null: not known).
    can_preflight: boolean;
    preflight_at: number | null;
    // Ticket runs of the last FETCH_FAILURE_DAYS days that stopped because a base branch could not be fetched, and the last time (ms).
    fetch_failures: { runs: number; last_at: number } | null;
  })[];
}

const waitedLong = ({ now, waiting }: QueueFacts): WaitingRun[] => waiting.filter((w) => now - w.since >= ADVICE_WAIT_MS);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const slotLimit: AdviceRule<QueueFacts> = {
  id: "queue.slot_limit",
  name: "The slot limit of a machine holds a waiting run",
  check(facts) {
    return waitedLong(facts).flatMap(({ target, slot_limited }) =>
      slot_limited.map((m) => ({
        subject: `machine ${m.id}`,
        text: `A run of ${targetWords(target)} has waited for 5 minutes or more. ${m.name} could take it, but its slot limit is ${m.slot_limit} and its runner offers ${plural(m.capacity, "slot")}.`,
        label: `Open the slot limit of ${m.name}`,
        action: { kind: "open_slot_limit", machine_id: m.id },
      })),
    );
  },
};

const repoLimit: AdviceRule<QueueFacts> = {
  id: "queue.repo_limit",
  name: "The limit of a repo holds a waiting run while a machine has a free slot",
  check(facts) {
    return waitedLong(facts).flatMap(({ target, repo_limited }) =>
      repo_limited.map((held) => ({
        subject: `limit of repo ${held.repo}`,
        text: `A run of ${targetWords(target)} has waited for 5 minutes or more. ${held.machine.name} has a free slot for it, but the repo ${held.repo} is at its limit of ${plural(held.limit, "run")}.`,
        label: "Open the repo limits",
        action: { kind: "open_repo_limits", repo: held.repo },
      })),
    );
  },
};

const fetchFails: AdviceRule<FleetFacts> = {
  id: "machine.fetch_fails",
  name: "Runs stopped because a machine could not fetch the base branch",
  check({ machines }) {
    return machines.flatMap(({ id, name, can_preflight, preflight_at, fetch_failures: found }) => {
      // A preflight after the last failure has read origin again: the page shows its result, and another one adds nothing.
      if (found === null || found.runs < 2 || !can_preflight || (preflight_at !== null && preflight_at >= found.last_at)) return [];
      return [{
        subject: `fetches of machine ${id}`,
        text: `${found.runs} ticket runs stopped on ${name} in the last ${FETCH_FAILURE_DAYS} days because a base branch could not be fetched. The server has no newer preflight of it. A preflight checks whether the machine can read origin.`,
        label: `Go to the preflight of ${name}`,
        action: { kind: "open_preflight", machine_id: id },
      }];
    });
  },
};

// Only what the version of the runner decides. "ticket", "ticket_key", "workspace" and "preflight_run" come from the
// configuration of the worker, and the last two lists count only when both runners have that configuration.
const RUNNER_ABILITIES: readonly { with: string | null; list: readonly string[] }[] = [
  { with: null, list: ["ticket_comment", TICKET_COMMENT_RETRY, TICKET_COMMENT_MERGE, READ_ONLY_PROMPT] },
  { with: "ticket", list: [TICKET_LOOKUP, LOCAL_COPY_START, REMOTE_BRANCH_START, FORGE_PROTECTION, MERGE, BASE_MERGE, CHANGE_REQUEST_CHECK, REVERT, RESULT_ONLY, MEMORY, FILE_READ, PUSH_BRANCH, RESUME_SESSION, TYPED_TASK, PLAN_STEP] },
  { with: "workspace", list: [WORKSPACE_PICK, WORKSPACE_MERGE, PLAN_WORKSPACE] },
];

const isBehind = (mine: readonly string[], other: readonly string[]): boolean =>
  RUNNER_ABILITIES.some(({ with: needs, list }) => (needs === null || (mine.includes(needs) && other.includes(needs))) && list.some((c) => other.includes(c) && !mine.includes(c)));

const runnerBehind: AdviceRule<FleetFacts> = {
  id: "runner.behind",
  name: "A machine has an older runner than another one",
  check({ machines }) {
    return machines.filter(isAvailable).flatMap((m) => {
      const newer = machines.find((other) => other.online && isBehind(m.capabilities, other.capabilities));
      if (newer === undefined) return [];
      return [{
        subject: `runner of machine ${m.id}`,
        text: `The runner of ${m.name} lacks a function that the runner of ${newer.name} has, so it is probably older. It ignores commands that it does not know.`,
        label: "Open the upgrade guide",
        action: { kind: "open_upgrade_guide", machine_id: m.id },
      }];
    });
  },
};

export const BOARD_ADVICE: readonly AdviceRule<QueueFacts>[] = [slotLimit, repoLimit];
export const FLEET_ADVICE: readonly AdviceRule<FleetFacts>[] = [slotLimit, fetchFails, runnerBehind];

// Every rule once, by page, for Settings.
export const ADVICE_RULES: readonly { page: string; rules: readonly Pick<AdviceRule<never>, "id" | "name">[] }[] = [
  { page: "New run", rules: NEW_RUN_ADVICE },
  { page: "Board and Fleet", rules: [slotLimit] },
  { page: "Board", rules: [repoLimit] },
  { page: "Fleet", rules: [fetchFails, runnerBehind] },
];

// The suggestions of the rules that are on, in their order. One whose action is not allowed is dropped.
export function adviceFor<Facts>(rules: readonly AdviceRule<Facts>[], facts: Facts, settings: AdviceSettings | undefined): Advice[] {
  return rules.flatMap((rule) => {
    if (!adviceRuleOn(settings, rule.id)) return [];
    const found = rule.check(facts).map((a) => ({ ...a, subject: cleanAdviceSubject(a.subject), rule: rule.id }));
    return found.filter((a, i) => AdviceAction.safeParse(a.action).success && found.findIndex((other) => other.subject === a.subject) === i);
  });
}

export const firstAdvice = (list: readonly Advice[], dismissed: readonly AdviceKey[]): Advice | undefined =>
  list.find((a) => !dismissed.some((d) => d.rule === a.rule && d.subject === a.subject));
