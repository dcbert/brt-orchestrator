import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DECISION_CHECKS, DECISION_VERSION, PROTOCOL_VERSION, Run, RunnerFrame, StoredEvent, type Command, type Event, type RepoBinding } from "@brt/protocol";
import { repoRoot } from "@brt/testkit/sources";
import { Auth } from "../access/auth.ts";
import { costs, countNumbers, newerVersions, notApproved, spread, type Numbers } from "./delivery-numbers.ts";
import { readRuns, withDatabase } from "./delivery-numbers-db.ts";
import { FORGE_READ_DAYS, code, numbersMarkdown } from "./delivery-numbers-text.ts";
import { personFromRequest } from "../access/memory-actor.ts";
import { PR_POLL_DAYS } from "../orchestrator/orchestrator.ts";
import { STOPPED_BY_USER, stoppedByUser } from "../runs/run-state.ts";
import { createServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { Harness, IMPL, fence, gatesRound, nextRound, toDecision, toEvaluate, turn } from "../testing/test-support-delivery.ts";

const PERIOD = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-11T00:00:00.000Z" };
const READ_AT = "2026-12-22T00:00:00.000Z";
const SECRET = "text-a-person-wrote";
const fixture = (name: string): string => readFileSync(join(repoRoot, "packages/testkit/fixtures", name), "utf8");

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "brt-numbers-"));
  path = join(dir, "db.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Fail = Partial<Record<string, string[]>>;
// fail: check id to the kinds of its reasons.
const decided = (tree: string, fail: Fail = {}, over: Record<string, unknown> = {}): Event =>
  ({
    type: "delivery.decided",
    mode: Object.keys(fail).length === 0 ? "auto" : "person",
    shadow: true,
    version: DECISION_VERSION,
    checks: [...DECISION_CHECKS, ...Object.keys(fail).filter((id) => !(DECISION_CHECKS as readonly string[]).includes(id))].map((id) => ({ id, ok: fail[id] === undefined, reasons: (fail[id] ?? []).map((kind) => ({ code: "warning", kind })) })),
    tree,
    ...over,
  }) as unknown as Event;
const state = (word: string): Event => ({ type: "run.state_changed", state: word }) as Event;
const stage = (name: string, over: object = {}): Event => ({ type: "stage.started", stage: name, ...over }) as Event;
const person = (decision: string, over: object = {}): Event => ({ type: "evaluation.recorded", decision, override: false, ...over }) as Event;
const again = [stage("implement"), stage("gates", { round: 2 }), stage("review"), stage("evaluate")];

// Events are one minute apart, from the creation of the run on. A string moves the clock to that time.
function world() {
  const store = new Store(path);
  let n = 0;
  return {
    store,
    run: (events: (Event | string | { runner: Event })[], over: Record<string, unknown> = {}, id = `run-${++n}`): string => {
      const created = (over.created_at as string | undefined) ?? "2026-12-02T10:00:00.000Z";
      store.insertRun({ id, kind: "ticket", repo: "solar", machine_id: "m1", session_id: null, state: "to_evaluate", labels: [], priority: 0, created_at: created, updated_at: created, ticket: { number: 7 }, ticket_title: "Title", ...over } as Run);
      let at = Date.parse(created);
      for (const item of events) {
        if (typeof item === "string") {
          at = Date.parse(item) - 60_000;
          continue;
        }
        at += 60_000;
        const origin = "type" in item ? "orchestrator" : "runner";
        store.appendEvent({ v: PROTOCOL_VERSION, origin, machine_id: "m1", run_id: id, session_id: null, agent_id: null, seq: store.nextSeq(id, origin), ts: new Date(at).toISOString(), event: "type" in item ? item : item.runner });
      }
      return id;
    },
  };
}
const read = (period = PERIOD, repo = "solar"): Numbers => countNumbers(readRuns(path, repo), repo, period);
const text = (numbers = read()): string => numbersMarkdown(numbers, READ_AT);
const choices = (numbers = read()): string[] => numbers.decisions.map((row) => row.choice);

describe("runs and decisions", () => {
  it("counts runs with and without a decision, runs in work, and names what is left out", () => {
    const w = world();
    w.run([decided("t1")]);
    w.run([state("running")], { state: "running" });
    w.run([state("failed")], { state: "failed" });
    w.run([], { kind: "prompt" });
    w.run([], { mode: "verify" });
    w.run([decided("t1")], { workspace: "web", workspace_repos: ["other", "solar"], repo: "other" });
    w.run([], { workspace: "web", picked_repos: ["solar"], repo: "other" });
    w.run([], { repo: "other" });
    const numbers = read();
    expect(numbers.runs.map((row) => [row.state, row.decisions])).toEqual([["to_evaluate", 1], ["running", 0], ["failed", 0]]);
    expect(numbers.left_out).toMatchObject({ workspace_runs: 2, workspace_runs_decided: 1, unreadable: 0, kinds: new Map([["prompt", 1], ["verify", 1]]) });
    const page = text(numbers);
    expect(page).toContain("| - that never reached a decision (a decision comes only after a review without blockers) | 2 |");
    expect(page).toContain("so their numbers can change | 2 |");
    expect(page).toContain("State of the runs without a decision: `running` 1, `failed` 1.");
    expect(page).not.toMatch(/\d ?%/);
  });

  it("takes a run by its creation: the start is in the period, the end is not, and later events still count", () => {
    const w = world();
    const first = w.run([decided("t1")], { created_at: PERIOD.from });
    const late = w.run([decided("t1"), "2026-12-12T00:00:00.000Z", person("approve", { tree: "t1" })], { created_at: "2026-12-10T23:00:00.000Z" });
    w.run([decided("t1")], { created_at: PERIOD.to });
    w.run(["2026-12-01T10:00:00.000Z", decided("t1")], { created_at: "2026-11-30T10:00:00.000Z" });
    w.run([decided("t1")], { created_at: "2026-11-29T10:00:00.000Z" });
    w.run(["2026-12-01T10:00:00.000Z", { runner: decided("t1") }], { created_at: "2026-11-30T10:00:00.000Z" });
    const numbers = read();
    expect(numbers.decisions.map((row) => [row.run.id, row.choice])).toEqual([[first, "nothing_yet"], [late, "approve"]]);
    expect(numbers).toMatchObject({ after_end: 1, left_out: { decided_from_before: 1 } });
  });

  it("splits shadow mode from automatic delivery on, and counts a run once by its last decision", () => {
    const w = world();
    w.run([decided("t1"), person("request_changes"), ...again, decided("t2", { size: [] })]);
    w.run([decided("t1", {}, { shadow: false }), stage("deliver", { automatic: true })]);
    w.run([decided("t1", {}, { shadow: false }), state("to_evaluate")]);
    const page = text();
    expect(page).toContain("4 decisions about 3 runs.");
    expect(page).toContain("| Automatic | 1 | 2 | 0 | 3 | 2 |");
    expect(page).toContain("| A person approves | 1 | 0 | 0 | 1 | 1 |");
    expect(page).toContain("the server started 1 deliveries after an automatic decision; for 1 automatic decisions no start is stored");
  });

  it("never takes a runner's word for a decision or a choice", () => {
    world().run([decided("t1"), { runner: person("approve", { tree: "t1" }) }, { runner: decided("t9") }]);
    expect(choices()).toEqual(["nothing_yet"]);
  });
});

describe("checks", () => {
  it("counts failed checks by decision and by run, and a check that stopped alone", () => {
    const w = world();
    w.run([decided("t1", { size: [] }), person("request_changes"), ...again, decided("t2", { size: [], setting: [] })]);
    w.run([decided("t1", { size: [] })]);
    const page = text();
    expect(page).toContain("| `size` | 3 | 2 | 2 | 0 |");
    expect(page).toContain("| `setting` | 1 | 1 | 0 | 0 |");
    expect(page).toContain("| `run` | 0 | 0 | 0 | 0 |");
  });

  it("keeps a check that is not stored apart from a failed one, and then says nothing about alone", () => {
    const w = world();
    const all = DECISION_CHECKS.map((id) => ({ id, ok: id !== "size", reasons: [] }));
    w.run([decided("t1", {}, { mode: "person", version: 1, checks: all.filter((check) => check.id !== "runner") })]);
    w.run([decided("t1", {}, { mode: "person", checks: [], error: "TypeError" })]);
    const numbers = read();
    expect(numbers.decisions.map((row) => [row.result, row.failed, row.alone])).toEqual([["person", ["size"], undefined], ["person", [], undefined]]);
    const page = text(numbers);
    expect(page).toContain("| `size` | 1 | 1 | 0 | 1 |");
    expect(page).toContain("| `runner` | 0 | 0 | 0 | 2 |");
    expect(page).toContain("In 1 decisions the decision code failed.");
    expect(page).toContain("version 1: 1");
  });

  it("counts the warnings that stopped alone, and not when the stored list is cut", () => {
    const w = world();
    w.run([decided("t1", { no_open_warnings: ["policy_denials", "policy_denials"] })]);
    w.run([decided("t1", { no_open_warnings: ["policy_denials", "open_decision"] })]);
    w.run([decided("t1", { no_open_warnings: ["open_decision"], size: [] })]);
    const cut = decided("t1", { no_open_warnings: ["open_decision"] }) as Extract<Event, { type: "delivery.decided" }>;
    w.run([{ ...cut, checks: cut.checks.map((check) => (check.ok ? check : { ...check, reasons_left_out: 3 })) }]);
    const page = text();
    expect(page).toContain("| `policy_denials` | 2 | 1 |");
    expect(page).toContain("| `open_decision` | 3 | 0 |");
    expect(page).toContain("1 decisions have more warnings than were stored");
    expect(page).toContain("| `no_open_warnings` | 4 | 4 | 3 | 0 |");
  });
});

describe("the person's choice", () => {
  it("is the first action after the decision, from stored events", () => {
    const w = world();
    w.run([decided("t1"), person("approve", { tree: "t1" }), state("delivered")]);
    w.run([decided("t1", { size: [] }), person("approve", { tree: "t1", override: true })]);
    w.run([decided("t1"), person("discard"), state("discarded")]);
    w.run([decided("t1"), { type: "run.stop_requested" }, state("discarded")]);
    w.run([decided("t1"), stage("implement")]);
    w.run([decided("t1"), { type: "run.stop_requested", taken_back: true }]);
    w.run([decided("t1"), state("failed")]);
    expect(choices()).toEqual(["approve", "approve_override", "discard", "stop", "more_work", "nothing_yet", "run_failed"]);
    expect(text()).toContain("| approve with override | 0 | 0 | 1 | 0 |");
    expect(notApproved(read()).map((row) => row.choice)).toEqual(["discard", "stop", "more_work"]);
  });

  it("is not known when the run ended and no event says by whom, also when the state of the run looks clear", () => {
    const w = world();
    w.run([decided("t1"), state("discarded")], { state: "discarded" });
    w.run([decided("t1"), state("delivered")], { state: "delivered" });
    w.run([decided("t1"), person("approve")]);
    w.run([decided("t1"), person("postpone")]);
    const numbers = read();
    expect(choices(numbers)).toEqual(["not_known", "not_known", "not_known", "not_known"]);
    expect(notApproved(numbers)).toEqual([]);
    expect(text(numbers)).toContain("not known: the run ended, and no stored event says by whom");
    expect(text(numbers)).toContain("Of 4 automatic decisions: approved 0, merged on the forge, not by BRT 0, not approved or closed on the forge 0, automatic delivery switched off on the way 0, server started with it off 0, no action of a person until the delivery 0, not known 4.");
  });

  it("does not count an approval of another tree as an approval of the decided change", () => {
    world().run([decided("t1"), person("approve", { tree: "t2" })]);
    expect(choices()).toEqual(["other_change"]);
    expect(notApproved(read())).toHaveLength(1);
    expect(text()).toContain("approve (about a newer change)");
  });

  it("names a change to an open decision as a request for changes, and an accept as a choice of its own", () => {
    const answered = (answer: "accept" | "change"): Event => ({ type: "decision.answered", report: 1, entry: 0, decision: "d", answer, ...(answer === "change" ? { text: SECRET } : {}) }) as Event;
    const w = world();
    w.run([decided("t1"), answered("change"), answered("change"), ...again]);
    w.run([decided("t1"), answered("accept")]);
    w.run([decided("t1"), answered("accept"), person("request_changes"), ...again]);
    w.run([decided("t1"), answered("accept"), person("approve", { tree: "t1" })]);
    const numbers = read();
    expect(choices(numbers)).toEqual(["request_changes", "accept_decision", "request_changes", "approve"]);
    expect(numbers.decisions[0]?.actions.map((a) => a.kind)).toEqual(["request_changes"]);
    expect(text(numbers)).toContain("accept an open decision");
    expect(text(numbers)).not.toContain(SECRET);
  });

  it("gives each decision of a run its own choice, and a later approval takes no line of the stop rule away", () => {
    const w = world();
    const id = w.run([decided("t1"), person("request_changes", { text: SECRET }), ...again, decided("t2"), person("approve", { tree: "t2" })]);
    const numbers = read();
    expect(choices(numbers)).toEqual(["request_changes", "approve"]);
    // The implement stage after a request for changes is no action of its own.
    expect(numbers.decisions[0]?.actions).toHaveLength(1);
    expect(notApproved(numbers).map((row) => [row.run.id, row.number])).toEqual([[id, 1]]);
    const page = text(numbers);
    expect(page).toContain(`- \`${id}\`, ticket \`#7\`, decision 1 of 2 on 2026-12-02T10:01:00.000Z, mode shadow: request changes.`);
    expect(page).toContain(`| \`${id}\` | 2 | **automatic** (only recorded); then **automatic** (only recorded) | 1, 2 |`);
    expect(page).not.toContain(SECRET);
  });

  it("lists only automatic decisions under the stop rule, and a run nobody decided about is not one", () => {
    const w = world();
    w.run([decided("t1", { size: [] }), person("discard")]);
    w.run([decided("t1")]);
    w.run([decided("t1"), person("approve", { tree: "t1" })]);
    const page = text();
    expect(page).toContain("No line.");
    expect(page).toContain("Of 2 automatic decisions: approved 1, merged on the forge, not by BRT 0, not approved or closed on the forge 0, automatic delivery switched off on the way 0, server started with it off 0, no action of a person until the delivery 1, not known 0.");
  });

  it("follows a run of the real pipeline through a request for changes, a message and an approval", () => {
    const h = new Harness(path);
    h.switchOn();
    const runId = toEvaluate(h);
    h.orchestrator.evaluate(runId, { decision: "request_changes", text: SECRET, override: false });
    nextRound(h, runId, 2);
    h.orchestrator.sendMessage(runId, SECRET);
    nextRound(h, runId, 3);
    h.orchestrator.evaluate(runId, { decision: "approve", tree: "tree3", override: false });
    const numbers = read({ from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" });
    expect(numbers.decisions.map((row) => [row.result, row.choice])).toEqual([["automatic", "request_changes"], ["person", "more_work"], ["person", "approve"]]);
    expect(text(numbers)).not.toContain(SECRET);
  });
});

const REPO = "acme/solar";
const COMMIT = "a".repeat(40);
const BASE = "b".repeat(40);
const request = (n: number, kind = "delivery"): Event => ({ type: "merge.requested", command_id: `c${n}`, kind, attempt: 1, repos: [{ repo: REPO, branch: "feature/GH-7", commit_sha: COMMIT, base_sha: BASE, method: "merge", require_protection: false, limits: { max_changed_lines: 10, max_files: 2, protected_paths: [] } }] }) as Event;
const answer = (n: number, word: string, over: object = {}): { runner: Event } => ({ runner: { type: "merge.finished", command_id: `c${n}`, kind: "delivery", state: word, repos: [{ repo: REPO, commit_sha: COMMIT, state: word, ...over }] } as Event });
const LANDED = { method: "merge", merge_commit_sha: "c".repeat(40), parents: [BASE, COMMIT], tree: "t1" };
const merging = [decided("t1", {}, { shadow: false }), stage("deliver", { automatic: true }), state("delivering"), state("merging")];

describe("merges", () => {
  it("counts each result and code, and the waiting time from the start of the wait to the merge", () => {
    const w = world();
    // The wait starts at minute 4 of the run.
    w.run([...merging, request(1), answer(1, "waiting", { code: "checks_pending" }), request(2), answer(2, "merged", LANDED), state("delivered")]);
    w.run([...merging, request(1), "2026-12-02T10:24:00.000Z", answer(1, "merged", { ...LANDED, tree: "t9" }), state("needs_attention")]);
    w.run([...merging, request(1), answer(1, "refused", { code: "base_moved" }), state("needs_attention")]);
    w.run([...merging, request(1), answer(1, "refused", { code: "base_moved" }), state("needs_attention"), person("approve", { tree: "t1" })]);
    w.run([...merging, request(1), state("needs_attention")]);
    w.run([...merging, state("needs_attention")]);
    w.run([...merging, request(1), answer(1, "waiting", { code: "checks_pending" })], { state: "merging" });
    const numbers = read();
    expect(numbers.merges.map((row) => [row.merge.state, row.waited_ms])).toEqual([["merged", 5 * 60_000], ["merged", 21 * 60_000], ["refused", undefined], ["refused", undefined], ["unknown", undefined], ["stopped", undefined], ["waiting", undefined]]);
    const page = text(numbers);
    expect(page).toContain("| Merged | - | 1 |");
    expect(page).toMatch(/\| Refused \| `base_moved`: .* \| 2 \|/);
    expect(page).toMatch(/\| Waiting now \| `checks_pending`: .* \| 1 \|/);
    expect(page).toContain("Merged on another base than the runner checked (`merged_other_base`): 1 of 2 merged.");
    expect(page).toContain("Waiting time of 2 merged changes: median 13.0 min, longest 21.0 min.");
    // The person approved after the refused merge; nobody had to act on the first one.
    expect(choices(numbers)).toEqual(["by_server", "by_server", "by_server", "approve", "by_server", "by_server", "by_server"]);
  });

  it("counts every merge of a run, and not the merge of its revert", () => {
    const w = world();
    w.run([...merging, request(1), answer(1, "refused", { code: "conflict" }), state("needs_attention"), person("request_changes"), ...again, ...merging, request(2), answer(2, "merged", LANDED), state("delivered"), request(3, "revert"), answer(3, "refused", { code: "conflict" })]);
    const numbers = read();
    expect(numbers.merges.map((row) => row.merge.state)).toEqual(["refused", "merged"]);
  });

  it("counts a late answer as what became of the merge, without a waiting time and without any other change", () => {
    const stopped = [...merging, request(1), { type: "run.stop_requested" } as Event, state("needs_attention")];
    const w = world();
    for (const said of [[], [answer(1, "merged", LANDED)], [answer(1, "refused", { code: "not_open", change_request: "merged", head_sha_now: COMMIT })]]) w.run([...stopped, ...said]);
    const numbers = read();
    expect(numbers.merges.map((row) => [row.merge.state, row.waited_ms])).toEqual([["unknown", undefined], ["merged", undefined], ["refused", undefined]]);
    expect(choices(numbers)).toEqual(["stop", "stop", "stop"]);
    expect(notApproved(numbers)).toHaveLength(3);
    const [first, ...rest] = numbers.decisions.map((row) => JSON.stringify({ ...row, run: undefined }));
    for (const row of rest) expect(row).toBe(first);
    expect(text(numbers)).toContain("An answer that came after the server had stopped waiting");
  });

  it("gives no waiting time when the clock of the server went back", () => {
    world().run([...merging, request(1), "2026-12-02T09:00:00.000Z", answer(1, "merged", LANDED), state("delivered")]);
    expect(text()).toContain("Waiting time: not known, no merge has one.\nMerged without a usable time: 1.");
  });

  it("counts both waits of a delivery that began again on a moved base, with no action of a person", () => {
    const second = [decided("t2", {}, { shadow: false }), stage("deliver", { automatic: true }), state("delivering"), state("merging")];
    world().run([...merging, request(1), answer(1, "refused", { code: "base_moved" }), state("running"), stage("baseline", { round: 0 }), stage("gates", { round: 2 }), stage("review"), stage("evaluate"), ...second, request(2), answer(2, "merged", { ...LANDED, tree: "t2" }), state("delivered")]);
    const numbers = read();
    expect(choices(numbers)).toEqual(["by_server", "by_server"]);
    expect(numbers.merges.map((row) => [row.merge.state, row.merge.code])).toEqual([["refused", "base_moved"], ["merged", undefined]]);
    expect(notApproved(numbers)).toEqual([]);
  });

  it("reads a recorded automatic delivery", () => {
    const store = new Store(path);
    store.insertRun(Run.parse(JSON.parse(fixture("automatic-delivery.run.json"))));
    for (const line of fixture("automatic-delivery.events.jsonl").trim().split("\n")) store.appendEvent(StoredEvent.parse(JSON.parse(line)).envelope);
    store.close();
    const numbers = read({ from: "2026-12-21T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z" }, "hello");
    expect(numbers.decisions).toMatchObject([{ version: 4, result: "automatic", shadow: false, choice: "by_server" }]);
    expect(numbers.merges).toMatchObject([{ merge: { state: "merged" }, waited_ms: Date.parse("2026-12-21T23:30:59.317Z") - Date.parse("2026-12-21T23:25:43.522Z") }]);
    expect(costs(numbers).spread).toMatchObject({ n: 1, sum: 0.2363128 });
  });
});

describe("cost", () => {
  it("sums only ended runs with an estimate, and shows the others apart", () => {
    const w = world();
    const usage = (cost?: number, over = {}): object => ({ usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, ...(cost === undefined ? {} : { cost_usd_estimate: cost }), ...over } });
    w.run([], { state: "delivered", ...usage(1) });
    w.run([], { state: "failed", ...usage(4, { incomplete: true }) });
    w.run([], { state: "discarded", ...usage() });
    w.run([], { state: "running", ...usage(100) });
    const numbers = read();
    expect(costs(numbers)).toEqual({ spread: { n: 2, sum: 5, median: 2.5, min: 1, max: 4 }, ended: 3, incomplete: 1 });
    const page = text(numbers);
    for (const part of ["| $1.00 |", "| at least $4.00 |", "| not known |", "| $100.00 so far |", "Over the 2 runs that ended and have an estimate (3 ended)", "Tickets differ in size"]) expect(page).toContain(part);
  });

  it("takes the middle value as the median", () => {
    expect(spread([9, 1, 2])?.median).toBe(2);
    expect(spread([])).toBeUndefined();
  });
});

describe("data of another version", () => {
  it("counts and names unknown events, a newer decision version and a check it does not know", () => {
    const w = world();
    w.run([decided("t1", { rollback_plan: [] }, { version: DECISION_VERSION + 1 }), { runner: { type: "base.merged2", ok: true } as unknown as Event }, person("approve", { tree: "t1" })]);
    w.run([decided("t1")]);
    const numbers = read();
    expect(numbers.unknown_types).toEqual(new Map([["base.merged2", 1]]));
    expect(newerVersions(numbers)).toEqual([DECISION_VERSION + 1]);
    expect(numbers.decisions.map((row) => [row.result, row.alone, row.choice])).toEqual([["person", "rollback_plan", "approve"], ["automatic", undefined, "nothing_yet"]]);
    const page = text(numbers);
    expect(page).toContain("| `rollback_plan` | 1 | 1 | 1 | - |");
    expect(page).toContain(`**Version ${DECISION_VERSION + 1} is newer than this command.**`);
    expect(page).toContain("**Events this version does not know**, by type: `base.merged2` 1.");
  });

  it("says not known for a decision it cannot read, and never automatic for one with a failed check", () => {
    const w = world();
    w.run([decided("t1", {}, { mode: "both" }), person("discard")]);
    w.run([decided("t1", { size: [] }, { mode: "auto" }), person("discard")]);
    const numbers = read();
    expect(numbers.decisions.map((row) => row.result)).toEqual(["not_known", "not_known"]);
    expect(notApproved(numbers)).toEqual([]);
    expect(text(numbers)).toContain("| Not known (this version cannot read the stored decision for sure) | 1 | 0 | 1 | 2 | 2 |");
  });

  it("leaves out a run whose merge events have a shape it does not know, and counts it", () => {
    world().run([...merging, { type: "merge.requested", command_id: "c1", kind: "delivery" } as unknown as Event, { runner: { type: "merge.finished", command_id: "c1", targets: [] } as unknown as Event }]);
    expect(read()).toMatchObject({ runs: [], decisions: [], left_out: { unreadable: 1 } });
  });

  it("refuses a file with another layout, database version or protocol version", () => {
    const w = world();
    const id = w.run([decided("t1")]);
    w.store.close();
    const change = (sql: string): void => {
      const db = new DatabaseSync(path);
      db.exec(sql);
      db.close();
    };
    change("PRAGMA user_version = 3");
    expect(() => read()).toThrow("database version 3");
    change(`PRAGMA user_version = 0; UPDATE events SET envelope = json_set(envelope, '$.v', 2) WHERE run_id = '${id}'`);
    expect(() => read()).toThrow("protocol version 2");
    change("ALTER TABLE events RENAME COLUMN envelope TO body");
    expect(() => read()).toThrow("the table events has no envelope");
  });
});

describe("the text", () => {
  it("keeps a title of somebody else inside its cell", () => {
    expect(code("a | b `x` <img src=x> @dana [l](http://e)\n## h")).toBe("`a ¦ b 'x' <img src=x> @dana [l](http://e) ## h`");
    expect(code("x".repeat(100))).toBe(`\`${"x".repeat(80)}…\``);
    expect(code(`use ghp_${"a1B2".repeat(9)}`)).toBe("`use [redacted]`");
    world().run([decided("t1")], { ticket: { key: "PROJ-12" }, ticket_title: "a | b\n| c" });
    expect(text()).toContain("| `PROJ-12` | `a ¦ b ¦ c` |");
  });
});

const files = (): Record<string, string> => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));
const MAIN = fileURLToPath(new URL("../delivery-numbers-main.ts", import.meta.url));
const command = (...args: string[]) => spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });

