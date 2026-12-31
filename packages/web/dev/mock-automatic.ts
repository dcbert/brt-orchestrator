// Ended automatic deliveries for the mock: a recorded real one (testkit/fixtures/automatic-delivery.*) under other names,
// and the cases a page must not mix up with it. Seeded with MOCK_SEED=1 and MOCK_AUTO_ON=1.
import { readFileSync } from "node:fs";
import { REVERT_LIMITS, Run, StoredEvent, cleanMerge, revertCanRepeat, type Event, type RevertPreview, type RunMerge, type RunRevert } from "@brt/protocol";

const fixture = (name: string): string => readFileSync(new URL(`../../testkit/fixtures/${name}`, import.meta.url), "utf8");
const RUN_TEXT = fixture("automatic-delivery.run.json");
const EVENT_LINES = fixture("automatic-delivery.events.jsonl").trim();

// The checks of the server in short: enough for each text of the page.
export function mockRevertPreview(run: Run, login: boolean, stopped: boolean, online: boolean, repo?: string): RevertPreview {
  const cr = run.change_requests?.find((c) => c.repo === repo);
  const commit = run.workspace !== undefined ? (cr?.merge?.state === "merged" ? cr.merge.commit : undefined) : cleanMerge(run)?.commit;
  if (commit === undefined) return { allowed: false, reason: "only a run that was delivered automatically can be reverted here" };
  const code = run.ticket?.key ?? `GH-${run.ticket?.number}`;
  const known = { merge_commit: commit, branch: `chore/${code}-revert-${commit.slice(0, 7)}`, title: `chore(${code}): revert "feat(${code}): ${run.ticket_title?.toLowerCase()}"`.slice(0, REVERT_LIMITS.title) };
  if (!login) return { allowed: false, reason: "a revert needs the login: with BRT_AUTH=off nobody can ask for one", ...known };
  if (!revertCanRepeat(run.workspace === undefined ? run.revert : cr?.revert)) return { allowed: false, reason: "a revert of this run was asked for already", ...known };
  if (!online) return { allowed: false, reason: "No bound machine is online: revert by hand on the forge, or try again later", ...known };
  return { allowed: true, ...known, ...(stopped ? { person_merges: "automatic delivery is stopped" } : {}) };
}

export type AutomaticScenes = {
  machineId: string;
  add: (run: Run) => void;
  emit: (runId: string, event: Event, origin: "runner" | "orchestrator", at: number) => void;
};

const HOUR = 3_600_000;
const actor = { login: "3fa91c07", name: "Dana" };

