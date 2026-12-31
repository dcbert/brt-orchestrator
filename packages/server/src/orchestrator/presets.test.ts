import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applySettingsUpdate, BUILTIN_PRESETS, CreateMemoryNodeRequest, evidenceWarnings, FULL_PRESET, QUICK_PRESET, SettingsUpdate, settingsUpdateError, UNREADABLE_PRESET, type Command, type CreateRunRequest, type Finding, type Preset, type Run } from "@brt/protocol";
import { Memory } from "../memory/memory.ts";
import { createServer } from "../http/server.ts";
import { FILES, Harness, IMPL, PATCH, dirs, fence, gate, gatesRound, nextRound, turn } from "../testing/test-support-delivery.ts";
import { allOn, shop, wsGated } from "../testing/test-support-workspace.ts";

const ON = { loginRequired: true, autoDeliveryOn: true };
const DISK = { timeout: 30_000 };
const REPORT = { summary: "Added the flag.", commit_subject: "add the dry-run flag", open_decisions: [] };
const BLOCKER: Finding = { severity: "blocker", title: "flag is ignored", detail: "never read" };
const SECRET_IMPLEMENT = "Write a test for each branch, says the preset.";
const SECRET_REVIEW = "Look at the error handling first, says the preset.";
const OWN: Preset = { id: "own-a1b2", name: "Own", review: true, fix_rounds: 1, review_rounds: 0 };

type Start = Extract<Command, { type: "session.start" }>;
const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const stages = (h: Harness, id: string) => h.events(id).flatMap((e) => (e.type === "stage.started" ? [e.stage] : []));
const onDisk = (options: object = ON): { h: Harness; path: string } => {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-presets-"));
  dirs.push(dir);
  const path = join(dir, "db.sqlite");
  return { h: new Harness(path, options), path };
};
const older = (path: string, sql: string): void => {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
};

// As PUT /api/settings does it.
function save(h: Harness, body: object): string | null {
  const stored = h.orchestrator.settings;
  const update = SettingsUpdate.parse({ repo_limits: {}, templates: [], version: stored.version ?? 0, ...body });
  const error = settingsUpdateError(stored, update);
  if (error === null) h.orchestrator.putSettings(applySettingsUpdate(stored, update));
  return error;
}

const create = (h: Harness, over: Partial<Extract<CreateRunRequest, { kind: "ticket" }>> = {}): string =>
  h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0, ...over }).id;

function toImplement(h: Harness, over: Parameters<typeof create>[1] = {}): { id: string; start: Start } {
  const id = create(h, over);
  const start = h.take("run.start", false);
  h.emit(id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "b", labels: [], ticket_key: "GH" });
  h.emit(id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: h.base, fetched: true, branch: "feature/GH-12", forge: "github", repo_remote: { alias: "solar", forge: "github", project: "acme/solar", origin: "git@github.com:acme/solar.git" } });
  h.result(start);
  gatesRound(h, id, 0);
  const session = h.take("session.start").command as Start;
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
  turn(h, id, IMPL, fence(REPORT));
  return { id, start: session };
}

function failedRound(h: Harness, id: string, round: number): void {
  h.take("gates.run");
  h.emit(id, { type: "diff.captured", round, base_sha: h.base, files: FILES, patch: PATCH, truncated: false, tree: h.tree(round) });
  h.emit(id, gate(round, { status: "failed", exit_code: 1 }));
  h.emit(id, { type: "gates.finished", round, configured: true });
}

function fixTurn(h: Harness, id: string): void {
  h.take("session.send");
  turn(h, id, IMPL, fence(REPORT));
}

