import { ChangeType, PLAN_APPROVED_LINE, EARLIER_BLOCKERS, branchPrefix, checkScope, fewerPassed, onlyTooLarge, uncheckedReasons, deliveryLink, entryNumbers, entryText, isAutomaticDecision, isVerifyOnly, noBaselineReason, patchFileName, runBranchProblem, notSent, askedDecisionIndexes, runPreset, sentToFixSummary, type DeliveryClaims, PUSH_LIMITS, cutCommand, type TryCommands } from "@brt/protocol";
import { entryMarks } from "./kept-answers.ts";
import { nextRoundOf } from "./run-money.ts";
import type { DecisionCheckId, DecisionEntry, DeliveryDecision, DiffFile, EventEnvelope, EvidenceConstraint, EvidenceMemoryServed, EvidencePack, EvidenceRepo, MemoryNode, Finding, GateRound, GateVerdict, RemoteBranch, RoundRepo, Run, SandboxOpened, SandboxRound } from "@brt/protocol";
import { baseMergeLines, evidenceBaseMerges } from "./base-merge-evidence.ts";
import { branchesWithoutChangeRequest, currentBase, deriveFacts, gatesPassed, hasCapture, lastCaptureTrees, sentBranch, roundSetupError, sumUsage, type EventOf, type Facts, type RoundFacts } from "./facts.ts";
import { branchPushView, pushRefusal } from "./branch-push.ts";
import { fenced } from "./prompts.ts";
import { testCountProblems } from "./test-count.ts";
import { commitType, shownTitle } from "./titles.ts";
import { subjectOf } from "./task.ts";
import { webUrl } from "./urls.ts";

export const NO_INDEPENDENT_CHECK = "No independent check: no required check of the forge is known for this repo, so the runner's word is the only check before the merge.";
export const UNCAPTURED_NOTE = "The session changed files after the last gate round. Those changes are not in the tree that would be delivered.";

function gateRound(round: number, facts: RoundFacts): GateRound {
  const out: GateRound = { round, results: facts.results };
  if (facts.verdict !== undefined) {
    out.verdicts = facts.verdict.verdicts;
    out.passed = facts.verdict.passed;
  }
  if (facts.finished?.capture_error !== undefined) out.capture_error = facts.finished.capture_error;
  if (facts.finished?.gates_hash !== undefined) out.gates_hash = facts.finished.gates_hash;
  const hashes = (facts.finished?.repos ?? []).flatMap((entry) => (entry.gates_hash === undefined ? [] : [{ repo: entry.repo, gates_hash: entry.gates_hash }]));
  if (hashes.length > 0) out.repo_gates_hashes = hashes;
  return out;
}

export const TRUNCATED_NOTE = "The patch was cut at the size limit, so the change is not shown in full. BRT could not check the cut part for credentials.";
// A warning of BRT names a credential that it found. Where it cannot read, it does not know, and says so.
export const BINARY_UNCHECKED = "The check for credentials cannot cover binary content.";

// Every gate round that reports its sandbox counts; a runner older than that report leaves only the preparation.
// repo: one repo of a workspace run.
function sandboxReport(facts: Facts, repo?: string): { opened?: SandboxOpened; rounds?: SandboxRound[] } {
  const rounds: SandboxRound[] = [...facts.rounds.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([round, value]) => {
      const finished = repo === undefined ? value.finished : value.finished?.repos?.find((entry) => entry.repo === repo);
      if (finished?.sandbox_opened === undefined) return [];
      const row: SandboxRound = { round, ...finished.sandbox_opened };
      if (finished.gate_sandbox !== undefined) row.gate_sandbox = finished.gate_sandbox;
      if (finished.gate_net !== undefined) row.gate_net = finished.gate_net;
      if (finished.gate_net_fallback !== undefined) row.gate_net_fallback = finished.gate_net_fallback;
      if (finished.gate_cache !== undefined) row.gate_cache = finished.gate_cache;
      if (finished.gate_allow !== undefined) row.gate_allow = finished.gate_allow;
      return [row];
    });
  const prepared = repo === undefined ? facts.workspace : facts.workspace?.repos?.find((entry) => entry.repo === repo);
  if (rounds.length === 0) return prepared?.sandbox_opened === undefined ? {} : { opened: prepared.sandbox_opened };
  const union = (list: (row: SandboxRound) => string[]) => [...new Set(rounds.flatMap(list))];
  const opened: SandboxOpened = { home_ro: union((row) => row.home_ro), home_rw: union((row) => row.home_rw), network_off: rounds.some((row) => row.network_off) };
  return opened.home_ro.length > 0 || opened.home_rw.length > 0 || opened.network_off ? { opened, rounds } : { rounds };
}

// How the setup steps of the run, or of one repo of a workspace run, reached the network and the caches: the last that said.
function setupSandbox(facts: Facts, repo?: string): EvidencePack["setup_sandbox"] {
  const said = facts.setup.findLast((event) => event.repo === repo && (event.gate_net !== undefined || event.gate_cache !== undefined));
  if (said === undefined) return undefined;
  const { gate_net, gate_net_fallback, gate_cache, gate_allow } = said;
  return { ...(gate_net ? { gate_net } : {}), ...(gate_net_fallback ? { gate_net_fallback } : {}), ...(gate_cache ? { gate_cache } : {}), ...(gate_allow ? { gate_allow } : {}) };
}

// .gitattributes can change how git shows a file, for example a text file as binary or as empty.
const isGitattributes = (path: string): boolean => /(?:^|\/)\.gitattributes$/i.test(path);

const CREDENTIALS_KEPT = 20;

