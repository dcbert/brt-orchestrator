// Automatic deliveries of workspace runs for the mock: all repos merged, and each way in which only some are.
// Seeded with MOCK_SEED=1 and MOCK_AUTO_ON=1.
import { DECISION_CHECKS, DECISION_VERSION, repoMergeText, type DeliveryDecision, type Event, type Run, type RunMerge, type RunRepoMerge, type RunRevert, type RunState } from "@brt/protocol";

export type WorkspaceScenes = {
  machineId: string;
  // A workspace run of billing, web and api with a passed review.
  create: (number: number, title: string, hoursAgo: number) => string;
  emit: (runId: string, event: Event, origin: "runner" | "orchestrator") => void;
  update: (runId: string, over: Partial<Run>) => void;
  setState: (runId: string, state: RunState, reason?: string) => void;
};

const HOUR = 3_600_000;
const actor = { login: "3fa91c07", name: "Dana" };
const REPOS = [
  { repo: "billing", project: "acme/billing", tree: "50172aa1b2c3", lines: 2, commit: "1".repeat(40), merged: "a1b2c3d".padEnd(40, "0"), base: "4be1c0ffee12".padEnd(40, "0") },
  { repo: "web", project: "acme/billing-web", tree: "ee02b4d5e6f7", lines: 2, commit: "2".repeat(40), merged: "b2c3d4e".padEnd(40, "0"), base: "9ad5eed0b7a1".padEnd(40, "0") },
  { repo: "api", project: "acme/api", tree: "a122c0ffee9", lines: 2, commit: "3".repeat(40), merged: "c3d4e5f".padEnd(40, "0"), base: "c0de20ba5e12".padEnd(40, "0") },
] as const;

type End = { state: RunRepoMerge["state"]; code?: string; change_request?: "merged" | "closed"; merged_by?: "forge"; other_change?: true; other_base?: string; forge?: "open" | "merged" | "closed"; forge_base?: string | null; revert?: Partial<RunRevert>; checks?: "passing" | "failing" };

