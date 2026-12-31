import { expect } from "vitest";
import type { Command, Event, MergeRepoResult, PreparedRepo, Project, RepoRemote, Run, RunChangeRequest } from "@brt/protocol";
import { runnerCapabilities } from "../../../runner/src/runs/capabilities.ts";
import { MERGE_GAP_MS } from "../delivery/automatic.ts";
import type { OrchestratorOptions } from "../orchestrator/orchestrator.ts";
import { FILES, HASH, Harness, IMPL, PATCH, fence, turn } from "./test-support-delivery.ts";

// One machine m1 with the workspace shop and its repos api, web and docs, and ticket runs on the whole workspace.

export type MergeCommand = Extract<Command, { type: "change_request.merge" }>;
export type DeliverCommand = Extract<Command, { type: "workspace.deliver" }>;
type DeliveryFinished = Extract<Event, { type: "delivery.finished" }>;
type MergeFinished = Extract<Event, { type: "merge.finished" }>;

export const SHOP = ["api", "web", "docs"];
export const BRANCH = "feature/GH-12";
export const CAPABLE = runnerCapabilities({ ticket: true, reads_keys: false, workspace: true, preflight: false });
export const ON = { loginRequired: true, autoDeliveryOn: true } satisfies Partial<OrchestratorOptions>;
export const DANA = { login: "0123abcd", name: "Dana" };

// Object ids that name their repo: the first digit is the place of the repo, the second what the id is.
const oid = (repo: string, kind: string): string => `${SHOP.indexOf(repo) + 1}${kind}`.padEnd(40, "0");
export const baseOf = (repo: string): string => oid(repo, "ba5e");
export const commitOf = (repo: string): string => oid(repo, "c0");
export const mergedOf = (repo: string): string => oid(repo, "e0");
export const treeOf = (repo: string, round = 1): string => oid(repo, `7${round}`);
export const linkOf = (repo: string): string => `https://github.com/acme/${repo}/pull/${SHOP.indexOf(repo) + 1}`;

export const remoteOf = (alias: string, project = `acme/${alias}`): RepoRemote => ({ alias, forge: "github", project, origin: `git@github.com:${project}.git` });

export const later = (ms = MERGE_GAP_MS + 1_000): number => Date.now() + ms;
export const count = (h: Harness, type: string): number => h.commandTypes().filter((t) => t === type).length;
export const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
export const crOf = (h: Harness, id: string, repo: string): RunChangeRequest | undefined => run(h, id).change_requests?.find((cr) => cr.repo === repo);
export const states = (h: Harness, id: string): Record<string, string | undefined> => Object.fromEntries((run(h, id).change_requests ?? []).map((cr) => [cr.repo, cr.merge?.state]));

export const who = (h: Harness) => ({ person: h.person(), actor: DANA });

export function shop(options: Partial<OrchestratorOptions> = ON, capabilities = CAPABLE, path = ":memory:", remotes = SHOP.map((alias) => remoteOf(alias))): Harness {
  return new Harness(path, options, capabilities, { name: "shop", remotes });
}

export function setLevel(h: Harness, scope: "repo" | "workspace", name: string, enabled: boolean): void {
  const candidate = h.orchestrator.bindingCandidate(scope, name).bind;
  if (enabled && candidate === null) throw new Error(`nothing to bind for ${name}`);
  h.store.setAutoDeliveryField(h.person(), DANA, { scope, name }, "enabled", enabled, () => ({ binding: enabled ? candidate : null }) as never);
  h.orchestrator.reloadSettings();
}

export function allOn(h: Harness): void {
  for (const repo of SHOP) setLevel(h, "repo", repo, true);
  setLevel(h, "workspace", "shop", true);
}

export function changeRepo(h: Harness, repo: string, over: object): void {
  const settings = h.orchestrator.settings;
  const repos = settings.auto_delivery?.repos ?? {};
  h.orchestrator.putSettings({ ...settings, auto_delivery: { ...settings.auto_delivery, repos: { ...repos, [repo]: { ...repos[repo], ...over } } } } as typeof settings);
}

export const setProjects = (h: Harness, projects: Project[]): void => void h.orchestrator.putSettings({ ...h.orchestrator.settings, projects });