// current: the captures of the change as it is now. A credential of another capture is named once, when the change
// does not hold it any more.
function credentialsOf(facts: Facts, current: readonly EventOf<"diff.captured">[]): EvidencePack["credentials"] {
  const now = new Set<EventOf<"diff.captured">>(current);
  const seen = new Set<string>();
  const found: NonNullable<EvidencePack["credentials"]>["found"] = [];
  const ordered = [...facts.credential_scans.filter((scan) => now.has(scan.capture)), ...facts.credential_scans.filter((scan) => !now.has(scan.capture))];
  for (const { capture, found: hits } of ordered) {
    const { repo, round } = capture;
    for (const { path, line, kind, value } of hits) {
      const id = JSON.stringify([repo ?? "", value]);
      if (!now.has(capture) && seen.has(id)) continue;
      seen.add(id);
      found.push({ ...(repo === undefined ? {} : { repo }), path, line, kind, ...(now.has(capture) ? {} : { earlier_round: round }) });
    }
  }
  if (found.length === 0) return undefined;
  const left_out = found.length - CREDENTIALS_KEPT;
  return { found: found.slice(0, CREDENTIALS_KEPT), ...(left_out > 0 ? { left_out } : {}) };
}

// What new ignore rules hide in a repo: as of the start of its gates when the runner looked again, else as captured.
const hiddenIn = (capture: EventOf<"diff.captured"> | undefined, entry?: RoundRepo): Pick<EventOf<"diff.captured">, "ignored" | "ignored_incomplete"> => entry?.ignored_now ?? capture ?? {};

function diffWarnings(capture: EventOf<"diff.captured">, hidden = hiddenIn(capture)): string[] {
  const out: string[] = [];
  if (capture.files.some((f) => f.status !== "deleted" && isGitattributes(f.path))) {
    out.push("The change adds or modifies a .gitattributes file, which can change how files are shown in this diff.");
  }
  const binary = capture.files.filter((f) => f.binary).length;
  if (binary > 0) {
    out.push(`${binary} ${binary === 1 ? "file is" : "files are"} binary or shown as text from binary content: check ${binary === 1 ? "it" : "them"} with care. ${BINARY_UNCHECKED}`);
  }
  if (capture.truncated) out.push(TRUNCATED_NOTE);
  const ignored = ignoredWarning(hidden.ignored ?? [], hidden.ignored_incomplete === true);
  if (ignored !== undefined) out.push(ignored);
  return out;
}

// Paths are quoted, so a name with ", " or a line break reads as one name.
function ignoredWarning(ignored: string[], incomplete: boolean): string | undefined {
  if (ignored.length > 0) {
    const more = incomplete ? ", and more" : "";
    return `This diff does not show these files, because an ignore rule that is new since the base commit hides them. The gates see them: ${ignored.map((path) => JSON.stringify(path)).join(", ")}${more}.`;
  }
  if (incomplete) return "The runner could not check all ignored paths: ignore rules that the base commit does not have may hide paths from this diff.";
  return undefined;
}

const diffOf = (capture: EventOf<"diff.captured">): { files: DiffFile[]; added: number; removed: number; patch: string; truncated: boolean } => ({
  files: capture.files,
  added: capture.files.reduce((sum, f) => sum + f.added, 0),
  removed: capture.files.reduce((sum, f) => sum + f.removed, 0),
  patch: capture.patch,
  truncated: capture.truncated,
});

type DeliveryOf = NonNullable<EvidencePack["delivery"]>;

function deliveryOf(event: EventOf<"delivery.finished">, linkRefused: boolean): DeliveryOf {
  const { ok, commit_sha, failed_step, error, failed_at } = event;
  const out: DeliveryOf = { ok };
  const pr = webUrl(event.pr_url);
  if (commit_sha !== undefined) out.commit_sha = commit_sha;
  if (pr !== undefined) out.pr_url = pr;
  if (failed_step !== undefined && event.last_attempt === undefined) out.failed_step = failed_step;
  if (error !== undefined) out.error = error;
  if (failed_at !== undefined) out.failed_at = failed_at;
  if (event.draft === true) out.draft = true;
  if (linkRefused) out.link_refused = true;
  return out;
}

// Workspace runs: one entry per repo of the last capture, with what the round said about it, then one per repo that
// has a change request of an earlier delivery and is not in the last capture.
function evidenceRepos(facts: Facts): EvidenceRepo[] {
  const last = facts.last_capture;
  if (last?.repos === undefined) return [];
  const round = facts.rounds.get(last.round);
  const setup = facts.setup.filter((s) => s.round === last.round);
  const withDelivery = (out: EvidenceRepo): EvidenceRepo => {
    const delivered = facts.repo_deliveries.get(out.repo);
    if (delivered !== undefined) {
      out.delivery = deliveryOf(delivered, facts.refused_links.has(out.repo));
      if (out.tree !== undefined && facts.repo_delivered_trees.get(out.repo) !== out.tree) out.delivery.stale = true;
    }
    const url = webUrl(facts.change_requests.get(out.repo));
    // The last try of a repo may have failed after an earlier one opened its change request.
    if (url !== undefined && out.delivery?.pr_url === undefined) out.delivery = { ...(out.delivery ?? { ok: false }), pr_url: url };
    return out;
  };
  const listed = new Set(last.repos.map((entry) => entry.repo));
  const branchOnly = new Set(branchesWithoutChangeRequest(facts));
  const earlier = (facts.workspace?.repos ?? []).flatMap((prepared): EvidenceRepo[] => {
    if (listed.has(prepared.repo)) return [];
    const out: EvidenceRepo = { repo: prepared.repo, project: prepared.project, gates_configured: false, changed_during_gates: [] };
    if (facts.change_requests.has(prepared.repo)) out.no_longer_changed = true;
    else if (branchOnly.has(prepared.repo)) out.branch_without_change_request = true;
    else return [];
    return [withDelivery(out)];
  });
  const current = last.repos.map((entry) => {
    const prepared = facts.workspace?.repos?.find((r) => r.repo === entry.repo);
    const diff = entry.tree === undefined ? undefined : round?.diffs.find((d) => d.repo === entry.repo && d.tree === entry.tree);
    const out: EvidenceRepo = { repo: entry.repo, gates_configured: entry.configured, changed_during_gates: entry.changed_during ?? [] };
    if (prepared !== undefined) out.project = prepared.project;
    const sandbox = sandboxReport(facts, entry.repo);
    // What the preparation said stays, also when no gate used it.
    const opened = prepared?.sandbox_opened ?? sandbox.opened;
    if (opened !== undefined) out.sandbox_opened = opened;
    if (sandbox.rounds !== undefined) out.sandbox_rounds = sandbox.rounds;
    const setupMode = setupSandbox(facts, entry.repo);
    if (setupMode !== undefined) out.setup_sandbox = setupMode;
    const base = diff?.base_sha ?? prepared?.base_sha;
    if (base !== undefined) out.base_sha = base;
    if (entry.tree !== undefined) out.tree = entry.tree;
    if (diff !== undefined) out.diff = diffOf(diff);
    const hidden = hiddenIn(diff, entry);
    if (hidden.ignored !== undefined && hidden.ignored.length > 0) out.ignored = hidden.ignored;
    if (hidden.ignored_incomplete !== undefined) out.ignored_incomplete = hidden.ignored_incomplete;
    if (entry.environments !== undefined) out.environments = entry.environments;
    if (entry.capture_error !== undefined) out.capture_error = entry.capture_error;
    const setupError = roundSetupError(entry, setup, round?.results ?? []);
    if (setupError !== undefined) out.setup_error = setupError;
    return withDelivery(out);
  });
  return [...current, ...earlier];
}

