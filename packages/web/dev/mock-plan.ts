// The plan step of the mock orchestrator: a run with plan waits with a plan, POST /api/runs/:id/plan decides it.
// A title or instructions with a word below shows one state:
//   "unreadable" the answer of the agent is no plan     "slow" the plan is still being written
//   "nochange" the plan names no change
// MOCK_PLAN=1 (with MOCK_SEED=1) also seeds runs: a plan to approve, a corrected one, an unreadable one, one with too
// little left of its cost limit, one on a worker that is away, one being written and one stopped at its plan.
import { createHash } from "node:crypto";
import { MIN_SESSION_USD, NO_PLAN_REASON, PlanDecisionRequest, runCost, type Event, type Plan, type Run, type RunState } from "@brt/protocol";
import type { Step } from "./mock-ticket.ts";

export interface PlanHost {
  emit: (runId: string, event: Event, agentId?: string | null, origin?: "runner" | "orchestrator") => void;
  setState: (runId: string, state: RunState, reason?: string) => void;
  updateRun: (runId: string, patch: Partial<Run>) => void;
  getRun: (runId: string) => Run | undefined;
  play: (runId: string, steps: Step[], options?: { instant?: boolean }) => void;
  // The pipeline after the plan.
  build: (runId: string, instant?: boolean) => void;
  actor: () => { login: string; name?: string; user?: string };
}

const PLANS: Plan[] = [
  {
    goal: "`billing report --csv` writes the report as CSV to stdout, with the columns of the table.",
    changes: [
      { paths: ["src/billing/report.py"], what: "Add the --csv flag and write one row per invoice with the csv module." },
      { paths: ["src/billing/cli.py"], what: "Pass the flag from the command line to the report." },
      { paths: ["tests/test_report.py"], what: "Test the header row, one data row and a name with a comma." },
      { paths: ["README.md"], what: "Name the flag in the list of commands." },
    ],
    checks: ["The header row is the column names of the table", "A customer name with a comma stays in one field", "Without --csv the output is as before"],
    not_doing: ["No option to write to a file", "No change to the table"],
    questions: [
      { question: "Which delimiter should the file use?", suggestion: "A comma, as the name says", why: "Some spreadsheets in Europe expect a semicolon." },
      { question: "Should amounts keep two decimals?", suggestion: "Yes, as in the table", why: "A spreadsheet would else show 3.1 for 3.10." },
      { question: "Are invoices with the amount 0 in the CSV?", suggestion: "Yes, the table shows them too", why: "" },
      { question: "Should the header row be optional?", suggestion: "No, it is always there", why: "A second flag is more to keep." },
    ],
  },
  {
    goal: "`billing report --csv` writes CSV to stdout for the weekly sheet, with a semicolon between fields.",
    changes: [
      { paths: ["src/billing/report.py", "src/billing/cli.py"], what: "Add --csv and write the rows with a semicolon as delimiter." },
      { paths: ["tests/test_report.py"], what: "Test the header row and a field with a semicolon." },
    ],
    checks: ["A field with a semicolon is quoted", "Without --csv the output is as before"],
    not_doing: ["No delimiter option", "No file output"],
    questions: [{ question: "Should amounts use a decimal comma?", suggestion: "No, keep the dot of the table", why: "" }],
  },
];

// What the sessions of a run with an approved plan report on top of what every run reports.
export function withPlanWords(event: Event, approved: boolean): Event {
  if (!approved) return event;
  if (event.type === "report.parsed" && event.report !== undefined) {
    return {
      ...event,
      report: {
        ...event.report,
        plan_changes: ["The README is not changed: the flag is described in docs/cli.md, which the README links to."],
        open_decisions_plan: event.report.open_decisions.map((_, i) => (i === 0 ? "Q1" : "")),
      },
    };
  }
  if (event.type === "review.parsed" && event.review !== undefined) {
    return { ...event, review: { ...event.review, findings: event.review.findings.map((f, i) => (i === 0 ? { ...f, plan_difference: true } : f)) } };
  }
  return event;
}

