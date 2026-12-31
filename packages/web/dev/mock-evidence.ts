// The mock's own evidence pack builder: the EvidencePack of packages/protocol/src/runs/pipeline.ts from the stored
// events of one run. The real server has its own; this one only has to look right in the UI.
import { memoryChangedSince, memoryNodeNow } from "./mock-memory.ts";
import {
  type BlockersSentToFix,
  branchPushView,
  type BranchPush,
  type EvidenceBaseMerge,
  type EvidenceConstraint,
  type EvidenceMemoryServed,
  EvidencePack, emptyPlanState, foldPlan,
  GateResult,
  sameGate,
  sameRepoTrees,
  type ChangeType,
  type Event,
  type EvidenceRepo,
  type GateRound,
  type GateSandboxMode,
  type PreparedRepo,
  type Run,
  type SandboxOpened,
  type SandboxRound,
  type Stage,
  type StoredEvent,
  type Usage,
  type DeliveryDecision,
  findCredentials,
  patchFileName,
  SAMPLE_REPO,
  TYPED_PUSH_REFUSAL,
} from "@brt/protocol";

const FINAL: ReadonlySet<string> = new Set(["delivered", "discarded", "failed"]);
const SUBJECT = /^[a-z][^\n]{0,71}$/;

function subjectOf(reportSubject: string | undefined, title: string): string {
  if (reportSubject && SUBJECT.test(reportSubject) && !reportSubject.endsWith(".")) return reportSubject;
  const s = title.trim().replace(/\.+$/, "");
  return (s.charAt(0).toLowerCase() + s.slice(1)).slice(0, 72);
}

const addUsage = (a: Usage | undefined, b: Usage): Usage =>
  a
    ? {
        input_tokens: a.input_tokens + b.input_tokens,
        output_tokens: a.output_tokens + b.output_tokens,
        cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
        cache_creation_tokens: a.cache_creation_tokens + b.cache_creation_tokens,
        cost_usd_estimate: (a.cost_usd_estimate ?? 0) + (b.cost_usd_estimate ?? 0),
      }
    : b;

