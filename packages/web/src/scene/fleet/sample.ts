import { PROTOCOL_VERSION, type Event, type Machine, type Run, type RunState, type Stage, type StoredEvent } from "@brt/protocol";

// A small simulated fleet for the fleet lab and tests: machines, runs that go through the real pipeline
// order, and the stored events they would leave. Deterministic for a seed and a sequence of steps.

export type FleetSampleOptions = {
  machines: number;
  runs: number;
  // Runs that wait for the human at the end of the warm-up.
  needs: number;
  seed?: number;
  // Length of the history before "now".
  historyMs?: number;
  // Tool calls per minute of a working session.
  toolRate?: number;
  // The last moment of the warm-up.
  now?: number;
  // Runs that ask for a label no machine has, so they stay in the queue. Default: a tenth of the runs.
  queued?: number;
  // Make one machine offline, one draining and one disabled (when there are enough machines).
  variety?: boolean;
};

export type FleetSample = {
  machines(): Machine[];
  runs(): Run[];
  events(): StoredEvent[];
  eventsOf(runId: string): StoredEvent[];
  eventsByRun(): Record<string, StoredEvent[]>;
  now(): number;
  // Moves the clock forward and emits what happens in that time.
  step(ms: number): void;
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOSTS = ["atlas", "borealis", "cobalt", "dune", "ember", "fjord", "granite", "harbor", "iris", "juniper", "kestrel", "lumen"];
const REPOS = ["price-compare", "web-shop", "mobile-app", "billing", "help-center", "crm"];
const TITLES = [
  "show the stage list on the board",
  "retry the webhook once after a timeout",
  "keep the spool small after a long outage",
  "add a filter for runs of one machine",
  "fix the cost total of a run with two sessions",
  "make the queue order follow priority",
  "render large diffs without freezing the page",
  "read the gate list from gates.json",
  "show why a queued run waits",
  "stop a run when its machine is offline",
];
const PROMPTS = [
  "Count the test files and list the fixtures they share",
  "Find every consumer of the run graph",
  "Explain how the runner replays its spool",
  "Measure how long the gates of billing take",
  "List the env vars the API reads at start",
];
const TOOLS: { name: string; input: Record<string, string> }[] = [
  { name: "Read", input: { file_path: "src/index.ts" } },
  { name: "Grep", input: { pattern: "queued_reason" } },
  { name: "Bash", input: { command: "npm test -- --run" } },
  { name: "Edit", input: { file_path: "src/queue.ts" } },
  { name: "Glob", input: { pattern: "**/*.test.ts" } },
];
const GATES = ["lint", "types", "unit"];

export const SAMPLE_START = Date.parse("2026-12-13T12:00:00Z");

type SimRun = {
  run: Run;
  park: "evaluate" | "attention" | null;
  outcome: "delivered" | "discarded" | "failed";
  passRound: number;
  steps: { at: number; act: () => void }[];
  session: string | null;
  sessions: number;
  agents: string[];
  usage: Totals;
  before: Totals;
};

type Totals = { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; cost_usd_estimate: number };
const zero = (): Totals => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0 });

type SimMachine = { machine: Machine; offlineFrom: number; drainFrom: number; disabled: boolean };

