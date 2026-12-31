import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sourceFile, sourceFiles } from "@brt/testkit/sources";
import * as advice from "./advice.ts";
import * as advisor from "./advisor.ts";
import { adviceFor, AdviceAction, ADVICE_RULES, BOARD_ADVICE, firstAdvice, FLEET_ADVICE, lastRuns, NEW_RUN_ADVICE, type AdviceRule, type FleetFacts, type NewRunFacts, type WaitingRun } from "./advisor.ts";
import { QUICK_PRESET } from "../projects/presets.ts";
import { applySettingsUpdate, Settings, settingsUpdateError, SettingsUpdate, type Run } from "../wire/api.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const run = (cost: number | undefined, over: Partial<Run> = {}): Run => ({
  id: "r",
  kind: "ticket",
  repo: "solar",
  machine_id: "m1",
  session_id: null,
  state: "delivered",
  labels: [],
  priority: 0,
  created_at: ago(1),
  updated_at: ago(1),
  usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, ...(cost === undefined ? {} : { cost_usd_estimate: cost }) },
  ...over,
});
const five = [0.8, 1.2, 4.1, 2, 3].map((c) => run(c));
const facts = (over: Partial<NewRunFacts> = {}): NewRunFacts => ({
  now: NOW,
  target: { kind: "ticket", repo: "solar" },
  verify: false,
  has_cost_limit: false,
  review: true,
  follow_up: false,
  cost_limit: null,
  uses_gates: true,
  ticket_without_instructions: null,
  digests: [],
  ticket_digests: [],
  cost_digests: [],
  runs: five,
  unconfined_guess: { id: "a", name: "atlas", sandbox_reported: true },
  confined_free: { id: "l", name: "lynx" },
  ...over,
});
const found = (over: Partial<NewRunFacts> = {}, settings?: advice.AdviceSettings) => adviceFor(NEW_RUN_ADVICE, facts(over), settings);
const ids = (over: Partial<NewRunFacts> = {}, settings?: advice.AdviceSettings) => found(over, settings).map((a) => a.rule);

describe("placement.confined_free", () => {
  const only = (over: Partial<NewRunFacts> = {}) => found({ runs: [], ...over });
  it("offers the free machine that confines", () => {
    expect(only()).toEqual([
      {
        rule: "placement.confined_free",
        subject: "repo solar",
        text: "This run would start on atlas, which does not confine the code the run executes. lynx confines it and can take the run now.",
        label: "Pin to lynx",
        action: { kind: "pin_machine", machine_id: "l" },
      },
    ]);
    expect(only({ unconfined_guess: { id: "a", name: "atlas", sandbox_reported: false } })[0]?.text).toContain("does not report a sandbox");
    expect(only({ target: { kind: "ticket", repo: "solar", workspace: "work" } })[0]?.subject).toBe("workspace work");
  });

  it("is silent when the guess confines or is not known, or no such machine is free", () => {
    expect(only({ unconfined_guess: null })).toEqual([]);
    expect(only({ confined_free: null })).toEqual([]);
  });
});

