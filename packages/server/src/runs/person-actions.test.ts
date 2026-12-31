import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, originMayWrite, type DecisionCheck, type Event, type EventEnvelope, type Run } from "@brt/protocol";
import { deriveFacts, personFacts } from "./facts.ts";
import { deliveryDecided } from "../pipeline/pipeline.ts";

const RUN: Run = {
  id: "r1",
  kind: "ticket",
  repo: "solar",
  machine_id: "m1",
  session_id: null,
  state: "to_evaluate",
  labels: [],
  priority: 0,
  created_at: "2026-12-20T10:00:00.000Z",
  updated_at: "2026-12-20T10:00:00.000Z",
};

const IMPL = "s-impl";
const REVIEW = "s-rev";

type Step = { origin: "runner" | "orchestrator"; event: Event; session?: string };

const orch = (event: Event): Step => ({ origin: "orchestrator", event });
const runner = (event: Event, session?: string): Step => (session === undefined ? { origin: "runner", event } : { origin: "runner", event, session });

function envelopes(steps: readonly Step[]): EventEnvelope[] {
  const seq = { runner: 0, orchestrator: 0 };
  return steps.map((step) => ({
    v: PROTOCOL_VERSION,
    origin: step.origin,
    machine_id: "m1",
    run_id: RUN.id,
    session_id: step.session ?? null,
    agent_id: null,
    seq: seq[step.origin]++,
    // A clock that runs backwards: the facts must never read it.
    ts: new Date(Date.UTC(2026, 11, 20) - steps.indexOf(step) * 60_000).toISOString(),
    event: step.event,
  }));
}

const implement = (round: number): Step => orch({ type: "stage.started", stage: "implement", round });
const raised = (round: number): Step => orch({ type: "stage.started", stage: "implement", round, after_cost_limit: true });
const gates = (round: number): Step => orch({ type: "stage.started", stage: "gates", round });
const capture = (round: number): Step => runner({ type: "diff.captured", round, base_sha: "base", files: [], patch: "", truncated: false, tree: `tree${round}` });
const evaluation = (decision: Extract<Event, { type: "evaluation.recorded" }>["decision"]): Step =>
  orch({ type: "evaluation.recorded", decision, override: false, ...(decision === "request_changes" ? { text: "Rename it." } : {}), ...(decision === "use_other_branch" ? { branch: "other" } : {}) });
const costLimit = (): Step => orch({ type: "cost_limit.changed", to: 5, spent: 1 });
const humanMessage = (session = REVIEW): Step => runner({ type: "message.user", text: "hi", source: "human" }, session);
const promptOf = (session = IMPL): Step => runner({ type: "message.user", text: "prompt", source: "orchestrator" }, session);
const turnEnded = (outcome: "success" | "interrupted", session = IMPL): Step => runner({ type: "turn.ended", outcome }, session);

const runCheck = (steps: readonly Step[]): DecisionCheck | undefined => deliveryDecided(RUN, deriveFacts(envelopes(steps))).checks.find((c) => c.id === "run");