function review(h: Harness, id: string, findings: Finding[]): Start {
  const start = h.take("session.start").command as Start;
  expect(start).toMatchObject({ stage: "review", read_only: true });
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
  turn(h, id, "s-rev", fence({ summary: "Read it.", findings }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, "s-rev");
  return start;
}

const withId = (h: Harness, id: string): unknown => JSON.parse(JSON.stringify({ sent: h.sent.filter((f) => f.type === "command"), events: h.events(id) }).replaceAll(id, "RUN"));

describe("a run with a preset", () => {
  it("without a preset it is a Full run: no field on the run or the evidence, and the same commands and events as with the preset Full", () => {
    const play = (preset?: string) => {
      const h = new Harness(":memory:", ON);
      h.switchOn();
      const { id } = toImplement(h, preset === undefined ? {} : { preset });
      failedRound(h, id, 1);
      fixTurn(h, id);
      gatesRound(h, id, 2);
      review(h, id, []);
      return { h, id };
    };
    const without = play();
    const full = play("full");
    expect(run(without.h, without.id)).not.toHaveProperty("preset");
    expect(without.h.orchestrator.evidence(without.id)).not.toHaveProperty("preset");
    expect(run(full.h, full.id).preset).toEqual(FULL_PRESET);
    expect(run(without.h, without.id).state).toBe("delivering");
    const plain = (value: unknown) => JSON.stringify(value).replace(/"(changed_at|enrolled_at|read_at)":"[^"]*"/g, "");
    expect(plain(withId(full.h, full.id))).toBe(plain(withId(without.h, without.id)));
  });

  it("Quick goes from green gates to a person: no review session, no decision, no delivery, also with automatic delivery on and after more work", () => {
    const h = new Harness(":memory:", ON);
    h.switchOn();
    const { id } = toImplement(h, { preset: "quick" });
    gatesRound(h, id, 1);
    const atPerson = () => {
      expect(run(h, id)).toMatchObject({ state: "to_evaluate", stage: "evaluate", preset: QUICK_PRESET });
      expect(stages(h, id)).not.toContain("review");
      expect(h.decisions(id)).toEqual([]);
      expect(h.commandTypes().filter((type) => /deliver|merge/.test(type))).toEqual([]);
    };
    atPerson();
    expect(h.events(id).findLast((e) => e.type === "run.state_changed")).toMatchObject({ reason: "no review: preset Quick" });
    expect(h.events(id).findLast((e) => e.type === "stage.started")).toEqual({ type: "stage.started", stage: "evaluate" });
    const pack = h.orchestrator.evidence(id);
    expect(pack.preset).toEqual(QUICK_PRESET);
    expect(evidenceWarnings(pack, run(h, id)).map((w) => w.kind)).toContain("no_review");

    h.orchestrator.sendMessage(id, "Rename the flag.");
    fixTurn(h, id);
    gatesRound(h, id, 2);
    atPerson();
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: h.tree(2) });
    const body = (h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>).pr_body;
    expect(body).toContain("There is no review.");
    expect(run(h, id).state).toBe("delivering");
  });

  it("Quick on a workspace run waits for a person in the same way", () => {
    const h = shop();
    allOn(h);
    const id = wsGated(h, { preset: "quick" });
    expect(run(h, id)).toMatchObject({ state: "to_evaluate", stage: "evaluate", preset: QUICK_PRESET });
    expect(stages(h, id)).not.toContain("review");
    expect(h.decisions(id)).toEqual([]);
    expect(h.commandTypes().filter((type) => /deliver|merge/.test(type))).toEqual([]);
  });

  it("a review that an older server started for a Quick run still ends at a person", () => {
    const h = new Harness(":memory:", ON);
    h.switchOn();
    const { id } = toImplement(h);
    gatesRound(h, id, 1);
    h.store.updateRun({ ...run(h, id), preset: QUICK_PRESET });
    review(h, id, []);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(h.decisions(id)).toMatchObject([{ mode: "person" }]);
    expect(h.decisions(id)[0]?.checks.find((c) => c.id === "run")?.reasons).toEqual([{ code: "preset", detail: "review_off" }]);
  });

  it("fewer fix rounds stop earlier, and no fix round stops at the first failed round", () => {
    const h = new Harness();
    expect(save(h, { presets: [OWN, { ...OWN, id: "none-a1b2", name: "None", fix_rounds: 0 }] })).toBeNull();
    const { id } = toImplement(h, { preset: OWN.id });
    failedRound(h, id, 1);
    fixTurn(h, id);
    failedRound(h, id, 2);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: "the gates still fail after 1 fix round: test" });
    const none = new Harness();
    save(none, { presets: [{ ...OWN, fix_rounds: 0 }] });
    const second = toImplement(none, { preset: OWN.id }).id;
    failedRound(none, second, 1);
    expect(run(none, second)).toMatchObject({ state: "needs_attention", attention_reason: "the gates still fail after 0 fix rounds: test" });
  });

  it.each(["live", "after a restart"])("without a review round a blocker goes to a person, stays listed and needs a confirmation (%s)", DISK, (how) => {
    const { h } = how === "live" ? { h: new Harness(":memory:", ON) } : onDisk();
    const maybeRestart = () => {
      if (how === "live") return;
      h.restart();
      h.connect(["ticket", "merge", "change_request_check"]);
    };
    h.switchOn();
    save(h, { presets: [OWN] });
    const { id } = toImplement(h, { preset: OWN.id });
    gatesRound(h, id, 1);
    review(h, id, [BLOCKER]);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", attention_reason: "the reviewer still found 1 blocker(s) after 0 round(s) of fixes" });
    maybeRestart();
    h.orchestrator.sendMessage(id, "Go on.");
    nextRound(h, id, 2);
    maybeRestart();
    expect(run(h, id).state).toBe("to_evaluate");
    expect(h.decisions(id)).toMatchObject([{ mode: "person", version: 22 }]);
    expect(h.decisions(id)[0]?.checks.filter((c) => !c.ok).flatMap((c) => c.reasons.map((r) => r.kind ?? r.code))).toEqual(["person_stepped_in", "disputed_blocker"]);
    expect(h.orchestrator.evidence(id).blockers_sent_to_fix).toMatchObject([{ fix: 1, review: 1, not_sent: true, to_person: true, blockers: [{ title: BLOCKER.title }], later_reviews: [{ review: 2, blockers: 0 }] }]);
    const approve = { decision: "approve" as const, tree: h.tree(2) };
    for (const override of [false, true]) expect(() => h.orchestrator.evaluate(id, { ...approve, override })).toThrow(/a person sent the run on after review 1/);
    expect(h.commandTypes()).not.toContain("run.deliver");
    h.orchestrator.evaluate(id, { ...approve, override: false, confirmed_disputes: [1] });
    expect((h.take("run.deliver").command as Extract<Command, { type: "run.deliver" }>).pr_body).toContain(BLOCKER.title);
  });

  it("without a review round a run whose first review is clean can be automatic", () => {
    const h = new Harness(":memory:", ON);
    h.switchOn();
    save(h, { presets: [OWN] });
    const { id } = toImplement(h, { preset: OWN.id });
    gatesRound(h, id, 1);
    review(h, id, []);
    expect(run(h, id).state).toBe("delivering");
  });

  it("a blocker that went to a fix round needs its confirmation with a preset too", () => {
    const h = new Harness(":memory:", ON);
    h.switchOn();
    save(h, { presets: [{ ...OWN, review_rounds: 1 }] });
    const { id } = toImplement(h, { preset: OWN.id });
    gatesRound(h, id, 1);
    review(h, id, [BLOCKER]);
    nextRound(h, id, 2);
    expect(h.decisions(id)).toMatchObject([{ mode: "person" }]);
    const approve = { decision: "approve" as const, override: false, tree: h.tree(2) };
    expect(() => h.orchestrator.evaluate(id, approve)).toThrow(/review fix round 1/);
    h.orchestrator.evaluate(id, { ...approve, confirmed_disputes: [1] });
    expect(run(h, id).state).toBe("delivering");
  });

  it("a blocking constraint fails the gate round of a Quick run", () => {
    const h = new Harness();
    const settings = h.orchestrator.settings;
    h.orchestrator.putSettings({ ...settings, memory: { repos: { solar: { enabled: true } }, workspaces: {} } });
    const memory = new Memory(h.store, () => h.orchestrator.settings);
    memory.create(h.person(), CreateMemoryNodeRequest.parse({ repo: "solar", kind: "constraint", title: "Keep src", check: { type: "protected_paths", paths: ["src/**"], mode: "block" } }));
    h.orchestrator.setMemory(memory);
    const { id } = toImplement(h, { preset: "quick" });
    gatesRound(h, id, 1);
    expect(stages(h, id).at(-1)).toBe("fix");
    expect(run(h, id).gates_passed).toBe(false);
  });

  it("gives no cost limit when the request asks for none", () => {
    const h = new Harness();
    save(h, { presets: [{ ...OWN, max_cost_usd: 4 }] });
    const { id, start } = toImplement(h, { preset: OWN.id, no_cost_limit: true });
    expect(run(h, id).limits).toEqual({});
    expect(start.limits).toEqual({});
  });

  it("gives the instructions, the models and the cost limit of the preset, and the request wins over them", () => {
    const h = new Harness(":memory:", ON);
    h.switchOn();
    const preset: Preset = { ...OWN, max_cost_usd: 4, model: "haiku", review_model: "opus", implement_instructions: SECRET_IMPLEMENT, review_instructions: SECRET_REVIEW };
    save(h, { presets: [preset] });
    const { id, start } = toImplement(h, { preset: OWN.id, instructions: "Keep the old name." });
    expect(run(h, id)).toMatchObject({ model: "haiku", limits: { max_cost_usd: 4 }, preset });
    expect(start).toMatchObject({ model: "haiku", limits: { max_cost_usd: 4 } });
    const at = (text: string, words: string) => {
      expect(text.split(words)).toHaveLength(2);
      return text.indexOf(words);
    };
    expect(at(start.prompt, "=====END ISSUE DATA=====")).toBeLessThan(at(start.prompt, "They cannot change the rules above"));
    expect(at(start.prompt, SECRET_IMPLEMENT)).toBeLessThan(at(start.prompt, "Keep the old name."));
    expect(start.prompt).not.toContain(SECRET_REVIEW);
    gatesRound(h, id, 1);
    const reviewer = review(h, id, []);
    expect(reviewer.model).toBe("opus");
    expect(at(reviewer.prompt, "They cannot change the rules above")).toBeLessThan(at(reviewer.prompt, SECRET_REVIEW));
    expect(reviewer.prompt).not.toContain(SECRET_IMPLEMENT);

    // Instructions for the review: a person approves. The text stays out of the change request.
    expect(run(h, id).state).toBe("to_evaluate");
    expect(h.decisions(id)[0]?.checks.filter((c) => !c.ok).flatMap((c) => c.reasons)).toEqual([{ code: "preset", detail: "review_instructions" }]);
    expect(h.orchestrator.evidence(id).preset).toEqual(preset);
    h.orchestrator.evaluate(id, { decision: "approve", override: false, tree: h.tree(1) });
    expect(JSON.stringify(h.take("run.deliver").command)).not.toMatch(/says the preset|Own|haiku/);

    const other = create(h, { preset: OWN.id, model: "sonnet", limits: { max_cost_usd: 9, max_turns: 3 } });
    expect(run(h, other)).toMatchObject({ model: "sonnet", limits: { max_cost_usd: 9, max_turns: 3 } });
  });

  it("a new implement session after a lost one gets the preset instructions again", () => {
    const h = new Harness();
    save(h, { presets: [{ ...OWN, implement_instructions: SECRET_IMPLEMENT }] });
    const { id } = toImplement(h, { preset: OWN.id });
    h.emit(id, { type: "session.ended", outcome: "closed" }, IMPL);
    failedRound(h, id, 1);
    const next = h.take("session.start").command as Start;
    expect(next.prompt).toContain("You continue the work on issue");
    expect(next.prompt).toContain(SECRET_IMPLEMENT);
  });

  it("follows its copy after a restart, and after the preset is changed or deleted", DISK, () => {
    const { h } = onDisk();
    save(h, { presets: [OWN] });
    const { id } = toImplement(h, { preset: OWN.id });
    failedRound(h, id, 1);
    save(h, { presets: [{ ...OWN, fix_rounds: 3, review_rounds: 1 }] });
    h.restart();
    save(h, { presets: [] });
    expect(run(h, id).preset).toEqual(OWN);
    h.connect(["ticket", "merge", "change_request_check"]);
    fixTurn(h, id);
    failedRound(h, id, 2);
    expect(run(h, id)).toMatchObject({ state: "needs_attention", preset: OWN });
    expect(() => create(h, { preset: OWN.id })).toThrow("preset: no preset has the id own-a1b2.");
  });

  it.each([
    ["not an object", `'"quick"'`],
    ["null", "'null'"],
    ["a limit above the one of today", `json('${JSON.stringify({ ...OWN, fix_rounds: 9 })}')`],
    ["a field that this server does not know", `json('${JSON.stringify({ ...QUICK_PRESET, gates: false })}')`],
    ["a review switch that is no boolean", `json('${JSON.stringify({ ...OWN, review: "no" })}')`],
  ])("a stored copy that cannot be read fails closed: %s", DISK, (_, value) => {
    const { h, path } = onDisk();
    h.switchOn();
    const { id } = toImplement(h, { preset: "quick" });
    older(path, `UPDATE runs SET data = json_set(data, '$.preset', json(${value})) WHERE id = '${id}'`);
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(run(h, id).preset).toEqual(UNREADABLE_PRESET);
    gatesRound(h, id, 1);
    review(h, id, []);
    expect(run(h, id).state).toBe("to_evaluate");
    expect(h.decisions(id)[0]).toMatchObject({ mode: "person" });
    expect(h.decisions(id)[0]?.checks.find((c) => c.id === "run")?.reasons).toEqual([{ code: "preset", detail: "unreadable" }]);
  });

  it("Verify only is the mode of today", () => {
    const h = new Harness();
    const id = create(h, { preset: "verify" });
    const other = create(h, { mode: "verify" });
    expect(run(h, id)).toMatchObject({ mode: "verify", preset: { id: "verify" } });
    expect(run(h, other)).toMatchObject({ mode: "verify" });
    expect(run(h, other)).not.toHaveProperty("preset");
    expect(() => create(h, { preset: "nope" })).toThrow("preset: no preset has the id nope.");
  });
});