describe("the file", () => {
  it("is unchanged and alone after the command read it", () => {
    const w = world();
    w.run([decided("t1")]);
    w.store.close();
    const before = files();
    expect(Object.keys(before)).toEqual(["db.sqlite"]);
    const out = command("--db", path, "--repo", "solar", "--from", "2026-12-01", "--to", "2026-12-02");
    expect(out).toMatchObject({ status: 0 });
    expect(out.stdout).toContain("Runs created from 2026-12-01T00:00:00.000Z up to, and not including, 2026-12-03T00:00:00.000Z.");
    expect(out.stdout).toContain("1 decisions about 1 runs.");
    expect(files()).toEqual(before);
  });

  it("is unchanged while a server has it open, and the newest events of that server are read", async () => {
    const server = await createServer({ auth: { mode: "off" }, dbPath: path });
    try {
      const { store } = server.orchestrator;
      const w = { ts: "2026-12-02T10:01:00.000Z" };
      store.insertRun({ id: "live", kind: "ticket", repo: "solar", machine_id: null, session_id: null, state: "to_evaluate", labels: [], priority: 0, created_at: "2026-12-02T10:00:00.000Z", updated_at: w.ts } as Run);
      store.appendEvent({ v: PROTOCOL_VERSION, origin: "orchestrator", machine_id: null, run_id: "live", session_id: null, agent_id: null, seq: 0, ts: w.ts, event: decided("t1") });
      const before = files();
      const out = command("--db", path, "--repo", "solar", "--from", "2026-12-01");
      expect(out.stdout).toContain("1 decisions about 1 runs.");
      const after = files();
      expect(Object.keys(after)).toEqual(["db.sqlite", "db.sqlite-shm", "db.sqlite-wal"]);
      // -shm is the lock table that every reader uses; it holds no data.
      expect({ ...after, "db.sqlite-shm": "" }).toEqual({ ...before, "db.sqlite-shm": "" });
      store.updateRun({ ...(store.getRun("live") as Run), state: "discarded" });
      expect(store.getRun("live")?.state).toBe("discarded");
    } finally {
      await server.close();
    }
  });

  it("cannot be written through the connection, with and without a server", () => {
    const { store } = world();
    const write = (): void => withDatabase(path, (db) => db.exec("DELETE FROM runs"));
    expect(write).toThrow("readonly");
    store.close();
    expect(write).toThrow("readonly");
  });

  it("is refused when it is an incomplete copy, or changes while it is read", () => {
    const w = world();
    w.run([decided("t1")]);
    const copy = join(dir, "copy.sqlite");
    copyFileSync(path, copy);
    copyFileSync(`${path}-wal`, `${copy}-wal`);
    expect(() => readRuns(copy, "solar")).toThrow("incomplete copy");
    w.store.close();
    let other: Store | undefined;
    expect(() => withDatabase(path, () => void (other = new Store(path)))).toThrow("while it was read");
    other?.close();
  });

  it("gives a clear error for a wrong command line, file or repo, and makes no file", () => {
    const w = world();
    w.run([decided("t1")]);
    w.store.close();
    const all = ["--db", path, "--repo", "solar", "--from", "2026-12-01"];
    expect(command(...all, "--to", "2026-02-30").status).toBe(2);
    expect(command(...all, "--to", "2026-11-01").status).toBe(2);
    expect(command("--db", path, "--from", "2026-12-01").status).toBe(2);
    expect(command(...all, "--write").status).toBe(2);
    expect(command(...all, "--repo", "typo")).toMatchObject({ status: 1, stderr: expect.stringContaining("no run of the repo typo; it has runs of: solar") });
    expect(command(...all, "--db", join(dir, "none"))).toMatchObject({ status: 1, stderr: expect.stringContaining("there is no file") });
    writeFileSync(join(dir, "text"), "not a database, only a text that is long enough");
    expect(command(...all, "--db", join(dir, "text"))).toMatchObject({ status: 1, stderr: expect.stringContaining("not a database") });
    expect(readdirSync(dir).sort()).toEqual(["db.sqlite", "text"]);
  });
});