describe("cost.no_limit", () => {
  const only = (over: Partial<NewRunFacts> = {}) => found({ unconfined_guess: null, ...over });
  it("offers 2 times the highest cost, rounded up, and names the sample and its range as an estimate", () => {
    expect(only()).toEqual([
      {
        rule: "cost.no_limit",
        subject: "ticket runs of solar",
        text: "This run has no cost limit. 5 finished ticket runs of solar from the last 30 days cost ~$0.80 to ~$4.10 each (estimate).",
        label: "Set the limit to $9",
        action: { kind: "set_cost_limit", usd: 9 },
      },
    ]);
    expect(only({ runs: five.map(() => run(2.5)) })[0]).toMatchObject({ text: expect.stringContaining("cost ~$2.50 each"), action: { usd: 5 } });
    expect(only({ runs: five.map(() => run(9000)) })[0]?.action).toEqual({ kind: "set_cost_limit", usd: 10_000 });
  });

  it("is silent with a limit in the form, for a verify-only run, and when nothing cost anything", () => {
    expect(only({ has_cost_limit: true })).toEqual([]);
    expect(only({ verify: true })).toEqual([]);
    expect(only({ runs: five.map(() => run(0)) })).toEqual([]);
  });

  it("is silent with fewer than 5 runs that count", () => {
    const four = five.slice(1);
    const not: Record<string, Run> = {
      "no run": run(1, { state: "running" }),
      "another repo": run(1, { repo: "web" }),
      "another kind": run(1, { kind: "prompt" }),
      "a workspace run": run(1, { workspace: "work" }),
      "verify-only": run(1, { mode: "verify" }),
      "too old, though its change request was read today": run(1, { created_at: ago(31), updated_at: ago(0) }),
      "no cost": run(undefined),
      "an incomplete cost": run(1, { usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 1, incomplete: true } }),
    };
    for (const [why, extra] of Object.entries(not)) expect(only({ runs: [...four, extra] }), why).toEqual([]);
    expect(only({ runs: [...four, run(1, { state: "failed" })] })).toHaveLength(1);
  });

  it("takes the runs of the workspace for a workspace run, whatever repo they name, and never a terminal run", () => {
    const inWork = [run(1, { repo: "web", workspace: "work" }), run(1, { workspace: "work" }), run(1)];
    expect(lastRuns(inWork, { kind: "ticket", repo: "solar", workspace: "work" }, NOW)).toHaveLength(2);
    expect(lastRuns([run(1, { kind: "terminal", state: "ended" })], { kind: "terminal", repo: "solar" }, NOW)).toEqual([]);
  });
});

const waiting = (over: Partial<WaitingRun> = {}): WaitingRun => ({ target: { repo: "solar" }, since: NOW - 5 * 60_000, slot_limited: [], repo_limited: [], ...over });
const slotLimited = { id: "a", name: "atlas", slot_limit: 1, capacity: 4 };
const repoLimited = { repo: "solar", limit: 1, machine: { id: "l", name: "lynx" } };
type FactsMachine = FleetFacts["machines"][number];
const fleetMachine = (id: string, capabilities: string[], over: Partial<FactsMachine> = {}): FactsMachine => ({ id, name: `the ${id}`, online: true, enabled: true, draining: false, capabilities, can_preflight: true, preflight_at: null, fetch_failures: null, ...over });
const behind = [fleetMachine("a", ["ticket_comment"]), fleetMachine("l", [])];
const failing = { runs: 2, last_at: NOW - 60_000 };
const fleetFacts = (over: Partial<FleetFacts> = {}): FleetFacts => ({ now: NOW, waiting: [], machines: [], ...over });

describe("queue.slot_limit and queue.repo_limit", () => {
  const board = (list: WaitingRun[]) => adviceFor(BOARD_ADVICE, { now: NOW, waiting: list }, undefined);

  it("name the machine or the repo whose limit holds the run, and open its control", () => {
    expect(board([waiting({ slot_limited: [slotLimited] })])).toEqual([
      {
        rule: "queue.slot_limit",
        subject: "machine a",
        text: "A run of solar has waited for 5 minutes or more. atlas could take it, but its slot limit is 1 and its runner offers 4 slots.",
        label: "Open the slot limit of atlas",
        action: { kind: "open_slot_limit", machine_id: "a" },
      },
    ]);
    expect(board([waiting({ target: { repo: "web", workspace: "work" }, repo_limited: [repoLimited] })])).toEqual([
      {
        rule: "queue.repo_limit",
        subject: "limit of repo solar",
        text: "A run of workspace work has waited for 5 minutes or more. lynx has a free slot for it, but the repo solar is at its limit of 1 run.",
        label: "Open the repo limits",
        action: { kind: "open_repo_limits", repo: "solar" },
      },
    ]);
  });

  it("are silent for a run that waits less than 5 minutes or for another reason, and look at the runs behind it", () => {
    const short = waiting({ since: NOW - 5 * 60_000 + 1, slot_limited: [slotLimited], repo_limited: [repoLimited] });
    expect(board([short])).toEqual([]);
    expect(board([waiting()])).toEqual([]);
    expect(board([short, waiting(), waiting({ repo_limited: [repoLimited] })]).map((a) => a.rule)).toEqual(["queue.repo_limit"]);
  });

  it("give a subject the server accepts, whatever a runner calls its repo", () => {
    const odd = board([waiting({ repo_limited: [{ ...repoLimited, repo: `a\u202eb\n${"x".repeat(400)}` }] })])[0];
    expect(odd?.subject.startsWith("limit of repo abx")).toBe(true);
    expect(advice.AdviceSubject.safeParse(odd?.subject).success).toBe(true);
  });
});

