import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAutomaticDecision, type Event } from "@brt/protocol";
import type * as Protocol from "@brt/protocol";
import type { DecisionInput } from "@brt/protocol";
import { sourceFile, sourceFiles } from "@brt/testkit/sources";
import { Store } from "../store/store.ts";
import { DELIVERING, Harness, REMOTE, dirs, nextRound, toEvaluate } from "../testing/test-support-delivery.ts";

// Only to make the decision code fail on purpose; the decision itself is the real one.
const broken = vi.hoisted(() => ({ throws: false }));
vi.mock("@brt/protocol", async (importOriginal) => {
  const original = await importOriginal<typeof Protocol>();
  return {
    ...original,
    autoDeliveryDecision: (input: DecisionInput) => {
      if (broken.throws) throw new TypeError("broken on purpose");
      return original.autoDeliveryDecision(input);
    },
  };
});

afterEach(() => {
  broken.throws = false;
});

describe("the delivery decision in shadow mode", () => {
  it("records automatic for a run that qualifies, and the run still waits for a person exactly as before", () => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    const [decision, ...more] = h.decisions(runId);
    expect(more).toEqual([]);
    expect(decision).toMatchObject({ mode: "auto", shadow: true, version: 22, round: 1, tree: "tree1", forge_protection: "unknown", runner: { online: true, can_merge: true }, person_acted: false });
    expect(decision?.person_actions).toMatchObject({ count: 0, kinds: [], capture: { round: 1 } });
    expect(decision?.checks.every((c) => c.ok)).toBe(true);
    expect(isAutomaticDecision(decision as Protocol.DeliveryDecision)).toBe(true);
    expect(decision?.policy?.levels).toEqual([
      { level: "repo", name: "solar", stored: true, enabled: true, bound: true, allowed: true, changed_at: expect.any(String), changed_by: { login: "0123abcd", name: "Dana" }, bound_project: "github.com/acme/solar", bound_machines: ["m1"] },
    ]);
    expect(decision?.policy?.place).toEqual({ machine_id: "m1", projects: [{ repo: "solar", project: "github.com/acme/solar" }] });
    expect(decision?.policy?.limits).toEqual([{ max_changed_lines: 400, max_files: 15, protected_paths: [], merge_method: "merge", changed_lines: 15, files: 1 }]);

    expect(h.store.getRun(runId)).toMatchObject({ state: "to_evaluate", stage: "evaluate" });
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);
    expect(h.events(runId).some((e) => e.type === "evaluation.recorded")).toBe(false);
    // The server wrote nothing after the decision.
    const stored = h.store.eventsAfter(runId, 0).map((e) => e.envelope);
    const at = stored.findIndex((e) => e.event.type === "delivery.decided");
    expect(stored.slice(at + 1).filter((e) => e.origin === "orchestrator")).toEqual([]);
    expect(h.orchestrator.evidence(runId).delivery_decision).toMatchObject({ mode: "auto", shadow: true });

    // A reconnect resumes the run: it stays as it is.
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);

    // The person's approval works as on a run without a decision.
    h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: "tree1" });
    const deliver = h.take("run.deliver");
    expect(deliver.command).toMatchObject({ type: "run.deliver", tree: "tree1" });
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.pr_body).toContain("evaluated by a human");
    expect(deliver.command.pr_body).not.toContain("No person approved");
    expect(h.events(runId).filter((e) => e.type === "evaluation.recorded")).toEqual([{ type: "evaluation.recorded", decision: "approve", override: false, tree: "tree1" }]);
    expect(h.store.getRun(runId)?.state).toBe("delivering");
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual(["run.deliver"]);
  });

  it("a project without an entry of its own stops its members, and leaves the runs of other repos as they were", () => {
    const decide = (projects: Protocol.Project[] | undefined, project?: string) => {
      const h = new Harness();
      h.switchOn();
      if (projects !== undefined) h.orchestrator.putSettings({ ...h.orchestrator.settings, projects });
      const runId = toEvaluate(h, REMOTE, undefined, project);
      const [decision] = h.decisions(runId);
      const levels = decision?.policy?.levels.map((level) => ({ ...level, changed_at: undefined }));
      return { mode: decision?.mode, checks: decision?.checks, levels, project_level: decision?.policy?.project_level, place: decision?.policy?.place, limits: decision?.policy?.limits };
    };
    const without = decide(undefined);
    expect(without).toMatchObject({ mode: "auto", project_level: undefined });
    const alpha = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
    expect(decide([{ ...alpha, repos: ["web"] }])).toEqual(without);
    const stopped = decide([alpha]);
    expect(stopped).toMatchObject({ mode: "person", levels: without.levels, project_level: [{ id: "alpha-k3f9", name: "Alpha", stored: false, allowed: false }] });
    expect(stopped.checks?.filter((c) => !c.ok)).toEqual([{ id: "setting", ok: false, reasons: [{ code: "project_level_not_set", project: "alpha-k3f9", project_name: "Alpha" }] }]);
    const beta = { ...alpha, id: "beta-x1y2", name: "Beta" };
    expect(decide([alpha, beta]).project_level?.map((p) => p.id)).toEqual(["alpha-k3f9", "beta-x1y2"]);
    expect(decide([alpha, beta], "beta-x1y2").project_level?.map((p) => p.id)).toEqual(["beta-x1y2"]);
  });

  it("records a person approves with no setting stored, with an entry that has no binding, and when the run's own facts differ", () => {
    const none = new Harness();
    const unset = none.decisions(toEvaluate(none));
    expect(unset).toHaveLength(1);
    expect(unset[0]?.mode).toBe("person");
    expect(unset[0]?.checks.filter((c) => !c.ok)).toEqual([{ id: "setting", ok: false, reasons: [{ code: "level_not_set", level: "repo", name: "solar" }] }]);
    const on = new Harness();
    on.switchOn("solar", false);
    const decision = on.decisions(toEvaluate(on))[0];
    expect(decision?.mode).toBe("person");
    expect(decision?.checks[0]?.reasons).toEqual([{ code: "level_not_bound", level: "repo", name: "solar" }]);
    expect(decision?.checks.slice(1).every((c) => c.ok)).toBe(true);

    const reasons = (remote: Protocol.RepoRemote | null, ticketRepo?: string) => {
      const h = new Harness();
      h.switchOn();
      return h.decisions(toEvaluate(h, remote, ticketRepo))[0]?.checks[0]?.reasons;
    };
    expect(reasons({ ...REMOTE, origin: "git@github.com:acme/other.git", project: "acme/other" })).toEqual([{ code: "project_differs", level: "repo", name: "solar" }]);
    // workflow.env and the origin disagree, the ticket was read in another project, or an older runner: unknown.
    expect(reasons({ ...REMOTE, origin: "git@github.com:acme/other.git" })).toEqual([{ code: "project_unknown", level: "repo", name: "solar" }]);
    expect(reasons(REMOTE, "acme/other")).toEqual([{ code: "project_unknown", level: "repo", name: "solar" }]);
    expect(reasons(null)).toEqual([{ code: "project_unknown", level: "repo", name: "solar" }]);
  });

  it("counts every entry as off when the server runs without the login (BRT_AUTH=off)", () => {
    const h = new Harness(":memory:", {});
    h.switchOn();
    const decision = h.decisions(toEvaluate(h))[0];
    expect(decision?.mode).toBe("person");
    expect(decision?.checks[0]?.reasons).toEqual([{ code: "login_off" }]);
  });

  it("counts BRT_AUTO_DELIVERY=off as the stop, whatever is stored", () => {
    const h = new Harness(":memory:", { loginRequired: true, autoDeliveryOff: true });
    h.switchOn();
    expect(h.decisions(toEvaluate(h))[0]?.checks[0]?.reasons).toEqual([{ code: "stopped_by_server" }]);
  });

  it("an older runner without the capability merge makes it a person approves", () => {
    const h = new Harness(":memory:", { loginRequired: true }, ["ticket"]);
    h.switchOn();
    const decision = h.decisions(toEvaluate(h))[0];
    expect(decision?.mode).toBe("person");
    expect(decision?.checks.find((c) => c.id === "runner")?.reasons).toEqual([{ code: "runner_cannot_merge" }]);
  });

  it("an error in the decision code records a person approves with the kind of the error, and the run waits as before", () => {
    broken.throws = true;
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    expect(h.decisions(runId)).toEqual([{ type: "delivery.decided", mode: "person", shadow: true, version: 22, checks: [], error: "TypeError" }]);
    expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
  });

  it("decides once per arrival: a restart decides nothing again, and a new arrival after request changes leaves the run to a person", () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-decision-"));
    dirs.push(dir);
    const h = new Harness(join(dir, "db.sqlite"));
    h.switchOn();
    const runId = toEvaluate(h);
    expect(h.decisions(runId)).toHaveLength(1);
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
    expect(h.decisions(runId)).toHaveLength(1);
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);

    expect(h.orchestrator.evidence(runId).delivery_decision).toMatchObject({ round: 1, tree: "tree1" });
    h.orchestrator.evaluate(runId, { decision: "request_changes", override: false, text: "Rename the flag." });
    // The decision was about the change that is now redone: the pack shows none until the next arrival decides.
    expect(h.orchestrator.evidence(runId).delivery_decision).toBeUndefined();
    nextRound(h, runId, 2);
    expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
    const decisions = h.decisions(runId);
    expect(decisions).toHaveLength(2);
    const second = decisions[1];
    expect(second).toMatchObject({ mode: "person", shadow: true, version: 22, person_acted: true, round: 2, tree: "tree2" });
    expect(second?.checks.filter((c) => !c.ok)).toEqual([{ id: "run", ok: false, reasons: [{ code: "person_stepped_in", detail: "request_changes" }] }]);
    expect(isAutomaticDecision(second as Protocol.DeliveryDecision)).toBe(false);
    expect(second?.person_actions).toMatchObject({
      count: 2,
      kinds: [{ kind: "request_changes", count: 1 }, { kind: "implement_again", count: 1 }],
      last: { kind: "implement_again" },
      capture: { round: 2 },
    });
    const capture = second?.person_actions?.capture;
    expect((second?.person_actions?.last?.at ?? Infinity) < (capture?.started_at ?? -1)).toBe(true);
    expect(h.orchestrator.evidence(runId).delivery_decision).toMatchObject({ round: 2, tree: "tree2", mode: "person" });
    // Shadow mode: the run waits for a person and nothing was sent or written after the decision.
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);
    const stored = h.store.eventsAfter(runId, 0).map((e) => e.envelope);
    const at = stored.findLastIndex((e) => e.event.type === "delivery.decided");
    expect(stored.slice(at + 1).filter((e) => e.origin === "orchestrator")).toEqual([]);
    expect(h.events(runId).filter((e) => e.type === "evaluation.recorded").map((e) => e.type === "evaluation.recorded" && e.decision)).toEqual(["request_changes"]);
  });

  it("a person's message after the start of the round stops that decision, by stored order and not by the runner's clock; no later round is automatic", () => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    h.orchestrator.sendMessage(runId, "Also print the flag in --help.");
    // The runner's clock runs a minute ahead until the capture, then is set back by an hour.
    h.runnerClockMs = 60_000;
    nextRound(h, runId, 2, () => {
      h.runnerClockMs = -3_600_000;
      h.emit(runId, { type: "message.user", text: "Looks fine to me.", source: "human" }, "s-rev2");
    });
    const decided = h.decisions(runId)[1];
    expect(decided).toMatchObject({ mode: "person", person_acted: true, round: 2, tree: "tree2" });
    expect(decided?.checks.filter((c) => !c.ok)).toEqual([{ id: "run", ok: false, reasons: [{ code: "person_stepped_in", detail: "message" }, { code: "acted_after_capture", detail: "message" }] }]);
    expect(decided?.person_actions).toMatchObject({ count: 3, last: { kind: "message" }, capture: { round: 2 } });
    expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);

    h.runnerClockMs = 0;
    h.orchestrator.sendMessage(runId, "Now rename it.");
    nextRound(h, runId, 3);
    expect(h.decisions(runId)[2]).toMatchObject({ mode: "person", round: 3, tree: "tree3" });
    expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);
  });

  it("an approve earlier in the run stops every later decision", () => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: "tree1" });
    h.take("run.deliver");
    h.emit(runId, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "push", error: "rejected" });
    expect(h.store.getRun(runId)?.state).toBe("needs_attention");
    h.orchestrator.sendMessage(runId, "Try again with a new commit.");
    nextRound(h, runId, 2);
    const decided = h.decisions(runId).at(-1);
    expect(decided).toMatchObject({ mode: "person", round: 2 });
    expect(decided?.checks.filter((c) => !c.ok)).toEqual([{ id: "run", ok: false, reasons: [{ code: "person_approved" }, { code: "person_stepped_in", detail: "message" }] }]);
    expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
  });

  it("does not decide for a run that reached evaluate in another way or stored before the decision existed", () => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    // The same run as an older server stored it: the evaluate stage without decide_delivery and no decision.
    const old = h.store.eventsAfter(runId, 0).filter((e) => e.envelope.event.type !== "delivery.decided");
    const plain = old.map((e) => (e.envelope.event.type === "stage.started" && e.envelope.event.stage === "evaluate" ? { ...e, envelope: { ...e.envelope, event: { type: "stage.started" as const, stage: "evaluate" as const } } } : e));
    const run = h.store.getRun(runId);
    if (run === undefined) throw new Error("no run");
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-decision-"));
    dirs.push(dir);
    const path = join(dir, "db.sqlite");
    const seed = new Store(path);
    seed.insertRun(run);
    for (const e of plain) seed.appendEvent(e.envelope);
    seed.close();
    const copy = new Harness(path);
    copy.switchOn();
    copy.connect(["ticket", "merge", "change_request_check"]);
    expect(copy.store.getRun(runId)?.state).toBe("to_evaluate");
    expect(copy.decisions(runId)).toEqual([]);
    expect(copy.orchestrator.evidence(runId).delivery_decision).toBeUndefined();
    expect(copy.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);
  });

  it("refuses delivery.decided from a runner: it is not stored and the run gets no decision from it", () => {
    const h = new Harness();
    const run = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.emit(run.id, { type: "delivery.decided", mode: "auto", shadow: false, version: 1, checks: [] });
    warn.mockRestore();
    expect(h.store.eventsAfter(run.id, 0).filter((e) => e.envelope.origin === "runner").map((e) => e.envelope.event.type)).toEqual([]);
    expect(h.events(run.id).some((e) => e.type === "delivery.decided")).toBe(false);
    expect(h.orchestrator.evidence(run.id).delivery_decision).toBeUndefined();
  });

  it("a runner's delivery or pull request state before the deliver stage changes no recorded decision and shows no delivery", () => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    const decided = h.decisions(runId);
    const pack = h.orchestrator.evidence(runId);
    expect(decided).toHaveLength(1);

    h.emit(runId, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "f00ba47", pr_url: "https://github.com/acme/solar/pull/99" });
    h.emit(runId, { type: "delivery.finished", repo: "solar", ok: true, branch: "feature/GH-12", pr_url: "https://github.com/acme/solar/pull/98" });
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: runId, repo: "acme/solar", state: "merged", checks: "passing", url: "https://github.com/acme/solar/pull/99" });

    expect(h.decisions(runId)).toEqual(decided);
    const after = h.orchestrator.evidence(runId);
    expect(after.delivery).toBeUndefined();
    expect(after.delivery_decision).toEqual(pack.delivery_decision);
    expect(h.store.getRun(runId)).toMatchObject({ state: "to_evaluate", stage: "evaluate" });
    expect(h.store.getRun(runId)).not.toHaveProperty("pr_url");
    expect(h.store.getRun(runId)).not.toHaveProperty("pr_state");
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toEqual([]);

    // Inside the deliver stage the same event is the delivery.
    h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: "tree1" });
    h.take("run.deliver");
    h.emit(runId, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "f00ba47", pr_url: "https://github.com/acme/solar/pull/100" });
    expect(h.store.getRun(runId)).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/100" });
    expect(h.orchestrator.evidence(runId).delivery).toMatchObject({ ok: true });
  });

  it("stores a merge.finished the server did not ask for as the runner's, and it changes nothing a page or a decision reads", () => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    const merged: Event = {
      type: "merge.finished",
      kind: "delivery",
      state: "merged",
      repos: [{ repo: "acme/solar", commit_sha: "f".repeat(40), state: "merged", method: "merge", merge_commit_sha: "e".repeat(40), parents: ["b".repeat(40), "f".repeat(40)], tree: "d".repeat(40) }],
    };
    // Any stored event of a delivered run moves updated_at, a log line too; it is the time of the last event, not a fact.
    const run = () => ({ ...h.store.getRun(runId), updated_at: undefined });
    const facts = () => ({ run: run(), pack: h.orchestrator.evidence(runId), decisions: h.decisions(runId), runs: h.store.listRuns().map((r) => ({ ...r, updated_at: undefined })), commands: h.commandTypes() });
    const waiting = facts();
    h.emit(runId, merged);
    expect(h.store.eventsAfter(runId, 0).at(-1)?.envelope).toMatchObject({ origin: "runner", event: { type: "merge.finished" } });
    expect(facts()).toEqual(waiting);

    h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: "tree1" });
    h.take("run.deliver");
    h.emit(runId, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "f".repeat(40), pr_url: "https://github.com/acme/solar/pull/9" });
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: runId, repo: "acme/solar", state: "open", checks: "pending", url: "https://github.com/acme/solar/pull/9" });
    const delivered = facts();
    expect(delivered.run).toMatchObject({ state: "delivered", pr_state: "open" });
    h.emit(runId, merged);
    h.emit(runId, { ...merged, state: "refused", repos: [{ repo: "acme/solar", commit_sha: "f".repeat(40), state: "refused", code: "merged_other_base" }] });
    expect(facts()).toEqual(delivered);
    expect(h.events(runId).filter((e) => e.type === "merge.finished")).toHaveLength(3);
  });

  it.each([
    ["https://github.com/acme/solar/pull/9", true],
    ["https://evil.example/acme/solar/pull/9", false],
    ["https://github.com/other/repo/pull/9", false],
  ])("a delivery whose link is %s is delivered, and the link counts only in the run's project", (url, kept) => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: "tree1" });
    h.take("run.deliver");
    h.emit(runId, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "f00ba47", pr_url: url });
    const run = h.store.getRun(runId);
    const pack = h.orchestrator.evidence(runId);
    expect(run?.state).toBe("delivered");
    if (kept) {
      expect(run?.pr_url).toBe(url);
      expect(pack.delivery).toEqual({ ok: true, commit_sha: "f00ba47", pr_url: url });
    } else {
      expect(run).not.toHaveProperty("pr_url");
      expect(pack.delivery).toEqual({ ok: true, commit_sha: "f00ba47", link_refused: true });
      h.orchestrator.pollPrs();
      expect(h.commandTypes()).not.toContain("pr.status");
    }
  });

  const lateClaims = (h: Harness, runId: string): void => {
    h.emit(runId, { type: "ticket.fetched", repo: "evil/repo", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    h.emit(runId, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, forge: "github", repo_remote: { ...REMOTE, project: "evil/repo", origin: "git@github.com:evil/repo.git" } });
  };
  const deliverWith = (h: Harness, runId: string, url: string): void => {
    h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: h.orchestrator.evidence(runId).tree ?? "" });
    h.take("run.deliver");
    h.emit(runId, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "f00ba47", pr_url: url });
  };

  it.each([
    ["https://github.com/evil/repo/pull/9", false],
    ["https://github.com/acme/solar/pull/9", true],
  ])("a claim of another project after the prepare stage changes neither the binding check nor the link (%s)", (url, kept) => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h);
    h.orchestrator.evaluate(runId, { decision: "request_changes", override: false, text: "Rename the flag." });
    nextRound(h, runId, 2, () => lateClaims(h, runId));
    expect(h.decisions(runId).at(-1)?.policy?.place).toEqual({ machine_id: "m1", projects: [{ repo: "solar", project: "github.com/acme/solar" }] });
    deliverWith(h, runId, url);
    expect(h.store.getRun(runId)?.pr_url).toBe(kept ? url : undefined);
  });

  it.each([
    ["https://github.com/evil/repo/pull/9", false],
    ["https://github.com/acme/solar/pull/9", true],
  ])("a bound project wins over the runner's own claim of the prepare stage (%s)", (url, kept) => {
    const h = new Harness();
    // The person bound acme/solar; this run's runner claims evil/repo while it prepares.
    h.switchOn();
    const runId = toEvaluate(h, { ...REMOTE, project: "evil/repo", origin: "git@github.com:evil/repo.git" });
    expect(h.decisions(runId).at(-1)?.policy?.levels[0]).toMatchObject({ name: "solar", bound: false, bound_project: "github.com/acme/solar" });
    deliverWith(h, runId, url);
    expect(h.store.getRun(runId)?.pr_url).toBe(kept ? url : undefined);
    expect(h.orchestrator.evidence(runId).delivery?.link_refused).toBe(kept ? undefined : true);
  });

  it("checks the stored links once per database at start, so every page shows the same, and leaves alone what it cannot judge", () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-decision-"));
    dirs.push(dir);
    const h = new Harness(join(dir, "db.sqlite"));
    const polled = { pr_state: "open", pr_checks: "passing", pr_checked_at: "2026-12-20T10:00:00.000Z", pr_not_found_since: "2026-12-20T11:00:00.000Z" } as const;
    const evil = toEvaluate(h);
    deliverWith(h, evil, "https://evil.example/acme/solar/pull/9");
    const honest = toEvaluate(h);
    deliverWith(h, honest, "https://github.com/acme/solar/pull/10");
    const swapped = toEvaluate(h);
    deliverWith(h, swapped, "https://github.com/acme/solar/pull/11");
    // A runner before repo_remote, on a self-hosted GitLab: the host of the project is not known.
    const oldRunner = toEvaluate(h, null, "group/solar", undefined, "gitlab");
    deliverWith(h, oldRunner, "https://git.example.com/group/solar/-/merge_requests/4");
    // A forge whose change request form is not known: nothing to check the link against, so it stays the runner's.
    const unknownForge = toEvaluate(h, null, "acme/solar", undefined, "forgejo");
    deliverWith(h, unknownForge, "https://code.example/acme/solar/pulls/4");
    const stored = [
      [unknownForge, "https://code.example/acme/solar/pulls/4"],
      [evil, "https://evil.example/acme/solar/pull/9"],
      [honest, "https://github.com/acme/solar/pull/10"],
      [swapped, "https://github.com/acme/solar/pull/99"],
      [oldRunner, "https://git.example.com/group/solar/-/merge_requests/4"],
    ] as const;
    for (const [id, url] of stored) h.store.updateRun({ ...(h.store.getRun(id) as Protocol.Run), pr_url: url, ...polled });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    h.restart(true);
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("delivery link"));
    log.mockRestore();
    const dropped = h.store.getRun(evil);
    for (const key of ["pr_url", "pr_state", "pr_checks", "pr_checked_at", "pr_not_found_since"]) expect(dropped).not.toHaveProperty(key);
    expect(h.orchestrator.evidence(evil).delivery).toMatchObject({ link_refused: true });
    expect(h.store.getRun(honest)).toMatchObject({ pr_url: "https://github.com/acme/solar/pull/10", ...polled });
    expect(h.store.getRun(swapped)).toMatchObject({ pr_url: "https://github.com/acme/solar/pull/11" });
    expect(h.store.getRun(swapped)).not.toHaveProperty("pr_state");
    expect(h.store.getRun(oldRunner)).toMatchObject({ pr_url: "https://git.example.com/group/solar/-/merge_requests/4", ...polled });
    expect(h.store.getRun(unknownForge)).toMatchObject({ pr_url: "https://code.example/acme/solar/pulls/4", ...polled });
    expect(h.orchestrator.evidence(unknownForge).delivery).toEqual({ ok: true, commit_sha: "f00ba47", pr_url: "https://code.example/acme/solar/pulls/4" });
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.includes(evil))).toContain('delivery link "https://evil.example/acme/solar/pull/9" dropped: it is not a change request of the run\'s project');
    expect(lines.find((l) => l.includes(swapped))).toContain('delivery link "https://github.com/acme/solar/pull/99" replaced by "https://github.com/acme/solar/pull/11"');

    // A second start reads no events and changes nothing.
    h.store.updateRun({ ...(h.store.getRun(evil) as Protocol.Run), pr_url: "https://evil.example/acme/solar/pull/9" });
    const reads = vi.spyOn(Store.prototype, "eventsAfter");
    h.restart();
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(h.store.getRun(evil)?.pr_url).toBe("https://evil.example/acme/solar/pull/9");
  });

  it("writes a stored link to the log quoted, cut and on one line", () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-tests-decision-"));
    dirs.push(dir);
    const h = new Harness(join(dir, "db.sqlite"));
    const runId = toEvaluate(h);
    deliverWith(h, runId, "https://github.com/acme/solar/pull/9");
    const forged = "https://evil.example/x\n2026-12-21T00:00:00.000Z [warn] FORGED server line\u001b[2J" + "A".repeat(5000);
    h.store.updateRun({ ...(h.store.getRun(runId) as Protocol.Run), pr_url: forged });
    const out: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((line: unknown) => void out.push(String(line))));
    h.restart(true);
    for (const spy of spies) spy.mockRestore();
    const lines = out.filter((l) => l.includes("delivery link"));
    expect(lines).toHaveLength(1);
    const [line] = lines as [string];
    for (const ch of ["\n", "\r", "\u001b"]) expect(line).not.toContain(ch);
    expect(line.length).toBeLessThan(400);
    expect(line).toContain('replaced by "https://github.com/acme/solar/pull/9"');
    expect(out.some((l) => l.includes("FORGED") && !l.includes("delivery link"))).toBe(false);
  });

  it("keeps the runner's link unchecked, never refused, on a forge whose change request form the server does not know", () => {
    const h = new Harness();
    const runId = toEvaluate(h, null, "acme/solar", undefined, "forgejo");
    deliverWith(h, runId, "https://code.example/acme/solar/pulls/4");
    expect(h.store.getRun(runId)?.pr_url).toBe("https://code.example/acme/solar/pulls/4");
    expect(h.orchestrator.evidence(runId).delivery).not.toHaveProperty("link_refused");
  });

  it("refuses a foreign link of a bound repo whose runner names a forge with an unknown change request form", () => {
    const h = new Harness();
    h.switchOn();
    const runId = toEvaluate(h, REMOTE, "acme/solar", undefined, "forgejo");
    expect(h.decisions(runId).at(-1)?.policy?.levels[0]).toMatchObject({ bound: true, bound_project: "github.com/acme/solar" });
    deliverWith(h, runId, "https://evil.example/phish/pull/1");
    expect(h.store.getRun(runId)).not.toHaveProperty("pr_url");
    expect(h.orchestrator.evidence(runId).delivery).toMatchObject({ link_refused: true });
  });

  it("refuses a link when the forge of workspace.prepared and of its repo_remote disagree", () => {
    const h = new Harness();
    const runId = toEvaluate(h, REMOTE, "acme/solar", undefined, "forgejo");
    deliverWith(h, runId, "https://github.com/acme/solar/pull/9");
    expect(h.store.getRun(runId)).not.toHaveProperty("pr_url");
    expect(h.orchestrator.evidence(runId).delivery).toMatchObject({ link_refused: true });
  });

  it("checks a link of a runner that reported no origin for the project and the form only", () => {
    const h = new Harness();
    const runId = toEvaluate(h, null, "group/solar", undefined, "gitlab");
    deliverWith(h, runId, "https://git.example.com/group/other/-/merge_requests/4");
    expect(h.store.getRun(runId)).not.toHaveProperty("pr_url");
    const kept = toEvaluate(h, null, "group/solar", undefined, "gitlab");
    deliverWith(h, kept, "https://git.example.com/group/solar/-/merge_requests/4");
    expect(h.store.getRun(kept)?.pr_url).toBe("https://git.example.com/group/solar/-/merge_requests/4");
  });

  it("never shows a link outside the run's project, whatever the runner sends and when (seeded random streams)", () => {
    let seed = 331;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return (seed >>> 12) % n;
    };
    const urls = ["https://github.com/acme/solar/pull/9", "https://evil.example/acme/solar/pull/9", "https://github.com/other/repo/pull/9", "javascript:alert(1)"];
    for (let n = 0; n < 60; n++) {
      const h = new Harness();
      h.switchOn();
      const runId = toEvaluate(h);
      for (let i = 0; i < 2 + next(8); i++) {
        const op = next(4);
        if (op === 0) h.emit(runId, { type: "delivery.finished", ok: next(4) !== 0, branch: "feature/GH-12", pr_url: urls[next(urls.length)] as string });
        else if (op === 1) h.emit(runId, { type: "delivery.finished", repo: "solar", ok: true, branch: "feature/GH-12", pr_url: urls[next(urls.length)] as string });
        else if (op === 2) h.emit(runId, { type: "stage.started", stage: "deliver" });
        else if (h.store.getRun(runId)?.state === "to_evaluate") {
          h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: "tree1" });
          h.take("run.deliver");
        }
        const run = h.store.getRun(runId);
        const pack = h.orchestrator.evidence(runId);
        for (const link of [run?.pr_url, pack.delivery?.pr_url, ...(pack.repos ?? []).map((r) => r.delivery?.pr_url)]) {
          if (link !== undefined) expect(link, `stream ${n} step ${i}`).toBe(urls[0]);
        }
      }
    }
  });
});