// Only a change request of the repo's own project reaches the browser as a link.
function remoteBranchEntry(check: RemoteBranch, claims: DeliveryClaims, repo?: string): RemoteBranch {
  const { change_request_url, ...rest } = check;
  const url = deliveryLink(claims, change_request_url, repo).link;
  return url === undefined ? rest : { ...rest, change_request_url: url };
}

function remoteBranches(facts: Facts): EvidencePack["remote_branches"] {
  const prepared = facts.workspace;
  if (prepared?.repos !== undefined) {
    const list = prepared.repos.flatMap((repo) => (repo.remote_branch === undefined ? [] : [{ repo: repo.repo, ...remoteBranchEntry(repo.remote_branch, facts.delivery_claims, repo.repo) }]));
    return list.length > 0 ? list : undefined;
  }
  return prepared?.remote_branch === undefined ? undefined : [remoteBranchEntry(prepared.remote_branch, facts.delivery_claims)];
}

function unfetchedBases(facts: Facts): EvidencePack["unfetched_bases"] {
  const prepared = facts.workspace;
  if (prepared === undefined) return undefined;
  const entry = (repo: string | undefined, from: { base_ref: string; base_sha: string; fetch_error?: string | undefined }) => ({
    ...(repo === undefined ? {} : { repo }),
    base_ref: from.base_ref,
    base_sha: from.base_sha,
    ...(from.fetch_error === undefined ? {} : { error: from.fetch_error }),
  });
  const list = prepared.repos !== undefined ? prepared.repos.filter((repo) => !repo.fetched).map((repo) => entry(repo.repo, repo)) : prepared.fetched ? [] : [entry(undefined, prepared)];
  return list.length > 0 ? list : undefined;
}

// The delivery goes to the branch that the runner reports here. A type that the request named must be the one before the
// "/"; without one the runner takes it from the labels of the ticket, so every type is right.
function otherBranch(run: Run, facts: Facts): EvidencePack["other_branch"] {
  const prepared = facts.workspace?.branch;
  // A verify-only run delivers nothing.
  if (prepared === undefined || isVerifyOnly(run)) return undefined;
  const sent = run.workspace === undefined ? sentBranch(run, facts) : undefined;
  if (sent !== undefined) return prepared === sent ? undefined : { expected: sent, sent: true };
  const project = facts.ticket?.ticket_key;
  const key = run.ticket?.key ?? (project === undefined || run.ticket === undefined ? undefined : `${project}-${run.ticket.number}`);
  if (key === undefined) return undefined;
  const types = run.change_type_chosen === true && run.change_type !== undefined ? [run.change_type] : ChangeType.options;
  return types.some((type) => prepared === `${branchPrefix(type)}/${key}`) ? undefined : { expected: `${branchPrefix(run.change_type ?? "feat")}/${key}` };
}

function branchChoices(facts: Facts): EvidencePack["branch_choices"] {
  // The branch that was continued is the one the run was prepared with.
  const prepared = facts.workspace?.branch;
  const list: NonNullable<EvidencePack["branch_choices"]> = [];
  for (const e of facts.evaluations) {
    if (e.decision !== "use_remote_branch" && e.decision !== "use_other_branch") continue;
    const branch = e.decision === "use_other_branch" ? e.branch : prepared;
    list.push(branch === undefined ? { decision: e.decision } : { decision: e.decision, branch });
  }
  return list.length > 0 ? list : undefined;
}

// node: a memory node as it is now, absent when it was deleted. changedSince: whether a person edited, retired or restored
// it at that time or later. "unknown": the store could not be read.
export type MemoryLookup = {
  changedSince: (id: string, at: string) => boolean | "unknown";
  node: (id: string) => Pick<MemoryNode, "status" | "kind" | "title" | "repo" | "workspace" | "updated_at" | "confirmed_at" | "check"> | undefined | "unknown";
};

