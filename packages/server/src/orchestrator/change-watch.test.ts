import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunnerFrame, RunNotification, Settings, applySettingsUpdate, type ChangeFacts } from "@brt/protocol";
import { DELIVERING, Harness, dirs, toEvaluate } from "../testing/test-support-delivery.ts";
import { CAPABLE, crOf, linkOf, run, shop, wsDecision, wsDelivered, treeOf, SHOP } from "../testing/test-support-workspace.ts";
import { Store } from "../store/store.ts";

const DISK = { timeout: 30_000 };
const HOOK = "https://hooks.example.org/brt";
const WELL: ChangeFacts = { mergeable: "yes", changes_requested: 0, comments: 2 };

type Report = Extract<RunnerFrame, { type: "pr.status" }>;
const report = (h: Harness, id: string, over: object): void => h.orchestrator.runnerPrStatus("m1", RunnerFrame.parse({ type: "pr.status", run_id: id, state: "open", checks: "passing", facts: WELL, ...over }) as Report);
const settled = () => new Promise((resolve) => setImmediate(resolve));

const dbPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-watch-"));
  dirs.push(dir);
  return join(dir, "db.sqlite");
};

function delivered(path?: string, notice: boolean | "unset" = true): { h: Harness; id: string; sent: RunNotification[] } {
  const sent: RunNotification[] = [];
  const h = new Harness(path, { loginRequired: true, notify: async (_url, n) => void sent.push(n) });
  const id = toEvaluate(h);
  h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: h.tree(1) });
  h.take("run.deliver");
  h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "c0ffee", pr_url: "https://github.com/acme/solar/pull/13" });
  expect(run(h, id).state).toBe("delivered");
  h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: HOOK, ...(notice === "unset" ? {} : { change_request_notice: notice }) });
  return { h, id, sent };
}

describe("the facts of a delivered change request", () => {
  it("mark a run that needs a look, and change nothing else of it", () => {
    const { h, id } = delivered();
    const { state, updated_at, waits_since } = run(h, id);
    const events = h.events(id).length;
    const acts = h.commandTypes().filter((type) => DELIVERING.test(type)).length;
    const facts = { failing_checks: ["<img src=x>"], mergeable: "conflict", changes_requested: 1, comments: 3 };
    report(h, id, { checks: "failing", facts });
    expect(run(h, id)).toMatchObject({ pr_facts: facts, pr_look: ["checks", "conflict", "changes_requested"], state, updated_at });
    expect(run(h, id).waits_since).toBe(waits_since);
    expect(h.events(id)).toHaveLength(events);
    expect(h.commandTypes().filter((type) => DELIVERING.test(type))).toHaveLength(acts);

    report(h, id, {});
    expect(run(h, id).pr_facts).toEqual(WELL);
    expect(run(h, id)).not.toHaveProperty("pr_look");
    report(h, id, { checks: "failing" });
    report(h, id, { state: "merged", checks: "failing", facts: undefined });
    for (const field of ["pr_facts", "pr_look"]) expect(run(h, id)).not.toHaveProperty(field);
  });

  it("never read unknown checks as passed or as failed", async () => {
    const { h, id, sent } = delivered();
    report(h, id, { checks: undefined, checks_unknown: "no_access" });
    expect(run(h, id)).toMatchObject({ pr_state: "open", pr_checks_unknown: "no_access" });
    for (const field of ["pr_checks", "pr_look"]) expect(run(h, id)).not.toHaveProperty(field);
    report(h, id, { checks: "failing" });
    expect(run(h, id)).not.toHaveProperty("pr_checks_unknown");
    // A failure that was read stays a reason until a read says otherwise; the checks themselves are not known.
    report(h, id, { checks: undefined, checks_unknown: "not_read" });
    expect(run(h, id)).toMatchObject({ pr_checks_unknown: "not_read", pr_look: ["checks"] });
    expect(run(h, id)).not.toHaveProperty("pr_checks");
    report(h, id, { state: "merged", checks: undefined, checks_unknown: "no_access" });
    expect(run(h, id)).toMatchObject({ pr_state: "merged", pr_checks_unknown: "no_access" });
    await settled();
    expect(sent).toHaveLength(1);
  });

  it("are absent for an older runner, whose failing checks still give the mark", () => {
    const { h, id } = delivered();
    report(h, id, { checks: "failing", facts: undefined });
    expect(run(h, id).pr_look).toEqual(["checks"]);
    expect(run(h, id)).not.toHaveProperty("pr_facts");
  });

  it("are not taken for a run that is not delivered or from another machine", () => {
    const h = new Harness();
    const id = toEvaluate(h);
    report(h, id, { checks: "failing" });
    const other = delivered();
    other.h.orchestrator.runnerPrStatus("m2", { type: "pr.status", run_id: other.id, state: "open", checks: "failing" });
    for (const r of [run(h, id), run(other.h, other.id)]) expect(r).not.toHaveProperty("pr_look");
  });

  it("belong to one change request of a workspace run", async () => {
    const sent: RunNotification[] = [];
    const h = shop({ loginRequired: true, notify: async (_url, n) => void sent.push(n) }, CAPABLE);
    const id = wsDecision(h);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, trees: SHOP.map((repo) => ({ repo, tree: treeOf(repo) })) });
    wsDelivered(h, id);
    expect(run(h, id).state).toBe("delivered");
    h.orchestrator.putSettings({ ...h.orchestrator.settings, webhook_url: HOOK, change_request_notice: true });
    report(h, id, { repo: "acme/web", checks: "failing", facts: { ...WELL, failing_checks: ["build"] } });
    report(h, id, { repo: "acme/api" });
    expect(crOf(h, id, "web")).toMatchObject({ url: linkOf("web"), look: ["checks"], facts: { failing_checks: ["build"] } });
    expect(crOf(h, id, "api")).toMatchObject({ facts: WELL });
    expect(crOf(h, id, "api")).not.toHaveProperty("look");
    expect(run(h, id)).not.toHaveProperty("pr_look");
    await settled();
    expect(sent.map((n) => [n.type, n.reason])).toEqual([["run.change_request", "Repo web: The pull request needs a look: checks fail."]]);
  });
});