describe("the person actions the facts record, with their stored positions", () => {
  it("records every kind of the table at its position, and the start and capture of the decided round", () => {
    const steps: Step[] = [
      evaluation("use_local_copy"), // 0
      evaluation("use_remote_branch"), // 1
      evaluation("use_other_branch"), // 2
      implement(1), // 3: the first implement stage is not a person action
      promptOf(), // 4
      turnEnded("interrupted"), // 5
      costLimit(), // 6
      raised(2), // 7
      humanMessage(IMPL), // 8
      turnEnded("success"), // 9
      gates(1), // 10
      capture(1), // 11
      evaluation("request_changes"), // 12
      implement(3), // 13
      gates(2), // 14
      capture(2), // 15
      humanMessage(), // 16
      evaluation("approve"), // 17
      evaluation("discard"), // 18
    ];
    const facts = deriveFacts(envelopes(steps));
    expect(facts.person_actions).toEqual([
      { kind: "use_local_copy", at: 0 },
      { kind: "use_remote_branch", at: 1 },
      { kind: "use_other_branch", at: 2 },
      { kind: "interrupted", at: 5 },
      { kind: "cost_limit", at: 6 },
      { kind: "implement_again", at: 7 },
      { kind: "message", at: 8 },
      { kind: "request_changes", at: 12 },
      { kind: "implement_again", at: 13 },
      { kind: "message", at: 16 },
      { kind: "approve", at: 17 },
      { kind: "discard", at: 18 },
    ]);
    expect(personFacts(RUN, facts)).toMatchObject({ pending_request: false, capture: { round: 2, started_at: 14, captured_at: 15 } });
  });

  it("a cost limit raised after the round started stops, also after an earlier implement stage", () => {
    const steps = [implement(1), promptOf(), turnEnded("success"), raised(2), gates(1), capture(1), costLimit()];
    expect(runCheck(steps)?.reasons).toEqual([{ code: "acted_after_capture", detail: "cost_limit" }]);
    expect(runCheck(steps.slice(0, -1))?.ok).toBe(true);
  });

  it("an interrupted turn after the round started stops", () => {
    expect(runCheck([implement(1), gates(1), capture(1), turnEnded("interrupted", REVIEW)])?.reasons).toEqual([{ code: "acted_after_capture", detail: "interrupted" }]);
  });

  it("a request for changes not yet taken up is open", () => {
    expect(personFacts(RUN, deriveFacts(envelopes([implement(1), gates(1), capture(1), evaluation("request_changes")]))).pending_request).toBe(true);
  });

  it("a round started twice: the capture must come after the last start", () => {
    // An action before both starts, and no capture after the second start: the order cannot be proven.
    expect(runCheck([costLimit(), gates(1), capture(1), gates(1)])?.reasons).toEqual([{ code: "action_order_unknown" }]);
    // A cost limit raised between the two starts, and a capture after the second: the tree was captured after it.
    expect(runCheck([gates(1), costLimit(), gates(1), capture(1)])?.ok).toBe(true);
  });

  it("compares with the start of the decided round, not with a later round that has no capture yet", () => {
    expect(runCheck([costLimit(), gates(1), capture(1), gates(2)])?.ok).toBe(true);
  });

  // Random streams through the real fold, the real hand-over and the real decision, against an oracle that reads the
  // stream itself. Runner-forged orchestrator-only events are mixed in and must count for nothing.
  // The review ran 20,000 streams once; CI runs 3000 with the same seed.
  it("for 3000 random streams: the run check is ok exactly when the oracle says so", () => {
    let seed = 3580;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const DECISIONS = ["approve", "request_changes", "discard", "use_local_copy", "use_remote_branch", "use_other_branch"] as const;
    const ALWAYS = new Set(["approve", "discard", "use_local_copy", "use_remote_branch", "use_other_branch", "request_changes", "message"]);
    const seen = { ok_with_actions: 0, stopped: 0 };
    for (let n = 0; n < 3000; n++) {
      let round = 0;
      let implementRound = 0;
      const steps: Step[] = [];
      const length = 2 + next(14);
      // Half the streams end with a new round and its capture, as a run that goes back to work does.
      const closing = next(2) === 0;
      for (let i = 0; i < length; i++) {
        const pick = next(14);
        if (pick === 0) steps.push((n % 3 > 0 ? raised : implement)(++implementRound));
        else if (pick === 1 || pick === 2) steps.push(gates(++round));
        else if (pick === 3) steps.push(gates(Math.max(1, round)));
        else if (pick === 4 || pick === 5) steps.push(capture(Math.max(1, round)));
        else if (pick === 6) steps.push(capture(1 + next(Math.max(1, round))));
        else if (pick === 7) steps.push(humanMessage(next(2) === 0 ? IMPL : REVIEW));
        else if (pick === 8) steps.push(promptOf());
        else if (pick === 9) steps.push(turnEnded(next(2) === 0 ? "success" : "interrupted"));
        else if (pick === 10) steps.push(evaluation(next(3) > 0 ? "request_changes" : (DECISIONS[next(DECISIONS.length)] as (typeof DECISIONS)[number])));
        else if (pick === 11) steps.push(costLimit());
        else {
          const forged = [gates(next(4)), evaluation("request_changes"), evaluation("approve"), costLimit(), implement(9)][next(5)] as Step;
          steps.push({ ...forged, origin: "runner" });
        }
      }
      if (closing) steps.push(gates(++round), capture(round));

      // The oracle, from the stream: positions among the events the server reads, in stored order.
      const read = envelopes(steps).filter((e) => originMayWrite(e));
      const actions: { kind: string; at: number }[] = [];
      let implementStarts = 0;
      let pending = false;
      let decided: { round: number; at: number } | undefined;
      // The evidence pack's last round: the highest round with a capture.
      let latest = 0;
      const starts = new Map<number, number>();
      read.forEach((e, at) => {
        const ev = e.event;
        if (ev.type === "evaluation.recorded") {
          actions.push({ kind: ev.decision, at });
          pending = ev.decision === "request_changes";
        } else if (ev.type === "cost_limit.changed") actions.push({ kind: "cost_limit", at });
        else if (ev.type === "message.user" && ev.source === "human") actions.push({ kind: "message", at });
        else if (ev.type === "turn.ended" && ev.outcome === "interrupted") actions.push({ kind: "interrupted", at });
        else if (ev.type === "stage.started" && ev.stage === "implement") {
          if (implementStarts++ > 0) {
            actions.push({ kind: "implement_again", at });
            // A later implement stage that no cost limit started had a person's words.
            if (ev.after_cost_limit !== true && !actions.some((a) => a.kind === "request_changes" || a.kind === "message")) actions.push({ kind: "message", at });
          }
          pending = false;
        } else if (ev.type === "stage.started" && ev.stage === "gates" && ev.round !== undefined) starts.set(ev.round, at);
        else if (ev.type === "diff.captured" && ev.round > 0) {
          decided = { round: ev.round, at };
          latest = Math.max(latest, ev.round);
        }
      });
      const start = decided === undefined ? undefined : starts.get(decided.round);
      const proven = decided !== undefined && decided.round === latest && start !== undefined && start < decided.at;
      const expected =
        !pending &&
        !actions.some((a) => ALWAYS.has(a.kind)) &&
        (actions.length === 0 || (proven && actions.every((a) => a.at < (start as number))));

      const check = runCheck(steps);
      if (check?.ok !== expected) throw new Error(`run check ${String(check?.ok)}, expected ${String(expected)}: ${JSON.stringify(steps.map((s) => [s.origin, s.event]))}`);
      if (check.ok && actions.length > 0) seen.ok_with_actions++;
      if (!check.ok) seen.stopped++;
      if (check.ok) {
        expect(actions.some((a) => ALWAYS.has(a.kind))).toBe(false);
        expect(pending).toBe(false);
        if (actions.length > 0) expect(actions.every((a) => a.at < (start as number))).toBe(true);
      }
    }
    expect(seen.ok_with_actions).toBeGreaterThan(50);
    expect(seen.stopped).toBeGreaterThan(1000);
  });

  // A runner's delivery result or forged pipeline event outside a deliver stage, at any place of any stream, changes
  // neither the result nor any check of the decision.
  it("for 2000 random streams: a runner's delivery claim or forged event outside the deliver stage changes no decision", () => {
    let seed = 331;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const claims: Step[] = [
      runner({ type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "f00ba47", pr_url: "https://github.com/acme/solar/pull/99" }),
      runner({ type: "delivery.finished", repo: "solar", ok: true, branch: "feature/GH-12", pr_url: "https://github.com/acme/solar/pull/98" }),
      runner({ type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "push", error: "x" }),
      { ...orch({ type: "stage.started", stage: "deliver" }), origin: "runner" },
      { ...orch({ type: "gates.verdict", round: 1, passed: true, verdicts: [] }), origin: "runner" },
    ];
    const decide = (steps: readonly Step[]) => {
      const d = deliveryDecided(RUN, deriveFacts(envelopes(steps)));
      return { mode: d.mode, checks: d.checks };
    };
    let changedPack = 0;
    for (let n = 0; n < 2000; n++) {
      let round = 0;
      const steps: Step[] = [implement(1), promptOf(), turnEnded("success")];
      for (let i = 0; i < 2 + next(6); i++) {
        const pick = next(5);
        if (pick === 0) steps.push(gates(++round));
        else if (pick <= 2) steps.push(capture(Math.max(1, round)));
        else if (pick === 3) steps.push(humanMessage());
        else steps.push(orch({ type: "stage.started", stage: "evaluate", decide_delivery: true }));
      }
      const mixed = [...steps];
      for (let k = 0; k < 1 + next(4); k++) mixed.splice(next(mixed.length + 1), 0, claims[next(claims.length)] as Step);
      expect(decide(mixed)).toEqual(decide(steps));
      const facts = deriveFacts(envelopes(mixed));
      if (facts.delivery !== undefined || facts.repo_deliveries.size > 0 || facts.change_requests.size > 0) changedPack++;
    }
    expect(changedPack).toBe(0);
  });
});