function memoryServed(facts: Facts, lookup: MemoryLookup): EvidenceMemoryServed[] | undefined {
  const list = facts.memory_served.flatMap((event) =>
    event.node_ids.map((id): EvidenceMemoryServed => {
      const entry: EvidenceMemoryServed = { node_id: id, stage: event.stage, via: event.via, status: "deleted" };
      if (event.round !== undefined) entry.round = event.round;
      const node = lookup.node(id);
      if (node === "unknown") {
        entry.status = "unknown";
        return entry;
      }
      if (node === undefined) return entry;
      entry.status = node.status;
      entry.kind = node.kind;
      entry.title = node.title;
      if (node.repo !== undefined) entry.repo = node.repo;
      if (node.workspace !== undefined) entry.workspace = node.workspace;
      return entry;
    }),
  );
  return list.length > 0 ? list : undefined;
}

function constraintsOf(facts: Facts, lookup: MemoryLookup): EvidenceConstraint[] | undefined {
  const list = (facts.constraints?.constraints ?? []).map((fixed): EvidenceConstraint => {
    const node = lookup.node(fixed.node_id);
    if (node === undefined || node === "unknown") return { ...fixed, status: node ?? "deleted" };
    let changed: boolean | "unknown" = node.updated_at !== fixed.node_updated_at;
    // "Still true" makes updated_at later and changes nothing else, so only the log knows of a change before it.
    if (changed && node.updated_at === node.confirmed_at && facts.constraints_at !== undefined && JSON.stringify(node.check) === JSON.stringify(fixed.check)) {
      changed = lookup.changedSince(fixed.node_id, facts.constraints_at);
    }
    if (changed === "unknown") return { ...fixed, status: "unknown" };
    return { ...fixed, status: node.status, title: node.title, ...(changed ? { changed_since: true as const } : {}) };
  });
  return list.length > 0 ? list : undefined;
}

function planStepOf(run: Run, { plan, plan_decided_at }: Facts): EvidencePack["plan_step"] {
  const { decided, proposal } = plan;
  if (run.plan !== true || decided === undefined || decided.decision === "change") return undefined;
  const at = plan_decided_at === undefined ? {} : { at: plan_decided_at };
  const by = decided.by === undefined ? {} : { by: decided.by };
  if (decided.decision === "without") return { number: decided.number, decision: "without", ...by, ...at };
  return { number: decided.number, decision: "approve", ...(proposal?.plan === undefined ? {} : { plan: proposal.plan }), answers: decided.answers ?? [], ...by, ...at };
}

// The entries of the latest report, and every answered one of earlier reports, in the order of report and entry.
function decisionEntries(facts: Facts): DecisionEntry[] {
  const answered = new Map(facts.answers.map((a) => [`${a.report}:${a.entry}`, a]));
  const entry = (report: number, index: number, decision: string): DecisionEntry => {
    const a = answered.get(`${report}:${index}`);
    if (a === undefined) return { report, entry: index, decision, open: true };
    return { report, entry: index, decision: a.decision, open: false, answer: a.answer, ...(a.text === undefined ? {} : { text: a.text }), ...(a.by === undefined ? {} : { by: a.by }), at: a.at };
  };
  const earlier = facts.answers.filter((a) => a.report !== facts.report_count).map((a) => entry(a.report, a.entry, a.decision));
  const marks = entryMarks(facts);
  const latest = (facts.report?.open_decisions ?? []).map((decision, index) => {
    const one = entry(facts.report_count, index, decision);
    return one.open ? { ...one, ...marks[index] } : one;
  });
  return [...earlier, ...latest].sort((a, b) => a.report - b.report || a.entry - b.entry);
}

// `memory`: without it the pack has no memory_served and no constraints (the pull request body and the delivery decision never read a node).
const sameTarget = (decision: Pick<EventOf<"delivery.decided">, "round" | "tree" | "trees">, pack: EvidencePack): boolean =>
  decision.round === pack.latest?.round && decision.tree === pack.tree && JSON.stringify(decision.trees ?? null) === JSON.stringify(pack.trees ?? null);