describe("runner.behind", () => {
  const fleet = (machines: FactsMachine[]) => adviceFor(FLEET_ADVICE, fleetFacts({ machines }), undefined);

  it("names the machine that lacks a function, and opens the guide", () => {
    expect(fleet(behind)).toEqual([
      {
        rule: "runner.behind",
        subject: "runner of machine l",
        text: "The runner of the l lacks a function that the runner of the a has, so it is probably older. It ignores commands that it does not know.",
        label: "Open the upgrade guide",
        action: { kind: "open_upgrade_guide", machine_id: "l" },
      },
    ]);
  });

  it("is silent about a machine that is offline, draining or switched off, and does not compare with one that is offline", () => {
    for (const over of [{ online: false }, { draining: true }, { enabled: false }]) expect(fleet([fleetMachine("a", ["ticket_comment"]), fleetMachine("l", [], over)]), JSON.stringify(over)).toEqual([]);
    expect(fleet([fleetMachine("a", ["ticket_comment"], { online: false }), fleetMachine("l", [])])).toEqual([]);
  });

  it("compares what depends on the configuration only between machines that both have it", () => {
    expect(fleet([fleetMachine("a", ["ticket", "ticket_key", "merge", "workspace", "workspace_pick", "preflight_run"]), fleetMachine("l", [])])).toEqual([]);
    expect(fleet([fleetMachine("a", ["ticket", "merge", "workspace", "workspace_pick"]), fleetMachine("l", ["ticket", "merge"])])).toEqual([]);
    expect(fleet([fleetMachine("a", ["ticket", "merge"]), fleetMachine("l", ["ticket"])])).toHaveLength(1);
    expect(fleet([fleetMachine("a", ["a_later_capability"]), fleetMachine("l", [])])).toEqual([]);
  });
});

let runs = 0;
const digest = (over: Partial<advice.RunDigest> = {}): advice.RunDigest => ({ run_id: `d${++runs}`, state: "delivered", created_at: ago(1), started: true, review: true, follow_up: false, cost_complete: true, cost_limit: { stops: 0, not_raised: 0 }, gates: [], denials: [], ...over });
const raised = (first: number, last: number) => ({ cost_limit: { first, last, stops: 1, not_raised: 0 } });
const broken = (...gate_ids: string[]) => ({ gates: gate_ids.map((gate_id) => ({ gate_id, verdict: "baseline_broken" as const })) });
const passed = { gates: [{ gate_id: "test", verdict: "passed" as const }] };
const denied = (tool: string, count: number) => ({ denials: [{ tool, count }] });
const gone = { state: "discarded" as const, ended_by: "person" as const };
const rich = { ...raised(5, 12), ...broken("test"), ...denied("Bash", 4) };
const times = (n: number, over: Partial<advice.RunDigest> = {}) => Array.from({ length: n }, () => digest(over));