const ALWAYS = { from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" };
const treeOf = (round: number): string => String(round).repeat(40);
const DANA = { login: "0123abcd", name: "Dana" };

// The real server code with automatic delivery on, one machine m1 and one run.
function live(options: Partial<ConstructorParameters<typeof Harness>[1]> = { autoDeliveryOn: true }) {
  const h = new Harness(path, { loginRequired: true, ...options }, ["ticket", "merge", "base_merge", "change_request_check"]);
  h.base = BASE;
  h.tree = treeOf;
  h.switchOn();
  const id = toDecision(h);
  const person = personFromRequest(new Auth(h.store, { mode: "off" }), { headers: {} } as IncomingMessage);
  if (person === null) throw new Error("no person");
  const deliver = (commit = COMMIT): void => {
    h.take("run.deliver");
    h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: commit, pr_url: "https://github.com/acme/solar/pull/7" });
  };
  const tick = (): void => h.orchestrator.checkMerges(Date.now() + 61_000);
  return {
    h,
    id,
    person,
    deliver,
    tick,
    stopOffline: (): void => {
      h.orchestrator.runnerClosed(h.conn, "m1");
      h.orchestrator.stop(id);
    },
    stopAll: (): void => {
      h.store.stopAutoDelivery(person, DANA);
      h.orchestrator.reloadSettings();
    },
    baseMoved: (to: string): Extract<Command, { type: "run.merge_base" }> => {
      tick();
      const sent = h.take("change_request.merge").command as Extract<Command, { type: "change_request.merge" }>;
      h.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: sent.command_id as string, repos: [{ repo: REPO, commit_sha: COMMIT, state: "refused", code: "base_moved", base_sha_now: to }] });
      return h.take("run.merge_base").command as Extract<Command, { type: "run.merge_base" }>;
    },
    answerBase: ({ command_id, commit_sha, from_base_sha, base_sha }: Extract<Command, { type: "run.merge_base" }>, over: object): void => h.emit(id, { type: "base.merged", command_id, ok: true, commit_sha, from_base_sha, base_sha, ...over }),
    state: (): string | undefined => h.store.getRun(id)?.state,
    stops: (): number => h.events(id).filter((e) => e.type === "run.stop_requested").length,
  };
}