// A warning sign, not a proof: it matches names and a few spellings of reading the mode, so it misses for example
// `switch (mode)`, `decision["mode"]` or a caller acting on `checks.every`. The guarantee that nothing acts on the
// decision in shadow mode is the behavioural test above ("records automatic for a run that qualifies ..."). This list only makes a
// new reader of the decision show up in review.
describe("names of the decision in server and runner code (a warning sign)", () => {
  const sources = (pkg: string): string[] => sourceFiles(pkg).filter((path) => !basename(path).startsWith("test-support"));
  const ALLOWED: Record<string, string> = {
    "pipeline.ts": "computes the decision, records it as an event, and delivers the decided tree when the server may act on it",
    "automatic.ts": "checks a stored decision again before each step that acts on it",
    "facts.ts": "folds the stored event",
    "revert.ts": "reads the setting of now with the checks of the decision before it asks for the merge of a revert, and the limits of the stored decision",
    "base-merge.ts": "reads the place in the settings log that the first decision names",
    "delivery-numbers-db.ts": "reads the stored events for a report, through a read-only connection",
    "delivery-numbers.ts": "counts stored decisions for a report; no part of the server imports it",
    "evidence.ts": "copies the last decision into the evidence pack",
  };
  const NAMES = /autoDeliveryDecision|isAutomaticDecision|recordedAutomatic|delivery\.decided|delivery_decision|decided_in_stage|facts\.decision\b|deliveryDecided/;

  it("only the listed files name the decision, and none of them spells a common read of its mode", () => {
    const files = [...sources("server"), ...sources("runner")];
    expect(files.length).toBeGreaterThan(20);
    const naming = files.filter((path) => NAMES.test(readFileSync(path, "utf8"))).sort();
    expect(naming).toEqual(Object.keys(ALLOWED).map((name) => sourceFile("server", name)).sort());
    for (const path of naming) {
      const text = readFileSync(path, "utf8");
      expect([path, /\.mode\b|mode ===|=== "auto"|"auto" ===/.test(text)]).toEqual([path, false]);
    }
  });
});