describe("cost.limit_often_reached", () => {
  const only = (digests: advice.RunDigest[], over: Partial<NewRunFacts> = {}) => found({ has_cost_limit: true, cost_limit: 5, unconfined_guess: null, runs: [], cost_digests: digests, ...over }).filter((a) => a.rule === "cost.limit_often_reached");

  it("offers the median of the raised limits, a whole dollar", () => {
    expect(only([digest(raised(5, 8)), digest(raised(4, 11.5)), digest(raised(6, 20)), digest()])).toEqual([
      {
        rule: "cost.limit_often_reached",
        subject: "ticket runs of solar",
        text: "The cost limit stopped 3 of the last 4 finished ticket runs of solar from the last 30 days, and it was raised each time. They started with a median limit of $5 and ended with $11.50.",
        label: "Set the limit to $12",
        action: { kind: "set_cost_limit", usd: 12 },
      },
    ]);
    expect(only([5, 6, 7, 8].map((n) => digest(raised(5, n * 2))))[0]?.action).toEqual({ kind: "set_cost_limit", usd: 13 });
  });

  it("says that the runs are a selection when the page knows runs of another sort", () => {
    const text = (runs: Run[]) => only(times(3, raised(5, 12)), { runs })[0]?.text;
    expect(text(five)).toContain("the last 3 finished ticket runs of solar from");
    expect(text([...five, run(1, { preset: QUICK_PRESET })])).toContain("the last 3 comparable finished ticket runs of solar from");
  });

  it("is silent with less than 3 such runs, one that was not raised, a higher limit in the form, or no limit", () => {
    const three = times(3, raised(5, 12));
    expect(only(three)).toHaveLength(1);
    expect(only(three.slice(1))).toEqual([]);
    expect(only([...three, digest({ cost_limit: { first: 5, last: 5, stops: 1, not_raised: 1 } })])).toEqual([]);
    expect(only([...three.slice(1), digest({ cost_limit: { last: 12, stops: 1, not_raised: 0 } })])).toEqual([]);
    expect(only(three, { cost_limit: 5.5 })).toEqual([]);
    expect(only(three, { cost_limit: null })).toEqual([]);
    expect(only(three, { verify: true })).toEqual([]);
    expect(only(times(3, raised(5, 5)))).toEqual([]);
  });
});

describe("gate.baseline_broken", () => {
  const only = (digests: advice.RunDigest[], over: Partial<NewRunFacts> = {}) => found({ has_cost_limit: true, unconfined_guess: null, digests, ...over });

  it("names every such gate, and opens the gates of the newest run", () => {
    const newest = digest(broken("lint", "test"));
    const list = only([newest, digest(), digest(broken("test", "lint")), digest(broken("test", "lint")), digest(broken("test"))]);
    expect(list.map((a) => a.subject)).toEqual(["gate test of solar", "gate lint of solar"]);
    expect(list[0]).toEqual({
      rule: "gate.baseline_broken",
      subject: "gate test of solar",
      text: "The gate test failed also on the base commit in 4 of the last 4 finished ticket runs of solar from the last 30 days that ran gates, the newest included. BRT could not tell there whether the run broke something new.",
      label: "Open the gates of the newest one",
      action: { kind: "open_run", run_id: newest.run_id, tab: "gates" },
    });
  });

  it("is silent below 3 of the last 5, when the newest is not broken, and for a run without gates", () => {
    expect(only([...times(2, broken("test")), ...times(3, passed), ...times(5, broken("test"))])).toEqual([]);
    expect(only([digest(passed), ...times(4, broken("test"))])).toEqual([]);
    expect(only(times(3, broken("test")), { uses_gates: false })).toEqual([]);
    const other = [{ repo: "web", gate_id: "test", verdict: "baseline_broken" as const }];
    expect(only([...times(2, broken("test")), digest({ gates: other })])).toEqual([]);
  });
});

describe("runs of another sort", () => {
  const quick = five.map((r) => ({ ...r, preset: QUICK_PRESET }));
  const followUps = five.map((r) => ({ ...r, follow_up_of: "r0" }));
  const only = (over: Partial<NewRunFacts>) => found({ unconfined_guess: null, ...over });

  it("do not count for the cost of this one, and each sort has a suggestion of its own", () => {
    expect(only({ runs: quick })).toEqual([]);
    expect(only({ runs: followUps })).toEqual([]);
    expect(only({ runs: [...quick, ...five.slice(1)] })).toEqual([]);
    expect(only({ runs: [...five, ...quick], review: false }).map((a) => [a.subject, a.text])).toEqual([
      ["ticket runs of solar without a review", "This run has no cost limit. 5 finished ticket runs of solar without a review from the last 30 days cost ~$0.80 to ~$4.10 each (estimate)."],
    ]);
    expect(only({ runs: [...five, ...followUps], follow_up: true })[0]?.subject).toBe("follow-up runs of solar");
    const limit = { has_cost_limit: true, cost_limit: 5 };
    for (const other of [{ review: false }, { follow_up: true }]) {
      const digests = times(3, { ...raised(5, 12), ...other });
      expect(only({ ...limit, cost_digests: digests })).toEqual([]);
      expect(only({ ...limit, cost_digests: [...digests, ...times(4)], ...other })[0]?.text).toContain("stopped 3 of the last 3 comparable finished");
    }
  });

  it("count for the gates without a review, but not as follow-up runs, which start from another branch", () => {
    const gates = (over: Partial<advice.RunDigest>, form: Partial<NewRunFacts> = {}) => only({ has_cost_limit: true, digests: times(3, { ...broken("test"), ...over }), ...form });
    expect(gates({ review: false })).toHaveLength(1);
    expect(gates({ follow_up: true })).toEqual([]);
    expect(only({ has_cost_limit: true, digests: [digest({ follow_up: true }), ...times(3, broken("test"))] })[0]?.text).toContain("that ran gates and are no follow-up runs, the newest included");
    expect(gates({}, { follow_up: true })).toEqual([]);
  });

  it("count for the discarded runs of a ticket and for the refused calls", () => {
    for (const other of [{ review: false }, { follow_up: true }]) {
      expect(only({ has_cost_limit: true, ticket_digests: times(2, { ...gone, ...other }), ticket_without_instructions: "solar#12" })).toHaveLength(1);
      expect(only({ has_cost_limit: true, digests: times(3, { ...denied("Bash", 5), ...other }) })).toHaveLength(1);
    }
  });
});

