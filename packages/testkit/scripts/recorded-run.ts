// Writes fixtures/ticket-run.events.jsonl: the stored events of one ticket run, as the server keeps them, with the
// session events mapped from the recorded streams. The implement stage is the first turn of tool-use.jsonl, the fix
// round its second turn, and the review session is subagent-denied.jsonl. The pipeline events and the times are made up.
// Usage: node packages/testkit/scripts/recorded-run.ts
import { writeFileSync } from "node:fs";
import { EventEnvelope, PROTOCOL_VERSION, type Event, type Run, type StoredEvent } from "@brt/protocol";
import { SessionMapper } from "../../runner/src/session/mapping.ts";
import { deriveFacts } from "../../server/src/runs/facts.ts";
import { deliveryDecided } from "../../server/src/pipeline/pipeline.ts";
import { FIXTURES, loadFixture, splitTurns } from "../src/fake-driver.ts";

export const RECORDED_RUN = new URL("../fixtures/ticket-run.events.jsonl", import.meta.url);
const RUN_ID = "r-recorded";
const START = Date.parse("2026-12-14T09:00:00.000Z");
const GATES_HASH = "5d0b8c6f2f6e4a1b9c3d7e8f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3";

const out: StoredEvent[] = [];
const seq = { runner: 0, orchestrator: 0 };
let clock = START;

function push(origin: "runner" | "orchestrator", event: Event, atMs: number, session: string | null = null, agent: string | null = null): void {
  clock = Math.max(clock, START + atMs);
  const envelope = EventEnvelope.parse({
    v: PROTOCOL_VERSION,
    origin,
    machine_id: "m1",
    run_id: RUN_ID,
    session_id: session,
    agent_id: agent,
    run_kind: "ticket",
    seq: seq[origin]++,
    ts: new Date(clock).toISOString(),
    event,
  });
  out.push({ cursor: out.length + 1, envelope });
}
const orch = (event: Event, atMs: number): void => push("orchestrator", event, atMs);

// The events of a recorded turn, spread evenly from `fromMs` to `toMs`.
function replay(mapper: SessionMapper, messages: ReturnType<typeof loadFixture>, fromMs: number, toMs: number, session: string): void {
  const mapped = messages.flatMap((message) => mapper.map(message));
  mapped.forEach((m, i) => {
    if (m.event.type === "session.started") return;
    push("runner", m.event, fromMs + Math.round(((toMs - fromMs) * (i + 1)) / mapped.length), session, m.agent_id);
  });
}

function sessionStart(mapper: SessionMapper, messages: ReturnType<typeof loadFixture>, stage: "implement" | "review", atMs: number): string {
  const first = mapper.map(messages[0] ?? {})[0];
  if (first?.event.type !== "session.started" || mapper.session_id === null) throw new Error("the recording does not start with init");
  push("runner", { ...first.event, stage, ...(stage === "review" ? { read_only: true } : {}) }, atMs, mapper.session_id);
  return mapper.session_id;
}

const gate = (round: number, passed: boolean): Event => ({
  type: "gate.finished",
  gate_id: "test",
  round,
  required: true,
  status: passed ? "passed" : "failed",
  exit_code: passed ? 0 : 1,
  duration_ms: 9000,
  output_tail: passed ? "2 passed" : "1 failed, 1 passed",
});
const diff = (round: number): Event => ({
  type: "diff.captured",
  round,
  base_sha: "base123",
  files: [{ path: "src/cli.py", status: "modified", added: 12, removed: 3, binary: false }],
  patch: "diff --git a/src/cli.py b/src/cli.py",
  truncated: false,
  tree: `tree${round}`,
});

