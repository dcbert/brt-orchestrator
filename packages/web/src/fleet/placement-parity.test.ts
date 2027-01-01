import { holdsSlot, LIMIT_WAIT_THEN, limitedRepos, projectIdOf, projectLoads, projectSlotLimits, type Machine, type Project, type Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { planRuns, type QueuedRun } from "../../../server/src/orchestrator/scheduler.ts";
import { machine, run } from "../testing/fixtures.ts";
import { predictPlacement, type PlacementRequest } from "./queue.ts";

type Scenario = {
  machines: Machine[];
  runs?: Run[];
  request: PlacementRequest;
  limits?: Record<string, number>;
  projects?: Project[];
  // The machine both sides must choose, or null when the run waits.
  expected: string | null;
};

const working = (id: string, machineId: string, over: Partial<Run> = {}) => run({ id, machine_id: machineId, state: "running", ...over });
const queuedRun = (id: string, over: Partial<Run> = {}) => run({ id, machine_id: null, session_id: null, state: "queued", ...over });
const ws = { capabilities: ["ticket", "workspace"], workspace: "acme" };

const scenarios: Record<string, Scenario> = {
  "one free machine": { machines: [machine({ id: "a" })], request: { repo: "solar", labels: [] }, expected: "a" },
  "the machine with the lower share of slots used": {
    machines: [machine({ id: "a", capacity: 2 }), machine({ id: "b", capacity: 4 })],
    runs: [working("r1", "a"), working("r2", "b"), working("r3", "b")],
    request: { repo: "solar", labels: [] },
    expected: "a",
  },
  "the smaller id on a tie": { machines: [machine({ id: "b" }), machine({ id: "a" })], request: { repo: "solar", labels: [] }, expected: "a" },
  "every slot used": { machines: [machine({ id: "a", capacity: 1 })], runs: [working("r1", "a")], request: { repo: "solar", labels: [] }, expected: null },
  "a run in needs_input holds no slot": {
    machines: [machine({ id: "a", capacity: 1 })],
    runs: [working("r1", "a", { state: "needs_input" })],
    request: { repo: "solar", labels: [] },
    expected: "a",
  },
  "a run that waits for evaluation holds no slot": {
    machines: [machine({ id: "a", capacity: 1 })],
    runs: [working("r1", "a", { state: "to_evaluate" })],
    request: { repo: "solar", labels: [] },
    expected: "a",
  },
  "the slot limit of the user": { machines: [machine({ id: "a", capacity: 4, slot_limit: 1 })], runs: [working("r1", "a")], request: { repo: "solar", labels: [] }, expected: null },
  "a draining machine": { machines: [machine({ id: "a", draining: true }), machine({ id: "b" })], request: { repo: "solar", labels: [] }, expected: "b" },
  "an offline machine": { machines: [machine({ id: "a", online: false })], request: { repo: "solar", labels: [] }, expected: null },
  "a disabled machine": { machines: [machine({ id: "a", enabled: false })], request: { repo: "solar", labels: [] }, expected: null },
  "a missing label": { machines: [machine({ id: "a" })], request: { repo: "solar", labels: ["gpu"] }, expected: null },
  "a label": { machines: [machine({ id: "a" }), machine({ id: "b", labels: ["gpu"] })], request: { repo: "solar", labels: ["gpu"] }, expected: "b" },
  "a missing repo": { machines: [machine({ id: "a", repos: ["other"] })], request: { repo: "solar", labels: [] }, expected: null },
  "a ticket run needs the ticket capability": { machines: [machine({ id: "a", capabilities: [] })], request: { repo: "solar", labels: [], kind: "ticket" }, expected: null },
  "a ticket key needs the ticket_key capability": {
    machines: [machine({ id: "a" }), machine({ id: "b", capabilities: ["ticket", "ticket_key"] })],
    request: { repo: "solar", labels: [], kind: "ticket", ticketKey: true },
    expected: "b",
  },
  "an issue number needs a machine without the ticket_key capability": {
    machines: [machine({ id: "a", capabilities: ["ticket", "ticket_key"] }), machine({ id: "b" })],
    request: { repo: "solar", labels: [], kind: "ticket" },
    expected: "b",
  },
  "an issue number waits when only a Jira worker is there": { machines: [machine({ id: "a", capabilities: ["ticket", "ticket_key"] })], request: { repo: "solar", labels: [], kind: "ticket" }, expected: null },
  "a typed task goes to a Jira worker": { machines: [machine({ id: "a", capabilities: ["ticket", "ticket_key", "typed_task"] })], request: { repo: "solar", labels: [], kind: "ticket", typed: true }, expected: "a" },
  "a typed task for Grok goes to the machine that has it ready": {
    machines: [
      machine({ id: "a", capabilities: ["ticket", "typed_task"] }),
      machine({ id: "b", capabilities: ["ticket", "typed_task"], agents: [{ name: "grok", ready: false }] }),
      machine({ id: "c", capabilities: ["ticket", "typed_task"], agents: [{ name: "grok", ready: true }] }),
    ],
    request: { repo: "solar", labels: [], kind: "ticket", typed: true, agent: "grok" },
    expected: "c",
  },
  "a prompt run needs no capability": { machines: [machine({ id: "a", capabilities: [] })], request: { repo: "solar", labels: [], kind: "prompt" }, expected: "a" },
  "a pinned machine that is free": { machines: [machine({ id: "a" }), machine({ id: "b" })], request: { repo: "solar", labels: [], machineId: "b" }, expected: "b" },
  "a pinned machine that is full": {
    machines: [machine({ id: "a" }), machine({ id: "b", capacity: 1 })],
    runs: [working("r1", "b")],
    request: { repo: "solar", labels: [], machineId: "b" },
    expected: null,
  },
  "a pinned machine that is draining": { machines: [machine({ id: "a" }), machine({ id: "b", draining: true })], request: { repo: "solar", labels: [], machineId: "b" }, expected: null },
  "the repo limit is reached": { machines: [machine({ id: "a", capacity: 4 })], runs: [working("r1", "a")], limits: { solar: 1 }, request: { repo: "solar", labels: [] }, expected: null },
  "the repo limit is not reached": { machines: [machine({ id: "a", capacity: 4 })], runs: [working("r1", "a")], limits: { solar: 2 }, request: { repo: "solar", labels: [] }, expected: "a" },
  "the repo limit counts runs in needs_input as free": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [working("r1", "a", { state: "needs_input" })],
    limits: { solar: 1 },
    request: { repo: "solar", labels: [] },
    expected: "a",
  },
  "the repo limit goes before the label": { machines: [machine({ id: "a", capacity: 4 })], runs: [working("r1", "a")], limits: { solar: 1 }, request: { repo: "solar", labels: ["gpu"] }, expected: null },
  "a queued run of higher priority takes the last slot": {
    machines: [machine({ id: "a", capacity: 1 })],
    runs: [queuedRun("q1", { priority: 5 })],
    request: { repo: "solar", labels: [] },
    expected: null,
  },
  "a queued run of lower priority waits behind the new run": {
    machines: [machine({ id: "a", capacity: 1 })],
    runs: [queuedRun("q1", { priority: -5 })],
    request: { repo: "solar", labels: [] },
    expected: "a",
  },
  "a queued run of the same priority goes first": {
    machines: [machine({ id: "a", capacity: 1 })],
    runs: [queuedRun("q1")],
    request: { repo: "solar", labels: [] },
    expected: null,
  },
  "a new run of higher priority goes first": {
    machines: [machine({ id: "a", capacity: 1 })],
    runs: [queuedRun("q1")],
    request: { repo: "solar", labels: [], priority: 10 },
    expected: "a",
  },
  "a queued run that fits nowhere else does not hold the slot": {
    machines: [machine({ id: "a", capacity: 1 })],
    runs: [queuedRun("q1", { labels: ["gpu"], priority: 5 })],
    request: { repo: "solar", labels: [] },
    expected: "a",
  },
  "a queued run pinned to the machine takes its slot": {
    machines: [machine({ id: "a", capacity: 1 }), machine({ id: "b", capacity: 1 })],
    runs: [queuedRun("q1", { priority: 5, pinned_machine_id: "a" })],
    request: { repo: "solar", labels: [], machineId: "a" },
    expected: null,
  },
  "a queued run counts for the repo limit of the next one": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [queuedRun("q1", { priority: 5 })],
    limits: { solar: 1 },
    request: { repo: "solar", labels: [] },
    expected: null,
  },
  "a workspace run on a machine of the workspace": {
    machines: [machine({ id: "a" }), machine({ id: "b", ...ws })],
    request: { repo: "solar", labels: [], kind: "ticket", workspace: "acme" },
    expected: "b",
  },
  "a workspace run on a machine of another workspace": {
    machines: [machine({ id: "a", ...ws, workspace: "other" })],
    request: { repo: "solar", labels: [], kind: "ticket", workspace: "acme" },
    expected: null,
  },
  "a workspace run waits while a repo of its workspace is at its limit": {
    machines: [machine({ id: "a", ...ws, repos: ["solar", "web"], capacity: 4 })],
    runs: [working("r1", "a", { repo: "web" })],
    limits: { web: 1 },
    request: { repo: "solar", labels: [], kind: "ticket", workspace: "acme" },
    expected: null,
  },
  "a workspace run goes to the machine whose repos are under their limits": {
    machines: [machine({ id: "a", ...ws, repos: ["solar", "web"], capacity: 4 }), machine({ id: "b", ...ws, repos: ["solar"], capacity: 4 })],
    runs: [working("r1", "a", { repo: "web" })],
    limits: { web: 1 },
    request: { repo: "solar", labels: [], kind: "ticket", workspace: "acme" },
    expected: "b",
  },
  "a prepared workspace run counts for its clones, not for the other repos of its machine": {
    machines: [machine({ id: "a", ...ws, repos: ["solar", "web"], capacity: 4 }), machine({ id: "b", repos: ["web"] })],
    runs: [working("r1", "a", { kind: "ticket", repo: "solar", workspace: "acme", workspace_repos: ["solar"] })],
    limits: { web: 1 },
    request: { repo: "web", labels: [] },
    expected: "b",
  },
  "a workspace run whose repos are not known counts for every repo with a limit": {
    machines: [machine({ id: "a", ...ws, repos: [], online: false, capacity: 4 }), machine({ id: "b", repos: ["web"] })],
    runs: [working("r1", "a", { kind: "ticket", repo: "solar", workspace: "acme" })],
    limits: { web: 1 },
    request: { repo: "web", labels: [] },
    expected: null,
  },
  "a working workspace run counts for every repo of its machine": {
    machines: [machine({ id: "a", ...ws, repos: ["solar", "web"], capacity: 4 })],
    runs: [working("r1", "a", { kind: "ticket", repo: "solar", workspace: "acme" })],
    limits: { web: 1 },
    request: { repo: "web", labels: [] },
    expected: null,
  },
};