describe("ticket.discarded_before", () => {
  const only = (ticket_digests: advice.RunDigest[], ticket: string | null = "solar#12", over: Partial<NewRunFacts> = {}) => found({ has_cost_limit: true, unconfined_guess: null, ticket_digests, ticket_without_instructions: ticket, ...over });

  it("goes to the instructions, and names no person", () => {
    expect(only([digest(gone), digest(), digest(gone)])).toEqual([
      {
        rule: "ticket.discarded_before",
        subject: "ticket solar#12",
        text: "2 runs of solar#12 were discarded in the last 30 days, and this run has no instructions. Instructions can say what to do differently.",
        label: "Go to the instructions",
        action: { kind: "focus_instructions" },
      },
    ]);
  });

  it("counts only runs that worked and that a person ended", () => {
    for (const over of [{ started: false }, { ended_by: undefined }, { state: "failed" as const }]) expect(only([digest(gone), digest({ ...gone, ...over })]), JSON.stringify(over)).toEqual([]);
    expect(only(times(2, gone), null)).toEqual([]);
    expect(only(times(2, gone), "solar#12", { verify: true })).toEqual([]);
  });
});

describe("policy.same_denial", () => {
  const only = (digests: advice.RunDigest[], over: Partial<NewRunFacts> = {}) => found({ has_cost_limit: true, unconfined_guess: null, digests, ...over });

  it("opens the newest list for each such tool, and never changes the policy", () => {
    const newest = digest(denied("Bash", 6));
    const list = only([digest(), newest, digest({ denials: [{ tool: "Bash", count: 3 }, { tool: "WebFetch", count: 9 }] }), digest({ denials: [{ tool: "Bash", count: 1 }, { tool: "WebFetch", count: 9 }] }), digest(denied("WebFetch", 1))]);
    expect(list.map((a) => a.subject)).toEqual(["tool WebFetch in ticket runs of solar", "tool Bash in ticket runs of solar"]);
    expect(list[1]?.text).toBe("The policy refused calls of the tool Bash 10 times, in 3 of the last 5 finished ticket runs of solar from the last 30 days. The list of a run shows what was asked and why it was refused.");
    expect(list[1]?.action).toEqual({ kind: "open_run", run_id: newest.run_id, tab: "denials" });
    expect(new Set(list.map((a) => a.action.kind))).toEqual(new Set(["open_run"]));
  });

  it("is silent below 3 runs or 10 calls, and looks at the last 5 runs only", () => {
    expect(only(times(2, denied("Bash", 50)))).toEqual([]);
    expect(only(times(3, denied("Bash", 3)))).toEqual([]);
    expect(only([...times(3), ...times(5, denied("Bash", 50))])).toEqual([]);
    expect(only(times(3, denied("Bash", 5)), { verify: true })).toEqual([]);
  });
});

