import { z } from "zod";
import { Id, RepoAlias, RunKind, RunState, TicketKey, Timestamp, WorkspaceName } from "../models.ts";
import type { Run } from "../wire/api.ts";
import { GateVerdict } from "../runs/pipeline.ts";
import { runPreset } from "../projects/presets.ts";

// What the server keeps for the suggestions advisor: the switches and the log. The rules are in advisor.ts. Not to be
// confused with memory-suggestions.ts, the notes that finished runs offer.

// Not an enum: a page and a server of different versions know different rules.
export const AdviceRuleId = z.string().max(60).regex(/^[a-z][a-z_]*\.[a-z][a-z_]*$/, "this is not the id of a rule");
// What the server keeps at most: switches of rules, dismissed suggestions, and all other entries of the log.
export const ADVICE_LIMITS = { subject: 300, switches: 500, dismissed: 500, entries: 5000 } as const;

const HIDDEN = "[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}]";
// What a suggestion is about, in words for the user ("repo solar"). Never text of a run.
export const AdviceSubject = z
  .string()
  .min(1)
  .max(ADVICE_LIMITS.subject)
  .refine((text) => !new RegExp(HIDDEN, "u").test(text), "the subject has a control or invisible character");
// The name of a repo or machine comes from a runner, so a rule cannot promise a valid subject.
export const cleanAdviceSubject = (text: string): string => text.replace(new RegExp(HIDDEN, "gu"), "").slice(0, ADVICE_LIMITS.subject).replace(/\p{Cs}$/u, "");

// The rules of this version (advisor.ts). Their switches always fit; only others count for ADVICE_LIMITS.switches.
export const ADVICE_RULE_IDS: readonly string[] = [
  "placement.confined_free",
  "cost.no_limit",
  "cost.limit_often_reached",
  "gate.baseline_broken",
  "ticket.discarded_before",
  "policy.same_denial",
  "queue.slot_limit",
  "queue.repo_limit",
  "machine.fetch_fails",
  "runner.behind",
];

// Settings.advice. Absent, or a rule that is not listed: on.
export const AdviceSettings = z.object({ enabled: z.boolean(), rules: z.record(AdviceRuleId, z.boolean()) });
export type AdviceSettings = z.infer<typeof AdviceSettings>;

export const adviceRuleOn = (settings: AdviceSettings | undefined, rule: string): boolean => settings === undefined || (settings.enabled && settings.rules[rule] !== false);

// expired: the suggestion went away and nobody had used or dismissed it.
export const ADVICE_ENTRIES = ["shown", "accepted", "dismissed", "expired"] as const;
export type AdviceEntry = (typeof ADVICE_ENTRIES)[number];

export const AdviceKey = z.object({ rule: AdviceRuleId, subject: AdviceSubject }).strict();
export type AdviceKey = z.infer<typeof AdviceKey>;

export const RecordAdviceRequest = AdviceKey.extend({ entry: z.enum(ADVICE_ENTRIES) }).strict();
export type RecordAdviceRequest = z.infer<typeof RecordAdviceRequest>;

const Count = z.number().int().nonnegative();

export const AdviceLog = z.object({
  // Newest first. These stay hidden until a person shows them again.
  dismissed: z.array(z.object({ rule: z.string(), subject: z.string(), at: Timestamp })),
  // Per rule: how many subjects have the entry.
  counts: z.record(z.string(), z.object({ shown: Count, accepted: Count, dismissed: Count, expired: Count })),
});
export type AdviceLog = z.infer<typeof AdviceLog>;

export const ADVICE_DAYS = 30;
export const DIGEST_RUNS = 10;
export const FETCH_FAILURE_DAYS = 7;

// What makes the cost of two runs comparable: a run without a review costs less, and a follow-up run is often small.
export const runSort = (run: Pick<Run, "preset" | "follow_up_of">) => ({ review: runPreset(run).review, follow_up: run.follow_up_of !== undefined });

/**
 * What a finished run says to the advisor. Only numbers, states and names: never gate output, a diff, a prompt or text of
 * an agent. A name an agent could have made up is left out.
 */
export const RunDigest = z.object({
  run_id: Id,
  state: RunState,
  created_at: Timestamp,
  // It left the queue. false also for a run stored before the server kept that time.
  started: z.boolean(),
  // Its preset has a review; it is a follow-up run. A page compares the costs of runs that are alike in both.
  review: z.boolean(),
  follow_up: z.boolean(),
  cost_usd: z.number().nonnegative().optional(),
  // false: the cost is not known, or it is only a part.
  cost_complete: z.boolean(),
  cost_limit: z.object({
    // The limit the run started with, and the one it ended with. Absent: none.
    first: z.number().positive().optional(),
    last: z.number().positive().optional(),
    // How often the limit stopped the run, and how many of these stops no raise followed.
    stops: Count,
    not_raised: Count,
  }),
  // The verdicts of its last gate round, without the checks of the orchestrator itself. Empty: no gate round.
  gates: z.array(z.object({ repo: RepoAlias.optional(), gate_id: z.string(), verdict: GateVerdict.shape.verdict })),
  // Tool calls the policy refused, per tool.
  denials: z.array(z.object({ tool: z.string(), count: Count })),
  // Absent: the server does not know it, for example after the end of a session.
  ended_by: z.enum(["person", "server"]).optional(),
});
export type RunDigest = z.infer<typeof RunDigest>;

const Flag = z.enum(["true", "false"]).transform((v) => v === "true").optional();

// GET /api/advice/runs. `review` and `follow_up`: only runs of this sort (runSort). `ticket`: the runs of this ticket instead; a number belongs to `repo`, a key stands alone.
export const RunDigestQuery = z
  .object({ kind: RunKind.exclude(["terminal"]).default("ticket"), repo: z.string().min(1).max(200).optional(), workspace: WorkspaceName.optional(), ticket: z.union([z.coerce.number().int().positive(), TicketKey]).optional(), review: Flag, follow_up: Flag })
  .strict()
  .refine((q) => (typeof q.ticket === "string" ? q.repo === undefined && q.workspace === undefined : typeof q.ticket === "number" ? q.repo !== undefined && q.workspace === undefined : (q.repo === undefined) !== (q.workspace === undefined)), "give repo or workspace, repo and a ticket number, or a ticket key");
export type RunDigestQuery = z.infer<typeof RunDigestQuery>;

export const RunDigests = z.object({ runs: z.array(RunDigest).max(DIGEST_RUNS) });

// GET /api/advice/fetch-failures: per machine, the ticket runs that stopped because the base branch could not be fetched.
export const FetchFailures = z.object({ machines: z.array(z.object({ machine_id: Id, runs: Count, last_at: Timestamp })) });
export type FetchFailures = z.infer<typeof FetchFailures>;