export function seedAutomaticScenes(ctx: AutomaticScenes, many: number): void {
  let index = 0;
  // until: the last event that is replayed; the case tells the rest itself.
  const scene = (title: string, repo: string, number: number, hoursAgo: number, over: (merge: RunMerge) => Partial<Run> = () => ({}), options: { until?: string; beforeDecision?: (id: string) => void; claim?: "unprotected" | "unknown" } = {}): string => {
    const id = `auto-${++index}`;
    const names = (text: string) =>
      text
        .replaceAll("run-automatic", id)
        .replaceAll("acme/hello", `acme/${repo}`)
        .replaceAll('"hello"', JSON.stringify(repo))
        .replaceAll('"m1"', JSON.stringify(ctx.machineId))
        .replaceAll("GH-10", `GH-${number}`)
        .replaceAll("/issues/10", `/issues/${number}`)
        .replaceAll("/pull/11", `/pull/${number + 60}`)
        .replaceAll("Add a file hello.txt", title);
    const raw = Run.parse(JSON.parse(names(RUN_TEXT)));
    const events = names(EVENT_LINES)
      .split("\n")
      .map((line) => StoredEvent.parse(JSON.parse(line)).envelope);
    const shift = Date.now() - hoursAgo * HOUR - Date.parse(raw.updated_at);
    const at = (iso: string) => new Date(Date.parse(iso) + shift).toISOString();
    const merge: RunMerge = { ...(raw.merge as RunMerge), since: at(raw.merge?.since ?? raw.updated_at), at: at(raw.merge?.at ?? raw.updated_at) };
    const run: Run = { ...raw, ticket: { ...raw.ticket, number }, ticket_title: title, created_at: at(raw.created_at), updated_at: at(raw.updated_at), merge };
    if (raw.started_at !== undefined) run.started_at = at(raw.started_at);
    delete run.pr_checked_at;
    ctx.add(Run.parse({ ...run, ...over(merge) }));
    // Right before the last decision, so the decision that follows is the one after it.
    const extra = options.beforeDecision === undefined ? -1 : events.findLastIndex((e) => e.event.type === "delivery.decided");
    for (const [index, envelope] of events.entries()) {
      if (index === extra) options.beforeDecision?.(id);
      let event = envelope.event;
      if (event.type === "delivery.decided") {
        event = structuredClone(event);
        for (const claim of event.forge_protection_claims ?? []) if (claim.read_at !== undefined) claim.read_at = at(claim.read_at);
        for (const level of event.policy?.levels ?? []) if (level.changed_at !== undefined) level.changed_at = at(level.changed_at);
        if (options.claim !== undefined) {
          event.forge_protection = options.claim;
          for (const claim of event.forge_protection_claims ?? []) {
            claim.state = options.claim;
            claim.reason = options.claim === "unknown" ? "rules_unreadable" : "no_required_check";
            claim.required_checks = 0;
          }
        }
      }
      ctx.emit(id, event, envelope.origin, Date.parse(envelope.ts) + shift);
      if (event.type === options.until) break;
    }
    return id;
  };

  // brt merged it and nobody looked yet, without and with the permanent warning.
  scene("Show the app version in the header", "billing", 81, 2);
  scene("Fix a typo in the banner help text", "mobile-app", 82, 5, (merge) => ({ merge: { ...merge, no_independent_check: true } }), { claim: "unprotected" });
  scene("Sort the accounts by name", "mobile-app", 83, 9, (merge) => ({ merge: { ...merge, no_independent_check: true } }), { claim: "unknown" });
  const at = new Date(Date.now() - 20 * HOUR).toISOString();
  const looked = scene("Add the missing unit to the price column", "billing", 84, 26, () => ({ looked_at: { at, actor, note: "Read the diff and the page. Fine." } }));
  ctx.emit(looked, { type: "delivery.reviewed", actor, note: "Read the diff and the page. Fine." }, "orchestrator", Date.parse(at));

  const none = { delivered_by: undefined } as const;
  const refused = (merge: RunMerge): RunMerge => ({ state: "refused", code: "conflict", delivered_commit: merge.delivered_commit, method: merge.method, since: merge.since });
  const approve = (id: string, hoursAgo: number) => ctx.emit(id, { type: "evaluation.recorded", decision: "approve", override: false }, "orchestrator", Date.now() - hoursAgo * HOUR);
  // brt's merge was refused, a person approved, and the pull request was merged on the forge.
  approve(scene("Keep the scroll position of the log", "billing", 85, 30, (merge) => ({ ...none, merge: refused(merge), pr_state: "merged", pr_checks: "passing" }), { until: "merge.requested" }), 30);
  // The same, with the pull request still open.
  approve(scene("Round the price to two digits", "billing", 86, 32, (merge) => ({ ...none, merge: refused(merge), pr_state: "open", pr_checks: "passing" }), { until: "merge.requested" }), 32);
  // The runner never answered: nobody knows whether brt merged it.
  approve(scene("Show the uptime in days", "mobile-app", 87, 34, (merge) => ({ ...none, merge: { ...refused(merge), state: "unknown", code: "merge_unconfirmed" } }), { until: "merge.requested" }), 34);
  scene("Name the unit of the weight value", "billing", 88, 3, (merge) => ({
    ...none,
    state: "needs_attention",
    merge: { ...merge, code: "merged_other_base", other_base: "next" },
    attention_reason: 'the change is merged automatically into the branch "next", not the base branch that the run started from. BRT cannot take this merge back: look at that branch and the pull request on the forge',
  }));
  // Stopped during the merge command; the runner said later that brt had merged it.
  scene("Show the age of each order", "billing", 108, 1, () => ({ ...none, state: "discarded" }));
  scene("Hide an account without orders", "billing", 109, 1, () => ({ ...none, state: "needs_attention", attention_reason: "automatic delivery is stopped. A merge command was sent and has no answer: the change may be merged. The runner answered later: BRT merged the pull request https://github.com/acme/billing/pull/169" }));
  // Request changes after a merge: the new change is not merged, the earlier one is.
  approve(scene("Shorten the account names", "billing", 89, 40, (merge) => ({ ...none, merge: undefined, earlier_merge: { ...merge, code: "merged_other_base" }, pr_state: "open" }), { until: "delivery.finished" }), 40);
  // The forge was read after an unknown merge: closed, or still open.
  for (const [n, pr_state] of [[90, "closed"], [91, "open"]] as const)
    approve(scene(`Name the ${pr_state} connection`, "mobile-app", n, 36, (merge) => ({ ...none, merge: { ...refused(merge), state: "unknown", code: "merge_unconfirmed" }, pr_state }), { until: "merge.requested" }), 36);
  // An automatic delivery of newer work, after an earlier merge that was not as expected.
  scene("Show the account of each device", "billing", 92, 4, (merge) => ({ earlier_merge: { ...merge, code: "merged_other_base" } }));
  // Approved by a person, without a merge step; the forge is not read yet.
  approve(scene("Say why an account is locked", "billing", 93, 42, () => ({ ...none, merge: undefined }), { until: "delivery.finished" }), 42);
  // A revert in each of its states.
  const revert = (number: number, over: Partial<RunRevert>) => (merge: RunMerge): Partial<Run> => ({
    revert: {
      state: "waiting",
      attempt: 1,
      requested_at: at,
      requested_by: actor,
      merge_commit: merge.commit ?? "",
      branch: `chore/GH-${number}-revert-${(merge.commit ?? "").slice(0, 7)}`,
      commit: "a".repeat(40),
      ...(over.state === "failed" || over.state === "making" ? {} : { pr_url: `https://github.com/acme/billing/pull/${number + 100}`, pr_state: "open" as const, pr_checks: "pending" as const, pr_checked_at: at }),
      ...over,
    },
  });
  scene("Cut the long account address", "billing", 102, 6, revert(102, {}));
  scene("Hide the empty banner row", "billing", 103, 7, revert(103, { state: "open", held: true, reason: "automatic delivery is stopped", pr_checks: "passing" }));
  scene("Use one word for the discount", "billing", 104, 8, revert(104, { state: "failed", failed_step: "revert", reason: "the revert has conflicts with later changes in src/accounts.py and src/banners.py" }));
  scene("Order the alerts by time", "billing", 105, 10, revert(105, { state: "merged", merged_by: "brt", merged_commit: "f".repeat(40), merged_at: at, pr_state: "merged", pr_checks: "passing" }));
  scene("Show the discount in percent", "billing", 106, 11, revert(106, { state: "unknown", reason: "automatic delivery is stopped. A merge command was sent before and has no answer", pr_state: undefined, pr_checks: undefined }));
  scene("Make the log lines shorter", "billing", 107, 12, revert(107, { state: "merged", merged_by: "forge", pr_state: "merged", pr_checks: "passing" }));
  // The base branch moved: merged into the run branch once and delivered, a conflict, and a base merge at work.
  const target = { repo: "acme/billing", branch: "feature/GH-94", commit_sha: "4".repeat(40), from_base_sha: "5".repeat(40), base_sha: "6".repeat(40) };
  const asked = (id: string, attempt: number, hoursAgo: number): string => {
    const command_id = `${id}:merge-base:${attempt}`;
    ctx.emit(id, { type: "base_merge.requested", command_id, attempt, ...target, carry: { limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] }, method: "merge", settings_line: 0, projects: [] } }, "orchestrator", Date.now() - hoursAgo * HOUR);
    return command_id;
  };
  const answer = { commit_sha: target.commit_sha, from_base_sha: target.from_base_sha, base_sha: target.base_sha };
  scene("Show the order size limit", "billing", 94, 6, () => ({ base_merge: { count: 1 } }), {
    beforeDecision: (id) => ctx.emit(id, { type: "base.merged", command_id: asked(id, 1, 6), ok: true, ...answer, merge_commit_sha: "7".repeat(40), tree: "8".repeat(40), base_commits: 3 }, "runner", Date.now() - 6 * HOUR),
  });
  const conflict = scene("Rename the discount rule option", "billing", 95, 1, (merge) => ({
    ...none,
    state: "needs_attention",
    merge: { ...refused(merge), code: "base_moved" },
    base_merge: { count: 0 },
    pr_state: "open",
    attention_reason: 'the base moved and merging it conflicts: a person decides. Files with a conflict: "src/discount/rules.py", "docs/a-very-long-folder-name/with-a-very-long-file-name-that-does-not-fit-on-a-phone.md" and 3 more. The change is delivered as before on its old base, and BRT merged nothing. Look at the pull request https://github.com/acme/billing/pull/155',
  }), { until: "merge.requested" });
  ctx.emit(conflict, { type: "base.merged", command_id: asked(conflict, 1, 1), ok: false, ...answer, code: "conflict", paths: ["src/discount/rules.py", "docs/a-very-long-folder-name/with-a-very-long-file-name-that-does-not-fit-on-a-phone.md"], paths_left_out: 3 }, "runner", Date.now() - HOUR);
  for (const [n, now] of [[96, "merging"], [97, "checking"]] as const) {
    const id = scene(`Keep the ${now} order of the cards`, "billing", n, 0.1, (merge) => ({ ...none, state: "running", merge: { ...refused(merge), code: "base_moved" }, base_merge: { count: now === "checking" ? 1 : 0, now } }), { until: "merge.requested" });
    const command_id = asked(id, 1, 0.05);
    if (now === "checking") ctx.emit(id, { type: "base.merged", command_id, ok: true, ...answer, merge_commit_sha: "7".repeat(40), tree: "8".repeat(40), base_commits: 1 }, "runner", Date.now() - 0.04 * HOUR);
  }
  // Delivered after a base merge, and then taken back.
  scene("Say which banner is the newest", "billing", 108, 13, (merge) => ({ base_merge: { count: 1 }, ...revert(108, { state: "open", reason: "the base branch moved after the revert was made", code: "base_moved", pr_checks: "passing" })(merge) }), {
    beforeDecision: (id) => ctx.emit(id, { type: "base.merged", command_id: asked(id, 1, 13), ok: true, ...answer, merge_commit_sha: "7".repeat(40), tree: "8".repeat(40), base_commits: 3 }, "runner", Date.now() - 13 * HOUR),
  });
  // The new base came in and nothing was checked after it: a stop before the answer, and an answer after the person's turn began.
  const next = "The merged change is not checked, so it cannot be approved. Request changes runs the gates and the review on it, after the implement session worked on your text. Discard ends the run.";
  for (const [n, title, reason] of [
    [98, "Name the order in the alert", `the base moved and BRT merged the new base into the run branch, in the run workspace only. Nothing was pushed, and BRT starts no check by itself: automatic delivery is stopped. ${next}`],
    [99, "Show the board title", `the base moved, and the merge of the new base into the run branch is stopped: automatic delivery is stopped. The new base is merged into the run branch, in the run workspace only, and nothing was pushed. ${next}`],
  ] as const) {
    const id = scene(title, "billing", n, 0.2, (merge) => ({ ...none, state: "needs_attention", merge: { ...refused(merge), code: "base_moved" }, base_merge: { count: 1, unchecked: true }, pr_state: "open", attention_reason: reason }), { until: "merge.requested" });
    ctx.emit(id, { type: "base.merged", command_id: asked(id, 1, 0.1), ok: true, ...answer, merge_commit_sha: "7".repeat(40), tree: "8".repeat(40), base_commits: 1 }, "runner", Date.now() - 0.09 * HOUR);
  }
  // brt merged an earlier change of the run; a person approved the newer one, in a new pull request.
  for (const [n, title, over] of [[130, "Sort the accounts by age", undefined], [131, "Sort the banners by date", { state: "merged", merged_by: "brt" }]] as const)
    approve(scene(title, "billing", n, 5, (merge) => ({ ...none, merge: undefined, earlier_merge: { ...merge, pr_url: `https://github.com/acme/billing/pull/${n}` }, pr_state: "open", ...(over === undefined ? {} : revert(n, over)(merge)) }), { until: "delivery.finished" }), 5);
  // The change request was merged or closed on the forge while the run waited for brt's merge.
  const DELIVERED = "3ae0713104eeab913f6467de88551d6e4e55eedf";
  const notOpen = (n: number, title: string, reason: (url: string) => string, answered: object, over: Partial<Run>, merged_by?: RunMerge["merged_by"]) => {
    const id = scene(title, "billing", n, 1, (merge) => ({ ...none, merge: { ...refused(merge), code: "not_open", ...(merged_by === undefined ? {} : { merged_by }) }, ...over, ...(over.state === "needs_attention" ? { attention_reason: reason(`https://github.com/acme/billing/pull/${n + 60}`) } : {}) }), { until: "merge.requested" });
    const commit = DELIVERED;
    ctx.emit(id, { type: "merge.finished", kind: "delivery", state: "refused", command_id: `${id}:merge:1:1`, repos: [{ repo: "acme/billing", commit_sha: commit, state: "refused", code: "not_open", ...answered }] }, "runner", Date.now() - HOUR);
    ctx.emit(id, { type: "run.state_changed", state: over.state ?? "delivered", reason: reason(`https://github.com/acme/billing/pull/${n + 60}`) }, "orchestrator", Date.now() - HOUR);
  };
  const byForge = "It was merged on the forge, not by BRT";
  notOpen(109, "Show the pump speed", (url) => `the pull request ${url} is merged at the delivered commit. ${byForge}.`, { change_request: "merged" }, { pr_state: "merged" }, "forge");
  notOpen(110, "Show the coolant level", (url) => `the pull request ${url} is merged at the delivered commit. It is not known whether BRT or a person merged it.`, { change_request: "merged" }, { pr_state: "merged" }, "not_known");
  notOpen(111, "Show the case number", (url) => `the pull request ${url} is merged at the commit ${"d".repeat(40)}, not at the delivered commit ${DELIVERED}. ${byForge}. Check what is on the default branch`, { change_request: "merged" }, { state: "needs_attention", pr_state: "merged" }, "forge");
  notOpen(112, "Show the room name", (url) => `not merged automatically: the pull request ${url} was closed on the forge without a merge`, { change_request: "closed" }, { state: "needs_attention", pr_state: "closed" });
  // The same after a base merge, before the second delivery.
  const secondStopped = (n: number, title: string, merged: boolean, moved = false, added = false) => {
    const url = `https://github.com/acme/billing/pull/${n + 60}`;
    const did = "BRT stopped: it did not push the commit with the new base, opened no other pull request and merged nothing";
    const reason = merged
      ? `the pull request ${url} is merged at the delivered commit. ${byForge}. The merged commit is ${DELIVERED}, delivered before the base moved, not the commit with the new base. ${did}.`
      : moved
        ? `not merged automatically: the pull request ${url} has a commit that BRT did not deliver. ${did}`
        : added
          ? `the pull request ${url} is merged at the commit ${"d".repeat(40)}, not at the delivered commit ${DELIVERED}. ${byForge}. Check what is on the default branch. ${did}`
          : `not merged automatically: the pull request ${url} was closed on the forge without a merge. ${did}`;
    const id = scene(title, "billing", n, 0.5, (merge) => ({
      ...none,
      state: merged ? "delivered" : "needs_attention",
      merge: { ...refused(merge), code: moved ? "head_moved" : "not_open", ...(merged || added ? { merged_by: "forge" as const } : {}) },
      base_merge: { count: 1 },
      delivery_stopped: { commit: DELIVERED, ...(merged ? { merged } : {}), ...(added ? { other_commit: true as const } : {}) },
      pr_state: merged || added ? "merged" : moved ? "open" : "closed",
      ...(merged ? {} : { attention_reason: reason }),
    }), { until: "merge.requested" });
    ctx.emit(id, { type: "base.merged", command_id: asked(id, 1, 0.5), ok: true, ...answer, merge_commit_sha: "7".repeat(40), tree: "8".repeat(40), base_commits: 2 }, "runner", Date.now() - 0.45 * HOUR);
    ctx.emit(id, { type: "stage.started", stage: "deliver", automatic: true }, "orchestrator", Date.now() - 0.4 * HOUR);
    ctx.emit(id, { type: "delivery.finished", ok: false, branch: `feature/GH-${n}`, commit_sha: "7".repeat(40), failed_step: "push", error: `the change request ${url} is ${merged ? "merged" : moved ? "at another commit" : "closed"}`, stopped: { code: moved ? "head_moved" : "not_open", change_request: merged ? "merged" : moved ? "open" : "closed", ...(merged ? { head_sha_now: DELIVERED } : {}) } }, "runner", Date.now() - 0.4 * HOUR);
    ctx.emit(id, { type: "stage.ended", stage: "deliver", outcome: merged ? "passed" : "failed" }, "orchestrator", Date.now() - 0.4 * HOUR);
    ctx.emit(id, { type: "run.state_changed", state: merged ? "delivered" : "needs_attention", reason }, "orchestrator", Date.now() - 0.4 * HOUR);
  };
  secondStopped(113, "Show the hall name", true);
  secondStopped(114, "Show the door state", false);
  secondStopped(115, "Show the window state", false, true);
  secondStopped(116, "Show the lamp state", false, false, true);
  // Two runs of one repo at the merge step: the second waits for its turn.
  const atMerge = (merge: RunMerge, waits_for?: string): Partial<Run> => ({ ...none, state: "merging", automatic_delivery: true, merge: { state: "waiting", delivered_commit: merge.delivered_commit, method: merge.method, since: new Date().toISOString(), ...(waits_for === undefined ? { code: "checks_pending" } : { waits_for }) } });
  const ahead = scene("Show the delivery date in the cart", "web-shop", 140, 0.1, (merge) => atMerge(merge), { until: "merge.requested" });
  const behind = scene("Round the total of the cart", "web-shop", 141, 0.05, (merge) => atMerge(merge, ahead), { until: "delivery.finished" });
  ctx.emit(behind, { type: "merge.queued", kind: "delivery", behind: ahead }, "orchestrator", Date.now() - 0.04 * HOUR);
  // A red check on the forge: while BRT still waits for it, and after the wait ran out.
  const red = (checked: number) => ({ state: "open" as const, checks: "failing" as const, checked_at: new Date(Date.now() - checked).toISOString() });
  scene("Show the stock level in the cart", "web-shop", 142, 0.2, (merge) => ({ ...atMerge(merge), merge: { state: "waiting", code: "checks_failed", delivered_commit: merge.delivered_commit, method: merge.method, since: new Date().toISOString(), forge_read: red(40_000) } }), { until: "merge.requested" });
  const gaveUp = "the automatic merge is stopped: the change was not merged in 60 minutes: a check of the forge on the delivered commit did not pass. The server asks for no merge any more. Look at the pull request https://github.com/acme/billing/pull/203";
  scene("Show the invoice number", "billing", 143, 2, (merge) => ({ ...none, state: "needs_attention", attention_reason: gaveUp, merge: { state: "stopped", code: "checks_failed", delivered_commit: merge.delivered_commit, method: merge.method, since: merge.since, forge_read: red(2 * HOUR) } }), { until: "merge.requested" });
  // A revert of the same repo waits for that merge too.
  scene("Show the price in the cart", "web-shop", 139, 1, (merge) => revert(139, { state: "waiting", waits_for: ahead, pr_checks: "pending" })(merge));
  // For the speed of the Board and of its filter.
  for (let n = 0; n < many; n++) {
    const id = `many-${n}`;
    const time = new Date(Date.now() - (50 + n) * HOUR).toISOString();
    const base = Run.parse(JSON.parse(RUN_TEXT));
    ctx.add({ ...base, id, repo: n % 2 === 0 ? "billing" : "mobile-app", machine_id: ctx.machineId, ticket: { number: 1000 + n }, ticket_title: `Stored run ${n}`, created_at: time, updated_at: time, ...(n % 3 === 0 ? { merge: { ...(base.merge as RunMerge), at: time } } : { delivered_by: undefined, merge: undefined }) });
  }
}