describe("machine.fetch_fails", () => {
  const fleet = (machines: FactsMachine[]) => adviceFor(FLEET_ADVICE, fleetFacts({ machines }), undefined);
  const m = (over: Partial<FactsMachine> = {}) => fleetMachine("a", [], { fetch_failures: failing, ...over });

  it("goes to the preflight of the machine", () => {
    expect(fleet([m()])).toEqual([
      {
        rule: "machine.fetch_fails",
        subject: "fetches of machine a",
        text: "2 ticket runs stopped on the a in the last 7 days because a base branch could not be fetched. The server has no newer preflight of it. A preflight checks whether the machine can read origin.",
        label: "Go to the preflight of the a",
        action: { kind: "open_preflight", machine_id: "a" },
      },
    ]);
  });

  it("is silent with one run, after a newer preflight, and when no preflight can start", () => {
    expect(fleet([m({ preflight_at: failing.last_at - 1 })])).toHaveLength(1);
    for (const over of [{ fetch_failures: { ...failing, runs: 1 } }, { fetch_failures: null }, { preflight_at: failing.last_at }, { can_preflight: false }]) expect(fleet([m(over)]), JSON.stringify(over)).toEqual([]);
  });
});

describe("a dismissed suggestion", () => {
  const next = (list: advisor.Advice[]) => {
    const first = firstAdvice(list, []);
    const second = firstAdvice(list, first ? [first] : []);
    return [first, second].map((a) => a && `${a.rule}: ${a.subject}`);
  };
  const b = { id: "b", name: "birch" };

  it("hides only its own subject: the same rule still shows for the next one", () => {
    const board = (list: WaitingRun[]) => adviceFor(BOARD_ADVICE, { now: NOW, waiting: list }, undefined);
    const fleet = (machines: FactsMachine[]) => adviceFor(FLEET_ADVICE, fleetFacts({ machines }), undefined);
    const form = (over: Partial<NewRunFacts>) => found({ has_cost_limit: true, unconfined_guess: null, ...over });
    expect(next(board([waiting({ slot_limited: [slotLimited, { ...slotLimited, ...b }] })]))).toEqual(["queue.slot_limit: machine a", "queue.slot_limit: machine b"]);
    expect(next(board([waiting({ repo_limited: [repoLimited] }), waiting({ repo_limited: [{ ...repoLimited, repo: "web" }] })]))).toEqual(["queue.repo_limit: limit of repo solar", "queue.repo_limit: limit of repo web"]);
    expect(next(fleet([...behind, fleetMachine("m", [])]))).toEqual(["runner.behind: runner of machine l", "runner.behind: runner of machine m"]);
    expect(next(fleet([fleetMachine("a", [], { fetch_failures: failing }), fleetMachine("b", [], { fetch_failures: failing })]))).toEqual(["machine.fetch_fails: fetches of machine a", "machine.fetch_fails: fetches of machine b"]);
    expect(next(form({ digests: times(3, broken("lint", "test")) }))).toEqual(["gate.baseline_broken: gate lint of solar", "gate.baseline_broken: gate test of solar"]);
    expect(next(form({ digests: times(3, { denials: [{ tool: "Bash", count: 5 }, { tool: "WebFetch", count: 4 }] }) }))).toEqual(["policy.same_denial: tool Bash in ticket runs of solar", "policy.same_denial: tool WebFetch in ticket runs of solar"]);
  });

  it("and a rule with one subject per form shows again for another repo or ticket", () => {
    const once = (over: Partial<NewRunFacts>, other: Partial<NewRunFacts>) => {
      const [first] = found({ unconfined_guess: null, runs: [], ...over });
      const [second] = found({ unconfined_guess: null, runs: [], ...over, ...other });
      return first !== undefined && second !== undefined && first.rule === second.rule && firstAdvice([second], [first]) !== undefined && firstAdvice([first], [first]) === undefined;
    };
    const web = { target: { kind: "ticket" as const, repo: "web" } };
    expect(once({ has_cost_limit: true, cost_limit: 5, cost_digests: times(3, raised(5, 12)) }, web)).toBe(true);
    expect(once({ has_cost_limit: true, ticket_digests: times(2, gone), ticket_without_instructions: "solar#1" }, { ticket_without_instructions: "solar#2" })).toBe(true);
    expect(once({ runs: five }, { ...web, runs: five.map((r) => ({ ...r, repo: "web" })) })).toBe(true);
    expect(once({ has_cost_limit: true, unconfined_guess: { id: "a", name: "atlas", sandbox_reported: true } }, web)).toBe(true);
  });

  it("two matches with one subject count as one", () => {
    expect(adviceFor(BOARD_ADVICE, { now: NOW, waiting: [waiting({ slot_limited: [slotLimited] }), waiting({ slot_limited: [slotLimited] })] }, undefined)).toHaveLength(1);
  });
});