describe("a stop that the run stores only as the reason of its end, with the real server code", () => {
  it.each(["to_evaluate", "delivering", "merging"])("counts as a stop in %s", (at) => {
    const w = live(at === "to_evaluate" ? {} : { autoDeliveryOn: true });
    if (at === "merging") w.deliver();
    expect(w.state()).toBe(at);
    w.stopOffline();
    expect([w.state(), w.stops()]).toEqual(["discarded", 0]);
    const numbers = read(ALWAYS);
    expect(numbers.decisions.map((row) => [row.choice, row.actions.length])).toEqual([["stop", 1]]);
    expect(notApproved(numbers)).toHaveLength(1);
    expect(text(numbers)).toContain("stop the run.");
  });

  it("is not counted again after a stored stop or a discard", () => {
    const w = live({});
    w.h.orchestrator.stop(w.id);
    w.h.take("run.stop");
    expect([w.state(), w.stops()]).toEqual(["discarded", 1]);
    const other = toDecision(w.h);
    w.h.orchestrator.evaluate(other, { decision: "discard", override: false });
    w.h.take("run.stop");
    expect(w.h.events(other).findLast((e) => e.type === "run.state_changed")).toMatchObject({ state: "discarded", reason: "stopped by the user" });
    expect(read(ALWAYS).decisions.map((row) => row.actions.map((action) => action.kind))).toEqual([["stop"], ["discard"]]);
  });

  it("is known by words that stored runs keep", () => {
    expect(STOPPED_BY_USER).toBe("stopped by the user");
    expect(stoppedByUser("stopped by the user while machine m1 could not be reached; a session may still run there")).toBe(true);
    expect(stoppedByUser("the runner stopped")).toBe(false);
  });
});