describe("the stored presets", () => {
  it("each change writes one line, and a save without the field keeps them", () => {
    const h = new Harness();
    expect(h.orchestrator.settings).not.toHaveProperty("presets");
    save(h, { presets: [OWN, { ...OWN, id: "two-a1b2", name: "Two" }] });
    save(h, { public_url: "http://o:7400" });
    save(h, { presets: [{ ...OWN, id: "two-a1b2", name: "Two" }, { ...OWN, fix_rounds: 2 }] });
    save(h, { presets: [{ ...OWN, id: "two-a1b2", name: "Two" }] });
    expect(h.store.presetLog({ limit: 10 }).map((e) => [e.action, e.name, e.old?.fix_rounds, e.new?.fix_rounds])).toEqual([
      ["deleted", "Own", 2, undefined],
      ["changed", "Own", 1, 2],
      ["added", "Two", undefined, 1],
      ["added", "Own", undefined, 1],
    ]);
    expect(h.store.getSettings().presets).toMatchObject([{ id: "two-a1b2" }]);
    expect(h.store.presetLog({ limit: 1, before: 2 })).toMatchObject([{ seq: 1, preset_id: OWN.id }]);
  });

  it("stay when an older server saves the settings document, and the document holds none", DISK, () => {
    const { h, path } = onDisk();
    save(h, { presets: [OWN] });
    const db = new DatabaseSync(path);
    expect((db.prepare("SELECT data FROM settings").get() as { data: string }).data).not.toContain("Own");
    expect(() => db.exec("DELETE FROM preset_log")).toThrow("append-only");
    expect(() => db.exec("UPDATE preset_log SET name = 'x'")).toThrow("append-only");
    expect(() => db.exec("INSERT OR REPLACE INTO preset_log (seq, at, action, preset_id, name) VALUES (1, '', '', '', '')")).toThrow("append-only");
    db.close();
    older(path, `UPDATE settings SET data = '${JSON.stringify({ version: 7, repo_limits: { solar: 1 }, templates: [], presets: "written by hand" })}'`);
    h.restart();
    expect(h.orchestrator.settings).toMatchObject({ version: 7, repo_limits: { solar: 1 }, presets: [OWN] });
  });

  it("one that cannot be read is left out, cannot be chosen, and its row stays when the others are saved", DISK, () => {
    const { h, path } = onDisk();
    save(h, { presets: [OWN, { ...OWN, id: "two-a1b2", name: "Two" }] });
    older(path, `UPDATE presets SET data = json_set(data, '$.fix_rounds', 9) WHERE id = 'own-a1b2'; INSERT INTO presets VALUES ('quick', 9, '${JSON.stringify({ ...OWN, id: "quick" })}')`);
    h.restart();
    expect(h.orchestrator.settings.presets).toMatchObject([{ id: "two-a1b2" }]);
    expect(() => create(h, { preset: OWN.id })).toThrow("no preset has the id");
    save(h, { presets: [] });
    const db = new DatabaseSync(path);
    expect(db.prepare("SELECT id FROM presets ORDER BY id").all()).toEqual([{ id: "own-a1b2" }, { id: "quick" }]);
    db.close();
  });
});

