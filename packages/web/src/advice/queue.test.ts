import { adviceFor, BOARD_ADVICE, FLEET_ADVICE, type Machine, type Project, type Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { machine, run } from "../testing/fixtures.ts";
import { fleetFacts, type FleetState } from "./queue.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const sandbox = { gates: true, sessions: true, dedicated_user: true };
const m = (id: string, over: Partial<Machine> = {}) => machine({ id, hostname: id, sandbox, ...over });
const queued = (id: string, over: Partial<Run> = {}) => run({ id, state: "queued", machine_id: null, session_id: null, created_at: ago(10), updated_at: ago(10), ...over });
const working = (id: string, machine_id: string, over: Partial<Run> = {}) => run({ id, machine_id, created_at: ago(30), updated_at: ago(30), ...over });
const facts = (over: Partial<FleetState>) => fleetFacts({ machines: [], runs: [], repos: (x) => x.repos, repoLimits: {}, projects: undefined, ...over }, NOW);
const board = (over: Partial<FleetState>) => adviceFor(BOARD_ADVICE, facts(over), undefined).map((a) => `${a.rule}: ${a.subject}`);

const SLOT = ["queue.slot_limit: machine atlas"];
const REPO = ["queue.repo_limit: limit of repo solar"];

describe("a slot limit that holds the queue", () => {
  const limited = m("atlas", { capacity: 3, slot_limit: 1 });
  const runs = [working("w", "atlas"), queued("q")];

  it("is found when nothing else holds the run", () => {
    expect(board({ machines: [limited], runs })).toEqual(SLOT);
    expect(board({ machines: [limited], runs: [working("w", "atlas"), queued("q", { pinned_machine_id: "atlas" })] })).toEqual(SLOT);
  });

  it("is silent for a run that waits less than 5 minutes, or came back to the queue just now", () => {
    expect(board({ machines: [limited], runs: [working("w", "atlas"), queued("q", { created_at: ago(4), updated_at: ago(4) })] })).toEqual([]);
    expect(board({ machines: [limited], runs: [working("w", "atlas"), queued("q", { updated_at: ago(1) })] })).toEqual([]);
  });

  it("is silent for a machine that takes no work, is full also without its limit, or cannot take the run", () => {
    const others: Record<string, Partial<Machine>> = {
      offline: { online: false },
      draining: { draining: true },
      "switched off": { enabled: false },
      "no limit": { slot_limit: undefined, capacity: 1 },
      "a limit above the capacity": { slot_limit: 5, capacity: 1 },
      "another repo": { repos: ["web"] },
    };
    for (const [why, over] of Object.entries(others)) expect(board({ machines: [{ ...limited, ...over }], runs }), why).toEqual([]);
    expect(board({ machines: [limited], runs: [working("w", "atlas"), queued("q", { labels: ["gpu"] })] })).toEqual([]);
    expect(board({ machines: [limited, m("lynx")], runs: [working("w", "atlas"), queued("q", { pinned_machine_id: "lynx" })] })).toEqual([]);
  });

  it("is silent when another machine is free, or when a second limit holds the run too", () => {
    expect(board({ machines: [limited, m("lynx")], runs })).toEqual([]);
    expect(board({ machines: [limited], runs, repoLimits: { solar: 1 } })).toEqual([]);
    const projects: Project[] = [{ id: "alpha", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [], slot_limit: 1 }];
    expect(board({ machines: [limited], runs, projects })).toEqual([]);
  });

  it("names no machine that cannot take a follow-up run", () => {
    const followUp = [working("w", "atlas"), queued("q", { kind: "ticket", prompt: undefined, ticket: { number: 1 }, follow_up_of: "r0" })];
    expect(board({ machines: [{ ...limited, capabilities: ["ticket"] }], runs: followUp })).toEqual([]);
    expect(board({ machines: [{ ...limited, capabilities: ["ticket", "remote_branch_start"] }], runs: followUp })).toEqual(SLOT);
  });

  it("names every machine whose limit holds it", () => {
    const two = [limited, { ...limited, id: "birch", hostname: "birch" }];
    expect(board({ machines: two, runs: [...runs, working("v", "birch")] })).toEqual([...SLOT, "queue.slot_limit: machine birch"]);
  });

  it("is silent for a run that was on a machine before, because it may have to go back there", () => {
    expect(board({ machines: [limited], runs: [working("w", "atlas"), queued("q", { started_at: ago(30) })] })).toEqual([]);
  });

  it("counts gates and repo checks only for the repo of the run, and gates only for a run that uses them", () => {
    const check = (id: string, status: "failed" | "warn", repo: string) => ({ ...limited, repos: ["solar", "web"], preflight: { finished_at: ago(5), duration_ms: 5, checks: [{ id, status, message: "x", repo }] } });
    const ticket = (over: Partial<Run> = {}) => [working("w", "atlas"), queued("q", { kind: "ticket", prompt: undefined, ticket: { number: 1 }, ...over })];
    for (const [id, status] of [["gates", "warn"], ["gates", "failed"]] as const) {
      expect(board({ machines: [check(id, status, "web")], runs: ticket() })).toEqual(SLOT);
      expect(board({ machines: [check(id, status, "solar")], runs: ticket() })).toEqual([]);
      expect(board({ machines: [check(id, status, "solar")], runs })).toEqual(SLOT);
      expect(board({ machines: [check(id, status, "solar")], runs: ticket({ mode: "verify" }) })).toEqual(SLOT);
      expect(board({ machines: [check(id, status, "solar")], runs: ticket({ mode: "verify", verify_gates: true }) })).toEqual([]);
    }
    expect(board({ machines: [check("fetch", "failed", "web")], runs })).toEqual(SLOT);
    expect(board({ machines: [check("fetch", "failed", "solar")], runs })).toEqual([]);
  });

  it("is silent when raising it would send the run to a machine that is not safe for it", () => {
    const check = (id: string, status: "failed" | "warn", repo?: string) => ({ preflight: { finished_at: ago(5), duration_ms: 5, checks: [{ id, status, message: "x", ...(repo ? { repo } : {}) }] } });
    const unsafe: Partial<Machine>[] = [{ sandbox: undefined }, { sandbox: { ...sandbox, gates: false, sessions: false, dedicated_user: false } }, check("forge_login", "failed"), { traffic: { state: "slowed", since: ago(5), reason: "x" } }];
    for (const over of unsafe) {
      expect(board({ machines: [{ ...limited, ...over }], runs }), JSON.stringify(over)).toEqual([]);
      expect(board({ machines: [m("atlas", over)], runs, repoLimits: { solar: 1 } }), JSON.stringify(over)).toEqual([]);
    }
  });
});

describe("a repo limit that holds the queue", () => {
  const atlas = m("atlas", { capacity: 2 });
  const runs = [working("w", "atlas"), queued("q")];
  const repoLimits = { solar: 1 };

  it("is found when a machine with the repo has a free slot", () => {
    expect(board({ machines: [atlas], runs, repoLimits })).toEqual(REPO);
  });

  it("is silent without a free slot, on a machine that takes no work, and below 5 minutes", () => {
    expect(board({ machines: [{ ...atlas, capacity: 1 }], runs, repoLimits })).toEqual([]);
    for (const over of [{ online: false }, { draining: true }, { enabled: false }]) expect(board({ machines: [{ ...atlas, ...over }], runs, repoLimits }), JSON.stringify(over)).toEqual([]);
    expect(board({ machines: [atlas], runs: [working("w", "atlas"), queued("q", { updated_at: ago(4) })], repoLimits })).toEqual([]);
  });

  it("is silent when two repos of a workspace run are at their limit, and names the one that is", () => {
    const ws = m("atlas", { capacity: 4, repos: ["solar", "web"], workspace: "work", capabilities: ["ticket", "workspace"] });
    const waits = queued("q", { kind: "ticket", prompt: undefined, ticket: { number: 1 }, workspace: "work" });
    expect(board({ machines: [ws], runs: [working("w", "atlas"), waits], repoLimits: { solar: 1, web: 1 } })).toEqual(REPO);
    expect(board({ machines: [ws], runs: [working("w", "atlas"), working("v", "atlas", { repo: "web" }), waits], repoLimits: { solar: 1, web: 1 } })).toEqual([]);
  });
});

describe("a machine that cannot fetch", () => {
  const fetchFailures = [{ machine_id: "atlas", runs: 2, last_at: ago(20) }];
  const fleet = (over: Partial<Machine> = {}) => adviceFor(FLEET_ADVICE, facts({ machines: [m("atlas", { capabilities: ["preflight_run"], ...over })], fetchFailures }), undefined).map((a) => a.rule);
  const preflight = (minutes: number) => ({ finished_at: ago(minutes), duration_ms: 5, checks: [] });

  it("is found until a newer preflight ends, and only when one can start", () => {
    expect(fleet()).toEqual(["machine.fetch_fails"]);
    expect(fleet({ preflight: preflight(30) })).toEqual(["machine.fetch_fails"]);
    expect(fleet({ preflight: preflight(10) })).toEqual([]);
    for (const over of [{ online: false }, { draining: true }, { enabled: false }, { capabilities: [] }, { preflight_run: { started_at: ago(1) } }]) expect(fleet(over), JSON.stringify(over)).toEqual([]);
  });
});

describe("an older runner", () => {
  const all = { ticket: true, reads_keys: true, workspace: true, preflight: true };
  const none = { ticket: false, reads_keys: false, workspace: false, preflight: false };
  const CONFIGURED = ["ticket", "ticket_key", "workspace", "preflight_run"];
  const fleet = (a: string[], b: string[]) => adviceFor(FLEET_ADVICE, facts({ machines: [m("atlas", { capabilities: a }), m("lynx", { capabilities: b })] }), undefined).map((x) => x.subject);

  it("is not found between runners of one version, however they are configured", () => {
    for (const ticket of [true, false])
      for (const workspace of [true, false])
        for (const preflight of [true, false]) expect(fleet(runnerCapabilities(all), runnerCapabilities({ ...none, ticket, workspace, preflight }))).toEqual([]);
  });

  it("is found by each capability that a version brings", () => {
    const now = runnerCapabilities(all);
    for (const missing of now.filter((c) => !CONFIGURED.includes(c))) expect(fleet(now, now.filter((c) => c !== missing)), missing).toEqual(["runner of machine lynx"]);
  });
});
