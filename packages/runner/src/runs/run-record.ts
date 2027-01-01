import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentName, RepoGates, type ChangeType, type EnvironmentNote, type Event, type Stage } from "@brt/protocol";
import type { DeliveryProgress } from "../delivery/deliver.ts";
import type { LastMerge, MergeProgress } from "../delivery/merge.ts";

type BaseMerged = Extract<Event, { type: "base.merged" }>;
type BranchPushed = Extract<Event, { type: "branch.pushed" }>;

export const RUN_RECORD = "brt-run.json";

// One clone of a workspace run. Every alias a later command or event names is looked up here.
export interface RepoRecord {
  repo: string;
  project: string;
  // FORGE_HOST of workflow.env, else the host of the origin URL of this clone.
  forge_host?: string;
  // As TicketRecord.origin, for this clone. Absent in a record made before it was kept.
  origin?: string;
  // Real path of the clone, and its path below ws/.
  path: string;
  rel: string;
  base_ref: string;
  base_branch: string;
  base_sha: string;
  // The repo's entry of gates.json when the run was prepared; null when it has none.
  gates: RepoGates | null;
  git_guard: Record<string, string>;
  settings_guard: Record<string, string>;
  // Hashes of AGENTS.md, CLAUDE.md and CLAUDE.local.md of the clone. Absent in a record made before it was kept.
  instructions_guard?: Record<string, string>;
  // Every gate of the repo has a round 0 result, from the base copy. Set once; the baseline never runs twice.
  baseline_done?: true;
  // The setup commands passed once in the clone of the run.
  setup_done?: true;
  // As TicketRecord.installed.
  installed?: string[];
  // As TicketRecord.baseline_hints, for the gates of this repo.
  baseline_hints?: Record<string, string[]>;
  // As TicketRecord.gate_caches, for the gates of this repo.
  gate_caches?: string[];
  // Their files after the gates of the last round (cacheStates).
  gate_cache_states?: Record<string, string>;
  // As in TicketRecord, for the gates of this repo.
  gate_environments?: string[];
  environment_notes?: EnvironmentNote[];
  environments_round?: number;
  // Every tree of this clone that a gate round captured. workspace.deliver delivers no other.
  captured?: string[];
  // The delivery of this repo, step by step. TicketRecord.delivery holds the result of the whole delivery.
  delivery?: DeliveryProgress;
  unfetched?: true;
}