export type RoundOptions = {
  // The repos with a change. The others report no tree.
  changed?: readonly string[];
  files?: Partial<Record<string, typeof FILES>>;
  patches?: Partial<Record<string, string>>;
  // Over the entry of a repo in gates.finished.
  entry?: Partial<Record<string, object>>;
  gate?: Partial<Record<string, object>>;
  // The tree of a repo, when it is not the one of the round.
  trees?: Partial<Record<string, string>>;
};

export function wsGates(h: Harness, id: string, round: number, { changed = SHOP, files = {}, patches = {}, entry = {}, gate = {}, trees = {} }: RoundOptions = {}): void {
  h.take("gates.run");
  for (const repo of changed) h.emit(id, { type: "diff.captured", repo, round, base_sha: baseOf(repo), files: files[repo] ?? FILES, patch: patches[repo] ?? PATCH, truncated: false, tree: trees[repo] ?? treeOf(repo, round) });
  for (const repo of changed) {
    const done = { type: "gate.finished" as const, repo, gate_id: "test", required: true, status: "passed" as const, exit_code: 0, duration_ms: 5, output_tail: "", failing_tests: [], tests_total: 3, tests_passed: 3 };
    if (round === 1) h.emit(id, { ...done, round: 0 });
    h.emit(id, { ...done, round, ...gate[repo] });
  }
  const sandbox = { sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true, gate_net: "proxy" as const, gate_cache: "overlay" as const };
  h.emit(id, { type: "gates.finished", round, configured: true, repos: changed.map((repo) => ({ repo, tree: trees[repo] ?? treeOf(repo, round), configured: true, gates_hash: HASH, ...sandbox, ...entry[repo] })) } as Event);
}

export type RunOptions = RoundOptions & { preset?: string; picked?: string[]; project?: string; remotes?: Partial<Record<string, RepoRemote | null>>; prepared?: Partial<Record<string, Partial<PreparedRepo>>> };

export function reviewed(h: Harness, id: string, round: number): void {
  h.take("session.start");
  const sid = `s-rev${round}`;
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/ws", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
  turn(h, id, sid, fence({ summary: "Looks right.", findings: [] }));
  h.take("session.end");
  h.emit(id, { type: "session.ended", outcome: "closed" }, sid);
}

// A workspace run played up to the decision about its delivery, whatever that made of the run.
export function wsDecision(h: Harness, options: RunOptions = {}): string {
  const id = wsGated(h, options);
  reviewed(h, id, 1);
  return id;
}

// The same, up to the end of the first gate round.
export function wsGated(h: Harness, options: RunOptions = {}): string {
  const repos = options.picked ?? h.workspace?.remotes.map((r) => r.alias) ?? SHOP;
  const { id } = h.orchestrator.createRun({ kind: "ticket", workspace: "shop", ...(h.keyed ? { ticket_key: "PROJ-12" } : { ticket_number: 12, repo: "api" }), labels: [], limits: h.limits, priority: 0, ...(options.picked === undefined ? {} : { picked_repos: options.picked }), ...(options.project === undefined ? {} : { project: options.project }), ...(options.preset === undefined ? {} : { preset: options.preset }) });
  const start = h.take("run.start", false);
  h.emit(id, { type: "ticket.fetched", repo: "acme/api", number: 12, title: "Add a field", body: "b", labels: [], ...(h.keyed ? { key: "PROJ-12", ticket_key: "PROJ" } : { ticket_key: "GH" }) });
  h.emit(id, {
    type: "workspace.prepared",
    path: "/w/ws",
    repo: "shop",
    base_ref: "",
    base_sha: "",
    fetched: true,
    branch: h.branch,
    forge: "github",
    workspace: "shop",
    repos: repos.map((repo): PreparedRepo => {
      const known = h.workspace?.remotes.find((r) => r.alias === repo) ?? remoteOf(repo);
      const remote = options.remotes?.[repo] === undefined ? known : options.remotes[repo];
      return { repo, project: known.project as string, path: `/w/ws/${repo}`, base_ref: "origin/main", base_sha: baseOf(repo), fetched: true, ...(remote === null ? {} : { repo_remote: remote }), ...options.prepared?.[repo] };
    }),
  });
  h.result(start);
  h.take("session.start");
  h.emit(id, { type: "session.started", model: "m", cwd: "/w/ws", permission_mode: "dontAsk", stage: "implement" }, IMPL);
  turn(h, id, IMPL, fence({ summary: "Added the field.", commit_subject: "add the field", open_decisions: h.openDecisions }));
  wsGates(h, id, 1, { changed: repos, ...options });
  return id;
}