export function evidenceFromFacts(run: Run, facts: Facts, memory?: MemoryLookup): EvidencePack {
  const workspace = run.workspace !== undefined;
  const capture = facts.capture;
  const capturedRound = workspace ? facts.last_capture?.round : capture?.round;
  const captured = capturedRound === undefined ? undefined : facts.rounds.get(capturedRound);
  const details: EvidencePack["report_problem_details"] = [];
  if (facts.report_problem !== undefined) details.push({ stage: facts.report_problem_stage ?? "implement", problem: facts.report_problem });
  if (facts.review_problem !== undefined) details.push({ stage: "review", problem: facts.review_problem });
  const problems = details.map((d) => d.problem);
  if (captured !== undefined) problems.push(...testCountProblems(captured.results, facts.rounds.get(0)?.results ?? []));
  if (hasCapture(facts) && facts.uncaptured_work) problems.push(UNCAPTURED_NOTE);
  if (capture !== undefined) problems.push(...diffWarnings(capture));
  if (workspace) {
    for (const entry of facts.last_capture?.repos ?? []) {
      const diff = captured?.diffs.find((d) => d.repo === entry.repo && d.tree === entry.tree);
      if (diff !== undefined) problems.push(...diffWarnings(diff, hiddenIn(diff, entry)).map((warning) => `Repo ${entry.repo}: ${warning}`));
    }
    for (const hidden of facts.last_capture?.unchanged_ignored ?? []) {
      const warning = ignoredWarning(hidden.ignored, hidden.ignored_incomplete === true);
      if (warning !== undefined) problems.push(`Repo ${hidden.repo} (no change in its tree): ${warning}`);
    }
  }

  const pack: EvidencePack = {
    run_id: run.id,
    gates_configured: facts.gates_configured ?? false,
    rounds: [...facts.rounds.entries()]
      .filter(([round]) => round > 0)
      .sort(([a], [b]) => a - b)
      .map(([round, value]) => gateRound(round, value)),
    gates_passed: gatesPassed(facts) === true,
    changed_during_gates: workspace ? [] : (captured?.finished?.changed_during ?? []),
    fix_rounds: facts.fix_rounds,
    report_problems: problems,
    report_problem_details: details,
    policy_denials: facts.denials,
  };
  if (!workspace && captured?.finished?.environments !== undefined) pack.environments = captured.finished.environments;
  if (facts.lost_events > 0) pack.lost_events = facts.lost_events;
  const commands = tryCommands(facts);
  if (commands.length > 0) pack.try_commands = commands;
  const nextRound = nextRoundOf(run, facts);
  if (nextRound !== undefined) pack.next_round = nextRound;
  const pushed = branchPushView(run, facts);
  if (pushed !== undefined) pack.branch_push = pushed;
  const refusal = run.state === "to_evaluate" ? pushRefusal(run, facts) : undefined;
  if (refusal !== undefined) pack.branch_push_refusal = refusal;
  if (capture?.tree !== undefined) pack.tree = capture.tree;
  const subject = subjectOf(run, facts);
  if (subject !== undefined) {
    const { repo, number, title, body } = subject;
    pack.ticket = { repo, ...(number === undefined ? {} : { number }), title, body };
    // The key the server stored, not the one the runner reported.
    if (run.ticket?.key !== undefined) pack.ticket.key = run.ticket.key;
    const url = webUrl(subject.url);
    if (url !== undefined) pack.ticket.url = url;
  }
  if (run.instructions !== undefined) pack.instructions = run.instructions;
  if (run.preset !== undefined) pack.preset = runPreset(run);
  if (facts.workspace?.agent_context !== undefined) pack.agent_context = facts.workspace.agent_context;
  if (facts.workspace?.branch !== undefined) pack.branch = facts.workspace.branch;
  const remote = remoteBranches(facts);
  if (remote !== undefined) pack.remote_branches = remote;
  const unfetched = unfetchedBases(facts);
  // Nothing is fetched for a typed task, so a base that was not fetched is not something to look at.
  if (unfetched !== undefined && run.task === undefined) pack.unfetched_bases = unfetched;
  if (run.task !== undefined && facts.workspace?.base_date !== undefined) pack.base_date = facts.workspace.base_date;
  const kept = keptView(run, facts);
  if (kept !== undefined) pack.kept = kept;
  const choices = branchChoices(facts);
  if (choices !== undefined) pack.branch_choices = choices;
  const other = otherBranch(run, facts);
  if (other !== undefined) pack.other_branch = other;
  if (run.workspace !== undefined) {
    pack.workspace = run.workspace;
    pack.repos = evidenceRepos(facts);
    pack.trees = lastCaptureTrees(facts);
    const touched = facts.last_capture?.touched ?? [];
    if (touched.length > 0) pack.touched_during_gates = touched;
    const cloned = facts.workspace?.repos?.map((r) => r.repo);
    if (cloned !== undefined) pack.workspace_repos = cloned;
    if (run.picked_repos !== undefined) pack.picked_repos = run.picked_repos;
  } else {
    const base = currentBase(facts);
    if (base !== undefined) pack.base_sha = base;
    const baseMerges = evidenceBaseMerges(facts, run.state === "running" && facts.base_merge !== undefined);
    if (baseMerges !== undefined) pack.base_merges = baseMerges;
    const sandbox = sandboxReport(facts);
    if (sandbox.opened !== undefined) pack.sandbox_opened = sandbox.opened;
    if (sandbox.rounds !== undefined) pack.sandbox_rounds = sandbox.rounds;
    const setupMode = setupSandbox(facts);
    if (setupMode !== undefined) pack.setup_sandbox = setupMode;
  }
  const baseline = facts.rounds.get(0);
  if (baseline !== undefined) pack.baseline = gateRound(0, baseline);
  const latest = pack.rounds.at(-1);
  if (latest !== undefined) pack.latest = latest;
  if (capture !== undefined) pack.diff = diffOf(capture);
  const current = workspace ? (captured?.diffs ?? []).filter((d) => facts.last_capture?.repos?.some((entry) => entry.repo === d.repo && entry.tree === d.tree)) : capture === undefined ? [] : [capture];
  const credentials = credentialsOf(facts, current);
  if (credentials !== undefined) pack.credentials = credentials;
  if (facts.report !== undefined) pack.report = facts.report;
  const planStep = planStepOf(run, facts);
  if (planStep !== undefined) pack.plan_step = planStep;
  const decisions = decisionEntries(facts);
  if (decisions.length > 0) pack.decisions = decisions;
  if (facts.review !== undefined) pack.review = facts.review;
  if (facts.blockers_sent_to_fix.length > 0) pack.blockers_sent_to_fix = facts.blockers_sent_to_fix;
  const usage = sumUsage(facts.usage.values());
  if (usage !== undefined) pack.usage = usage;
  const title = shownTitle(run, facts);
  if (title !== undefined) pack.commit_title = title;
  const type = commitType(run, facts);
  if (title !== undefined && type !== undefined) pack.commit_type = type;
  if (facts.delivery !== undefined) pack.delivery = deliveryOf(facts.delivery, facts.refused_links.has(""));
  // A decision is shown only for the tree and the gate round it was about.
  // A waiting run that a person answered since: the reasons of the decision name decisions that are not open any more.
  if (facts.decision !== undefined && sameTarget(facts.decision, pack) && !(run.state === "to_evaluate" && facts.answered_since_decision)) {
    const { type, ...decision } = facts.decision;
    void type;
    pack.delivery_decision = decision;
  }
  if (run.delivered_by !== undefined) pack.delivered_by = run.delivered_by;
  if (run.merge !== undefined) pack.merge = run.merge;
  if (run.looked_at !== undefined) pack.looked_at = run.looked_at;
  if (facts.ticket_comment !== undefined) {
    const { ok, tracker, ticket, error } = facts.ticket_comment;
    pack.ticket_comment = { ok, tracker, ticket };
    const url = webUrl(facts.ticket_comment.url);
    if (url !== undefined) pack.ticket_comment.url = url;
    if (error !== undefined) pack.ticket_comment.error = error;
    if (!ok && facts.ticket_comment.not_written === true) pack.ticket_comment.not_written = true;
  }
  const served = memory === undefined ? undefined : memoryServed(facts, memory);
  if (served !== undefined) pack.memory_served = served;
  const constraints = memory === undefined ? undefined : constraintsOf(facts, memory);
  if (constraints !== undefined) pack.constraints = constraints;
  const leftOut = facts.memory_served.flatMap((e) => (e.left_out === undefined ? [] : [{ stage: e.stage, ...(e.round !== undefined ? { round: e.round } : {}), count: e.left_out }]));
  if (memory !== undefined && leftOut.length > 0) pack.memory_left_out = leftOut;
  return pack;
}