describe("automatic delivery switched off while a run is on its way, with the real server code", () => {
  it.each(["delivering", "merging"])("a stop of all deliveries in %s is a line to look at", (at) => {
    const w = live();
    if (at === "merging") w.deliver();
    expect(w.state()).toBe(at);
    w.stopAll();
    if (at === "delivering") w.deliver();
    w.tick();
    expect(w.state()).toBe("needs_attention");
    w.h.orchestrator.evaluate(w.id, { decision: "approve", tree: treeOf(1), override: false });
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual(["switched_off"]);
    expect(notApproved(numbers)).toHaveLength(1);
    const page = text(numbers);
    expect(page).toMatch(/mode on: the server started the delivery; then a person stopped all automatic deliveries on \S+; then approve\./);
    expect(page).toContain("not approved or closed on the forge 0, automatic delivery switched off on the way 1, server started with it off 0, no action of a person until the delivery 0");
    expect(page).not.toContain("Dana");
  });

  it("names a repo switched off once, and a removed machine", () => {
    const w = live();
    w.h.store.setAutoDeliveryField(w.person, DANA, { scope: "repo", name: "solar" }, "enabled", false, () => ({ binding: null }));
    expect(read(ALWAYS).decisions[0]?.switched_off).toMatchObject([{ scope: "repo", what: "enabled", by_server: false }]);
    w.h.switchOn();
    w.h.store.setAutoDeliveryBinding(w.person, DANA, { scope: "repo", name: "solar" }, (stored) => ({ ...(stored?.binding as RepoBinding), machines: [] }));
    expect(read(ALWAYS).decisions[0]?.switched_off.map((line) => line.what)).toEqual(["enabled", "binding"]);
    expect(text(read(ALWAYS))).toContain("a person removed the machine of the run from the repo");
  });

  it("says when the server itself was started with automatic delivery off", () => {
    const w = live();
    w.h.store.logServerStop("the server started with BRT_AUTO_DELIVERY=off");
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual(["server_off"]);
    expect(notApproved(numbers)).toHaveLength(1);
    const page = text(numbers);
    expect(page).toContain("the server was started with automatic delivery off on");
    expect(page).toContain("| nothing first: the server was started with automatic delivery off on the way | 1 | 0 | 0 | 0 |");
    expect(page).not.toContain("nothing first: automatic delivery was switched off");
    expect(page).toContain("not approved or closed on the forge 0, automatic delivery switched off on the way 0, server started with it off 1,");
  });

  it("keeps the order of the stored times: a Stop of the run before a stop of all counts as the Stop", async () => {
    const w = live();
    w.deliver();
    w.baseMoved("7".repeat(40));
    w.h.orchestrator.stop(w.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    w.stopAll();
    w.h.take("run.stop");
    expect(w.state()).toBe("discarded");
    const numbers = read(ALWAYS);
    expect(numbers.decisions[0]?.switched_off).toHaveLength(1);
    expect(choices(numbers)).toEqual(["stop"]);
    const page = text(numbers);
    expect(page).toMatch(/then stop the run; then a person stopped all automatic deliveries on/);
    expect(page).toContain("not approved or closed on the forge 1, automatic delivery switched off on the way 0,");
  });

  it("does not count a stop before the decision, after the end of the wait, or in shadow mode", async () => {
    const w = live();
    w.deliver();
    w.tick();
    const sent = w.h.take("change_request.merge").command as Extract<Command, { type: "change_request.merge" }>;
    w.h.emit(w.id, { type: "merge.finished", kind: "delivery", state: "merged", command_id: sent.command_id as string, repos: [{ repo: REPO, commit_sha: COMMIT, state: "merged", ...LANDED, tree: treeOf(1) }] } as Event);
    expect(w.state()).toBe("delivered");
    await new Promise((resolve) => setTimeout(resolve, 5));
    w.stopAll();
    expect(choices(read(ALWAYS))).toEqual(["by_server"]);
    w.h.store.releaseAutoDelivery(w.person, DANA, () => {});
    w.h.orchestrator.reloadSettings();
    toDecision(w.h);
    expect(choices(read(ALWAYS))).toEqual(["by_server", "by_server"]);
    w.h.restart(false, { loginRequired: true });
    w.h.connect(["ticket", "merge", "change_request_check"]);
    toDecision(w.h);
    w.h.store.stopAutoDelivery(w.person, DANA);
    expect(choices(read(ALWAYS)).at(-1)).toBe("nothing_yet");
  });
});

describe("base merges, with the real server code", () => {
  const OTHER = "7".repeat(40);

  it("counts a base merge that was done, and the new decision it gave", () => {
    const w = live();
    w.deliver();
    const asked = w.baseMoved(OTHER);
    expect(text(read(ALWAYS))).toContain("Done 0, failed 0 (conflicts: 0), no answer stored 1.");
    w.answerBase(asked, { merge_commit_sha: "d".repeat(40), tree: treeOf(2), base_commits: 1 });
    expect(text(read(ALWAYS))).toContain("no new decision before other work or until now 1.");
    w.h.base = OTHER;
    gatesRound(w.h, w.id, 0);
    gatesRound(w.h, w.id, 2);
    w.h.take("session.start");
    w.h.emit(w.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-again");
    turn(w.h, w.id, "s-again", fence({ summary: "ok", findings: [] }));
    w.h.take("session.end");
    w.h.emit(w.id, { type: "session.ended", outcome: "closed" }, "s-again");
    const numbers = read(ALWAYS);
    expect(numbers.base_merges).toMatchObject([{ state: "merged", result: "automatic" }]);
    expect(choices(numbers)).toEqual(["by_server", "by_server"]);
    expect(text(numbers)).toContain("New decisions after the 1 that were done: automatic 1, a person approves 0,");
  });

  it.each([false, true])("does not count the decision on requested changes as the one after the base merge (late answer: %s)", (late) => {
    const w = live();
    w.deliver();
    const asked = w.baseMoved(OTHER);
    w.stopAll();
    const answer = (): void => w.answerBase(asked, { merge_commit_sha: "d".repeat(40), tree: treeOf(2), base_commits: 1 });
    if (late) {
      w.h.orchestrator.runnerClosed(w.h.conn, "m1");
      w.h.connect(["ticket", "merge", "base_merge", "change_request_check"]);
    } else answer();
    expect(w.state()).toBe("needs_attention");
    w.h.orchestrator.evaluate(w.id, { decision: "request_changes", text: SECRET, override: false });
    if (late) answer();
    w.h.take("session.send");
    w.h.base = OTHER;
    turn(w.h, w.id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    gatesRound(w.h, w.id, 0);
    gatesRound(w.h, w.id, 2);
    w.h.take("session.start");
    w.h.emit(w.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-again");
    turn(w.h, w.id, "s-again", fence({ summary: "ok", findings: [] }));
    w.h.take("session.end");
    w.h.emit(w.id, { type: "session.ended", outcome: "closed" }, "s-again");
    const numbers = read(ALWAYS);
    expect(numbers.decisions).toHaveLength(2);
    expect(numbers.base_merges).toMatchObject([{ state: "merged", result: undefined }]);
  });

  it("does not take a decision after other work of a person for the new one", () => {
    const target = { command_id: "b1", commit_sha: COMMIT, from_base_sha: BASE, base_sha: OTHER };
    const asked = { type: "base_merge.requested", attempt: 1, repo: REPO, branch: "feature/GH-7", ...target, carry: { limits: { max_changed_lines: 10, max_files: 2, protected_paths: [] }, method: "merge", settings_line: 0, projects: [] } } as Event;
    world().run([...merging, state("running"), asked, { runner: { type: "base.merged", ...target, ok: true } as Event }, state("needs_attention"), ...again, decided("t3")]);
    expect(read().base_merges).toMatchObject([{ state: "merged", result: undefined }]);
  });

  it("counts a conflict, and names no path of it", () => {
    const w = live();
    w.deliver();
    w.answerBase(w.baseMoved(OTHER), { ok: false, code: "conflict", paths: ["src/secret-name.ts"] });
    const page = text(read(ALWAYS));
    expect(page).toContain("1 times, for 1 runs. Done 0, failed 1 (conflicts: 1)");
    expect(page).not.toContain("secret-name");
  });
});

it.each(["gates", "fix"])("an action after a %s stage is about newer work, and keeps its own name", (name) => {
  world().run([decided("t1"), stage(name, { round: 2 }), person("discard")]);
  const numbers = read();
  expect(numbers.decisions[0]).toMatchObject({ choice: "discard", actions: [{ kind: "discard", about: "newer" }] });
  const page = text(numbers);
  expect(page).toContain("discard (about a newer change)");
  expect(page).toContain("| discard | 1 | 0 | 0 | 0 |");
  expect(page).not.toContain("approve another change");
});

it("keeps an automatic decision that lacks a check this version knows, and its line of the stop rule", () => {
  const full = decided("t1") as Extract<Event, { type: "delivery.decided" }>;
  world().run([{ ...full, version: 1, checks: full.checks.filter((check) => check.id !== "runner") }, person("discard")]);
  const numbers = read();
  expect(numbers.decisions[0]?.result).toBe("automatic_own");
  expect(notApproved(numbers)).toHaveLength(1);
  expect(text(numbers)).toContain("**automatic by the rules of its own version**");
  expect(text(numbers)).toContain("Of 1 automatic decisions: approved 0, merged on the forge, not by BRT 0, not approved or closed on the forge 1,");
});

it("shows the time of the newest event of the server in the file", () => {
  const w = world();
  w.run([decided("t1")]);
  w.run(["2026-12-09T08:00:00.000Z", state("running"), "2026-12-30T08:00:00.000Z", { runner: { type: "log", level: "info", message: "m" } }], { repo: "other" });
  expect(text()).toContain("The newest event in the file is from 2026-12-09T08:00:00.000Z;");
});

it("reads one moment of the file, also when the server writes in between", () => {
  const w = world();
  w.run([]);
  const count = (db: DatabaseSync): unknown => db.prepare("SELECT COUNT(*) AS n FROM runs").get();
  withDatabase(path, (db) => {
    const first = count(db);
    w.run([]);
    expect(count(db)).toEqual(first);
  });
  expect(read().runs).toHaveLength(2);
});

it("counts a delivery of the real pipeline with automatic delivery on", () => {
  const h = new Harness(path, { loginRequired: true, autoDeliveryOn: true });
  h.switchOn();
  toDecision(h);
  const numbers = read({ from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" });
  expect(numbers.decisions).toMatchObject([{ shadow: false, result: "automatic", delivery_started: true, choice: "by_server" }]);
});

type RevertAnswer = Extract<Event, { type: "revert.finished" }>;
type MergeAnswer = Extract<Event, { type: "merge.finished" }>["repos"][number];
type StoredRevert = NonNullable<Run["revert"]>;

const MERGED = "e".repeat(40);
const REVERT = { commit: "a".repeat(40), base: "d".repeat(40), tree: "2".repeat(40), merged: "f".repeat(40), url: "https://github.com/acme/solar/pull/8" };
const HOUR_MS = 3_600_000;

// The real server code with a run that was delivered and merged without a person.
function delivered() {
  const w = live();
  w.h.connect(["ticket", "merge", "change_request_check", "revert"]);
  w.deliver();
  w.tick();
  const { command } = w.h.take("change_request.merge") as { command: Extract<Command, { type: "change_request.merge" }> };
  w.h.emit(w.id, { type: "merge.finished", kind: "delivery", state: "merged", command_id: command.command_id as string, repos: [{ repo: REPO, commit_sha: COMMIT, state: "merged", method: "merge", merge_commit_sha: MERGED, parents: [BASE, COMMIT], tree: treeOf(1) }] });
  expect(w.h.store.getRun(w.id)).toMatchObject({ state: "delivered", delivered_by: "auto" });
  const mergeSent = () => w.h.take("change_request.merge").command as Extract<Command, { type: "change_request.merge" }>;
  const askMerge = () => {
    w.tick();
    return mergeSent();
  };
  return {
    ...w,
    ask: (): void => void w.h.orchestrator.requestRevert(w.id, { person: w.person, actor: DANA }),
    made: (over: Partial<RevertAnswer> = {}): void => {
      const sent = w.h.take("change_request.revert").command as Extract<Command, { type: "change_request.revert" }>;
      w.h.emit(w.id, { type: "revert.finished", command_id: sent.command_id, ok: true, branch: sent.branch, commit_sha: REVERT.commit, base_sha: REVERT.base, tree: REVERT.tree, pr_url: REVERT.url, ...over });
    },
    askMerge,
    answer: (over: Partial<MergeAnswer>, sent = askMerge()): void => {
      const entry = { repo: REPO, commit_sha: REVERT.commit, state: "refused", ...over } as MergeAnswer;
      w.h.emit(w.id, { type: "merge.finished", command_id: sent.command_id as string, kind: "revert", state: entry.state, repos: [entry] });
    },
    forge: (word: string): void => {
      const { branch } = w.h.store.getRun(w.id)?.revert as StoredRevert;
      w.h.orchestrator.runnerPrStatus("m1", RunnerFrame.parse({ type: "pr.status", run_id: w.id, repo: REPO, branch, state: word, checks: "passing", url: REVERT.url }) as Extract<RunnerFrame, { type: "pr.status" }>);
    },
    // As a server of another version could have stored it.
    stored: (change: (revert: Record<string, unknown>) => unknown): void => {
      const run = w.h.store.getRun(w.id) as Run;
      w.h.store.updateRun(JSON.parse(JSON.stringify({ ...run, revert: change({ ...run.revert }) })) as Run);
    },
  };
}
type Delivered = ReturnType<typeof delivered>;
const REVERT_LANDED: Partial<MergeAnswer> = { state: "merged", method: "merge", merge_commit_sha: REVERT.merged, parents: [REVERT.base, REVERT.commit], tree: REVERT.tree };
const NO_CHANGE_REQUEST = { ok: false, commit_sha: undefined, pr_url: undefined };

describe("reverts, with the real server code", () => {
  const start = (w: Delivered, over: Partial<RevertAnswer> = {}): void => (w.ask(), w.made(over));
  const CASES: [string, (w: Delivered) => void, string, string][] = [
    ["merged by BRT", (w) => (start(w), w.answer(REVERT_LANDED)), "merged_brt", "| merged by BRT | - |"],
    ["merged by BRT, not as expected", (w) => (start(w), w.answer({ ...REVERT_LANDED, tree: "9".repeat(40) })), "merged_brt", "| merged by BRT | not as expected, `merged_other_base`: "],
    ["merged by BRT, with a word of the forge from before", (w) => {
      start(w);
      const sent = w.askMerge();
      w.forge("closed");
      w.answer(REVERT_LANDED, sent);
      expect(w.h.store.getRun(w.id)?.revert).toMatchObject({ state: "merged", merged_by: "brt", pr_state: "closed" });
    }, "merged_brt", "| merged by BRT | the forge said `closed`, read on 20"],
    ["merged by a person while it waits", (w) => (start(w), w.forge("merged")), "merged_forge", "| merged on the forge, not by BRT | the forge said `merged`, read on 20"],
    ["merged by a person before the merge command came", (w) => (start(w), w.answer({ code: "not_open", change_request: "merged" })), "merged_forge", "| merged on the forge, not by BRT | the forge said `merged`, read on 20"],
    ["merged by a person after a stop of all", (w) => (start(w), w.stopAll(), w.tick(), w.forge("merged")), "merged_forge", "ended by BRT: `automatic delivery is stopped`; the forge said `merged`"],
    ["merged while a command had no answer", (w) => (start(w), void w.askMerge(), w.forge("merged")), "merged_not_known", "| merged, not known whether by BRT or on the forge | the forge said `merged`"],
    ["no answer yet", (w) => w.ask(), "making", "| not answered yet by the runner | - |"],
    ["waits for the checks", (w) => (start(w), w.answer({ state: "waiting", code: "checks_pending" }), w.forge("open")), "waiting", "| open, BRT waits for the checks of the forge | last answer of the runner `checks_pending`: "],
    ["checks that failed", (w) => (start(w), w.answer({ state: "waiting", code: "checks_failed" })), "open", "| open, BRT does not merge it | last answer of the runner `checks_failed`: "],
    ["a base that moved", (w) => (start(w), w.answer({ code: "base_moved" })), "open", "`base_moved`: the base branch moved after the revert was made |"],
    ["an hour without a result", (w) => (start(w), w.h.orchestrator.checkMerges(Date.now() + HOUR_MS)), "open", "ended by BRT: `it was not merged in 60 minutes` |"],
    ["a stop before the request", (w) => (w.stopAll(), start(w), w.tick()), "open", "| open, BRT does not merge it | ended by BRT: `automatic delivery is stopped` |"],
    ["a runner that failed after it opened the change request", (w) => start(w, { ok: false, failed_step: "record", error: SECRET }), "open", "| open, BRT does not merge it | the runner failed at the step “saving the record of the runner” |"],
    ["closed, by the word of the forge", (w) => (start(w), w.forge("closed")), "closed", "| closed on the forge without a merge | the forge said `closed`, read on 20"],
    ["closed, found by the merge command", (w) => (start(w), w.answer({ code: "not_open", change_request: "closed" })), "closed", "| closed on the forge without a merge | last answer of the runner `not_open`"],
    ["a failed step", (w) => start(w, { ...NO_CHANGE_REQUEST, failed_step: "revert", error: SECRET }), "failed", "| not made | the runner failed at the step “reverting the merge commit” |"],
    ["a failed step of a newer runner", (w) => start(w, { ...NO_CHANGE_REQUEST, failed_step: "sign_commit" }), "failed", "| not made | the runner failed at the step “`sign_commit`” |"],
    ["a failure without a step", (w) => start(w, { ...NO_CHANGE_REQUEST, error: SECRET }), "failed", "| not made | the runner named no step |"],
    ["a command that the runner did not take", (w) => (w.ask(), w.h.result(w.h.take("change_request.revert", false), { error: SECRET })), "failed", "| not made | ended by BRT: `the runner did not take the command`; a revert may exist: look for the branch `chore/GH-12-revert-eeeeeee` on the forge |"],
    ["a runner that never answered", (w) => (w.ask(), w.h.orchestrator.checkMerges(Date.now() + HOUR_MS)), "failed", "`the runner did not answer in 60 minutes`; a revert may exist: look for the branch `chore/GH-12-revert-eeeeeee` on the forge |"],
    ["a merge command without an answer, then a stop", (w) => (start(w), void w.askMerge(), w.stopAll(), w.tick()), "unknown", "| not known whether it is merged | ended by BRT: "],
    ["not open, and no word of the forge", (w) => (start(w), w.answer({ code: "not_open" })), "unknown", "| not known whether it is merged | last answer of the runner `not_open`"],
  ];

  it.each(CASES)("%s: the same before and after a restart, and a line of the stop rule", (_name, act, result, row) => {
    const w = delivered();
    act(w);
    const check = (): string => {
      const numbers = read(ALWAYS);
      expect(numbers.reverts).toMatchObject([{ result, number: 1, of: 1, decision: 1 }]);
      expect(numbers.decisions).toMatchObject([{ result: "automatic", delivery_started: true }]);
      expect(notApproved(numbers)).toHaveLength(1);
      const page = text(numbers);
      expect(page).toContain(row);
      // Only a merged revert has a time of its merge.
      expect(page.includes("0.0 min | - |\n")).toBe(!result.startsWith("merged_"));
      expect(page).toContain("). Look at why.");
      expect(page).toContain("Deliveries that a person asked to take back: 1.");
      expect(page).not.toMatch(new RegExp(`Dana|0123abcd|${SECRET}|undefined`));
      return page;
    };
    const before = check();
    w.h.restart();
    expect(check()).toBe(before);
  });

  it("is in no list when nobody asked, and says what the file cannot say", () => {
    delivered();
    const numbers = read(ALWAYS);
    expect([numbers.reverts, notApproved(numbers)]).toEqual([[], []]);
    const page = text(numbers);
    expect(page).toContain("No person asked for a revert.");
    expect(page).toContain("A delivery that somebody reverted by hand on the forge");
    expect(page).toContain("Deliveries that a person asked to take back: 0.");
    expect(page).not.toContain("A request for a revert comes after the delivery");
    expect(FORGE_READ_DAYS).toBe(PR_POLL_DAYS);
  });

  it("keeps the delivery automatic and in one group of the totals, with one line for two reasons", () => {
    const w = delivered();
    w.ask();
    const totals = "approved 0, merged on the forge, not by BRT 0, not approved or closed on the forge 0, automatic delivery switched off on the way 0, server started with it off 0, no action of a person until the delivery 1, not known 0.";
    expect(read(ALWAYS).decisions[0]?.choice).toBe("by_server");
    expect(text(read(ALWAYS))).toContain(totals);
    expect(text(read(ALWAYS))).toContain("1 of the decisions led to a delivery that a person asked to take back");
  });

  it("gives one line, and one place in the groups, to a delivery with two reasons", () => {
    const w = delivered();
    w.ask();
    const numbers = read(ALWAYS);
    const [row] = numbers.decisions;
    if (row === undefined) throw new Error("no decision");
    // The server of today ends a delivery that was stopped on the way, so it stores no such run.
    row.switched_off = [{ seq: 9, at: row.at, scope: "stop", what: "stopped", by_server: false }];
    row.choice = "switched_off";
    expect(notApproved(numbers)).toHaveLength(1);
    const page = text(numbers);
    expect(page).toMatch(/a person stopped all automatic deliveries on \S+; then a person asked for a revert on \S+ \(not answered yet by the runner\)\. Look at why\./);
    expect(page).toContain("Of 1 automatic decisions: approved 0, merged on the forge, not by BRT 0, not approved or closed on the forge 0, automatic delivery switched off on the way 1, server started with it off 0, no action of a person until the delivery 0, not known 0.");
    expect(page).toContain("Deliveries that a person asked to take back: 1.");
  });

  it("gives each request a row and the delivery one line, when the first revert was not made", () => {
    const w = delivered();
    w.ask();
    w.made({ ...NO_CHANGE_REQUEST, failed_step: "revert", error: SECRET });
    w.ask();
    w.made();
    w.answer(REVERT_LANDED);
    const numbers = read(ALWAYS);
    expect(numbers.reverts).toMatchObject([{ number: 1, of: 2, result: "failed", failed_step: "revert" }, { number: 2, of: 2, result: "merged_brt", failed_step: undefined }]);
    expect(notApproved(numbers)).toHaveLength(1);
    const page = text(numbers);
    expect(page).toContain("| merged by BRT | 1 |\n| not made | 1 |");
    expect(page).toContain("Deliveries that a person asked to take back: 1.");
    expect(page).not.toContain(SECRET);
  });

  it.each<[string, (w: Delivered) => void, string, string]>([
    ["a state", (w) => w.stored((r) => ({ ...r, state: "queued" })), "other", "a result this version does not know: `queued` | 1 |"],
    ["who merged it", (w) => w.stored((r) => ({ ...r, state: "merged", merged_by: "person" })), "other", "a result this version does not know: `merged by person` | 1 |"],
    ["the forge", (w) => w.stored((r) => ({ ...r, pr_state: "locked" })), "waiting", "the forge said `locked`"],
    ["a code", (w) => w.stored((r) => ({ ...r, state: "open", code: "new_code" })), "open", "`new_code`: a code this version does not know"],
    ["another shape", (w) => w.stored(() => [{ state: "merged" }]), "unread", "not known: the run has no reading of it that this version knows | 1 |"],
    ["the reading of another request", (w) => w.stored((r) => ({ ...r, attempt: 2 })), "unread", "not known: the run has no reading of it that this version knows | 1 |"],
  ])("counts and names a value it does not know: %s", (_name, change, result, words) => {
    const w = delivered();
    w.ask();
    w.made();
    change(w);
    const numbers = read(ALWAYS);
    expect(numbers.left_out.unreadable).toBe(0);
    expect(numbers.reverts.map((row) => row.result)).toEqual([result]);
    expect(notApproved(numbers)).toHaveLength(1);
    expect(text(numbers)).toContain(words);
  });

  it("never takes a runner's word for a request", () => {
    const w = delivered();
    w.ask();
    const asked = w.h.events(w.id).findLast((e) => e.type === "revert.requested") as Event;
    const id = world().run([decided("t1"), { runner: asked }], { created_at: "2026-12-02T10:00:00.000Z" }, "forged");
    expect(read().runs.map((row) => row.run.id)).toEqual([id]);
    expect(read().reverts).toEqual([]);
  });
});

describe("what happened on the forge while the run waited for its merge, with the real server code", () => {
  const ended = (over: Partial<MergeAnswer>, before: (w: ReturnType<typeof live>) => void = () => {}) => {
    const w = live();
    w.deliver();
    w.tick();
    const { command } = w.h.take("change_request.merge") as { command: Extract<Command, { type: "change_request.merge" }> };
    before(w);
    w.h.emit(w.id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ repo: REPO, commit_sha: COMMIT, state: "refused", code: "not_open", ...over }] });
    return w;
  };
  const later = (w: ReturnType<typeof live>, word: "merged" | "closed"): void =>
    w.h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: w.id, repo: REPO, state: word, checks: "passing", url: "https://github.com/acme/solar/pull/7" });
  const merged = { change_request: "merged", head_sha_now: COMMIT };
  const OTHER = "9".repeat(40);
  const NONE = "approved 0, merged on the forge, not by BRT 0, not approved or closed on the forge 0, automatic delivery switched off on the way 0, server started with it off 0, no action of a person until the delivery 0, not known 1.";
  const HAND = "| Merged on the forge, not by BRT | `not_open`: ";
  const NOBODY = "| Merged on the forge, not known whether by BRT or a person | `not_open`: ";
  const REFUSED = "| Refused | `not_open`: ";

  it.each<[string, Partial<MergeAnswer>, string, string, number, string, string]>([
    ["closed", { change_request: "closed" }, "needs_attention", "closed_on_forge", 1, REFUSED, "then the change request was closed on the forge without a merge"],
    ["merged at the delivered commit", merged, "delivered", "merged_on_forge", 0, HAND, "then the change request was merged on the forge, not by BRT, at the delivered commit |"],
    ["merged at another commit", { ...merged, head_sha_now: OTHER }, "needs_attention", "other_change", 1, HAND, "not by BRT, at another commit than the delivered one"],
    ["merged into another branch", { ...merged, other_base: SECRET }, "needs_attention", "other_change", 1, HAND, "not by BRT, at the delivered commit, into another branch"],
    ["merged, not known by whom", { ...merged, earlier_call: true }, "delivered", "not_known", 0, NOBODY, "merged and it is not known whether BRT did it, at the delivered commit |"],
    ["merged, not known at which commit", { change_request: "merged" }, "needs_attention", "not_known", 0, NOBODY, "merged and it is not known whether BRT did it, not known at which commit |"],
    ["not open, and no word", {}, "needs_attention", "not_known", 0, REFUSED, "was not open any more, and the forge did not say why |"],
    ["not open, and a word it does not know", { change_request: "locked" }, "needs_attention", "not_known", 0, REFUSED, "the forge said `locked`, a word this version does not know |"],
    ["a code it does not know", { code: "new_code" }, "needs_attention", "not_known", 0, "| Refused | `new_code`: a code this version does not know | 1 |", "the merge was refused with a code this version does not know: `new_code` |"],
  ])("%s: the same before and after a restart", (_name, over, end, choice, lines, row, words) => {
    const w = ended(over);
    expect(w.state()).toBe(end);
    const check = (): string => {
      const numbers = read(ALWAYS);
      expect(choices(numbers)).toEqual([choice]);
      expect(notApproved(numbers)).toHaveLength(lines);
      const page = text(numbers);
      expect(page).toContain(row);
      expect(page).toContain(words);
      expect(page).toContain("no action of a person until the delivery 0,");
      expect(page).not.toContain(SECRET);
      if (choice === "not_known") expect(page).toContain(NONE);
      if (choice === "merged_on_forge") expect(page).toContain("approved 0, merged on the forge, not by BRT 1, not approved or closed on the forge 0,");
      if (lines === 1) expect(page).toContain("merged on the forge, not by BRT 0, not approved or closed on the forge 1,");
      return page;
    };
    const before = check();
    w.h.restart();
    expect(check()).toBe(before);
  });

  it.each<["merged" | "closed", string, number, string, string]>([
    ["merged", "not_known", 0, NOBODY, "read later: it is merged, not known at which commit and by whom"],
    ["closed", "closed_on_forge", 1, REFUSED, "read later: it was closed without a merge"],
  ])("takes the word that the server read later, as the run page does: %s", (word, choice, lines, row, words) => {
    const w = ended({});
    later(w, word);
    expect(w.h.store.getRun(w.id)).toMatchObject({ pr_state: word, merge: word === "merged" ? { merged_by: "not_known" } : { code: "not_open" } });
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual([choice]);
    expect(notApproved(numbers)).toHaveLength(lines);
    expect(text(numbers)).toContain(row);
    expect(text(numbers)).toContain(words);
  });

  it("does not take the word about a new delivery for the one before", () => {
    const w = ended({});
    w.h.orchestrator.evaluate(w.id, { decision: "approve", tree: treeOf(1), override: false });
    w.deliver();
    later(w, "closed");
    expect(w.h.store.getRun(w.id)).toMatchObject({ state: "delivered", pr_state: "closed" });
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual(["approve"]);
    expect(text(numbers)).not.toContain("read later");
  });

  it.each<[string, Partial<MergeAnswer>, string]>([
    ["what is known on the forge", { change_request: "closed" }, "closed_on_forge"],
    ["what the person did after something nobody knows", {}, "request_changes"],
  ])("counts %s when a request for changes follows", (_name, over, choice) => {
    const w = ended(over);
    w.h.orchestrator.evaluate(w.id, { decision: "request_changes", override: false, text: SECRET });
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual([choice]);
    expect(notApproved(numbers)).toHaveLength(1);
    expect(text(numbers)).toMatch(/then the change request was [^|]*; then request changes/);
  });

  it("keeps the order of the times of the server with a stop of all, whatever the clock of the runner says", () => {
    const w = ended({ change_request: "closed" }, (at) => {
      at.h.runnerClockMs = -3_600_000;
      // Stored, and the answer comes before the server acts on it.
      at.h.store.stopAutoDelivery(at.person, DANA);
    });
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual(["switched_off"]);
    expect(notApproved(numbers)).toHaveLength(1);
    expect(text(numbers)).toMatch(/then a person stopped all automatic deliveries on \S+; then the change request was closed on the forge/);
    expect(w.state()).toBe("needs_attention");
  });

  it("counts a Stop before the answer of the runner as the Stop", () => {
    const w = ended({ change_request: "closed" }, (at) => at.stopOffline());
    expect(w.state()).toBe("discarded");
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual(["stop"]);
    expect(notApproved(numbers)).toHaveLength(1);
  });
});

describe("what happened on the forge before brt delivered again, with the real server code", () => {
  const NEW_BASE = "7".repeat(40);
  const SECOND = "8".repeat(40);
  type Stopped = NonNullable<Extract<Event, { type: "delivery.finished" }>["stopped"]>;
  const stops = (w: ReturnType<typeof live>, stopped: Stopped): void =>
    w.h.emit(w.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", commit_sha: SECOND, failed_step: "push", error: SECRET, stopped });
  const reviewed = (w: ReturnType<typeof live>, round: number): void => {
    gatesRound(w.h, w.id, round);
    w.h.take("session.start");
    w.h.emit(w.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, `s-again${round}`);
    turn(w.h, w.id, `s-again${round}`, fence({ summary: "ok", findings: [] }));
    w.h.take("session.end");
    w.h.emit(w.id, { type: "session.ended", outcome: "closed" }, `s-again${round}`);
  };
  const beforeBase = (stopped: Stopped) => {
    const w = live();
    w.deliver();
    w.answerBase(w.baseMoved(NEW_BASE), { ok: false, code: "not_open", stopped });
    return w;
  };
  const beforePush = (stopped: Stopped) => {
    const w = live();
    w.deliver();
    w.answerBase(w.baseMoved(NEW_BASE), { merge_commit_sha: SECOND, tree: treeOf(2), base_commits: 1 });
    w.h.base = NEW_BASE;
    gatesRound(w.h, w.id, 0);
    reviewed(w, 2);
    expect(w.h.take("run.deliver").command).toHaveProperty("earlier");
    stops(w, stopped);
    return w;
  };
  const closed: Stopped = { code: "not_open", change_request: "closed" };
  const merged: Stopped = { code: "not_open", change_request: "merged", head_sha_now: COMMIT };

  it.each<[string, Stopped, string, string, number, string]>([
    ["closed", closed, "needs_attention", "closed_on_forge", 1, "the change request was closed on the forge without a merge"],
    ["merged at the delivered commit", merged, "delivered", "merged_on_forge", 0, "the change request was merged on the forge, not by BRT, at the delivered commit"],
    ["merged at another commit", { ...merged, head_sha_now: "9".repeat(40) }, "needs_attention", "other_change", 1, "not by BRT, at another commit than the delivered one"],
    ["merged into another branch", { ...merged, other_base: SECRET }, "needs_attention", "other_change", 1, "into another branch"],
    ["merged, not known by whom", { ...merged, earlier_call: true }, "delivered", "not_known", 0, "it is not known whether BRT did it"],
    ["set back to draft", { code: "draft", change_request: "open" }, "needs_attention", "other_change", 1, "the change request was set back to draft on the forge"],
    ["given another base", { code: "base_branch_differs", change_request: "open", other_base: SECRET }, "needs_attention", "other_change", 1, "the change request got another base branch on the forge"],
    ["given another commit", { code: "head_moved", change_request: "open" }, "needs_attention", "other_change", 1, "the change request or its branch got another commit on the forge"],
    ["without its branch", { code: "branch_deleted", change_request: "open" }, "needs_attention", "other_change", 1, "the branch of the change request was deleted on the forge"],
    ["not readable", { code: "unreadable", error: SECRET }, "needs_attention", "not_known", 0, "BRT stopped before it delivered again: "],
    ["stopped with a code it does not know", { code: "new_code" }, "needs_attention", "not_known", 0, "`new_code`"],
  ])("before the second delivery, %s: the same before and after a restart", (_name, stopped, end, choice, lines, words) => {
    const w = beforePush(stopped);
    expect(w.state()).toBe(end);
    const check = (): string => {
      const numbers = read(ALWAYS);
      expect(choices(numbers)).toEqual(["by_server", choice]);
      expect(notApproved(numbers)).toHaveLength(lines);
      // The merge that the first delivery waited for, once.
      expect(numbers.merges).toHaveLength(1);
      const page = text(numbers);
      expect(page).toContain(words);
      expect(page).not.toContain(SECRET);
      expect(page).not.toMatch(/a person (closed|merged|deleted|changed)/);
      return page;
    };
    const before = check();
    w.h.restart();
    expect(check()).toBe(before);
  });

  it.each<[string, Stopped, string, string, number]>([
    ["closed", closed, "needs_attention", "closed_on_forge", 1],
    ["merged at the delivered commit", merged, "delivered", "merged_on_forge", 0],
    ["merged at another commit", { ...merged, head_sha_now: "9".repeat(40) }, "needs_attention", "other_change", 1],
  ])("before the base merge, %s", (_name, stopped, end, choice, lines) => {
    const w = beforeBase(stopped);
    expect(w.state()).toBe(end);
    const numbers = read(ALWAYS);
    expect(choices(numbers)).toEqual([choice]);
    expect(notApproved(numbers)).toHaveLength(lines);
    expect(numbers.base_merges).toMatchObject([{ state: "failed", code: "not_open" }]);
    expect(numbers.merges).toHaveLength(1);
  });

  it.each([
    ["branch_deleted", "the branch of the change request was deleted on the forge"],
    ["draft", "the change request was set back to draft on the forge"],
    ["head_moved", "the change request or its branch got another commit on the forge"],
    ["base_branch_differs", "the change request got another base branch on the forge"],
  ] as const)("the merge code %s counts in the merge step too, and the next decision of the run is counted as stopped by it", (code, words) => {
    const w = live();
    w.deliver();
    w.tick();
    const { command } = w.h.take("change_request.merge") as { command: Extract<Command, { type: "change_request.merge" }> };
    w.h.emit(w.id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: command.command_id as string, repos: [{ repo: REPO, commit_sha: COMMIT, state: "refused", code }] });
    expect(choices(read(ALWAYS))).toEqual(["other_change"]);
    expect(text(read(ALWAYS))).toContain(words);
    expect(text(read(ALWAYS))).toContain("0 of the decisions stopped at `run` because a change request of the run had been closed, merged or changed on the forge before (`acted_on_forge`).");
    w.h.orchestrator.evaluate(w.id, { decision: "request_changes", text: SECRET, override: false });
    w.h.take("session.send");
    turn(w.h, w.id, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: [] }));
    reviewed(w, 2);
    expect(w.state()).toBe("to_evaluate");
    expect(text(read(ALWAYS))).toContain("1 of the decisions stopped at `run` because a change request of the run had been closed");
  });

  it("a first delivery that came again and found its change request closed counts too", () => {
    const w = live();
    w.h.take("run.deliver");
    stops(w, closed);
    expect(w.state()).toBe("needs_attention");
    expect(choices(read(ALWAYS))).toEqual(["closed_on_forge"]);
  });
});