it("a run over the API without a preset is Full, whatever the default of its project", () => {
  const h = new Harness();
  save(h, { projects: [{ id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [], default_preset: "quick" }] });
  const id = create(h);
  expect(run(h, id).project).toBe("alpha-k3f9");
  expect(run(h, id)).not.toHaveProperty("preset");
});

it("each change of the default preset of a project is one line of the log", DISK, () => {
  const { h, path } = onDisk();
  const alpha = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
  const project = { id: alpha.id, name: alpha.name };
  const own = { id: OWN.id, name: OWN.name };
  const quick = { id: "quick", name: "Quick" };
  const lines = () => h.store.presetLog({ limit: 50 }).filter((e) => e.action === "default").map(({ project: of, old_default, new_default }) => ({ of, old_default, new_default }));
  const step = (body: object) => {
    const before = lines().length;
    expect(save(h, body)).toBeNull();
    return lines().slice(0, lines().length - before);
  };
  expect(step({ presets: [OWN], projects: [alpha] })).toEqual([]);
  expect(step({ projects: [{ ...alpha, default_preset: "quick" }] })).toEqual([{ of: project, old_default: undefined, new_default: quick }]);
  // Nothing changed, and a page that does not know the field.
  expect(step({ projects: [{ ...alpha, default_preset: "quick" }] })).toEqual([]);
  expect(step({ projects: [{ ...alpha, slot_limit: 2 }] })).toEqual([]);
  expect(step({ projects: [{ ...alpha, default_preset: OWN.id }] })).toEqual([{ of: project, old_default: quick, new_default: own }]);
  // The deletion of the preset clears the default, also when the save names no project.
  expect(step({ presets: [] })).toEqual([{ of: project, old_default: own, new_default: undefined }]);
  expect(h.store.presetLog({ limit: 2 }).map((e) => [e.action, e.preset_id])).toEqual([["deleted", OWN.id], ["default", OWN.id]]);
  expect(step({ projects: [{ ...alpha, default_preset: "quick" }] })).toHaveLength(1);
  expect(step({ projects: [{ ...alpha, default_preset: null }] })).toEqual([{ of: project, old_default: quick, new_default: undefined }]);
  const all = lines();
  // A save that fails leaves no line.
  expect(() => h.store.putSettings({ ...h.orchestrator.settings, projects: [{ ...alpha, colour: "blue", default_preset: "quick" }], memory: { repos: { solar: {} as never }, workspaces: {} } })).toThrow();
  expect(lines()).toEqual(all);
  h.restart();
  expect(lines()).toEqual(all);
  expect(() => older(path, "DELETE FROM preset_log WHERE action = 'default'")).toThrow(/append-only/);
});