const NEW = "new-run";

const serverPlan = (s: Scenario) => {
  const load = new Map<string, number>();
  const repoLoad = new Map<string, number>();
  for (const r of s.runs ?? []) {
    if (r.machine_id === null || !holdsSlot(r.state)) continue;
    load.set(r.machine_id, (load.get(r.machine_id) ?? 0) + 1);
    const m = s.machines.find((x) => x.id === r.machine_id);
    for (const repo of limitedRepos(r, m, s.limits ?? {})) repoLoad.set(repo, (repoLoad.get(repo) ?? 0) + 1);
  }
  const queued: QueuedRun[] = (s.runs ?? [])
    .filter((r) => r.machine_id === null && r.state === "queued")
    .map((r) => ({ id: r.id, kind: r.kind, repo: r.repo, labels: r.labels, pinned: r.pinned_machine_id ?? null, priority: r.priority, created_at: r.created_at, project: projectIdOf(r, s.projects) }));
  const q = s.request;
  queued.push({
    id: NEW,
    ...(q.kind !== undefined ? { kind: q.kind } : {}),
    ...(q.ticketKey === true ? { ticket_key: true } : {}),
    ...(q.typed === true ? { typed: true } : {}),
    ...(q.agent !== undefined ? { agent: q.agent } : {}),
    ...(q.workspace !== undefined ? { workspace: q.workspace } : {}),
    repo: q.repo,
    labels: q.labels,
    pinned: q.machineId ?? null,
    ...(q.priority !== undefined ? { priority: q.priority } : {}),
    created_at: "2999-01-01T00:00:00.000Z",
    ...(q.project !== undefined ? { project: q.project } : {}),
  });
  const machines = s.machines.map((m) => ({ ...m, repos: m.online ? m.repos : null }));
  const projects = { limits: projectSlotLimits(s.projects), load: projectLoads(s.runs ?? [], s.projects), names: new Map((s.projects ?? []).map((p) => [p.id, p.name])) };
  return planRuns(queued, machines, load, { limits: s.limits ?? {}, load: repoLoad }, [], projects);
};