describe("the forge and other stored events", () => {
  const notOpen = (n: number, over: object = {}) => answer(n, "refused", { code: "not_open", ...over });

  it("keeps a stored Stop before what the runner found on the forge after it", () => {
    world().run([...merging, request(1), { type: "run.stop_requested" }, notOpen(1, { change_request: "closed" }), state("discarded")]);
    expect(choices()).toEqual(["stop"]);
    expect(text()).toMatch(/then stop the run; then the change request was closed on the forge/);
  });

  it("takes a later word on the run only for the last delivery", () => {
    const first = [...merging, request(1), notOpen(1), state("needs_attention"), person("request_changes"), ...again];
    world().run([...first, ...merging, request(2), answer(2, "refused", { code: "conflict" }), state("needs_attention")], { pr_state: "merged" });
    const numbers = read();
    expect(numbers.merges.map((row) => [row.merge.code, row.merge.merged_by])).toEqual([["not_open", undefined], ["conflict", undefined]]);
    expect(text(numbers)).not.toContain("read later");
  });
});

describe("the time and the place of a revert", () => {
  const reverting = (attempt = 1): Event => ({ type: "revert.requested", command_id: `r${attempt}`, attempt, actor: DANA, project: { forge: "github", host: "github.com", path: REPO }, merge_commit: MERGED, delivered_commit: COMMIT, branch: "chore/GH-7-revert-eeeeeee", title: "chore(GH-7): revert", settings_line: 0 });
  // Delivered at minute 6 of the run.
  const landed = (): (Event | string | { runner: Event })[] => [...merging, request(1), answer(1, "merged", LANDED), state("delivered")];
  const revert = (over: object): Record<string, unknown> => ({ revert: { state: "merged", attempt: 1, ...over } });

  it("counts from the merge of the delivery, and says at most when only the reading of the forge is known", () => {
    const w = world();
    const at = Date.parse("2026-12-02T10:00:00.000Z");
    const time = (min: number): string => new Date(at + min * 60_000).toISOString();
    const base = landed().length;
    w.run([...landed(), time(base + 30), reverting()], revert({ merged_by: "brt", merged_at: time(base + 40) }));
    w.run([...landed(), time(base + 30), reverting()], revert({ merged_by: "forge", pr_state: "merged", pr_checked_at: time(base + 90) }));
    // The clock of the runner is behind.
    w.run([...landed(), time(base + 30), reverting()], revert({ merged_by: "brt", merged_at: time(0) }));
    w.run([...landed(), time(base + 30), reverting()], revert({ merged_by: "brt", merged_at: time(0), pr_checked_at: time(base + 50) }));
    // No merge of the delivery that this version can read.
    w.run([...merging, state("needs_attention"), state("delivered"), reverting()], revert({ merged_by: "forge", pr_checked_at: time(90) }));
    const numbers = read();
    expect(numbers.reverts.map((row) => [row.until_request_ms, row.until_merge_ms, row.until_seen_ms])).toEqual([[30 * 60_000, 40 * 60_000, undefined], [30 * 60_000, undefined, 90 * 60_000], [30 * 60_000, undefined, undefined], [30 * 60_000, undefined, 50 * 60_000], [undefined, undefined, undefined]]);
    const page = text(numbers);
    expect(page).toContain("| 30.0 min | 40.0 min (by the clock of the runner) |");
    expect(page).toContain("| 30.0 min | not known, at most 90.0 min |");
    expect(page).toContain("| 30.0 min | not known |");
    expect(page).toContain("| not known | not known |");
  });

  it("leaves a workspace run out also when somebody closed one of its change requests, and says so", () => {
    const w = world();
    const acted = decided("t2", { run: ["x"] }) as Extract<Event, { type: "delivery.decided" }>;
    const checks = acted.checks.map((check) => (check.id === "run" ? { ...check, reasons: [{ code: "acted_on_forge", detail: "closed" }] } : check));
    const stopped = { type: "delivery.finished", ok: false, repo: "solar", branch: "b", failed_step: "push", error: "closed", stopped: { code: "not_open", change_request: "closed" } } as Event;
    w.run([decided("t1", {}, { shadow: false }), { runner: stopped }, state("needs_attention"), ...again, { ...acted, checks }], { workspace: "web", workspace_repos: ["solar", "other"] });
    const numbers = read();
    expect(numbers).toMatchObject({ runs: [], decisions: [], merges: [], left_out: { workspace_runs: 1, workspace_runs_decided: 1 } });
    const page = text(numbers);
    expect(page).toContain("Workspace runs that include this repo: 1, of which 1 have a decision. These numbers leave them out, also those the server delivered automatically.");
    expect(page).toContain("0 of the decisions stopped at `run`");
  });

  it("names requests of runs that are in no list, and one after the end of the period", () => {
    const w = world();
    w.run([...landed(), "2026-12-01T10:00:00.000Z", reverting()], { created_at: "2026-11-30T10:00:00.000Z" });
    w.run([...landed(), reverting()], { created_at: "2026-11-29T10:00:00.000Z" });
    w.run([...landed(), reverting()], { workspace: "web", workspace_repos: ["solar"] });
    w.run([...landed(), "2026-12-12T00:00:00.000Z", reverting()], revert({ state: "making" }));
    w.run([...landed(), "2026-12-01T10:00:00.000Z", reverting()], { created_at: "2026-11-30T10:00:00.000Z", workspace: "web", workspace_repos: ["solar"] });
    w.run([...landed(), reverting()], revert({ merged_by: "brt", merged_at: "2026-12-12T00:00:00.000Z" }));
    const numbers = read();
    expect(numbers).toMatchObject({ after_end: 2, left_out: { reverted_from_before: 2, workspace_runs_reverted: 1 } });
    expect(numbers.reverts).toHaveLength(2);
    const page = text(numbers);
    expect(page).toContain("**Workspace runs for which a person asked for a revert: 1.**");
    expect(page).toContain("**Runs created before the period with a request for a revert inside it: 2.**");
  });

  it("keeps a line for a decision it does not read as automatic, or does not have, outside the groups", () => {
    const w = world();
    w.run([state("delivered"), reverting()], revert({ state: "making" }));
    expect(text()).not.toContain("No line.");
    const unread = decided("t1", { new_check: [] }, { shadow: false, mode: "auto" });
    w.run([unread, state("delivered"), reverting()], revert({ state: "making" }));
    const numbers = read();
    expect(notApproved(numbers).map((row) => row.result)).toEqual(["not_known"]);
    const page = text(numbers);
    expect(page).toContain("no stored decision: a person asked for a revert on");
    expect(page).toContain("Of 0 automatic decisions: approved 0, merged on the forge, not by BRT 0, not approved or closed on the forge 0,");
    expect(page).toContain("Deliveries that a person asked to take back: 2. They stay in their group above, and stay automatic deliveries. For 2 lines this version reads no automatic decision");
  });

  it("counts a run right that is there for a decision nobody approved and for the revert of a later one", () => {
    world().run([decided("t1"), person("request_changes"), ...again, decided("t1", {}, { shadow: false }), ...landed().slice(1), reverting()], revert({ merged_by: "forge" }));
    const numbers = read();
    expect(notApproved(numbers).map((row) => [row.number, row.choice, row.reverts.length])).toEqual([[1, "request_changes", 0], [2, "by_server", 1]]);
    const page = text(numbers);
    expect(page).toContain("Of 2 automatic decisions: approved 0, merged on the forge, not by BRT 0, not approved or closed on the forge 1, automatic delivery switched off on the way 0, server started with it off 0, no action of a person until the delivery 1, not known 0.");
    expect(page).toContain("Deliveries that a person asked to take back: 1.");
  });

  it("puts a decision that was approved and switched off on the way in one group only", () => {
    const w = live();
    w.deliver();
    w.stopAll();
    const numbers = read(ALWAYS);
    const row = numbers.decisions[0];
    if (row === undefined) throw new Error("no decision");
    row.choice = "approve";
    expect(text(numbers)).toContain("Of 1 automatic decisions: approved 1, merged on the forge, not by BRT 0, not approved or closed on the forge 0, automatic delivery switched off on the way 0,");
  });
});