export function buildEvidence(run: Run, events: readonly StoredEvent[]): EvidencePack {
  const pack: Record<string, unknown> = { run_id: run.id };
  const baseMerges: EvidenceBaseMerge[] = [];
  const served: EvidenceMemoryServed[] = [];
  let constraints: EvidenceConstraint[] | undefined;
  const leftOut: { stage: Stage; round?: number; count: number }[] = [];
  if (run.instructions) pack.instructions = run.instructions;
  if (run.preset) pack.preset = run.preset;
  const rounds = new Map<number, GateRound>();
  const sandboxRounds = new Map<number, SandboxRound>();
  let setupSandbox: GateSandboxMode | undefined;
  let preparedSandbox: SandboxOpened | undefined;
  const sessionStage = new Map<string, Stage | undefined>();
  const sessionUsage = new Map<string, Usage>();
  const problems: string[] = [];
  const problemDetails: { stage: Stage; problem: string }[] = [];
  let implementSession: string | null = null;
  let tree: string | undefined;
  let changedDuring: string[] = [];
  let binaryFiles = 0;
  let truncated = false;
  // Set by a verdict about the last captured tree, cleared by anything that shows new work after it.
  let verdictCurrent = false;
  const denials: { name: string; reason: string; stage?: Stage }[] = [];
  let configured = true;
  let fixRounds = 0;
  let reviews = 0;
  // As the server: the tree each review read, and whether the last fix round after a review is still open.
  const blockedTrees: (string | undefined)[] = [];
  let reviewFixOpen = false;
  let blockers: BlockersSentToFix["blockers"] = [];
  let waiting: Pick<BlockersSentToFix, "review" | "blockers"> | undefined;
  let lastEnded: Stage | undefined;
  const sentToFix: BlockersSentToFix[] = [];
  let decided: DeliveryDecision | undefined;
  let decidedAt = "";
  let ticketKey = "GH";
  let ticketNumber = run.ticket?.number ?? 0;
  let ticketTitle = run.ticket_title ?? "";
  let reportSubject: string | undefined;
  let reports = 0;
  let listed: string[] = [];
  const answers: (Extract<Event, { type: "decision.answered" }> & { at: string })[] = [];
  // Workspace runs: the clones, the diff of each repo per round, and the last gates.finished with repos.
  let preparedRepos: PreparedRepo[] = [];
  const repoDiffs = new Map<number, Extract<Event, { type: "diff.captured" }>[]>();
  let lastCapture: Extract<Event, { type: "gates.finished" }> | undefined;
  const repoDeliveries = new Map<string, NonNullable<EvidenceRepo["delivery"]>>();
  const branchChoices: NonNullable<EvidencePack["branch_choices"]> = [];
  const captureTrees = () => (lastCapture?.repos ?? []).flatMap((r) => (r.tree === undefined ? [] : [{ repo: r.repo, tree: r.tree }]));

  const roundOf = (n: number) => {
    let r = rounds.get(n);
    if (!r) {
      r = { round: n, results: [] };
      rounds.set(n, r);
    }
    return r;
  };

  const push = { command_id: undefined as string | undefined, waiting: false, error: undefined as string | undefined, pushed: new Map<string, BranchPush["pushed"][number]>() };
  for (const { envelope } of [...events].sort((a, b) => a.cursor - b.cursor)) {
    const e = envelope.event;
    switch (e.type) {
      case "ticket.fetched":
        pack.ticket = { repo: e.repo, number: e.number, ...(e.key ? { key: e.key } : {}), title: e.title, body: e.body, ...(e.url ? { url: e.url } : {}) };
        ticketKey = e.ticket_key;
        ticketNumber = e.number;
        ticketTitle = e.title;
        break;
      case "delivery.decided": {
        const { type, ...decision } = e;
        void type;
        decided = decision;
        decidedAt = envelope.ts;
        const merged = baseMerges.at(-1);
        if (merged?.state === "merged") {
          merged.decision = e.mode === "auto" ? "auto" : "person";
          if (e.round !== undefined) merged.rounds = [{ round: e.round, passed: true }];
        }
        break;
      }
      case "base_merge.requested":
        baseMerges.push({ state: "merging", from_base_sha: e.from_base_sha, base_sha: e.base_sha, delivered_commit: e.commit_sha, rounds: [] });
        break;
      case "base.merged": {
        const merge = baseMerges.at(-1);
        if (merge === undefined) break;
        merge.at = envelope.ts;
        merge.state = e.ok ? "merged" : "failed";
        for (const [key, value] of Object.entries({ commit: e.merge_commit_sha, base_commits: e.base_commits, code: e.code, paths: e.paths, paths_left_out: e.paths_left_out })) if (value !== undefined) Object.assign(merge, { [key]: value });
        if (e.ok) pack.base_sha = e.base_sha;
        break;
      }
      case "decision.answered":
        answers.push({ ...e, at: envelope.ts });
        break;
      case "evaluation.recorded":
        if (e.decision === "request_changes") decided = undefined;
        if (e.decision === "use_remote_branch" || e.decision === "use_other_branch") branchChoices.push({ decision: e.decision, ...(e.branch ? { branch: e.branch } : {}) });
        break;
      case "workspace.prepared":
        if (e.repos) preparedRepos = e.repos;
        else pack.base_sha = e.base_sha;
        if (e.branch) pack.branch = e.branch;
        if (e.agent_context) pack.agent_context = e.agent_context;
        if (e.try_commands) pack.try_commands = e.try_commands;
        if (e.sandbox_opened) preparedSandbox = e.sandbox_opened;
        if (e.repos) {
          const checked = e.repos.flatMap((r) => (r.remote_branch ? [{ repo: r.repo, ...r.remote_branch }] : []));
          if (checked.length > 0) pack.remote_branches = checked;
        } else if (e.remote_branch) pack.remote_branches = [e.remote_branch];
        {
          const bases = e.repos ? e.repos.filter((r) => !r.fetched).map((r) => ({ repo: r.repo, base_ref: r.base_ref, base_sha: r.base_sha, ...(r.fetch_error ? { error: r.fetch_error } : {}) })) : e.fetched ? [] : [{ base_ref: e.base_ref, base_sha: e.base_sha, ...(e.fetch_error ? { error: e.fetch_error } : {}) }];
          if (bases.length > 0) pack.unfetched_bases = bases;
        }
        break;
      case "session.started":
        if (envelope.session_id) sessionStage.set(envelope.session_id, e.stage);
        if (e.stage !== "review") {
          implementSession = envelope.session_id;
          verdictCurrent = false;
        }
        break;
      case "message.user":
      case "turn.ended":
        if (envelope.session_id !== null && envelope.session_id === implementSession) verdictCurrent = false;
        break;
      case "usage.updated":
        if (envelope.session_id) sessionUsage.set(envelope.session_id, e.usage);
        break;
      case "policy.denied": {
        const stage = envelope.session_id ? sessionStage.get(envelope.session_id) : undefined;
        denials.push({ name: e.name, reason: e.reason, ...(stage ? { stage } : {}) });
        break;
      }
      case "gate.finished": {
        const result = GateResult.parse(e);
        const r = roundOf(e.round);
        r.results = [...r.results.filter((x) => !sameGate(x, result)), result];
        break;
      }
      case "gates.finished": {
        const r = roundOf(e.round);
        if (e.capture_error !== undefined) r.capture_error = e.capture_error;
        configured = e.configured;
        if (e.round > 0) changedDuring = e.changed_during ?? [];
        if (e.round > 0 && e.repos) {
          lastCapture = e;
          verdictCurrent = false;
        }
        if (e.sandbox_opened) {
          sandboxRounds.set(e.round, {
            round: e.round,
            ...e.sandbox_opened,
            ...(e.gate_sandbox !== undefined ? { gate_sandbox: e.gate_sandbox } : {}),
            ...(e.gate_net !== undefined ? { gate_net: e.gate_net } : {}),
            ...(e.gate_net_fallback !== undefined ? { gate_net_fallback: e.gate_net_fallback } : {}),
            ...(e.gate_cache !== undefined ? { gate_cache: e.gate_cache } : {}),
          });
        }
        break;
      }
      case "setup.finished": {
        if (e.gate_net !== undefined || e.gate_cache !== undefined) {
          setupSandbox = {
            ...(e.gate_net !== undefined ? { gate_net: e.gate_net } : {}),
            ...(e.gate_net_fallback ? { gate_net_fallback: true } : {}),
            ...(e.gate_cache !== undefined ? { gate_cache: e.gate_cache } : {}),
          };
        }
        break;
      }
      case "gates.verdict": {
        const r = roundOf(e.round);
        r.verdicts = e.verdicts;
        r.passed = e.passed;
        verdictCurrent = e.trees !== undefined ? e.passed && sameRepoTrees(e.trees, captureTrees()) : e.passed && e.tree !== undefined && e.tree === tree;
        break;
      }
      case "diff.captured":
        if (e.repo !== undefined) {
          repoDiffs.set(e.round, [...(repoDiffs.get(e.round) ?? []).filter((d) => d.repo !== e.repo), e]);
          verdictCurrent = false;
          break;
        }
        tree = e.tree;
        sentToFix.forEach((sent, i) => {
          if (blockedTrees[i] === undefined || sent.same_tree === true) return;
          if (tree === blockedTrees[i]) sent.same_tree = true;
          else if (reviewFixOpen && i === sentToFix.length - 1) sent.same_tree = false;
        });
        binaryFiles = e.files.filter((f) => f.binary).length;
        truncated = e.truncated;
        verdictCurrent = false;
        pack.diff = {
          files: e.files,
          added: e.files.reduce((n, f) => n + f.added, 0),
          removed: e.files.reduce((n, f) => n + f.removed, 0),
          patch: e.patch,
          truncated: e.truncated,
        };
        break;
      case "stage.started":
        if (e.stage === "review") reviews += 1;
        if (e.stage === "implement" || e.stage === "review") reviewFixOpen = false;
        if (e.stage === "fix" && lastEnded === "review") {
          sentToFix.push({ fix: sentToFix.length + 1, review: reviews, blockers, later_reviews: [] });
          blockedTrees.push(tree);
          reviewFixOpen = true;
        } else if (e.stage === "fix") fixRounds += 1;
        if (e.stage === "implement" && waiting !== undefined) {
          sentToFix.push({ fix: sentToFix.length + 1, ...waiting, later_reviews: [], not_sent: true, to_person: true });
          blockedTrees.push(undefined);
        }
        if (e.stage === "implement" || e.stage === "fix") {
          waiting = undefined;
          verdictCurrent = false;
          decided = undefined;
          delete pack.delivery;
          delete pack.review;
        }
        break;
      case "stage.ended":
        lastEnded = e.stage;
        break;
      case "memory.served":
        if (envelope.origin !== "orchestrator") break;
        for (const nodeId of e.node_ids) {
          const node = memoryNodeNow(nodeId);
          const note = node === undefined ? { status: "deleted" as const } : { status: node.status, kind: node.kind, title: node.title, ...(node.repo !== undefined ? { repo: node.repo } : {}), ...(node.workspace !== undefined ? { workspace: node.workspace } : {}) };
          served.push({ node_id: nodeId, stage: e.stage, via: e.via, ...(e.round !== undefined ? { round: e.round } : {}), ...note });
          if (e.left_out !== undefined && !leftOut.some((l) => l.stage === e.stage && l.round === e.round)) leftOut.push({ stage: e.stage, ...(e.round !== undefined ? { round: e.round } : {}), count: e.left_out });
        }
        break;
      case "constraints.fixed":
        if (envelope.origin !== "orchestrator") break;
        constraints ??= e.constraints.map((c): EvidenceConstraint => {
          const node = memoryNodeNow(c.node_id);
          return node === undefined ? { ...c, status: "deleted" } : { ...c, status: node.status, title: node.title, ...(node.updated_at === c.node_updated_at || (node.updated_at === node.confirmed_at && JSON.stringify(node.check) === JSON.stringify(c.check) && !memoryChangedSince(c.node_id, envelope.ts)) ? {} : { changed_since: true }) };
        });
        break;
      case "report.parsed":
        if (e.report) {
          pack.report = e.report;
          reports += 1;
          listed = e.report.open_decisions;
          reportSubject = e.report.commit_subject;
        }
        if (e.problem) {
          problems.push(`Implement session: ${e.problem}`);
          problemDetails.push({ stage: "implement", problem: e.problem });
        }
        break;
      case "review.parsed":
        if (e.unused_review !== undefined) {
          if (e.review !== undefined && e.blockers.length === 0) break;
          sentToFix.push({ fix: sentToFix.length + 1, review: e.unused_review, blockers: e.blockers, later_reviews: [], not_sent: true, ...(e.review === undefined ? { unreadable: true } : {}) });
          blockedTrees.push(undefined);
          break;
        }
        blockers = e.blockers;
        waiting = blockers.length > 0 ? { review: reviews, blockers } : undefined;
        if (e.review) {
          pack.review = e.review;
          for (const sent of sentToFix) sent.later_reviews.push({ review: reviews, blockers: e.blockers.length });
        }
        if (e.problem) {
          problems.push(`Review session: ${e.problem}`);
          problemDetails.push({ stage: "review", problem: e.problem });
        }
        break;
      case "branch.push_requested":
        Object.assign(push, { command_id: e.command_id, waiting: true, error: undefined });
        break;
      case "branch.pushed": {
        if (e.command_id !== push.command_id) break;
        for (const r of e.repos) if (r.ok && r.commit_sha) push.pushed.set(r.repo ?? "", { ...(r.repo === undefined ? {} : { repo: r.repo }), tree: r.tree, commit_sha: r.commit_sha, at: envelope.ts });
        Object.assign(push, { waiting: false, error: e.ok ? undefined : (e.error ?? e.repos.find((r) => r.error !== undefined)?.error ?? "no reason given") });
        break;
      }
      case "delivery.finished": {
        // As the server: the delivery is the one before.
        if (e.stopped) break;
        // As the server: after a push, a delivery says newer things about the branch.
        if (push.command_id !== undefined && (e.ok || e.failed_step === "pr")) {
          const delivered = e.repo === undefined ? tree : captureTrees().find((t) => t.repo === e.repo)?.tree;
          if (e.commit_sha && delivered) push.pushed.set(e.repo ?? "", { ...(e.repo === undefined ? {} : { repo: e.repo }), tree: delivered, commit_sha: e.commit_sha, at: envelope.ts });
          if (e.repo === undefined) push.error = undefined;
        }
        const delivery = {
          ok: e.ok,
          ...(e.commit_sha ? { commit_sha: e.commit_sha } : {}),
          ...(e.pr_url ? { pr_url: e.pr_url } : {}),
          ...(e.failed_step ? { failed_step: e.failed_step } : {}),
          ...(e.error ? { error: e.error } : {}),
          ...(e.failed_at ? { failed_at: e.failed_at } : {}),
          ...(e.draft ? { draft: true } : {}),
        };
        if (e.repo === undefined) pack.delivery = delivery;
        else {
          const opened = repoDeliveries.get(e.repo)?.pr_url;
          repoDeliveries.set(e.repo, delivery.pr_url === undefined && opened !== undefined ? { ...delivery, pr_url: opened } : delivery);
        }
        break;
      }
      case "ticket.commented": {
        const before = pack.ticket_comment as { ok: boolean; not_written?: boolean } | undefined;
        if (before?.ok === true && !e.ok) break;
        const unsure = before !== undefined && !before.ok && before.not_written !== true;
        pack.ticket_comment = {
          ok: e.ok,
          tracker: e.tracker,
          ticket: e.ticket,
          ...(e.url ? { url: e.url } : {}),
          ...(e.error ? { error: e.error } : {}),
          ...(!e.ok && e.not_written === true && !unsure ? { not_written: true } : {}),
        };
        break;
      }
      default:
        break;
    }
  }

  const after = [...rounds.values()].filter((r) => r.round > 0).sort((a, b) => a.round - b.round);
  const latest = after.at(-1);
  let usage: Usage | undefined;
  for (const u of sessionUsage.values()) usage = addUsage(usage, u);
  const type: ChangeType = run.change_type ?? "feat";

  const reported = [...sandboxRounds.values()].sort((a, b) => a.round - b.round);
  if (setupSandbox !== undefined) pack.setup_sandbox = setupSandbox;
  if (reported.length === 0) {
    if (preparedSandbox) pack.sandbox_opened = preparedSandbox;
  } else {
    pack.sandbox_rounds = reported;
    const union = (pick: (r: SandboxRound) => string[]) => [...new Set(reported.flatMap(pick))];
    const opened: SandboxOpened = { home_ro: union((r) => r.home_ro), home_rw: union((r) => r.home_rw), network_off: reported.some((r) => r.network_off) };
    if (opened.home_ro.length > 0 || opened.home_rw.length > 0 || opened.network_off) pack.sandbox_opened = opened;
  }

  if (run.workspace !== undefined) {
    const diffs = lastCapture ? (repoDiffs.get(lastCapture.round) ?? []) : [];
    pack.workspace = run.workspace;
    pack.trees = captureTrees();
    pack.repos = (lastCapture?.repos ?? []).map((entry): EvidenceRepo => {
      const prepared = preparedRepos.find((r) => r.repo === entry.repo);
      const diff = diffs.find((d) => d.repo === entry.repo && d.tree === entry.tree);
      return {
        repo: entry.repo,
        ...(prepared ? { project: prepared.project, base_sha: prepared.base_sha } : {}),
        ...(prepared?.sandbox_opened ? { sandbox_opened: prepared.sandbox_opened } : {}),
        ...(entry.tree ? { tree: entry.tree } : {}),
        ...(diff
          ? { diff: { files: diff.files, added: diff.files.reduce((n, f) => n + f.added, 0), removed: diff.files.reduce((n, f) => n + f.removed, 0), patch: diff.patch, truncated: diff.truncated } }
          : {}),
        gates_configured: entry.configured,
        changed_during_gates: entry.changed_during ?? [],
        ...(entry.capture_error ? { capture_error: entry.capture_error } : {}),
        ...(repoDeliveries.has(entry.repo) ? { delivery: repoDeliveries.get(entry.repo) } : {}),
      };
    });
    if ((lastCapture?.touched ?? []).length > 0) pack.touched_during_gates = lastCapture?.touched;
    if (preparedRepos.length > 0) pack.workspace_repos = preparedRepos.map((r) => r.repo);
    if (run.picked_repos !== undefined) pack.picked_repos = run.picked_repos;
    changedDuring = [];
  }

  const diffs: { repo?: string; diff?: EvidencePack["diff"] }[] = (pack.repos as typeof diffs | undefined) ?? [{ diff: pack.diff as EvidencePack["diff"] }];
  const found = diffs.flatMap(({ repo, diff }) => findCredentials(diff?.patch ?? "").map(({ path, line, kind }) => ({ ...(repo === undefined ? {} : { repo }), path, line, kind })));
  if (found.length > 0) pack.credentials = { found };

  if (push.command_id !== undefined) {
    pack.branch_push = branchPushView({
      command_id: push.command_id,
      waiting: push.waiting,
      unknown: false,
      error: push.error,
      pushed: [...push.pushed.values()],
      now: run.workspace !== undefined ? (lastCapture ? captureTrees() : undefined) : tree === undefined ? undefined : [{ tree }],
      workspace: run.workspace !== undefined,
      ended: FINAL.has(run.state),
      delivered: run.state === "delivered",
    });
  }

  // As the server: a decision is shown only for the tree and the gate round it was about.
  if (decided !== undefined && decided.round === latest?.round && decided.tree === tree && JSON.stringify(decided.trees ?? null) === JSON.stringify(pack.trees ?? null)) {
    pack.delivery_decision = decided;
    pack.delivery_decided_at = decidedAt;
  }
  for (const key of ["delivered_by", "merge", "looked_at"] as const) if (run[key] !== undefined) pack[key] = run[key];
  const open = baseMerges.at(-1);
  if (open?.state === "merging" && run.base_merge?.now !== "merging") open.unanswered = true;
  for (const merge of baseMerges) if (merge.rounds.length > 0) merge.baseline = "ran";
  if (baseMerges.length > 0) pack.base_merges = baseMerges;
  if (served.length > 0) pack.memory_served = served;
  if (constraints !== undefined && constraints.length > 0) pack.constraints = constraints;
  if (leftOut.length > 0) pack.memory_left_out = leftOut;
  if (sentToFix.length > 0) pack.blockers_sent_to_fix = sentToFix;
  if (branchChoices.length > 0) pack.branch_choices = branchChoices.map((c) => (c.branch === undefined && pack.branch !== undefined ? { ...c, branch: pack.branch } : c));
  // As the server: the change that the base merge replaced is gone, and no round has captured the new one.
  const unchecked = run.base_merge?.unchecked === true;
  if (unchecked) Object.assign(pack, { diff: undefined, review: undefined, delivery_decision: undefined, delivery_decided_at: undefined });
  const earlier = answers.filter((a) => a.report !== reports).map((a) => ({ report: a.report, entry: a.entry, decision: a.decision }));
  const decisions = [...earlier, ...listed.map((decision, entry) => ({ report: reports, entry, decision }))].map((entry) => {
    const answer = answers.find((a) => a.report === entry.report && a.entry === entry.entry);
    return answer === undefined ? { ...entry, open: true } : { ...entry, open: false, answer: answer.answer, text: answer.text, by: answer.by, at: answer.at };
  });
  if (decisions.length > 0) pack.decisions = decisions;
  const planned = events.map((e) => e.envelope).reduce((plan, { event }) => foldPlan(plan, event), emptyPlanState());
  const planDecided = planned.decided;
  if (run.plan === true && planDecided !== undefined && planDecided.decision !== "change") {
    const at = events.find((e) => e.envelope.event === planDecided)?.envelope.ts;
    pack.plan_step = { number: planDecided.number, decision: planDecided.decision, by: planDecided.by, at, ...(planDecided.decision === "approve" ? { plan: planned.proposal?.plan, answers: planDecided.answers } : {}) };
  }
  const typed = run.task;
  if (typed !== undefined) {
    pack.ticket = { repo: run.repo, title: typed.title, body: typed.text, labels: [] };
    pack.branch_push_refusal = TYPED_PUSH_REFUSAL;
    const base = events.map((e) => e.envelope.event).find((e) => e.type === "workspace.prepared")?.base_sha;
    if (run.state === "delivered" && run.branch !== undefined && base !== undefined) {
      const expires_at = events.map((e) => e.envelope.event).find((e) => e.type === "delivery.finished")?.kept?.expires_at;
      pack.kept = { ...(expires_at === undefined ? {} : { expires_at }), file: patchFileName(typed.title, run.id), bytes: 4096, branch: run.branch, base_sha: base, ...(run.repo === SAMPLE_REPO ? { local_source: `/var/lib/brt/workspace/${SAMPLE_REPO}` } : {}) };
    }
  }
  return EvidencePack.parse({
    ...pack,
    gates_configured: configured,
    ...(rounds.has(0) && !unchecked ? { baseline: rounds.get(0) } : {}),
    ...(latest ? { latest } : {}),
    rounds: after,
    gates_passed: verdictCurrent && !unchecked,
    ...(tree && !unchecked ? { tree } : {}),
    changed_during_gates: changedDuring,
    fix_rounds: fixRounds,
    report_problems: [
      ...problems,
      ...(binaryFiles > 0 ? [`${binaryFiles} ${binaryFiles === 1 ? "file is" : "files are"} binary or shown as text from binary content: check ${binaryFiles === 1 ? "it" : "them"} with care. The check for credentials cannot cover binary content.`] : []),
      ...(truncated ? ["The patch was cut at the size limit, so the change is not shown in full."] : []),
    ],
    report_problem_details: problemDetails,
    policy_denials: denials,
    ...(usage ? { usage } : {}),
    ...(typed !== undefined ? { commit_title: `${type}: ${subjectOf(reportSubject, typed.title)}`, commit_type: { type, from: run.change_type === undefined ? "default" : "chosen" } } : ticketNumber > 0 && ticketTitle ? { commit_title: `${type}(${ticketKey}-${ticketNumber}): ${subjectOf(reportSubject, ticketTitle)}`, commit_type: { type, from: run.change_type === undefined ? "default" : "chosen" } } : {}),
  });
}

// A prompt went to the implement session and no turn.ended of that session came after it.
export function implementTurnOpen(events: readonly StoredEvent[]): boolean {
  let session: string | null = null;
  let open = false;
  for (const { envelope } of [...events].sort((a, b) => a.cursor - b.cursor)) {
    const e = envelope.event;
    if (e.type === "session.started" && e.stage !== "review") {
      session = envelope.session_id;
      open = true;
    } else if (envelope.session_id !== null && envelope.session_id === session) {
      if (e.type === "message.user") open = true;
      if (e.type === "turn.ended" || e.type === "session.ended") open = false;
    }
  }
  return open;
}