describe("the notice of a change request that needs a look", () => {
  it("goes out once until the mark is gone and comes back, in fixed words without text of the forge", async () => {
    const { h, id, sent } = delivered();
    const bad = { checks: "failing", facts: { ...WELL, failing_checks: ["SECRET <b>check</b>"] }, comment_text: "SECRET", other_base: "SECRET" };
    report(h, id, {});
    report(h, id, bad);
    report(h, id, bad);
    report(h, id, { ...bad, facts: { ...WELL, mergeable: "conflict" } });
    await settled();
    expect(sent).toHaveLength(1);
    expect(RunNotification.parse(sent[0])).toMatchObject({ type: "run.change_request", reason: "The pull request needs a look: checks fail.", run: { id, state: "delivered", pr_url: "https://github.com/acme/solar/pull/13" } });
    expect(JSON.stringify(sent)).not.toContain("SECRET");
    expect(JSON.stringify(run(h, id))).not.toContain("comment_text");

    report(h, id, {});
    report(h, id, bad);
    await settled();
    expect(sent).toHaveLength(2);
  });

  it("is not sent again while the forge works out whether there is a conflict", async () => {
    const { h, id, sent } = delivered();
    for (const mergeable of ["conflict", "unknown", "conflict"]) report(h, id, { facts: { ...WELL, mergeable } });
    await settled();
    expect(sent).toHaveLength(1);
    expect(run(h, id)).toMatchObject({ pr_look: ["conflict"], pr_facts: { mergeable: "conflict" } });
  });

  it("is not sent again after a restart", DISK, async () => {
    const { h, id, sent } = delivered(dbPath());
    report(h, id, { checks: "failing" });
    h.restart();
    h.connect(CAPABLE);
    expect(h.orchestrator.settings.change_request_notice).toBe(true);
    report(h, id, { checks: "failing" });
    await settled();
    expect(sent.map((n) => n.type)).toEqual(["run.change_request"]);
    report(h, id, {});
    report(h, id, { checks: "failing" });
    await settled();
    expect(sent).toHaveLength(2);
  });

  it("is off by default, and switching it on does not announce an old mark", async () => {
    const { h, id, sent } = delivered(":memory:", "unset");
    report(h, id, { checks: "failing" });
    h.orchestrator.putSettings({ ...h.orchestrator.settings, change_request_notice: true });
    report(h, id, { checks: "failing" });
    await settled();
    expect(sent).toEqual([]);
  });
});

describe("the switch", () => {
  it("is kept when an older server rewrites the settings document without it, and after the next upgrade", DISK, () => {
    const path = dbPath();
    const store = new Store(path);
    expect(store.getSettings()).not.toHaveProperty("change_request_notice");
    store.putSettings({ ...store.getSettings(), change_request_notice: true });
    store.close();
    const raw = new DatabaseSync(path);
    expect((raw.prepare("SELECT data FROM settings").get() as { data: string }).data).not.toContain("change_request_notice");
    raw.prepare("UPDATE settings SET data = ?").run(JSON.stringify({ repo_limits: { alpha: 1 }, templates: [], version: 9 }));
    raw.close();
    const again = new Store(path);
    expect(again.getSettings()).toMatchObject({ version: 9, change_request_notice: true });
    again.putSettings({ ...again.getSettings(), change_request_notice: false });
    expect(again.getSettings().change_request_notice).toBe(false);
    again.close();
  });

  it("stays when a page that does not know it saves", () => {
    const stored = Settings.parse({ change_request_notice: true });
    expect(applySettingsUpdate(stored, { repo_limits: {}, templates: [] }).change_request_notice).toBe(true);
    expect(applySettingsUpdate(stored, { repo_limits: {}, templates: [], change_request_notice: false }).change_request_notice).toBe(false);
  });
});