export function createFleetSample(options: FleetSampleOptions): FleetSample {
  const rand = mulberry32(options.seed ?? 11);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
  const between = (a: number, b: number) => a + rand() * (b - a);
  const historyMs = options.historyMs ?? 90 * 60_000;
  const end = options.now ?? SAMPLE_START;
  const start = end - historyMs;
  const toolGap = 60_000 / Math.max(0.5, options.toolRate ?? 12);
  const variety = options.variety ?? true;

  let clock = start;
  let cursor = 0;
  const all: StoredEvent[] = [];
  const byRun = new Map<string, StoredEvent[]>();
  const seqs = new Map<string, number>();
  const iso = (t: number) => new Date(t).toISOString();

  const nMachines = Math.max(0, Math.floor(options.machines));
  const sims: SimMachine[] = [];
  for (let i = 0; i < nMachines; i++) {
    const id = `m${String(i + 1).padStart(2, "0")}`;
    const capacity = 3 + Math.floor(rand() * 3);
    const limited = rand() < 0.25 && capacity > 2;
    sims.push({
      machine: {
        id,
        hostname: HOSTS[i] ?? `node-${i + 1}`,
        labels: [],
        repos: REPOS,
        capacity,
        online: true,
        enabled: true,
        draining: false,
        last_seen: iso(start),
        runner_version: "0.5.0",
        claude_code_version: "2.3.1",
        ...(limited ? { slot_limit: capacity - 1 } : {}),
        capabilities: ["ticket"],
        active_runs: [],
      },
      offlineFrom: Number.POSITIVE_INFINITY,
      drainFrom: Number.POSITIVE_INFINITY,
      disabled: false,
    });
  }
  if (variety) {
    const [offline, draining, disabled] = [sims.at(-1), sims.at(-2), sims.at(-3)];
    if (sims.length >= 4 && offline) offline.offlineFrom = start;
    if (sims.length >= 5 && draining) draining.drainFrom = end - 60_000;
    if (sims.length >= 6 && disabled) {
      disabled.disabled = true;
      disabled.offlineFrom = start;
    }
  }

  const runs: SimRun[] = [];
  const nRuns = Math.max(0, Math.floor(options.runs));
  const createTimes: number[] = [];
  for (let i = 0; i < nRuns; i++) {
    // Most runs arrive over the history; the last 40 % in its last minutes, so a queue forms.
    const late = i >= nRuns * 0.6;
    createTimes.push(late ? between(end - historyMs * 0.06, end - 5_000) : between(start, end - historyMs * 0.08));
  }
  createTimes.sort((a, b) => a - b);
  const parkAt = new Set<number>();
  const blocked = new Set<number>();
  const nBlocked = Math.min(nRuns, Math.max(0, Math.floor(options.queued ?? nRuns * 0.1)));
  for (let i = 0; i < nBlocked; i++) blocked.add(nRuns - 1 - Math.floor((i * nRuns * 0.3) / Math.max(1, nBlocked)));
  for (let i = 0; i < Math.min(options.needs, nRuns); i++) parkAt.add(Math.floor((i * nRuns * 0.7) / Math.max(1, options.needs)));

  const emit = (sr: SimRun, origin: "runner" | "orchestrator", event: Event, at: number, agent: string | null = null) => {
    const key = `${sr.run.id}/${origin}`;
    const seq = seqs.get(key) ?? 0;
    seqs.set(key, seq + 1);
    cursor += 1;
    const stored: StoredEvent = {
      cursor,
      envelope: {
        v: PROTOCOL_VERSION,
        origin,
        machine_id: sr.run.machine_id,
        run_id: sr.run.id,
        session_id: event.type === "run.state_changed" || event.type.startsWith("stage.") || event.type.startsWith("gate") ? null : sr.session,
        agent_id: agent,
        run_kind: sr.run.kind,
        seq,
        ts: iso(at),
        event,
      },
    };
    all.push(stored);
    const list = byRun.get(sr.run.id);
    if (list) list.push(stored);
    else byRun.set(sr.run.id, [stored]);
  };

  const setState = (sr: SimRun, state: RunState, at: number, reason?: string) => {
    sr.run = { ...sr.run, state, updated_at: iso(at) };
    if (state === "needs_attention" && reason) sr.run.attention_reason = reason;
    else delete sr.run.attention_reason;
    emit(sr, "orchestrator", { type: "run.state_changed", state, ...(reason ? { reason } : {}) }, at);
    if (state !== "queued") delete sr.run.queued_reason;
  };

  const stageStart = (sr: SimRun, stage: Stage, at: number, round?: number) => {
    sr.run = { ...sr.run, stage, updated_at: iso(at) };
    emit(sr, "orchestrator", { type: "stage.started", stage, ...(round !== undefined ? { round } : {}) }, at);
  };
  const stageEnd = (sr: SimRun, stage: Stage, outcome: "passed" | "failed" | "skipped", at: number, round?: number, reason?: string) =>
    emit(sr, "orchestrator", { type: "stage.ended", stage, outcome, ...(round !== undefined ? { round } : {}), ...(reason ? { reason } : {}) }, at);

  const addUsage = (sr: SimRun, at: number) => {
    const u = sr.usage;
    u.input_tokens += Math.floor(between(800, 4000));
    u.output_tokens += Math.floor(between(200, 1200));
    u.cache_read_tokens += Math.floor(between(2000, 12000));
    u.cost_usd_estimate = Math.round((u.input_tokens * 3 + u.output_tokens * 15 + u.cache_read_tokens * 0.3) / 10_000) / 100;
    // usage.updated is the running total of one session; the run shows the sum over its sessions.
    const b = sr.before;
    sr.run = {
      ...sr.run,
      usage: {
        input_tokens: b.input_tokens + u.input_tokens,
        output_tokens: b.output_tokens + u.output_tokens,
        cache_read_tokens: b.cache_read_tokens + u.cache_read_tokens,
        cache_creation_tokens: 0,
        cost_usd_estimate: Math.round((b.cost_usd_estimate + u.cost_usd_estimate) * 100) / 100,
      },
    };
    emit(sr, "runner", { type: "usage.updated", usage: { ...u } }, at);
  };

  // A session at work: tool calls at the tool rate, now and then a subagent that works for a while.
  const work = (sr: SimRun, from: number, ms: number) => {
    const steps: { at: number; act: () => void }[] = [];
    let t = from;
    let n = 0;
    while (t < from + ms) {
      const at = t;
      const i = n++;
      const id = `tu-${sr.run.id}-${i}`;
      steps.push({
        at,
        act: () => {
          if (sr.agents.length < 4 && rand() < 0.08) {
            const agent = `ag-${sr.run.id}-${i}`;
            sr.agents.push(agent);
            emit(sr, "runner", { type: "agent.started", agent_type: pick(["Explore", "repo-scout", "general-purpose"]), parent_agent_id: null, description: "Look for the callers" }, at, agent);
          } else if (sr.agents.length > 0 && rand() < 0.12) {
            const agent = sr.agents.shift() ?? null;
            emit(sr, "runner", { type: "agent.ended", outcome: "completed" }, at, agent);
          }
          const agent = sr.agents.length > 0 && rand() < 0.5 ? (sr.agents[0] ?? null) : null;
          const tool = pick(TOOLS);
          emit(sr, "runner", { type: "tool.started", tool_use_id: id, name: tool.name, input: tool.input }, at, agent);
          emit(sr, "runner", { type: "tool.finished", tool_use_id: id, is_error: rand() < 0.04, output: "ok", truncated: false }, at + 400, agent);
          if (i % 4 === 0) addUsage(sr, at + 500);
        },
      });
      t += toolGap * between(0.5, 1.5);
    }
    return { steps, end: from + ms };
  };

  const endAgents = (sr: SimRun, at: number) => {
    for (const agent of sr.agents) emit(sr, "runner", { type: "agent.ended", outcome: "completed" }, at, agent);
    sr.agents = [];
  };

  const startSession = (sr: SimRun, at: number, stage?: Stage) => {
    sr.sessions += 1;
    sr.session = `s-${sr.run.id}-${sr.sessions}`;
    const u = sr.usage;
    const b = sr.before;
    sr.before = {
      input_tokens: b.input_tokens + u.input_tokens,
      output_tokens: b.output_tokens + u.output_tokens,
      cache_read_tokens: b.cache_read_tokens + u.cache_read_tokens,
      cache_creation_tokens: 0,
      cost_usd_estimate: b.cost_usd_estimate + u.cost_usd_estimate,
    };
    sr.usage = zero();
    sr.run = { ...sr.run, session_id: sr.session };
    emit(sr, "runner", { type: "session.started", model: "sonnet", cwd: `/runs/${sr.run.id}`, permission_mode: "default", ...(stage ? { stage, read_only: stage === "review" } : {}) }, at);
  };

  const gateRound = (sr: SimRun, round: number, at: number, pass: boolean) => {
    const steps: { at: number; act: () => void }[] = [];
    let t = at;
    if (round > 0) {
      steps.push({ at: t, act: () => emit(sr, "runner", { type: "diff.captured", round, base_sha: "a1b2c3d", files: [{ path: "src/queue.ts", status: "modified", added: 12, removed: 3, binary: false }], patch: "", truncated: false, tree: `tree-${round}` }, t) });
    }
    for (const gate of GATES) {
      const s = t + 500;
      const f = s + between(8_000, 30_000);
      const ok = pass || gate !== "unit";
      steps.push({ at: s, act: () => emit(sr, "runner", { type: "gate.started", gate_id: gate, round }, s) });
      steps.push({
        at: f,
        act: () =>
          emit(sr, "runner", { type: "gate.finished", gate_id: gate, round, required: true, status: ok ? "passed" : "failed", exit_code: ok ? 0 : 1, duration_ms: Math.round(f - s), output_tail: ok ? "ok" : "1 failing" }, f),
      });
      t = f;
    }
    const done = t + 200;
    steps.push({ at: done, act: () => emit(sr, "runner", { type: "gates.finished", round, configured: true }, done) });
    if (round > 0) {
      steps.push({
        at: done + 100,
        act: () => {
          emit(sr, "orchestrator", { type: "gates.verdict", round, passed: pass, verdicts: GATES.map((g) => ({ gate_id: g, required: true, verdict: pass || g !== "unit" ? "passed" : "failed", new_failures: [], fixed: [] })), tree: `tree-${round}` }, done + 100);
          sr.run = { ...sr.run, gates_passed: pass };
        },
      });
    }
    return { steps, end: done + 200 };
  };

  // Every step of a ticket run from its placement on a machine to its end, or to the point where it
  // waits for the human for good.
  const ticketScript = (sr: SimRun, t0: number) => {
    const steps: { at: number; act: () => void }[] = [];
    const add = (at: number, act: () => void) => steps.push({ at, act });
    let t = t0;
    add(t, () => {
      setState(sr, "preparing", t0);
      stageStart(sr, "prepare", t0);
    });
    t += 2_000;
    const fetched = t;
    add(fetched, () =>
      emit(sr, "runner", { type: "ticket.fetched", repo: `acmeco/${sr.run.repo}`, number: sr.run.ticket?.number ?? 1, title: sr.run.ticket_title ?? "", body: "", labels: [], ticket_key: "GH" }, fetched),
    );
    t += between(10_000, 40_000);
    const prepared = t;
    add(prepared, () => {
      emit(sr, "runner", { type: "workspace.prepared", path: `/runs/${sr.run.id}`, repo: sr.run.repo, base_ref: "main", base_sha: "a1b2c3d", fetched: true, branch: `feature/GH-${sr.run.ticket?.number ?? 1}` }, prepared);
      stageEnd(sr, "prepare", "passed", prepared);
      stageStart(sr, "baseline", prepared, 0);
    });
    const base = gateRound(sr, 0, t + 300, true);
    steps.push(...base.steps);
    t = base.end;
    const implStart = t;
    add(implStart, () => {
      stageEnd(sr, "baseline", "passed", implStart, 0);
      stageStart(sr, "implement", implStart);
      startSession(sr, implStart, "implement");
      setState(sr, "running", implStart);
    });
    const failEarly = sr.park === "attention" && rand() < 0.4;
    const impl = work(sr, t + 1_000, between(4, 9) * 60_000 * (failEarly ? 0.5 : 1));
    steps.push(...impl.steps);
    t = impl.end;
    if (failEarly) {
      const at = t;
      add(at, () => {
        endAgents(sr, at);
        emit(sr, "runner", { type: "turn.ended", outcome: "max_turns" }, at);
        stageEnd(sr, "implement", "failed", at, undefined, "turn ended with outcome max_turns");
        setState(sr, "needs_attention", at, "turn ended with outcome max_turns");
      });
      return steps;
    }
    if (sr.outcome === "failed" && sr.park === null) {
      const at = t;
      add(at, () => {
        endAgents(sr, at);
        emit(sr, "runner", { type: "session.ended", outcome: "error", reason: "the session ended with an error" }, at);
        stageEnd(sr, "implement", "failed", at, undefined, "the session ended with an error");
        setState(sr, "failed", at, "the session ended with an error");
      });
      return steps;
    }
    const implEnd = t;
    add(implEnd, () => {
      endAgents(sr, implEnd);
      emit(sr, "runner", { type: "turn.ended", outcome: "success" }, implEnd);
      emit(sr, "orchestrator", { type: "report.parsed", report: { summary: "Done.", open_decisions: [] } }, implEnd);
      stageEnd(sr, "implement", "passed", implEnd);
    });
    const exhaust = sr.park === "attention";
    for (let round = 1; ; round++) {
      const pass = !exhaust && round >= sr.passRound;
      const gs = t + 500;
      add(gs, () => stageStart(sr, "gates", gs, round));
      const g = gateRound(sr, round, gs + 200, pass);
      steps.push(...g.steps);
      t = g.end;
      const ge = t;
      if (pass) {
        add(ge, () => stageEnd(sr, "gates", "passed", ge, round));
        break;
      }
      if (round > 3) {
        add(ge, () => {
          stageEnd(sr, "gates", "failed", ge, round, "the gates failed after 3 fix rounds");
          setState(sr, "needs_attention", ge, "the gates failed after 3 fix rounds");
        });
        return steps;
      }
      add(ge, () => {
        stageEnd(sr, "gates", "failed", ge, round, "failed: unit");
        stageStart(sr, "fix", ge + 100, round);
        sr.run = { ...sr.run, fix_rounds: round };
      });
      const fx = work(sr, ge + 1_000, between(1, 3) * 60_000);
      steps.push(...fx.steps);
      t = fx.end;
      const fe = t;
      add(fe, () => {
        emit(sr, "runner", { type: "turn.ended", outcome: "success" }, fe);
        stageEnd(sr, "fix", "passed", fe, round);
      });
    }
    const rv = t + 500;
    add(rv, () => {
      if ((sr.run.fix_rounds ?? 0) === 0) {
        stageStart(sr, "fix", rv);
        stageEnd(sr, "fix", "skipped", rv);
      }
      stageStart(sr, "review", rv);
      startSession(sr, rv, "review");
    });
    const review = work(sr, rv + 1_000, between(1, 3) * 60_000);
    steps.push(...review.steps);
    t = review.end;
    const evalAt = t;
    add(evalAt, () => {
      endAgents(sr, evalAt);
      emit(sr, "runner", { type: "turn.ended", outcome: "success" }, evalAt);
      emit(sr, "orchestrator", { type: "review.parsed", review: { summary: "Looks fine.", findings: [] }, blockers: [] }, evalAt);
      stageEnd(sr, "review", "passed", evalAt);
      emit(sr, "runner", { type: "session.ended", outcome: "closed" }, evalAt);
      stageStart(sr, "evaluate", evalAt);
      setState(sr, "to_evaluate", evalAt);
    });
    if (sr.park !== null) return steps;
    t += between(30_000, 6 * 60_000);
    const decide = t;
    if (sr.outcome === "discarded") {
      add(decide, () => {
        emit(sr, "orchestrator", { type: "evaluation.recorded", decision: "discard", override: false }, decide);
        stageEnd(sr, "evaluate", "failed", decide, undefined, "discarded by the user");
        setState(sr, "discarded", decide, "discarded by the user");
      });
      return steps;
    }
    add(decide, () => {
      emit(sr, "orchestrator", { type: "evaluation.recorded", decision: "approve", override: false, tree: "tree-1" }, decide);
      stageEnd(sr, "evaluate", "passed", decide);
      stageStart(sr, "deliver", decide);
      setState(sr, "delivering", decide);
    });
    t += between(15_000, 50_000);
    const delivered = t;
    add(delivered, () => {
      const n = sr.run.ticket?.number ?? 1;
      emit(sr, "runner", { type: "delivery.finished", ok: true, branch: `feature/GH-${n}`, commit_sha: "f00ba47", pr_url: `https://github.com/acmeco/${sr.run.repo}/pull/${n + 1}` }, delivered);
      stageEnd(sr, "deliver", "passed", delivered);
      setState(sr, "delivered", delivered);
      sr.run = { ...sr.run, pr_url: `https://github.com/acmeco/${sr.run.repo}/pull/${n + 1}`, pr_state: "open" };
    });
    return steps;
  };

  const promptScript = (sr: SimRun, t0: number) => {
    const steps: { at: number; act: () => void }[] = [];
    steps.push({ at: t0, act: () => setState(sr, "preparing", t0) });
    const s = t0 + between(3_000, 15_000);
    steps.push({
      at: s,
      act: () => {
        startSession(sr, s);
        emit(sr, "orchestrator", { type: "message.user", text: sr.run.prompt ?? "", source: "human" }, s);
        setState(sr, "running", s);
      },
    });
    const w = work(sr, s + 1_000, between(3, 10) * 60_000);
    steps.push(...w.steps);
    const e = w.end;
    if (sr.outcome === "failed" && sr.park === null) {
      steps.push({
        at: e,
        act: () => {
          endAgents(sr, e);
          emit(sr, "runner", { type: "session.ended", outcome: "error", reason: "the API answered 529" }, e);
          setState(sr, "failed", e, "the API answered 529");
        },
      });
      return steps;
    }
    steps.push({
      at: e,
      act: () => {
        endAgents(sr, e);
        emit(sr, "runner", { type: "turn.ended", outcome: sr.park === "attention" ? "error" : "success" }, e);
        if (sr.park === "attention") setState(sr, "needs_attention", e, "turn ended with outcome error");
        else setState(sr, "to_evaluate", e);
      },
    });
    if (sr.park !== null) return steps;
    const stop = e + between(60_000, 5 * 60_000);
    steps.push({
      at: stop,
      act: () => {
        emit(sr, "runner", { type: "session.ended", outcome: "stopped", reason: "stopped by the user" }, stop);
        setState(sr, "discarded", stop, "stopped by the user");
      },
    });
    return steps;
  };

  // Pending steps of all runs, sorted by time, and runs not yet created.
  let queue: { at: number; sr: SimRun; act: () => void }[] = [];
  const push = (sr: SimRun, steps: { at: number; act: () => void }[]) => {
    for (const s of steps) queue.push({ at: s.at, sr, act: s.act });
    queue.sort((a, b) => a.at - b.at);
  };

  const holding = (state: RunState) => state === "preparing" || state === "running" || state === "delivering" || state === "needs_input";
  const limitOf = (m: Machine) => Math.min(m.capacity, m.slot_limit ?? Number.POSITIVE_INFINITY);
  const usedOn = (id: string) => runs.filter((r) => r.run.machine_id === id && holding(r.run.state)).length;

  const machineAt = (sm: SimMachine, t: number) => {
    const online = !sm.disabled && t < sm.offlineFrom;
    sm.machine = { ...sm.machine, online, enabled: !sm.disabled, draining: t >= sm.drainFrom, last_seen: online ? iso(t) : sm.machine.last_seen };
  };

  const place = (t: number) => {
    for (const sm of sims) machineAt(sm, t);
    const waiting = runs.filter((r) => r.run.state === "queued").sort((a, b) => b.run.priority - a.run.priority || a.run.created_at.localeCompare(b.run.created_at));
    for (const sr of waiting) {
      if (sr.run.labels.length > 0) {
        sr.run = { ...sr.run, queued_reason: `no machine with the repo has the labels ${sr.run.labels.join(", ")}` };
        continue;
      }
      const free = sims
        .filter((sm) => sm.machine.online && sm.machine.enabled && !sm.machine.draining && usedOn(sm.machine.id) < limitOf(sm.machine))
        .sort((a, b) => limitOf(b.machine) - usedOn(b.machine.id) - (limitOf(a.machine) - usedOn(a.machine.id)) || a.machine.id.localeCompare(b.machine.id))[0];
      if (!free) {
        sr.run = { ...sr.run, queued_reason: "all machines with the repo are busy" };
        continue;
      }
      sr.run = { ...sr.run, machine_id: free.machine.id };
      push(sr, sr.run.kind === "ticket" ? ticketScript(sr, t) : promptScript(sr, t));
      // The first step marks the run as preparing, so it holds its slot from now on.
      sr.run = { ...sr.run, state: "preparing" };
    }
  };

  let created = 0;
  const createDue = (t: number) => {
    while (created < nRuns && (createTimes[created] ?? Infinity) <= t) {
      const i = created++;
      const at = createTimes[i] ?? t;
      const ticket = rand() < 0.7;
      const number = 10 + i;
      const r: Run = {
        id: `r${String(i + 1).padStart(3, "0")}`,
        kind: ticket ? "ticket" : "prompt",
        repo: pick(REPOS),
        machine_id: null,
        session_id: null,
        state: "queued",
        labels: blocked.has(i) ? ["gpu"] : [],
        priority: rand() < 0.15 ? 5 : 0,
        created_at: iso(at),
        updated_at: iso(at),
        ...(ticket ? { ticket: { number }, ticket_title: pick(TITLES), change_type: "feat" as const } : { prompt: pick(PROMPTS) }),
      };
      const park = parkAt.has(i) ? (rand() < 0.55 ? "evaluate" : "attention") : null;
      const roll = rand();
      const sr: SimRun = {
        run: r,
        park,
        outcome: roll < 0.84 ? "delivered" : roll < 0.93 ? "discarded" : "failed",
        passRound: rand() < 0.6 ? 1 : rand() < 0.7 ? 2 : 3,
        steps: [],
        session: null,
        sessions: 0,
        agents: [],
        usage: zero(),
        before: zero(),
      };
      runs.push(sr);
      emit(sr, "orchestrator", { type: "run.state_changed", state: "queued" }, at);
    }
  };

  const advanceTo = (target: number) => {
    for (;;) {
      const nextCreate = created < nRuns ? (createTimes[created] ?? Infinity) : Infinity;
      const nextStep = queue[0]?.at ?? Infinity;
      const t = Math.min(nextCreate, nextStep);
      if (t > target) break;
      clock = t;
      if (nextCreate <= nextStep) {
        createDue(t);
        place(t);
        continue;
      }
      const item = queue.shift();
      if (!item) break;
      const before = item.sr.run.state;
      item.act();
      if (holding(before) && !holding(item.sr.run.state)) place(t);
    }
    clock = target;
    for (const sm of sims) machineAt(sm, target);
    place(target);
  };

  advanceTo(end);

  // Hit the asked number of runs that wait for the human: approve the extra ones now, or send runs that
  // are at work to the human.
  const waitingNow = () => runs.filter((r) => r.run.state === "to_evaluate" || r.run.state === "needs_attention");
  const extra = waitingNow().filter((r) => r.park === null);
  let over = waitingNow().length - options.needs;
  for (const sr of extra) {
    if (over <= 0) break;
    const next = queue.filter((q) => q.sr === sr);
    queue = queue.filter((q) => q.sr !== sr);
    const shift = next[0] ? end - next[0].at : 0;
    for (const q of next) queue.push({ ...q, at: q.at + shift });
    queue.sort((a, b) => a.at - b.at);
    over--;
  }
  advanceTo(end);
  let short = options.needs - waitingNow().length;
  for (const sr of runs) {
    if (short <= 0) break;
    if (sr.run.state !== "running") continue;
    queue = queue.filter((q) => q.sr !== sr);
    endAgents(sr, end);
    emit(sr, "runner", { type: "turn.ended", outcome: "error" }, end);
    if (sr.run.stage) stageEnd(sr, sr.run.stage, "failed", end, undefined, "turn ended with outcome error");
    setState(sr, "needs_attention", end, "turn ended with outcome error");
    sr.park = "attention";
    short--;
  }
  place(end);

  return {
    machines: () =>
      sims.map((sm) => ({
        ...sm.machine,
        active_runs: runs.filter((r) => r.run.machine_id === sm.machine.id && holding(r.run.state)).map((r) => r.run.id),
      })),
    runs: () => runs.map((r) => r.run),
    events: () => all,
    eventsOf: (id) => byRun.get(id) ?? [],
    eventsByRun: () => Object.fromEntries(byRun),
    now: () => clock,
    step: (ms) => advanceTo(clock + ms),
  };
}