function tryCommands({ workspace }: Facts): TryCommands[] {
  return (workspace?.try_commands ?? []).slice(0, PUSH_LIMITS.commands).map(({ repo, setup, start }) => ({
    ...(repo === undefined ? {} : { repo }),
    setup: setup.slice(0, PUSH_LIMITS.commands).map(cutCommand),
    ...(start === undefined ? {} : { start: cutCommand(start) }),
  }));
}

// Only with a branch and a base that are safe to show in a command of the person's shell.
function keptView(run: Run, facts: Facts): EvidencePack["kept"] {
  const { delivery, workspace } = facts;
  if (run.task === undefined || run.state !== "delivered" || delivery?.ok !== true || delivery.kept === undefined || workspace === undefined) return undefined;
  const { branch } = delivery;
  if (runBranchProblem(branch) !== null || !/^[A-Za-z0-9._/-]+$/.test(branch) || !/^[0-9a-f]{40,64}$/.test(workspace.base_sha)) return undefined;
  const source = workspace.local_source;
  const { bytes, expires_at, path } = delivery.kept;
  const plain = (text: string | undefined): text is string => text !== undefined && !/[\p{Cc}\p{Cf}]/u.test(text);
  const until = expires_at === undefined ? {} : { expires_at };
  return { file: patchFileName(run.task.title, run.id), bytes, ...until, branch, base_sha: workspace.base_sha, ...(plain(source) ? { local_source: source } : {}), ...(plain(path) ? { path } : {}) };
}

// Pure: the pack is rebuilt from the stored events each time it is asked for.
export function buildEvidence(run: Run, events: readonly EventEnvelope[], memory?: MemoryLookup): EvidencePack {
  const pack = evidenceFromFacts(run, deriveFacts(events), memory);
  const at = pack.delivery_decision === undefined ? undefined : lastDecided(events)?.at;
  if (at !== undefined) pack.delivery_decided_at = at;
  return pack;
}

function lastDecided(events: readonly EventEnvelope[]): { at: string; event: EventOf<"delivery.decided"> } | undefined {
  const last = events.findLast((e) => e.origin === "orchestrator" && e.event.type === "delivery.decided");
  return last?.event.type === "delivery.decided" ? { at: last.ts, event: last.event } : undefined;
}

// The size of the change as the server measured it last. repo: that repo of a workspace run, as its last automatic
// delivery was decided.
export function measuredSize(events: readonly EventEnvelope[], repo?: string): { changed_lines?: number | undefined; files?: number | undefined } {
  const decided = repo === undefined ? events : events.filter((e) => e.event.type !== "delivery.decided" || (e.event.shadow === false && isAutomaticDecision(e.event)));
  const limits = (lastDecided(decided)?.event.policy?.limits ?? []).filter((l) => l.repo === repo);
  return limits.length === 1 ? { changed_lines: limits[0]?.changed_lines, files: limits[0]?.files } : {};
}

// Text written by a model, or by whoever wrote the issue, is shown as code: no mention, link, image, HTML or
// closing keyword in it can become live on the forge.
const quoted = (text: string): string => fenced(text.replace(/\r\n?/g, "\n"));
// One entry of a list of agent texts: it cannot start a line that reads as an entry of its own.
const oneLine = (text: string): string => text.replace(/[\s\u0085]+/g, " ").trim();

type BodyParts = {
  first: string | undefined;
  run: Run;
  gatesConfigured: boolean;
  verdicts: readonly GateVerdict[] | undefined;
  noGates: string;
  override: boolean;
  // evaluation.recorded.confirmed_disputes of the approval.
  confirmed: readonly number[];
  tree: string | undefined;
  findings: readonly Finding[] | undefined;
  // Findings of the last review that the text of another repo shows.
  elsewhere: number;
  // An earlier review of the run had blockers (blockers_sent_to_fix), also when none of them is shown here.
  reviewedBefore: boolean;
  pack: EvidencePack;
  // The decision of a delivery that no person approved. repo: the one repo of a workspace run the body is about.
  automatic?: DeliveryDecision | undefined;
  repo?: string;
};

const CHECK_WORDS: Readonly<Record<DecisionCheckId, string>> = {
  setting: "Switched on by a person and bound to this project",
  run: "No person action on this change",
  runner: "Runner online and able to merge",
  gates_green: "No required gate failed",
  real_gates: "A required gate of the repo passed",
  no_open_warnings: "No open warnings",
  size: "Size",
  protected_paths: "No protected path",
};