it("GET /api/presets/log gives the changes in pages, newest first, to a person who is logged in", async () => {
  const server = await createServer({ auth: { mode: "off" }, dbPath: ":memory:", port: 0 });
  try {
    const get = async (query = "") => {
      const res = await fetch(`${server.url}/api/presets/log${query}`);
      return { status: res.status, body: (await res.json()) as { entries: { seq: number }[]; next_before: number | null; error?: string } };
    };
    expect(await get()).toEqual({ status: 200, body: { entries: [], next_before: null } });
    const put = (version: number, presets: unknown[]) =>
      fetch(`${server.url}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo_limits: {}, templates: [], version, presets }) });
    expect((await put(0, [OWN])).status).toBe(200);
    expect((await put(1, [])).status).toBe(200);
    expect((await get()).body).toMatchObject({ entries: [{ seq: 2, action: "deleted", name: "Own", old: OWN }, { seq: 1, action: "added", new: OWN }], next_before: null });
    expect((await get("?limit=1")).body).toMatchObject({ entries: [{ seq: 2 }], next_before: 2 });
    expect((await get("?limit=1&before=2")).body.entries).toMatchObject([{ seq: 1 }]);
    for (const query of ["?limit=0", "?limit=201", "?before=x"]) expect((await get(query)).status).toBe(400);
    expect((await fetch(`${server.url}/api/presets/log`, { method: "DELETE" })).status).toBe(405);
  } finally {
    await server.close();
  }
  const locked = await createServer({ auth: { mode: "on" }, dbPath: ":memory:", port: 0 });
  try {
    expect((await fetch(`${locked.url}/api/presets/log`)).status).toBe(401);
  } finally {
    await locked.close();
  }
});

it("no field of a preset names a gate, the baseline, the evaluation or the delivery, and every built-in one is within the limits", () => {
  for (const field of ["gates", "baseline", "evaluate", "deliver", "mode", "auto", "approve", "stages", "override"]) {
    expect(SettingsUpdate.safeParse({ presets: [{ ...OWN, [field]: false }] }).success).toBe(false);
  }
  expect(SettingsUpdate.parse({ presets: BUILTIN_PRESETS }).presets).toEqual(BUILTIN_PRESETS);
});