// After a person sent the run back to work: the next round and a review without blockers.
export function wsNextRound(h: Harness, id: string, round: number, options: RoundOptions = {}): void {
  h.take("session.send");
  turn(h, id, IMPL, fence({ summary: "Changed.", commit_subject: "add the field", open_decisions: h.openDecisions }));
  wsGates(h, id, round, options);
  reviewed(h, id, round);
}

// One event per repo, then the one of the whole delivery.
export function wsDelivered(h: Harness, id: string, repos: readonly string[] = SHOP, over: Partial<Record<string, Partial<DeliveryFinished>>> = {}, whole: Partial<DeliveryFinished> = {}): void {
  const each = repos.map((repo): DeliveryFinished => ({ type: "delivery.finished", repo, ok: true, branch: h.branch, commit_sha: commitOf(repo), pr_url: linkOf(repo), ...over[repo] }));
  for (const event of each) h.emit(id, event);
  const failed = each.find((event) => !event.ok);
  h.emit(id, { type: "delivery.finished", ok: failed === undefined, branch: h.branch, ...(failed === undefined ? {} : { failed_step: failed.failed_step, error: `repo ${failed.repo}: ${failed.error}` }), ...whole } as DeliveryFinished);
}

// A run whose automatic delivery opened every change request.
export function wsMerging(h: Harness, options: RunOptions = {}, switchOn = true): string {
  if (switchOn) allOn(h);
  const id = wsDecision(h, options);
  h.take("workspace.deliver");
  wsDelivered(h, id, options.changed ?? options.picked ?? SHOP);
  expect(run(h, id).state).toBe("merging");
  return id;
}

export function wsMergeCommand(h: Harness, nowMs = later()): MergeCommand {
  h.orchestrator.checkMerges(nowMs);
  return h.take("change_request.merge").command as MergeCommand;
}

// head_sha_now "$commit" stands for the delivered commit. merged_by_person: a person merged the delivered commit on the forge.
export type Said = Partial<MergeRepoResult> | "merged" | "waiting" | "not_tried" | "merged_by_person";

const aliasOf = (path: string): string => path.replace("acme/", "");
function entry(target: MergeCommand["repos"][number], said: Said): MergeRepoResult {
  const at = { repo: target.repo, commit_sha: target.commit_sha };
  const repo = aliasOf(target.repo);
  if (said === "merged") return { ...at, state: "merged", method: "merge", merge_commit_sha: mergedOf(repo), parents: [target.base_sha, target.commit_sha], tree: treeOf(repo) };
  if (said === "waiting") return { ...at, state: "waiting", code: "checks_pending" };
  if (said === "not_tried") return { ...at, state: "not_tried", code: "other_repo" };
  if (said === "merged_by_person") return { ...at, state: "refused", code: "not_open", change_request: "merged", head_sha_now: target.commit_sha };
  return { ...at, state: "refused", ...said, ...(said.head_sha_now === "$commit" ? { head_sha_now: target.commit_sha } : {}) };
}

// The state of the whole answer as the runner makes it of its entries.
export function mergeAnswer(command: MergeCommand, said: readonly Said[], whole: Partial<MergeFinished> = {}): MergeFinished {
  const repos = command.repos.map((target, i) => entry(target, said[i] ?? "not_tried"));
  const has = (state: string): boolean => repos.some((r) => r.state === state);
  const state = has("unknown") ? "unknown" : has("refused") ? "refused" : has("waiting") ? "waiting" : "merged";
  return { type: "merge.finished", kind: "delivery", state, repos, ...(command.command_id === undefined ? {} : { command_id: command.command_id }), ...whole };
}

export const wsAnswer = (h: Harness, id: string, command: MergeCommand, said: readonly Said[], whole: Partial<MergeFinished> = {}): void => h.emit(id, mergeAnswer(command, said, whole));