// Fixed words and numbers of the stored decision only: no name of a person and no text of an agent.
function automaticLines(run: Run, decision: DeliveryDecision, repo: string | undefined): string[] {
  const limit = decision.policy?.limits.find((l) => l.repo === repo);
  const isProtected = repo === undefined ? decision.forge_protection === "protected" : decision.forge_protection_claims?.find((c) => c.repo === repo)?.state === "protected";
  const several = repo === undefined ? undefined : (decision.trees ?? []).length;
  const size = limit === undefined ? "ok" : `${limit.changed_lines ?? "?"} of at most ${limit.max_changed_lines ?? "?"} changed lines, ${limit.files ?? "?"} of at most ${limit.max_files ?? "?"} files`;
  const lines = [
    `Produced by BRT run ${run.id}. **No person approved this change.** The checks below passed, so BRT delivers it and asks the forge to merge it.`,
    "",
    ...(several === undefined || several < 2 ? [] : [`This is one of ${several} change requests of the run, one per repo. BRT merges them one after the other when the checks of all of them pass. If one merge is refused, the ones before it stay merged and the rest stays open for a person.`, ""]),
  ];
  if (!isProtected) lines.push(`**Warning.** ${NO_INDEPENDENT_CHECK}`, "");
  lines.push("## Checks of the automatic delivery", "", "| Check | Result |", "|---|---|");
  for (const check of decision.checks) lines.push(`| ${CHECK_WORDS[check.id]} | ${!check.ok ? "no" : check.id === "size" ? size : "yes"} |`);
  return lines;
}

// Each earlier blocker makes the text longer, and a forge refuses a text that is too long.
const MAX_EARLIER_DETAIL = 1000;
const shortened = (f: Finding): Finding => (f.detail.length <= MAX_EARLIER_DETAIL ? f : { ...f, detail: `${f.detail.slice(0, MAX_EARLIER_DETAIL)}… (shortened)` });

const quotedFindings = (findings: readonly Finding[], repo: string | undefined): string =>
  quoted(
    findings
      .map((f) => {
        const place = [repo !== undefined && f.repo !== undefined && f.repo !== repo ? `repo ${f.repo}` : "", f.file === undefined ? "" : `${f.file}${f.line === undefined ? "" : `:${f.line}`}`].filter(Boolean).join(", ");
        const where = place === "" ? "" : ` (${place})`;
        return `[${f.severity}] ${f.title}${where}${f.detail === "" ? "" : `\n  ${f.detail.replace(/\n/g, "\n  ")}`}`;
      })
      .join("\n"),
  );

function bodyOf(parts: BodyParts): string {
  const { pack, verdicts } = parts;
  const lines: string[] = [];
  if (parts.first !== undefined) lines.push(parts.first, "");
  if (parts.automatic === undefined) lines.push(`Produced by BRT run ${parts.run.id} and evaluated by a human.`, "");
  else lines.push(...automaticLines(parts.run, parts.automatic, parts.repo), "");
  if (pack.plan_step?.decision === "approve") lines.push(PLAN_APPROVED_LINE, "");

  const merges = baseMergeLines(pack.base_merges);
  if (merges.length > 0) lines.push(...merges, "");

  lines.push("## Gates", "");
  if (!parts.gatesConfigured) lines.push(parts.noGates);
  const newFailures: string[] = [];
  const uncomparedFailures: string[] = [];
  const uncompared: string[] = [];
  if (verdicts !== undefined && verdicts.length > 0) {
    lines.push("| Gate | Required | Verdict | New failures |", "|---|---|---|---|");
    for (const v of verdicts) {
      lines.push(`| ${v.gate_id} | ${v.required ? "yes" : "no"} | ${v.verdict} | ${v.new_failures.length || "-"} |`);
      const why = v.verdict === "passed" ? undefined : noBaselineReason(v, pack.baseline?.results ?? []);
      if (why !== undefined) uncompared.push(`Gate ${v.gate_id} ${why}, so there is nothing to compare its failure with.`);
      (why === undefined && v.verdict !== "baseline_broken" ? newFailures : uncomparedFailures).push(...v.new_failures.map((name) => `${v.gate_id}: ${name}`));
    }
  } else if (parts.gatesConfigured) {
    lines.push("No gate round finished.");
  }
  if (uncompared.length > 0) lines.push("", ...uncompared);
  if (parts.gatesConfigured && verdicts !== undefined && verdicts.length > 0) {
    const round = { verdicts: [...verdicts], results: pack.latest?.results };
    const reasons = uncheckedReasons(round, pack.baseline?.results).map(({ text }) => text).join("; ");
    if (checkScope(round) === "none") lines.push("", `**No required gate checked this change**${reasons === "" ? "" : `: ${reasons}`}.`);
    else if (reasons !== "") lines.push("", `Not all of this change was checked: ${reasons}.`);
  }
  const fewer = fewerPassed({ verdicts: [...(verdicts ?? [])], results: pack.latest?.results }, pack.baseline?.results);
  if (fewer.length > 0) lines.push("", `Fewer tests passed than before the change: ${fewer.map((f) => f.text).join("; ")}.`);
  if (newFailures.length > 0) lines.push("", "New failing tests:", "", quoted(newFailures.join("\n")));
  if (uncomparedFailures.length > 0) lines.push("", "Failing tests with nothing to compare them with:", "", quoted(uncomparedFailures.join("\n")));
  if (parts.override) lines.push("", `The human approved this change although ${!pack.gates_passed && onlyTooLarge(pack.latest) ? "it is over the size limit" : "the gates did not pass"}.`);
  if (parts.tree !== undefined) lines.push("", `The commit has the tree ${parts.tree.replace(/[^0-9a-f]/gi, "")}, the change the gates judged.`);
  const earlier = sentToFixSummary(pack);
  if (earlier !== undefined) lines.push("", earlier.sentence);
  const confirmed = entryNumbers((pack.blockers_sent_to_fix ?? []).filter((sent) => parts.confirmed.includes(sent.fix)));
  if (confirmed.fixes !== "") lines.push("", `The human confirmed that the blockers of review fix round ${confirmed.fixes} may still be open.`);
  if (confirmed.reviews !== "") lines.push("", `The human confirmed that the run did not use the report of review ${confirmed.reviews}, and that a blocker in it may still be open.`);
  if (confirmed.toPerson !== "") lines.push("", `The human confirmed that the blockers of review ${confirmed.toPerson}, after which a person sent the run on, may still be open.`);
  lines.push("", "---", "", "The sections below hold text that the agents of the run wrote.", "");

  lines.push("## Summary", "", pack.report === undefined ? "The session reported no summary." : quoted(pack.report.summary), "");

  lines.push("## Review", "");
  const findings = parts.findings ?? [];
  const reviewer = parts.reviewedBefore ? "The last review" : "The reviewer";
  const others = `${parts.elsewhere} ${parts.elsewhere === 1 ? "finding" : "findings"} in other repos of the run`;
  if (pack.review === undefined) lines.push(parts.reviewedBefore ? "There is no valid review of this change." : "There is no review.");
  else if (findings.length === 0) lines.push(parts.elsewhere === 0 ? `${reviewer} found no problems.` : `${reviewer} found no problems in this repo. It reported ${others}.`);
  else {
    lines.push(quotedFindings(findings, parts.repo));
    if (parts.elsewhere > 0) lines.push("", `${reviewer} also reported ${others}.`);
  }
  if (earlier !== undefined) lines.push("", `### ${EARLIER_BLOCKERS}`);
  for (const sent of pack.blockers_sent_to_fix ?? []) {
    const from = notSent(sent) ? `Review ${sent.review}` : `Found by review ${sent.review}, sent to review fix round ${sent.fix}`;
    lines.push("", `${from}. ${entryText(pack, sent)}`);
    if (sent.blockers.length > 0) lines.push("", quotedFindings(sent.blockers.map(shortened), parts.repo));
  }
  lines.push("");

  lines.push("## Open decisions", "");
  const decisions = askedDecisionIndexes(pack).map((index) => pack.report?.open_decisions[index] ?? "");
  if (decisions.length === 0) lines.push("None.");
  else lines.push(quoted(decisions.map((d) => `- ${oneLine(d)}`).join("\n")));
  // Not the text of a change: what a person writes to the agent is not copied into the change request.
  const answered = (pack.decisions ?? []).filter((d) => !d.open);
  // The answer of an earlier round is in the list already, with its own report.
  if (answered.length > 0) lines.push("", "## Decisions answered by a person", "", quoted(answered.map((d) => `- ${d.answer === "change" ? "change asked" : "accepted"}: ${JSON.stringify(oneLine(d.decision))}`).join("\n")));
  return lines.join("\n");
}