export function seedWorkspaceMerges(ctx: WorkspaceScenes): void {
  const scene = (number: number, title: string, hoursAgo: number, state: RunMerge["state"], ends: readonly [End, End, End], over: { run?: Partial<Run>; end?: RunState; approve?: boolean } = {}): void => {
    const id = ctx.create(number, title, hoursAgo);
    const at = new Date(Date.now() - hoursAgo * HOUR).toISOString();
    const branch = `feature/GH-${number}`;
    const decision: DeliveryDecision = {
      mode: "auto",
      shadow: false,
      version: DECISION_VERSION,
      checks: DECISION_CHECKS.map((id) => ({ id, ok: true, reasons: [] })),
      policy: {
        levels: [{ level: "workspace" as const, name: "work" }, ...REPOS.map((r) => ({ level: "repo" as const, name: r.repo }))].map((l) => ({ ...l, stored: true, enabled: true, bound: true, allowed: true, changed_at: new Date(Date.now() - 90 * HOUR).toISOString(), changed_by: actor })),
        login_required: true,
        setting_readable: true,
        limits: REPOS.map((r) => ({ repo: r.repo, max_changed_lines: 400, max_files: 15, protected_paths: [], merge_method: "merge" as const, changed_lines: r.lines, files: 1 })),
        builtin_protected_paths: [".github/**", ".gitlab-ci.yml"],
        place: { machine_id: ctx.machineId, projects: REPOS.map((r) => ({ repo: r.repo, project: `github.com/${r.project}` })) },
      },
      runner: { online: true, can_merge: true },
      person_acted: false,
      forge_protection: "unprotected",
      forge_protection_claims: REPOS.map((r) => ({ repo: r.repo, read_at: new Date(Date.now() - (hoursAgo + 2) * HOUR).toISOString(), machines: [ctx.machineId], differ: false, ...(r.repo === "api" ? { state: "unprotected" as const, required_checks: 0, reason: "no_required_check" as const } : { state: "protected" as const, required_checks: 1 }) })),
      round: 2,
      trees: REPOS.map((r) => ({ repo: r.repo, tree: r.tree })),
    };
    ctx.emit(id, { type: "delivery.decided", ...decision }, "orchestrator");
    ctx.emit(id, { type: "stage.started", stage: "deliver", automatic: true }, "orchestrator");
    const url = (project: string) => `https://github.com/${project}/pull/${number + 60}`;
    for (const r of REPOS) ctx.emit(id, { type: "delivery.finished", repo: r.repo, ok: true, branch, commit_sha: r.commit, pr_url: url(r.project) }, "runner");
    ctx.emit(id, { type: "delivery.finished", ok: true, branch }, "runner");
    ctx.emit(id, { type: "stage.ended", stage: "deliver", outcome: "passed" }, "orchestrator");
    ctx.emit(id, { type: "run.state_changed", state: "merging" }, "orchestrator");
    const command_id = `${id}:merge:1`;
    ctx.emit(id, { type: "merge.requested", command_id, attempt: 1, kind: "delivery", repos: REPOS.map((r) => ({ repo: r.project, branch, commit_sha: r.commit, base_sha: r.base, method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } })) }, "orchestrator");
    const word = { merged: "merged", waiting: "waiting", not_merged: "refused", not_tried: "not_tried", not_known: "unknown" } as const;
    ctx.emit(id, { type: "merge.finished", command_id, kind: "delivery", state: state === "merged" ? "merged" : state === "waiting" ? "waiting" : ends.some((e) => e.state === "not_known") ? "unknown" : "refused", repos: REPOS.map((r, i) => ({ repo: r.project, commit_sha: r.commit, state: word[(ends[i] as End).state], code: (ends[i] as End).code, change_request: (ends[i] as End).change_request, other_base: (ends[i] as End).other_base, ...((ends[i] as End).state === "merged" ? { merge_commit_sha: r.merged } : {}) })) }, "runner");
    const merges = REPOS.map((r, i): RunRepoMerge => {
      const { state, code, change_request, merged_by, other_change, other_base } = ends[i] as End;
      return { repo: r.repo, state, delivered_commit: r.commit, method: "merge", ...(code === undefined ? {} : { code }), ...(change_request === undefined ? {} : { change_request }), ...(merged_by === undefined ? {} : { merged_by }), ...(other_change === undefined ? {} : { other_change }), ...(other_base === undefined ? {} : { other_base }), ...(state === "merged" ? { commit: r.merged, at } : {}), ...(ends[i]?.checks === undefined ? {} : { forge_read: { state: "open" as const, checks: ends[i]?.checks as "passing" | "failing", checked_at: at } }) };
    });
    const merge: RunMerge = { state, delivered_commit: "", method: "merge", since: at, repos: merges, no_independent_check: true, ...(state === "merged" ? { at } : {}) };
    ctx.update(id, {
      stage: "deliver",
      merge,
      change_requests: REPOS.map((r, i) => {
        const { forge, forge_base, revert } = ends[i] as End;
        return {
          repo: r.repo,
          project: r.project,
          url: url(r.project),
          merge: merges[i] as RunRepoMerge,
          ...(forge === undefined ? {} : { state: forge, checks: "passing" as const, checked_at: at, ...(forge_base === null ? {} : forge_base === undefined ? { on_base: true as const } : { other_base: forge_base }) }),
          ...(revert === undefined ? {} : { revert: { state: "waiting" as const, attempt: 1, requested_at: at, requested_by: actor, merge_commit: r.merged, branch: `chore/GH-${number}-revert-${r.merged.slice(0, 7)}`, pr_url: `https://github.com/${r.project}/pull/${number + 100}`, pr_state: "open" as const, pr_checks: "pending" as const, pr_checked_at: at, ...revert } }),
        };
      }),
      ...over.run,
    });
    const listed = (test: (m: RunRepoMerge) => boolean, text: (m: RunRepoMerge) => string) => merges.filter(test).map(text).join(", ");
    const rest = listed((m) => m.state === "not_merged" || m.state === "not_tried", (m) => `${m.repo} (${repoMergeText(m)}, ${url(REPOS.find((r) => r.repo === m.repo)?.project ?? "")})`);
    const unknown = listed((m) => m.state === "not_known", (m) => `${m.repo} (it may be merged, ${url(REPOS.find((r) => r.repo === m.repo)?.project ?? "")})`);
    const merged = listed((m) => m.state === "merged", (m) => (m.code === undefined ? m.repo : `${m.repo} (${repoMergeText(m)})`));
    const reason = `the automatic merge stopped: ${[merged === "" ? "" : `merged: ${merged}`, rest === "" ? "" : `not merged: ${rest}`, unknown === "" ? "" : `not known: ${unknown}`].filter((p) => p !== "").join("; ")}`;
    if (over.approve === true) ctx.emit(id, { type: "evaluation.recorded", decision: "approve", override: false }, "orchestrator");
    const end = over.end ?? (state === "merged" ? "delivered" : state === "waiting" ? "merging" : "needs_attention");
    ctx.setState(id, end, end === "needs_attention" ? reason : undefined);
    if (end === "needs_attention") ctx.update(id, { attention_reason: reason });
  };

  const merged: End = { state: "merged", forge: "merged" };
  const untried: End = { state: "not_tried", code: "other_repo", forge: "open" };
  scene(201, "Show the customer name on every page", 3, "merged", [merged, merged, merged], { run: { delivered_by: "auto" } });
  scene(202, "Rename the tax field in the API", 2, "partial", [merged, { state: "not_merged", code: "base_moved", forge: "open" }, untried]);
  scene(203, "Move the discount rules to the settings", 4, "partial", [merged, { state: "not_known", code: "merge_unconfirmed" }, untried]);
  scene(204, "Drop the old price field", 5, "partial", [merged, { state: "not_merged", code: "not_open", change_request: "merged", forge: "merged" }, untried]);
  scene(205, "Send the uptime in seconds", 6, "partial", [{ ...merged, revert: { state: "merged", merged_by: "brt", merged_commit: "f".repeat(40), pr_state: "merged", pr_checks: "passing" } }, { ...merged, revert: {} }, untried]);
  scene(206, "Add the board revision", 0.1, "waiting", [{ state: "waiting", checks: "passing" }, { state: "waiting", code: "checks_failed", checks: "failing" }, { state: "waiting", checks: "passing" }], { run: { automatic_delivery: true } });
  scene(207, "Use one name for the account", 30, "partial", [merged, { state: "not_merged", code: "conflict", forge: "merged" }, { ...untried, forge: "closed" }], { end: "delivered", approve: true });
  scene(209, "Round the order total", 8, "partial", [merged, { state: "not_merged", code: "not_open", change_request: "merged", merged_by: "forge", other_change: true, forge: "merged" }, untried]);
  scene(210, "Rename the price column", 9, "partial", [merged, { ...merged, code: "merged_other_base", other_base: "next" }, untried]);
  scene(211, "Drop the old account field", 10, "partial", [{ ...merged, code: "merged_unverified" }, untried, untried]);
  // A person merged the rest later, into another branch, and where the runner did not say into which one.
  scene(212, "Sort the banners by name", 11, "partial", [merged, { state: "not_merged", code: "base_moved", forge: "merged", forge_base: "next" }, { ...untried, forge: "merged", forge_base: null }]);
  scene(208, "Hide the empty slots", 7, "refused", [{ state: "not_tried", code: "other_repo", checks: "passing" }, { state: "not_merged", code: "checks_failed", checks: "failing" }, { state: "not_tried", code: "other_repo", checks: "passing" }]);
}