export function createPlanMock(host: PlanHost) {
  const open = new Map<string, { number: number; hash: string; plan: Plan | undefined; requests: number; decided: boolean; approved?: boolean }>();
  const orch = (id: string, event: Event) => host.emit(id, event, null, "orchestrator");

  function request(id: string, number: number): void {
    const before = open.get(id);
    const requests = (before?.requests ?? 0) + 1;
    open.set(id, { number, hash: "", plan: undefined, requests, decided: false });
    orch(id, { type: "plan.requested", command_id: `${id}:plan:${requests}`, number, attempt: 1 });
  }

  function propose(id: string, number: number, spend = 0.27): void {
    const run = host.getRun(id);
    const at = open.get(id);
    if (run === undefined || at === undefined) return;
    const unreadable = `${run.ticket_title ?? ""} ${run.instructions ?? ""}`.includes("unreadable");
    const made = PLANS[Math.min(number, PLANS.length) - 1];
    const empty = made !== undefined && `${run.ticket_title ?? ""} ${run.instructions ?? ""}`.includes("nochange");
    const plan = unreadable ? undefined : empty ? { ...made, changes: [] } : made;
    const hash = createHash("sha256").update(JSON.stringify([id, number, plan ?? null])).digest("hex");
    open.set(id, { ...at, number, hash, plan });
    const spent = (run.usage?.cost_usd_estimate ?? 0) + spend;
    const usage = { input_tokens: 24_000, output_tokens: 1_400, cache_read_tokens: 60_000, cache_creation_tokens: 0, cost_usd_estimate: spent };
    host.updateRun(id, { usage });
    orch(id, {
      type: "plan.proposed",
      number,
      hash,
      ...(plan === undefined ? { problem: "the last message has no fenced json block", text: "I looked at the report command. The best way depends on who reads the file. Please tell me first." } : { plan }),
    });
    // As the server says it, so that no page offers a plan that is none.
    host.updateRun(id, { attention_reason: plan === undefined ? NO_PLAN_REASON : undefined });
    host.setState(id, "needs_input", plan === undefined ? NO_PLAN_REASON : "Plan to approve: read the plan before the agent writes code");
  }

  function start(id: string, instant = false): void {
    const run = host.getRun(id);
    if (run === undefined) return;
    const slow = `${run.ticket_title ?? ""} ${run.instructions ?? ""}`.includes("slow");
    const steps: Step[] = [
      [200, () => host.setState(id, "preparing", "the machine accepted the run")],
      [100, () => (orch(id, { type: "stage.started", stage: "prepare" }), host.updateRun(id, { stage: "prepare" }))],
      [300, () => {
        if (run.task === undefined) {
          const title = run.ticket_title ?? "Add a --csv flag to the report command";
          host.emit(id, { type: "ticket.fetched", repo: `acme/${run.repo}`, number: run.ticket?.number ?? 12, title, body: "For the weekly sheet I need the same data as CSV.", labels: ["cli"], url: `https://github.com/acme/${run.repo}/issues/${run.ticket?.number ?? 12}`, ticket_key: "GH" });
          host.updateRun(id, { ticket_title: title });
        }
        host.emit(id, { type: "workspace.prepared", path: `/home/brt/.local/share/brt/runs/${id}/${run.repo}`, repo: run.repo, base_ref: "main", base_sha: "4be1c0f2a9d1e6b7c8f0a1b2c3d4e5f6a7b8c9d0", fetched: true, branch: `feature/GH-${run.ticket?.number ?? 12}`, forge: "github", remote_branch: { found: false } });
        host.updateRun(id, { branch: `feature/GH-${run.ticket?.number ?? 12}`, forge: "github" });
      }],
      [200, () => (request(id, 1), host.setState(id, "running"))],
    ];
    if (!slow) steps.push([1500, () => propose(id, 1)]);
    host.play(id, steps, { instant });
  }

  function decide(run: Run, body: unknown, online: boolean, instant = false): [number, unknown] {
    const parsed = PlanDecisionRequest.safeParse(body);
    if (!parsed.success) return [400, { error: "Invalid request." }];
    const at = open.get(run.id);
    if (run.plan !== true || at === undefined) return [409, { error: "this run has no plan step" }];
    if (at.decided) return [409, { error: "This plan was already decided." }];
    const { number, hash, decision, answers = [], text } = parsed.data;
    if (number < at.number) return [409, { error: "There is a newer plan. Reload the run." }];
    if (number !== at.number || hash !== at.hash || run.state !== "needs_input") return [409, { error: "no plan with this number waits for a decision" }];
    if (decision === "approve" && at.plan === undefined) return [409, { error: "There is no plan to approve. Ask for a new one, go on without a plan, or stop the run." }];
    const limit = run.limits?.max_cost_usd;
    if (limit !== undefined && limit - runCost(run) < MIN_SESSION_USD) {
      return [409, { error: `Less than $${MIN_SESSION_USD} is left of the cost limit of $${limit.toFixed(2)}. Raise the limit to $${(runCost(run) + MIN_SESSION_USD).toFixed(2)} or more, or stop the run.` }];
    }
    const own = new Map(answers.map((a) => [a.question, a.answer]));
    orch(run.id, {
      type: "plan.decided",
      number,
      hash,
      decision,
      ...(decision === "approve" ? { answers: (at.plan?.questions ?? []).map((q, i) => ({ question: q.question, answer: own.get(i) ?? q.suggestion, own: own.has(i) })) } : {}),
      ...(text === undefined ? {} : { text }),
      by: host.actor(),
    });
    if (decision === "change") {
      host.setState(run.id, "running");
      request(run.id, number + 1);
      host.play(run.id, [[2000, () => propose(run.id, number + 1, 0.05)]]);
    } else {
      open.set(run.id, { ...at, decided: true, approved: decision === "approve" });
      // A worker that is away starts when it is back; the mock leaves the run where it is.
      if (online) host.build(run.id, instant);
      else host.setState(run.id, "preparing", "waits for its machine");
    }
    return [202, host.getRun(run.id)];
  }

  // A plan that stands as if a session had made it, for seeded runs.
  function seed(id: string, options: { corrected?: boolean } = {}): void {
    start(id, true);
    if (options.corrected !== true) return;
    const at = open.get(id);
    if (at === undefined) return;
    orch(id, { type: "plan.decided", number: 1, hash: at.hash, decision: "change", text: "Use a semicolon: the sheet is read in Germany. And no option to write a file." });
    host.setState(id, "running");
    request(id, 2);
    propose(id, 2, 0.05);
  }

  // A decision about the seeded plan of a run, with the whole build at once.
  function finish(id: string, decision: "approve" | "without"): void {
    const run = host.getRun(id);
    const at = open.get(id);
    if (run !== undefined && at !== undefined) decide(run, { number: at.number, hash: at.hash, decision }, true, true);
  }

  // Whether the run goes on with an approved plan.
  const approved = (id: string): boolean => open.get(id)?.decided === true && open.get(id)?.approved === true;

  return { start, decide, seed, finish, approved };
}