/** The whole subject of a cut title, above the description. It is one checked line, and nothing in it is markup. */
export const underSubject = (full: string | undefined, body: string): string =>
  full === undefined ? body : `${full.replace(/[\\*_[\]|~!$]/g, "\\$&").replace(/^(\d+)([.)])/, "$1\\$2")}\n\n${body}`;

/**
 * The machine-made part (ticket link, gates, override) comes first, so text a model wrote cannot hide it.
 */
export function prBody(pack: EvidencePack, run: Run, override: boolean, automatic?: DeliveryDecision, confirmed: readonly number[] = []): string {
  // A closing keyword works only for an issue of the forge itself. A ticket named by a key lives in another tracker.
  const first = run.ticket?.key !== undefined ? `Ticket: ${run.ticket.key}` : pack.ticket !== undefined ? `Closes #${pack.ticket.number}` : undefined;
  return bodyOf({
    first,
    run,
    gatesConfigured: pack.gates_configured,
    verdicts: pack.latest?.verdicts,
    noGates: "No gates are configured for this repo, so nothing mechanical checked this change.",
    override,
    confirmed,
    tree: pack.tree,
    findings: pack.review?.findings,
    elsewhere: 0,
    reviewedBefore: pack.blockers_sent_to_fix !== undefined,
    pack,
    automatic,
  });
}

/**
 * The description of the change request of one repo of a workspace run. Only the repo whose tracker has the issue
 * closes it; the others name it. The gate rows are those of this repo. A finding is shown in the repo it names, and
 * in every repo when it names none of those that are delivered.
 */
export function workspacePrBody(pack: EvidencePack, run: Run, override: boolean, repo: string, tree: string, automatic?: DeliveryDecision, confirmed: readonly number[] = []): string {
  const ticket = pack.ticket;
  let first: string | undefined;
  if (run.ticket?.key !== undefined) first = `Ticket: ${run.ticket.key}`;
  else if (ticket !== undefined) first = run.repo === repo ? `Closes #${ticket.number}` : `Ticket: ${ticket.repo}#${ticket.number}`;
  const entry = pack.repos?.find((r) => r.repo === repo);
  // A repo that this delivery leaves out gets no text, so what names it is shown in every text.
  const delivered = new Set((pack.repos ?? []).filter((r) => r.tree !== undefined).map((r) => r.repo));
  const isHere = (f: Finding) => f.repo === repo || f.repo === undefined || !delivered.has(f.repo);
  const findings = pack.review?.findings.filter(isHere);
  const sentHere = pack.blockers_sent_to_fix?.map((sent) => ({ ...sent, blockers: sent.blockers.filter(isHere) })).filter((sent) => sent.blockers.length > 0 || sent.unreadable === true);
  return bodyOf({
    first,
    run,
    gatesConfigured: entry?.gates_configured ?? false,
    verdicts: pack.latest?.verdicts?.filter((v) => v.repo === repo),
    noGates: `No gates are configured for repo ${repo}, so nothing mechanical checked its change.`,
    override,
    confirmed,
    tree,
    findings,
    elsewhere: (pack.review?.findings.length ?? 0) - (findings?.length ?? 0),
    reviewedBefore: pack.blockers_sent_to_fix !== undefined,
    pack: { ...pack, blockers_sent_to_fix: sentHere },
    automatic,
    repo,
  });
}
