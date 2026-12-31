import { readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { autoDeliveryDecision, DECISION_CHECKS, WARNING_KINDS, type AutoDeliveryRepo, type AutoDeliverySettings, type BindingCandidate, type DeliveryDecision } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { sourceFile } from "@brt/testkit/sources";
import { CHECK_LABEL, decisionView, REASON_TEXT, reasonText, WARNING_WORDS } from "./decision.ts";
import { markState, markText, markWords, modeWords, runSummary, sectionWords, type Target } from "./model.ts";
import { bindingChanges } from "./settings-model.ts";
import { cleanText, cutText } from "./text.ts";

// The isolates around a value inside a sentence are invisible; the expectations below leave them out.
const plain = (s: string | null) => (s ?? "").replace(/[\u2068\u2069]/g, "");

const at = "2026-12-20T10:00:00.000Z";
const actor = { login: "3f9a0c21", name: "Ann" };
const project = { forge: "github" as const, host: "github.com", path: "acmeco/solar" };
const bound = (over: Partial<AutoDeliveryRepo> = {}): AutoDeliveryRepo => ({
  enabled: true,
  max_changed_lines: 400,
  max_files: 15,
  protected_paths: [],
  merge_method: "squash",
  changed_at: at,
  changed_by: actor,
  binding: { project, machines: [{ id: "m1", enrolled_at: at }] },
  ...over,
});
const settings = (over: Partial<AutoDeliverySettings> = {}): AutoDeliverySettings => ({ repos: {}, workspaces: {}, ...over });
const repo = (name: string): Target => ({ scope: "repo", name });
const ws = (name: string): Target => ({ scope: "workspace", name });

describe("the mark", () => {
  it("is absent while nothing is switched on, and counts as on only entries that are bound with a machine", () => {
    expect(markState(undefined, true)).toEqual({ kind: "none" });
    expect(markState(settings({ repos: { a: bound({ enabled: false }) } }), true).kind).toBe("none");
    expect(markState(settings({ repos: { a: bound() } }), true)).toEqual({ kind: "on", repos: 1, workspaces: 0 });
    expect(markText(markState(settings({ repos: { a: bound(), b: bound() }, workspaces: { w: { enabled: true, changed_at: at, changed_by: actor, binding: { machines: [{ id: "m1", enrolled_at: at }] } } } }), true))).toBe(
      "Automatic delivery: on for 2 repos and 1 workspace",
    );
  });

  it("stays, quieter, for an entry that is switched on but does not count, so the stop is offered", () => {
    const unbound = bound();
    delete unbound.binding;
    expect(markState(settings({ repos: { a: unbound } }), true)).toEqual({ kind: "inactive", repos: 1, workspaces: 0, why: "not bound" });
    expect(markText(markState(settings({ repos: { a: unbound } }), true))).toBe("Automatic delivery is on for 1 repo (not active: not bound)");
    expect(markText(markState(settings({ repos: { a: unbound, b: bound({ binding: { project, machines: [] } }) } }), true))).toBe(
      "Automatic delivery is on for 2 repos (not active: not bound, no machine bound)",
    );
    expect(markText(markState(settings({ repos: { a: bound() } }), false))).toBe("Automatic delivery is on for 1 repo (not active: no login)");
    expect(markState(settings({ repos: { a: unbound, b: bound() } }), true)).toEqual({ kind: "on", repos: 1, workspaces: 0 });
  });

  it("says stopped whatever is on", () => {
    expect(markText(markState(settings({ stopped: { at, by: actor } }), true))).toBe("Automatic delivery stopped");
    expect(markText(markState(settings({ repos: { a: bound() }, stopped: { at, by: { env: "BRT_AUTO_DELIVERY" } } }), true))).toBe("Automatic delivery stopped by the server");
  });
});

describe("untrusted text", () => {
  it("drops control, bidi and zero-width characters and cuts a long value", () => {
    expect(cleanText("host\u202Eevil\u200B\u2066x\u0007")).toBe("hostevilx");
    const long = cutText(`${"a".repeat(5000)}\u202E`, 40);
    expect(long).toMatchObject({ cut: true });
    expect(Array.from(long.shown)).toHaveLength(40);
    expect(long.full).toHaveLength(5000);
    expect(cutText("atlas", 40)).toEqual({ shown: "atlas", cut: false, full: "atlas" });
  });
});

describe("the New run summary line", () => {
  const on = settings({ repos: { solar: bound(), web: bound() }, workspaces: { work: { enabled: true, changed_at: at, changed_by: actor, binding: { machines: [{ id: "m1", enrolled_at: at }] } } } });
  it.each([
    ["nothing on anywhere", settings(), [repo("solar")], null],
    ["another repo on", settings({ repos: { web: bound() } }), [repo("solar")], "A person approves this run."],
    ["the repo on", on, [repo("solar")], "On for repo solar. Shadow mode: every run waits for you. The server records whether this run would qualify."],
    ["workspace off, repo on", settings({ repos: { solar: bound() } }), [ws("work"), repo("solar")], "On for repo solar, but workspace work requires a person. A person approves this run."],
    ["workspace on, a repo off", settings({ repos: { solar: bound() }, workspaces: on.workspaces }), [ws("work"), repo("solar"), repo("api")], "On for repo solar and workspace work, but repo api requires a person. A person approves this run."],
    ["all levels on", on, [ws("work"), repo("solar"), repo("web")], "On for repos solar and web and workspace work. Shadow mode: every run waits for you. The server records whether this run would qualify."],
    ["stopped", settings({ repos: { solar: bound() }, stopped: { at, by: actor } }), [repo("solar")], "Automatic delivery is stopped. A person approves this run."],
    ["no level (verify only)", on, [], "A person approves this run."],
  ] as const)("%s", (_name, s, levels, text) => {
    expect(runSummary(s, true, levels)).toBe(text);
  });
});

describe("the reasons of a decision", () => {
  const ctx = { fileName: (_repo: string | undefined, index: number) => (index === 0 ? "pyproject.toml" : undefined) };

  // The codes of the decision code, read from its source: every code there has a sentence here, and no sentence is
  // for a code that no longer exists. A few literals on the same lines are values, not codes.
  it("has a sentence for every code the decision code writes, and none more", () => {
    const source = ["delivery-decision", "project-level"].map((file) => readFileSync(sourceFile("protocol", `${file}.ts`), "utf8")).join("\n");
    const NOT_CODES = new Set(["env", "unreadable", "lines", "person"]);
    const codes = new Set(
      source
        .split("\n")
        .filter((line) => line.includes("code:"))
        .flatMap((line) => [...line.slice(line.indexOf("code:")).matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string))
        .filter((code) => !NOT_CODES.has(code)),
    );
    expect(codes.size).toBeGreaterThan(30);
    expect([...codes].sort()).toEqual(Object.keys(REASON_TEXT).sort());
  });

  it("names every check and every warning kind", () => {
    expect(Object.keys(CHECK_LABEL).sort()).toEqual([...DECISION_CHECKS].sort());
    expect(Object.keys(WARNING_WORDS).sort()).toEqual([...WARNING_KINDS].sort());
  });

  it("shows a code or a kind from a newer server as such, never as nothing", () => {
    expect(plain(reasonText({ code: "from_a_newer_server" }, ctx))).toBe("Other reason (from_a_newer_server).");
    expect(plain(reasonText({ code: "warning", kind: "new_kind" }, ctx))).toBe("Open warning: other warning (new_kind).");
    expect(plain(reasonText({ code: "machine_not_bound", level: "repo", name: "solar", detail: "new_detail" }, ctx))).toBe("Not bound for repo solar: other (new_detail).");
  });

  it("gives values, limits, repos and file paths", () => {
    expect(plain(reasonText({ code: "too_many_lines", value: 612, limit: 400 }, ctx))).toBe("Size: 612 changed lines, limit 400.");
    expect(plain(reasonText({ code: "protected_path", file: 0, glob: "pyproject.toml", repo: "web" }, ctx))).toBe("Repo web: pyproject.toml matches the protected path pyproject.toml.");
    expect(plain(reasonText({ code: "symlink", file: 3 }, ctx))).toBe("file 4 of the change is a symbolic link.");
  });
});

describe("the result of a decision", () => {
  const checks = DECISION_CHECKS.map((id) => ({ id, ok: true, reasons: [] }));
  const decision = (over: Partial<DeliveryDecision>): DeliveryDecision => ({ mode: "auto", shadow: true, version: 2, checks, ...over });

  it("is read only through isAutomaticDecision, with the stopping checks first", () => {
    expect(decisionView(decision({})).kind).toBe("would_qualify");
    const failing = checks.map((c) => (c.id === "size" ? { ...c, ok: false, reasons: [{ code: "too_many_files", value: 20, limit: 15 }] } : c));
    // A record that says auto while a check failed is not a result of "automatic".
    const view = decisionView(decision({ checks: failing }));
    expect(view).toMatchObject({ kind: "person", stops: 1 });
    expect(view.kind !== "error" && view.checks[0]?.id).toBe("size");
    expect(decisionView(decision({ checks: checks.slice(1) })).kind).toBe("person");
    expect(decisionView(decision({ mode: "person", checks: [], error: "TypeError" }))).toEqual({ kind: "error", error: "TypeError" });
  });

  it("reads a decision of the real decision function", () => {
    const result = autoDeliveryDecision({
      run: { kind: "ticket", repo: "solar" },
      pack: { run_id: "r", gates_configured: true, rounds: [], gates_passed: false, changed_during_gates: [], fix_rounds: 0, report_problems: [], report_problem_details: [], policy_denials: [] },
      person_acted: false,
      policy: { settings: undefined, login_required: true, place: { machine: undefined, projects: [] }, projects: [] },
      runner: { online: true, can_merge: false },
    });
    const view = decisionView({ ...result, shadow: true });
    expect(view.kind).toBe("person");
    const ctx = { fileName: () => undefined };
    for (const c of result.checks) for (const r of c.reasons) expect(reasonText(r, ctx)).not.toMatch(/^Other reason/);
  });
});

describe("binding changes", () => {
  const candidate = (bind: BindingCandidate["bind"]): BindingCandidate => ({ scope: "repo", name: "solar", machines: [], bind });
  it("names what differs between what was shown and what is offered now", () => {
    const seen = candidate({ project, machines: [{ id: "m1", enrolled_at: at }] });
    expect(bindingChanges(seen, seen)).toEqual([]);
    expect(
      bindingChanges(seen, candidate({ project: { ...project, path: "acmeco/other" }, machines: [{ id: "m1", enrolled_at: "2026-12-21T00:00:00.000Z" }, { id: "m2", enrolled_at: at }] })).map(plain),
    ).toEqual(["forge project: github.com/acmeco/solar before, github.com/acmeco/other now", "machine m1 was enrolled again", "machine m2 can be bound now"]);
    expect(bindingChanges(seen, candidate(null))).toContain("nothing can be bound now");
  });
});

// Every string and every JSX text of the feature that names delivery or merging without a person must be on the list
// below: a new sentence fails here until someone has read it and decided that it is true. A sentence that is true only
// while the server acts on decisions belongs in the ACTING words of model.ts, which shadow mode never shows.
describe("the words about delivery without a person", () => {
  const files = [
    ...readdirSync(new URL(".", import.meta.url))
      .filter((f) => /\.tsx?$/.test(f) && !f.includes(".test."))
      .map((f) => `auto-delivery/${f}`),
    ...readdirSync(new URL("../ui/auto-delivery", import.meta.url))
      .filter((f) => /\.tsx?$/.test(f) && !f.includes(".test."))
      .map((f) => `ui/auto-delivery/${f}`),
    ...["NewRun.tsx", "RunsPanel.tsx", "TopBar.tsx"].map((name) => relative(fileURLToPath(new URL("..", import.meta.url)), sourceFile("web", name))),
  ];
  const DANGER = /without a person|automatic(ally)?\b|auto-?merg|auto[- ]?deliver|\bmerg(e|es|ed|ing)\b/i;
  const fragments = (source: string): string[] => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const strings = [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1] ?? m[2] ?? "");
    const jsx = [...code.matchAll(/>([^<>{}]*[A-Za-z][^<>{}]*)(?=[<{])/g)].map((m) => m[1] ?? "");
    return [...strings, ...jsx]
      .map((t) => t.replace(/\s+/g, " ").trim())
      .filter((t) => t.includes(" ") && !/=>|!==|;|^`|\$$/.test(t) && DANGER.test(t));
  };
  const ALLOWED = new Set<string>([
    "The run waits for you two times: for the plan, and for the change. It is not delivered automatically.",
    "BRT merged this change automatically, but not as expected. ${NOT_KNOWN_WHERE}",
    "Automatic delivery is on for ${onFor(mark)} (not active: ${mark.why})",
    "Automatic delivery: on for ${onFor(mark)}",
    "Automatic delivery is on for ${onFor(mark)}, but not active (${mark.why}): every run waits for you.",
    "Automatic delivery is on for ${onFor(mark)}, but every run waits for you.",
    "Automatic delivery is on for ${onFor(mark)} in shadow mode: every run waits for you.",
    "Automatic delivery: the state is not known while the page reconnects.",
    // Only for a merge that the runner proved (cleanMerge).
    "BRT merged this change into the default branch. The runner said so only after the server had stopped waiting for it.",
    "BRT merged an earlier change of this run into the default branch. The runner said so only after the server had stopped waiting for it.",
    "Merged by BRT",
    "BRT merged this change automatically into ${branchName(run.merge.other_base)}, not the base branch that the run started from. Look at that branch on the forge.",
    "It was merged into ${branchName(run.merge.other_base)}, not the base branch that the run started from. Look at that branch on the forge.",
    "BRT asked for an automatic merge and does not know whether it happened. Check the ${long} on the forge.",
    "An earlier change of this run was merged automatically, but not as expected. ${NOT_KNOWN_WHERE}",
    "An earlier change of this run was merged automatically into ${branchName(run.earlier_merge.other_base)}, not the base branch that the run started from. Look at that branch on the forge.",
    "An earlier change of this run may have been merged automatically. Check the default branch on the forge.",
    "BRT merged nothing. Check the ${long} on the forge.",
  "BRT merged nothing. The ${long} had a commit that BRT did not make when BRT last looked, so the delivered commit was not the last one there. Check the ${long} on the forge.",
    "BRT merged nothing. The ${long} was closed on the forge without a merge.",
    "The ${long} is merged on the forge. It is not known whether BRT or a person merged it.${personInto}",
    "BRT merged nothing into the base branch. Check the ${long} on the forge.",
    "The ${long} is merged on the forge. BRT asked for an automatic merge and does not know whether that merged it or a person did.",
    "The ${long} was closed on the forge without a merge.",
    "The ${long} was open, and not merged, when the forge was last read.",
    "BRT asked for an automatic merge and got no clear answer.",
    "BRT did not merge this change. The ${long} was merged on the forge.${personInto}",
    "Delivered automatically",
    "Merged, not as expected",
    "May be merged",
    "Merge refused",
    "Merge stopped",
    "Earlier change merged",
    "Earlier change merged into another branch",
    "Merged into another branch",
    "Earlier change may be merged",
    "Merge commit",
    // The base branch moved: every sentence says that the new base went into the run branch.
    "The base branch moved during the delivery: BRT merged the new base into the run branch ${count} ${count === 1 ? \"time\" : \"times\"}.${after}",
    // A second delivery that the runner stopped: it says which commit was delivered.
    "The ${long} has the commit ${stop.commit.slice(0, 7)}, which BRT delivered before${stop.merged === true ? \", and that commit is merged\" : \"\"}. ${made} ${where}, and is not part of what was delivered.",
    "Automatic: every check passed again",
    "The runner merges the new base into the run branch",
    "New base merged into the run branch",
    "New base not merged into the run branch",
    "By a person, after this base merge. Later gate rounds and the decision are also about that work.",
    "No answer from the runner: it is not known whether the new base is in the run branch",
    "The runner merges the new base into the run branch, in its own workspace. That puts nothing on the base branch. Every check then runs again, on the change of this run alone, unless the run was left to a person first.",
    "Automatic delivery was stopped, or switched off for the repo, the machine or a project of the run, after the base branch moved: a person approves, also when it was started again.",
    "The merge method of the repo changed after the first decision of this delivery.",
    "${fileText(r, ctx)} was not part of the change before the new base was merged into the run branch.",
    "Last ${AUTO_DELIVERY_LIMITS.deliveries} automatic deliveries",
    "Last automatic deliveries of ${repo}",
    "Automatic delivery is stopped. Every run waits for you.",
    "The switches below keep their state. The server merges nothing now.",
    "A setting per repo and workspace. While it is stopped, or without login, the server merges nothing. Off by default. Any person who can open this page can switch it.",
    "On for ${levelWords(on)}, but the server merges only on GitHub now. A person approves this run.",
    "The merge method of the repo is rebase, and the runner does not merge that way yet: a person approves.",
    "The repo is on GitLab, and merging there is not verified yet: a person approves.",
    "The runner cannot merge on the forge of the repo: a person approves.",
    "The server only records whether a run would qualify for delivery without a person, and every run waits for you. Off by default. Any person who can open this page can switch it.",
    "Now, in shadow mode, nothing changes for a run: the server only records what it would decide, and every run waits for you. Once the operator ends shadow mode (BRT_AUTO_DELIVERY=on), a change of this repo that passes every check is merged without a person, and a merge may start a deployment of this repo.",
    "Nothing merges in shadow mode, so nothing uses it yet.",
    "The server merges without a person: a run that passes every check is delivered and merged.",
    "Runs that pass every check are merged without a person.",
    "Merges without a person",
    "A ticket run of a repo that is switched on is delivered and merged without a person when every check passes. Every other run waits for you. Off by default. Any person who can open this page can switch it.",
    "From now on, a change of this repo that passes every check is merged without a person, and a merge may start a deployment of this repo. A merge cannot be taken back.",
    "The next run that passes every check is merged without a person.",
    "The next automatic merge uses it. With rebase a person approves: the runner does not merge that way yet.",
    "This run is merged without a person when every check passes.",
    "The server decided: every check passed, so the change can be delivered without a person.",
    "No independent check: the runner's word is the only check before a merge.",
    "At merge time the forge must report at least one check, and every check must pass.",
    "${RESULT_PERSON}: ${view.stops} of ${view.checks.length} checks stop automatic delivery.",
    "All automatic delivery is stopped",
    "All automatic delivery is stopped (the stop switch in Settings).",
    "Automatic delivery",
    "Automatic delivery for ${word} ${target.name}",
    "Automatic delivery is not set for ${levelText(r)}: a person approves.",
    "Automatic delivery is off for ${levelText(r)}.",
    "Automatic delivery is on for ${names(parts)} (not active: ${mark.why})",
    "Automatic delivery is stopped. A person approves this run.",
    "Automatic delivery: on for ${names(parts)}",
    "Automatic delivery is on for",
    "To keep a person in between, switch automatic delivery off for",
    "Automatic delivery per project",
    "Automatic delivery for project ${project.name}",
    "Switch on automatic delivery for project ${name}?",
    "Automatic delivery is on for ${membersText(held)}. Runs started for ${name}, or for no project, wait for a person until ${until}.${elsewhereText(settings, projects, project.id, held)}",
    "Automatic delivery is not set for ${projectText(r)}: a person approves.",
    "Automatic delivery is off for ${projectText(r)}.",
    "Automatic delivery is on for ${projectText(r)}, but its members were never confirmed. Switch it on again in Settings.",
    "Automatic delivery per repo and workspace",
    "automatic delivery settings",
    "Automatic delivery stopped",
    "Automatic delivery stopped by the server",
    "For every ticket run that reaches the Evaluate page after a review without blockers, the server records a decision from stored facts; no model takes part. It counts as “would qualify” only when all eight checks pass: the setting is on and bound to the run's machine and forge project, the run is a ticket run whose change was made after any action of a person on it (a request for changes, a message, a raised cost limit), nobody approved or discarded it or chose its branch before, and no request for changes is still open, its runner is online and able to merge (a runner of this version says so; an older one does not), the gates passed, a required gate of the repo's own passed, no warning is open, the change is within the size limit, and no protected path changed.",
    "Merge method",
    "Merge method changed by the server from ${from} to ${to}: the default changed. Open the conditions to check it.",
    "Merge method of ${alias}",
    "Only a ticket run could qualify for delivery without a person.",
    "Runner online and able to merge",
    "Start automatic delivery again?",
    "Stop all automatic deliveries",
    "Stop failed: automatic delivery is still on.",
    "Switch on automatic delivery for ${word} ${target.name}?",
    "The runner of the machine does not say that it can merge: it is older than the merge step. Update it.",
    "The runner of the machine does not say that it checks a change request before it delivers: it is too old. Update it.",
    "A change request of the run branch ${fromTable(FORGE_ACT_WORDS, r.detail)} on the forge: a person decides about every later delivery of this run.",
    "was closed",
    "was merged",
    "was not open any more",
    "was set back to draft",
    "got another base branch",
    "was set to merge by itself",
    "got a commit that BRT did not make",
    "lost its branch",
    "was changed",
    "The server runs with BRT_AUTO_DELIVERY=off: only its operator can start automatic delivery again.",
    "The stored stop switch cannot be read, so all automatic delivery counts as stopped.",
    "This lets more changes qualify for automatic delivery, so it asks as switching on does. The log keeps the old and the new value.",
    "Would qualify for automatic delivery. Shadow mode: it was not delivered. It waits for you.",
    // The revert of an automatic delivery.
    "Merged as",
    "The runner makes a new commit that undoes the merge, and opens a",
    "Merge commit to revert by hand:",
    "Revert this automatic delivery?",
    "The runner makes a new commit that undoes the merge, pushes it to a new branch and opens a",
    "BRT will not merge it, because",
    ". You merge the",
    "BRT merges it when the checks of the forge pass. If they do not, or if you stop automatic delivery, you merge it on the forge.",
    "A repo of an earlier automatic delivery of this run is merged, or may be: a person decides from then on.",
    "BRT merged nothing. Check each ${long} on the forge.",
    "BRT merged ${by.length} of ${states.length} repos${where}",
    "${capital(repoMergeText(merge))}. BRT cannot revert this merge.",
    "A person merged the ${long} there. BRT did not merge it.",
    "It is not known whether BRT or a person merged it.",
    "Look at the branch ${branchName(branch)} on the forge. If it is not the default branch and you want the change there, merge it by hand.",
    "The ${long} pointed to ${branchName(merge.other_base)} when BRT merged it. BRT cannot revert this merge.",
    "Merged into",
    "Merged into another branch, not the base branch that the run started from:",
    "BRT merged an earlier change of the run.",
    "Merged into another branch, not the base branch that the run started from: ${branchName(d.other_base)}.",
    "Not merged as expected: it is not known whether it is on the default branch.",
    "The server only records what it would decide. Every workspace run waits for you. Once the operator ends shadow mode (BRT_AUTO_DELIVERY=on), a workspace run is merged without a person when the workspace and every changed repo are on and every check passes in each repo. The repos are merged one after the other: if one fails, those before it stay merged.",
    "From now on, a workspace run is merged without a person when every changed repo is on too and every check passes in each repo. The repos are merged one after the other: if one fails, those before it stay merged, and the run waits for you.",
    "Merged, then reverted",
    "Merged by BRT",
    "Merged on the forge",
    "Merged on the forge, not proven",
    "The ${long} is merged there, but maybe at another commit or into another branch than the delivered change.",
    "A person merged the ${long} there. BRT did not merge it, so BRT cannot revert it.",
    "Waits for the merge",
    "Waits for another merge",
    "It waits for its turn, because BRT merges one change at a time for each repo. First:",
    ". Its time limit does not run while it waits.",
    "Another repo stopped the merge before this one was tried.",
    "BRT asked for the merge and got no clear answer.",
    "It is not known whether BRT or a person merged it. Revert it on the forge if you must.",
    "BRT did not merge it, so BRT cannot revert it.",
    "It is not known who merged it, and not into which branch.",
    "BRT did not merge it. It is not known into which branch it was merged.",
    "The ${long} was merged there on the forge. BRT did not merge it.",
    "Closed without a merge",
    "Open the ${long} on the forge first: it may be merged.",
    "Not merged",
    "Merge the ${long} on the forge, or close it.",
    "BRT merged",
    "BRT merged, but not as expected, and it is not known whether it is on the default branch:",
    "Merged on the forge, not by BRT:",
    "Merged on the forge, not known by whom:",
    "Not known whether merged:",
    "Not merged:",
    // The merge of an earlier change (RunRepoMerge.earlier), and what became of the newer one.
    "BRT merged only an earlier change:",
    "An earlier change may be merged:",
    "An earlier change of this repo was merged on the forge, not by BRT.",
    "An earlier change of this repo may be merged. Check the default branch on the forge.",
    "BRT merged an earlier change of this repo into the branch ${branchName(merge.other_base)}, not the base branch that the run started from.",
    "BRT merged an earlier change of this repo, but not as expected. Check the default branch on the forge.",
    "BRT merged an earlier change of this repo, and a revert took it back.",
    "BRT merged an earlier change of this repo into the default branch.",
    "Newer change not merged",
    "It is not known into which branch the ${long} of the newer change was merged. Look at the default branch on the forge.",
    "The ${long} of the newer change was closed without a merge.",
    "Merge the ${long} of the newer change on the forge, or close it.",
    "earlier change merged as",
    "BRT merged ${by.length} of ${states.length} repos${where}${also}",
    "All ${d.repos.length} repos are merged.",
    "The merge of each repo",
    "What is live: ${mergedWords(states)}",
    "Either merge the other ${long}s on the forge, or take back what is on the default branch with Revert below.",
    "Decide on the forge what to do with each ${long} that is not merged.",
    "Not merged at the last answer of the runner",
    "Not merged by BRT. The forge is not read yet",
    "The runner merges nothing until every",
    "The repos can now be out of step. BRT sends no second merge for this run. What to do next:",
    "Then end the run with Approve. It merges nothing and pushes nothing.",
    "merged as",
    "Revert the automatic merge of ${repo}?",
    "The conditions of each repo of a workspace run apply: its own switch, its size limit, its protected paths and its merge method. When every check passes in each repo, the runner checks all of them on the forge and then merges them one after the other. If one is refused after another was merged, the merged ones stay merged and the run waits for you.",
    "its merge method",
    "the merge method of ${target.name}",
    "On for ${levelWords(on)}, but ${whose} is rebase. A person approves this run.",
  ]);

  it("the words that say the server merges show only when it runs with on", () => {
    for (const mode of [undefined, "shadow", "off"] as const) expect(modeWords(mode).title).toMatch(/^Shadow mode: .*Every run still waits for you\.$/);
    expect(modeWords("on").title).toContain("merges without a person");
    const on = settings({ repos: { solar: bound() }, workspaces: { work: { enabled: true, changed_at: at, changed_by: actor, binding: { machines: [{ id: "m1", enrolled_at: at }] } } } });
    expect(runSummary(on, true, [repo("solar")], "on")).toBe("On for repo solar. This run is merged without a person when every check passes.");
    expect(runSummary(on, true, [ws("work"), repo("solar")], "on")).toBe("On for repo solar and workspace work. This run is merged without a person when every check passes.");
  });

  it("the section says that the server merges only while it can: not stopped, and with login", () => {
    const stopped = settings({ stopped: { at, by: actor } });
    expect(sectionWords(settings(), true, "on").title).toContain("merges without a person");
    for (const words of [sectionWords(stopped, true, "on"), sectionWords(settings(), false, "on"), sectionWords(stopped, true, "off")]) {
      expect(words.title).toMatch(/Every run waits for you\.$/);
      expect(`${words.title} ${words.detail} ${words.lead}`).not.toMatch(/merges without a person|is delivered and merged/);
    }
    expect(sectionWords(settings(), true, undefined).title).toMatch(/^Shadow mode/);
  });

  it("New run does not promise a merge the server never makes", () => {
    expect(runSummary(settings({ repos: { solar: bound({ merge_method: "rebase" }) } }), true, [repo("solar")], "on")).toContain("A person approves this run");
    const gitlab = bound();
    if (gitlab.binding) gitlab.binding = { ...gitlab.binding, project: { forge: "gitlab", host: "gitlab.example.org", path: "a/b" } };
    expect(runSummary(settings({ repos: { solar: gitlab } }), true, [repo("solar")], "on")).toContain("only on GitHub now. A person approves");
  });

  it("the mark says that the server merges only while a repo counts as on", () => {
    expect(markWords({ kind: "on", repos: 1, workspaces: 0 }, "on").word).toBe("Merges without a person");
    for (const mark of [{ kind: "on", repos: 0, workspaces: 1 }, { kind: "inactive", repos: 1, workspaces: 0, why: "no login" }] as const) expect(markWords(mark, "on").word).toBe("Every run waits for you");
    expect(markWords({ kind: "on", repos: 1, workspaces: 0 }, undefined).word).toBe("Shadow mode");
  });

  it.each(files)("%s says only sentences someone has read", (file) => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    expect(fragments(text).filter((t) => !ALLOWED.has(t))).toEqual([]);
  });

  it("the guard finds such a sentence", () => {
    for (const bad of ["This run delivers automatically.", "Auto-merge is on.", "Merges without a person", "This run can be delivered and merged without a person.", "It was delivered automatically."]) {
      expect(fragments(`const a = "${bad}";`)).toEqual([bad]);
      expect(fragments(`<p>${bad}</p>`)).toEqual([bad]);
    }
  });
});