export function buildRecordedRun(): StoredEvent[] {
  out.length = 0;
  seq.runner = 0;
  seq.orchestrator = 0;
  clock = START;
  orch({ type: "run.state_changed", state: "queued" }, 0);
  orch({ type: "stage.started", stage: "prepare" }, 100);
  orch({ type: "run.state_changed", state: "preparing" }, 100);
  push("runner", { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "The CLI needs a --dry-run flag.", labels: [], ticket_key: "GH" }, 2_000);
  push("runner", { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/GH-12" }, 8_000);
  push("runner", { type: "setup.finished", cmd: "pip install -e .", ok: true, exit_code: 0, duration_ms: 11_000, output_tail: "" }, 20_000);
  orch({ type: "stage.ended", stage: "prepare", outcome: "passed" }, 21_000);
  orch({ type: "stage.started", stage: "baseline", round: 0 }, 21_000);
  push("runner", gate(0, true), 40_000);
  push("runner", { type: "gates.finished", round: 0, configured: true, gates_hash: GATES_HASH }, 40_000);
  orch({ type: "stage.ended", stage: "baseline", round: 0, outcome: "passed" }, 41_000);

  const [turn1 = [], turn2 = []] = splitTurns(loadFixture(FIXTURES.toolUse));
  const implement = new SessionMapper();
  orch({ type: "stage.started", stage: "implement", round: 1 }, 41_000);
  orch({ type: "run.state_changed", state: "running" }, 41_000);
  const impl = sessionStart(implement, turn1, "implement", 45_000);
  push("runner", { type: "message.user", text: "Implement the ticket.", source: "orchestrator" }, 45_000, impl);
  replay(implement, turn1.slice(1), 45_000, 60_000, impl);
  orch({ type: "stage.ended", stage: "implement", round: 1, outcome: "passed" }, 61_000);

  orch({ type: "stage.started", stage: "gates", round: 1 }, 61_000);
  push("runner", diff(1), 62_000);
  push("runner", gate(1, false), 89_000);
  push("runner", { type: "gates.finished", round: 1, configured: true, gates_hash: GATES_HASH }, 89_000);
  orch({ type: "stage.ended", stage: "gates", round: 1, outcome: "failed" }, 90_000);

  orch({ type: "stage.started", stage: "fix", round: 1 }, 90_000);
  push("runner", { type: "message.user", text: "The gates of round 1 failed.", source: "orchestrator" }, 91_000, impl);
  replay(implement, turn2, 91_000, 93_000, impl);
  orch({ type: "stage.ended", stage: "fix", round: 1, outcome: "passed" }, 94_000);

  orch({ type: "stage.started", stage: "gates", round: 2 }, 94_000);
  push("runner", diff(2), 95_000);
  push("runner", gate(2, true), 119_000);
  push("runner", { type: "gates.finished", round: 2, configured: true, gates_hash: GATES_HASH }, 119_000);
  orch({ type: "stage.ended", stage: "gates", round: 2, outcome: "passed" }, 120_000);

  const recorded = loadFixture(FIXTURES.subagentDenied);
  const reviewer = new SessionMapper();
  orch({ type: "stage.started", stage: "review", round: 1 }, 120_000);
  const rev = sessionStart(reviewer, recorded, "review", 122_000);
  push("runner", { type: "message.user", text: "Review the change.", source: "orchestrator" }, 122_000, rev);
  replay(reviewer, recorded.slice(1), 122_000, 131_000, rev);
  push("runner", { type: "session.ended", outcome: "closed" }, 132_000, rev);
  orch({ type: "stage.ended", stage: "review", round: 1, outcome: "passed" }, 132_000);
  orch({ type: "stage.started", stage: "evaluate", decide_delivery: true }, 132_000);
  orch({ type: "run.state_changed", state: "to_evaluate" }, 132_000);
  // As a server with nothing switched on decides it: a person approves.
  const run = { id: RUN_ID, kind: "ticket", repo: "solar", ticket: { number: 12 }, state: "to_evaluate", machine_id: "m1" } as Run;
  orch(deliveryDecided(run, deriveFacts(out.map((e) => e.envelope))), 132_000);
  return [...out];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  writeFileSync(RECORDED_RUN, buildRecordedRun().map((e) => JSON.stringify(e)).join("\n") + "\n");
}