describe("the one suggestion of a page", () => {
  it("is the first that holds, and a dismissed one leaves its place to the next", () => {
    const list = found();
    expect(list.map((a) => a.rule)).toEqual(["placement.confined_free", "cost.no_limit"]);
    expect(firstAdvice(list, [])?.rule).toBe("placement.confined_free");
    const confined = { rule: "placement.confined_free", subject: "repo solar" };
    const cost = { rule: "cost.no_limit", subject: "ticket runs of solar" };
    expect(firstAdvice(list, [confined])?.rule).toBe("cost.no_limit");
    expect(firstAdvice(list, [confined, cost])).toBeUndefined();
    expect(firstAdvice(list, [{ ...confined, subject: "repo web" }])?.rule).toBe("placement.confined_free");
  });

  it("follows the switches: on by default, one rule off, all off", () => {
    expect(ids({}, undefined)).toHaveLength(2);
    expect(ids({}, { enabled: true, rules: { "placement.confined_free": false } })).toEqual(["cost.no_limit"]);
    expect(ids({}, { enabled: false, rules: { "cost.no_limit": true } })).toEqual([]);
  });
});

describe("what a suggestion may do", () => {
  // A new kind is added here only when it does no more than fill a field or open a control.
  const ALLOWED = ["focus_instructions", "open_preflight", "open_repo_limits", "open_run", "open_slot_limit", "open_upgrade_guide", "pin_machine", "set_cost_limit"];

  it("the kinds of action are exactly these, and each rule uses one of them", () => {
    expect(AdviceAction.options.map((o) => o.shape.kind.value).sort()).toEqual(ALLOWED);
    // A new rule must hold for the facts of this test, so its action is checked too. The two about the limit exclude each other.
    const all = { digests: [digest(rich), digest(rich), digest(rich)], cost_digests: [digest(rich), digest(rich), digest(rich)], ticket_digests: [digest(gone), digest(gone)], ticket_without_instructions: "solar#12" };
    const list = [...found(all), ...found({ ...all, has_cost_limit: true, cost_limit: 5 }).filter((a) => a.rule === "cost.limit_often_reached")];
    expect(new Set(list.map((a) => a.rule))).toEqual(new Set(NEW_RUN_ADVICE.map((r) => r.id)));
    const queue = [waiting({ slot_limited: [slotLimited], repo_limited: [repoLimited] })];
    const board = adviceFor(BOARD_ADVICE, { now: NOW, waiting: queue }, undefined);
    const fleet = adviceFor(FLEET_ADVICE, fleetFacts({ waiting: queue, machines: behind.map((m) => (m.id === "a" ? { ...m, fetch_failures: failing } : m)) }), undefined);
    expect(board.map((a) => a.rule)).toEqual(BOARD_ADVICE.map((r) => r.id));
    expect(fleet.map((a) => a.rule)).toEqual(FLEET_ADVICE.map((r) => r.id));
    expect(new Set([...list, ...board, ...fleet].map((a) => a.action.kind))).toEqual(new Set(ALLOWED));
    expect(new Set([...list, ...board, ...fleet].map((a) => a.rule))).toEqual(new Set(ADVICE_RULES.flatMap((p) => p.rules.map((r) => r.id))));
  });

  it("a suggestion with another action is dropped", () => {
    const bad = { id: "bad.action", name: "x", check: () => [{ subject: "s", text: "t", label: "l", action: { kind: "delete_run", run_id: "r1" } }] } as unknown as AdviceRule<NewRunFacts>;
    expect(adviceFor([bad], facts(), undefined)).toEqual([]);
  });

  it("every rule has its own valid id and a name", () => {
    const rules = ADVICE_RULES.flatMap((p) => p.rules);
    expect(rules.map((r) => r.id).sort()).toEqual([...advice.ADVICE_RULE_IDS].sort());
    for (const r of rules) expect(advice.AdviceRuleId.safeParse(r.id).success && r.name !== "").toBe(true);
  });
});