// What a ticket run needs after a runner restart. Lives in the run directory, outside the clone.
// A workspace run has `workspace` and `repos`; `path` is then ws/, `repo` the label of the run, `project` the project
// the tracker read, `base_*` empty and `gates` null.
export interface TicketRecord {
  run_id: string;
  // Alias of the repo in workflow.env.
  repo: string;
  // The run has a typed task: no forge, no tracker, nothing is pushed. ticket_key and number are then placeholders.
  typed?: true;
  // The project on the forge: owner/name, or group/subgroup/name on GitLab.
  project: string;
  // FORGE of workflow.env when the run was prepared. Absent in older records: GitHub.
  forge?: string;
  // FORGE_HOST of workflow.env, else the host of the origin URL of the clone; absent when neither is known.
  forge_host?: string;
  // The origin of the clone as reported in workspace.prepared, without its login. The delivery pushes only there.
  origin?: string;
  // TRACKER of workflow.env when the run was prepared. Absent in older records: GitHub.
  tracker?: string;
  ticket_key: string;
  number: number;
  // Set when the ticket is named by a key such as PROJ-123; ticket_key and number are then its two parts.
  key?: string;
  change_type: ChangeType;
  branch: string;
  base_branch: string;
  base_sha: string;
  // Real paths.
  path: string;
  run_dir: string;
  // Kit files copied into the clone; sessions may not write them.
  protected: string[];
  model?: string;
  // The coding agent of the run. Absent: Claude.
  agent?: AgentName;
  // The repo's entry of gates.json when the run was prepared; null when it has none.
  gates: RepoGates | null;
  rounds_done: number[];
  // Runs on one repo: every tree a gate round captured, with its base commit. The review page reads files of no other.
  captures?: { tree: string; base_sha: string }[];
  delivery: DeliveryProgress;
  // The last run.push_branch: its id, what it asked for and its result, sent again when the same id comes again.
  push?: { id: string; key: string; event?: BranchPushed };
  // The comment on the ticket after the delivery, once the tracker was called. A repeated ticket.comment sends it again.
  ticket_comment?: Extract<Event, { type: "ticket.commented" }>;
  // Saved before the tracker is called, removed with the result. Set after a restart: the comment may exist.
  ticket_comment_started?: boolean;
  // Sessions live when the record was saved. After a restart they are gone and are reported as ended.
  sessions?: { session_id: string; stage: Stage }[];
  // From the start of a session until what it left is cleaned up: the empty read-only files that were there before it, so
  // they are none of its sandbox (sandboxLeftovers).
  own_empty?: string[];
  // Every implement session of the run: only their conversations may be resumed.
  implement_sessions?: string[];
  // The planning sessions of a run with a plan step: the next planning session and the build go on from one.
  plan_sessions?: string[];
  // Hashes of the git config and hooks, and of the Claude Code settings files, taken when the clone was made.
  git_guard?: Record<string, string>;
  settings_guard?: Record<string, string>;
  // One-repo runs: hashes of AGENTS.md, CLAUDE.md and CLAUDE.local.md at the root of the clone. Absent in a record made
  // before it was kept, and in a workspace run (root_guard and the entries of `repos` hold them).
  instructions_guard?: Record<string, string>;
  // Hashes of the .claude folders below the top level, kept up to date after each setup or gate round.
  claude_nested?: Record<string, string>;
  // Hash of the top-level .claude (topClaudeHash) of a single-repo run, kept up to date after each setup or gate
  // round. Compared before each command only on a worker without the session sandbox: there a Bash command of a
  // session can change skills, agents and hooks in it.
  claude_top?: string;
  // Set when a command changed one of them: the runner then runs no git command and starts no session there.
  tampered?: string;
  // The clone started from the local copy of the default branch, so its base can hold commits that origin does not have.
  // continued: it started from the run branch on origin. Either way a push before the approval asks first what it would add.
  unfetched?: true;
  continued?: true;
  // Per gate id: the sandbox hints of round 0 as "kind<TAB>target". A later hint not in it gets no setting.
  baseline_hints?: Record<string, string[]>;
  // Folders that the gates of round 0 made and that hide themselves with a .gitignore of their own (gateCaches). They
  // are removed before a later round, so that nothing a session wrote there is used. Absent in older records.
  gate_caches?: string[];
  // Their files after the gates of the last round (cacheStates).
  gate_cache_states?: Record<string, string>;
  // Python environments that the gates of round 0 made (gateEnvironments). They stay between the rounds.
  gate_environments?: string[];
  // What the comparisons of them found so far (compareEnvironments).
  environment_notes?: EnvironmentNote[];
  // Set from the comparison at the start of this gate round until the state after its gates is saved. When it is still
  // there in a later round, nobody knows what the gates wrote.
  environments_round?: number;
  // The merge step: one entry per delivered commit a merge command named, with what was done for it.
  merges?: MergeProgress[];
  // The change_request.merge at work (mergeKey), saved when it is accepted and removed once its merge.finished is sent.
  // Set after a restart: the step runs again.
  merge_open?: string;
  // The last change_request.merge: its id, what it asked for (mergeKey) and its answer.
  merge_last?: LastMerge;
  // One-repo runs: the answer to every run.merge_base, in order. ok: base_sha, delivery and the guards above are those of
  // the merged change, and from_tree is the tree delivered before it, which must never be committed on the new base.
  base_merges?: { event: BaseMerged; from_tree?: string }[];
  // Set while a base merge changes the files of the clone. Set after a restart: the clone is put back to the last
  // delivered change before anything else uses it.
  base_checkout_open?: true;
  // The setup commands must run again in the clone before its next gate round: a base merge changed its files, or the
  // installed packages changed while no gate ran.
  setup_again?: true;
  // The node_modules folders and Python environments that the setup made. Absent in the record of an older runner.
  installed?: string[];
  // Workspace runs only: the workspace name, every clone in the order of workflow.env, and rootState of ws/ (the kit
  // files and every other entry outside the clones) taken when ws/ was made.
  workspace?: string;
  repos?: RepoRecord[];
  root_guard?: Record<string, string>;
}

export function saveRecord(record: TicketRecord): void {
  const path = join(record.run_dir, RUN_RECORD);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readRecord(runDir: string): TicketRecord | null {
  const path = join(runDir, RUN_RECORD);
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as TicketRecord;
    if (typeof record.run_id !== "string" || typeof record.path !== "string" || typeof record.branch !== "string") return null;
    record.gates = record.gates === null ? null : RepoGates.parse(record.gates);
    if (record.repos !== undefined) {
      if (!Array.isArray(record.repos) || typeof record.workspace !== "string") return null;
      for (const repo of record.repos) repo.gates = repo.gates === null ? null : RepoGates.parse(repo.gates);
    }
    // An agent that this runner does not know must not become Claude.
    if (record.agent !== undefined && !AgentName.safeParse(record.agent).success) return null;
    record.rounds_done ??= [];
    record.delivery ??= {};
    return record;
  } catch {
    return null;
  }
}

export function loadRecords(runsDir: string): TicketRecord[] {
  if (!existsSync(runsDir)) return [];
  const records: TicketRecord[] = [];
  for (const name of readdirSync(runsDir)) {
    const record = readRecord(join(runsDir, name));
    if (record && record.run_id === name && existsSync(record.path)) records.push(record);
  }
  return records;
}