const serverChoice = (s: Scenario): string | null => serverPlan(s).assignments.find((a) => a.runId === NEW)?.machineId ?? null;

const webPlacement = (s: Scenario) => predictPlacement(s.request, s.machines, { runs: s.runs ?? [], repoLimits: s.limits ?? {}, projects: s.projects });

const webGuess = (s: Scenario): string | null => {
  const guess = webPlacement(s);
  return guess.kind === "start" ? guess.machine.id : null;
};

describe("placement: the server and the browser guess", () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, () => {
      const server = serverChoice(scenario);
      expect(webGuess(scenario)).toBe(server);
      expect(server).toBe(scenario.expected);
    });
  }
});

const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: ["acme"], slot_limit: 1 };
const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "teal", repos: ["solar", "web"], workspaces: [], slot_limit: 2 };

const projectScenarios: Record<string, Scenario & { reason?: string }> = {
  "a project at its limit": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [working("r1", "a")],
    projects: [alpha],
    request: { repo: "solar", labels: [], project: "alpha-k3f9" },
    expected: null,
    reason: "the project Alpha is at its limit of 1 run",
  },
  "a project under its limit": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [working("r1", "a")],
    projects: [{ ...alpha, slot_limit: 2 }],
    request: { repo: "solar", labels: [], project: "alpha-k3f9" },
    expected: "a",
  },
  "a run with a stored project counts for it, not for the first project of its repo": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [working("r1", "a", { project: "beta-x1y2" }), working("r2", "a")],
    projects: [alpha, beta],
    request: { repo: "solar", labels: [], project: "alpha-k3f9" },
    expected: null,
    reason: "the project Alpha is at its limit of 1 run",
  },
  "a run in Other has no limit": {
    machines: [machine({ id: "a", capacity: 4, repos: ["solar", "docs"] })],
    runs: [working("r1", "a"), working("r2", "a", { repo: "docs" })],
    projects: [alpha],
    request: { repo: "docs", labels: [], project: "other" },
    expected: "a",
  },
  "a queued run ahead of the same project takes its room": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [queuedRun("q1")],
    projects: [alpha],
    request: { repo: "solar", labels: [], project: "alpha-k3f9" },
    expected: null,
  },
  "a queued run ahead of a full project holds back nothing": {
    machines: [machine({ id: "a", capacity: 4, repos: ["solar", "web"] })],
    runs: [working("r1", "a"), queuedRun("q1", { priority: 9 })],
    projects: [alpha, { ...beta, repos: ["web"] }],
    request: { repo: "web", labels: [], project: "beta-x1y2" },
    expected: "a",
  },
  "the project limit before the repo limit": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [working("r1", "a")],
    projects: [alpha],
    limits: { solar: 1 },
    request: { repo: "solar", labels: [], project: "alpha-k3f9" },
    expected: null,
    reason: "the project Alpha is at its limit of 1 run",
  },
  "a terminal session counts for no project": {
    machines: [machine({ id: "a", capacity: 4 })],
    runs: [working("t1", "a", { kind: "terminal" })],
    projects: [alpha],
    request: { repo: "solar", labels: [], project: "alpha-k3f9" },
    expected: "a",
  },
};

describe("placement with project slot limits: the server and the browser guess", () => {
  for (const [name, scenario] of Object.entries(projectScenarios)) {
    it(name, () => {
      const server = serverChoice(scenario);
      expect(webGuess(scenario)).toBe(server);
      expect(server).toBe(scenario.expected);
      if (scenario.reason === undefined) return;
      expect(serverPlan(scenario).reasons.get(NEW)).toBe(scenario.reason);
      expect(webPlacement(scenario)).toEqual({ kind: "wait", fits: true, reason: scenario.reason, then: LIMIT_WAIT_THEN.project });
    });
  }
});