describe("the switches in a save of the settings", () => {
  const stored = Settings.parse({ advice: { enabled: false, rules: { "queue.slot_limit": false, "cost.no_limit": true } } });
  const save = (body: unknown) => applySettingsUpdate(stored, SettingsUpdate.parse(body)).advice;

  it("an older page that does not send them, or does not know a rule, keeps the stored ones", () => {
    expect(save({})).toEqual(stored.advice);
    expect(save({ advice: { enabled: true, rules: { "cost.no_limit": false } } })).toEqual({ enabled: true, rules: { "queue.slot_limit": false, "cost.no_limit": false } });
  });
});

describe("the limit of the switches", () => {
  const some = (from: number, n: number) => ({ enabled: true, rules: Object.fromEntries(Array.from({ length: n }, (_, i) => [`x.${"a".repeat(1 + Math.floor((from + i) / 26))}_${String.fromCharCode(97 + ((from + i) % 26))}`, true])) });
  const error = (stored: unknown, update: unknown) => settingsUpdateError(Settings.parse({ advice: stored }), SettingsUpdate.parse({ advice: update }));

  it("counts the stored rules that the save keeps, and does not block a save that adds none", () => {
    expect(Object.keys(some(0, 500).rules)).toHaveLength(500);
    expect(error(some(0, 499), some(499, 1))).toBeNull();
    expect(error(some(0, 499), some(499, 2))).toBe("At most 500 rules that this server does not know can have a switch for suggestions.");
    for (const id of advice.ADVICE_RULE_IDS) expect(error(some(0, 500), { enabled: true, rules: { [id]: false } }), id).toBeNull();
    expect(error(some(0, 501), some(0, 1))).toBeNull();
  });
});

// Whole words, so an import, a namespace access and a re-export are all found.
describe("nothing that decides reads the advisor", () => {
  const namesOf = (file: string) => [...readFileSync(sourceFile("protocol", file), "utf8").matchAll(/^export (?:const|function|type|interface) (\w+)/gm)].map((m) => m[1] as string);
  const usersOf = (names: readonly string[], file: string, pkgs: string[]) => {
    const word = new RegExp(`\\b(?:${names.join("|")})\\b|/${file}(?:\\.ts)?["']`);
    return pkgs.flatMap(sourceFiles).filter((path) => word.test(readFileSync(path, "utf8"))).sort();
  };
  const named = (pkg: string, ...names: string[]) => names.map((name) => sourceFile(pkg, name));

  it("the rules are used only by their own file, the index and the web UI", () => {
    const names = namesOf("advisor.ts");
    expect(names).toEqual(expect.arrayContaining(Object.keys(advisor)));
    expect(usersOf(names, "advisor", ["protocol", "server", "runner"])).toEqual(named("protocol", "advisor.ts", "index.ts").sort());
  });

  it("the switches, the log and the digests are used only by the settings, the store and the routes", () => {
    const names = [...namesOf("advice.ts"), "adviceLog", "recordAdvice", "showAdviceAgain", "advice_log", "advice_switches", "digestRun", "digestEvents", "deniedTools", "finishedRuns", "fetchFailures", "settings\\??\\.advice"];
    expect(names).toEqual(expect.arrayContaining(Object.keys(advice)));
    expect(usersOf(names, "advice", ["protocol", "server", "runner"])).toEqual(
      [...named("protocol", "advice.ts", "advisor.ts", "api.ts", "index.ts"), ...named("server", "routes-advice.ts", "run-digest.ts", "store.ts")].sort(),
    );
  });

  it("the web UI uses them only for the suggestion of a page and its settings", () => {
    const pages = usersOf(["adviceFor", "firstAdvice", "useAdvice", "Suggestion"], "advisor", ["web"]);
    expect(pages).toEqual(named("web", "use-advice.ts", "suggestion.tsx", "Board.tsx", "Fleet.tsx", "MachineDetails.tsx", "NewRun.tsx").sort());
  });
});
