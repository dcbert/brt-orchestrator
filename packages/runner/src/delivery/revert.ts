import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REVERT_LIMITS, forgeProjectText, sameForgeProject, type Command, type Event, type ForgeProject } from "@brt/protocol";
import type { Forge } from "../forge/adapters.ts";
import { gitIdentityProblem, isExecutable, push, pushRefusal, runHook } from "./deliver.ts";
import { forgeText } from "../forge/github-merge.ts";
import { mergeKey, mergeRun, mergeSeen, type LastMerge, type MergeCommand, type MergeProgress, type MergeRepoInput } from "./merge.ts";
import { GIT_ENV, appendGitConfig, checkPathSegment, git, removeTree, type Log, type WorkspaceManager } from "../workspace/workspace.ts";

// The revert of an automatic delivery (repo rule 6 (c)). Everything it needs is in its own folder <run>/revert: a clean
// clone while it works, and a record of what it pushed. It uses neither the run's clone nor its record, which may be
// gone after the retention time. No session takes part.

export type RevertCommand = Extract<Command, { type: "change_request.revert" }>;
export type RevertFinished = Extract<Event, { type: "revert.finished" }>;

const REVERT_DIR = "revert";
// Workspace runs: a folder of its own for each repo, revert-<alias>.
const revertDir = (repo?: string): string => (repo === undefined ? REVERT_DIR : `${REVERT_DIR}-${repo}`);
const RECORD = "revert.json";
const MERGE_TIMEOUT_MS = 120_000;

export interface RevertRecord {
  project: ForgeProject;
  merge_commit: string;
  branch: string;
  base_branch?: string;
  // Every commit this runner made for the branch, saved before its push. Only one of them can be on origin as ours.
  commits: { sha: string; base_sha: string; tree: string }[];
  pr_url?: string;
  // The answer to the last command that ended.
  finished?: RevertFinished;
  merges?: MergeProgress[];
  // As TicketRecord.merge_open.
  merge_open?: string;
  merge_last?: LastMerge;
}

export interface RevertPorts {
  workspaces: Pick<WorkspaceManager, "runs_dir" | "checkout" | "touch">;
  // The user's checkout of a repo alias.
  source: (alias: string) => string | undefined;
  // The forge project of the alias on this runner now, read from its origin and workflow.env, and that origin.
  own: (alias: string) => Promise<{ project: ForgeProject; origin: string } | null>;
  forge: (project: ForgeProject) => Promise<Forge | { error: string }>;
  hook: string | null;
  emit: (runId: string, event: Event) => void;
  log: Log;
}

class StepError extends Error {
  readonly step: string;
  constructor(step: string, message: string) {
    super(message);
    this.step = step;
  }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Runs one step; an error of git or of the forge gets the name of the step.
async function step<T>(name: string, signal: AbortSignal, act: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error("the runner is shutting down");
  try {
    return await act();
  } catch (err) {
    throw err instanceof StepError ? err : new StepError(name, message(err));
  }
}

/**
 * The three-way merge that git revert makes, without a working tree and in a repository of its own that shares only the
 * objects of the clone. So no setting, attribute file, filter, hook, merge driver or remembered resolution of the user,
 * the system, a git template or the clone takes part. The .gitattributes of the default branch count, and they can only
 * make it stricter: a path marked -merge conflicts, and a driver git does not know is git's own text merge. Union keeps
 * the lines of both sides and reports no conflict, so it always fails here.
 */
async function treeWithout(clone: string, commit: string, parent: string, head: string, signal: AbortSignal): Promise<{ tree: string } | { conflicts: string[] }> {
  const dir = `${clone}-merge.git`;
  const alone = { ...GIT_ENV, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", LC_ALL: "C" };
  const format = (await git(["rev-parse", "--show-object-format"], { cwd: clone, signal })).trim();
  removeTree(dir);
  try {
    await git(["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir], { cwd: clone, signal, env: alone });
    const env = appendGitConfig({ ...alone, GIT_DIR: dir, GIT_OBJECT_DIRECTORY: join(clone, ".git", "objects"), GIT_ATTR_SOURCE: head }, [["core.attributesFile", "/dev/null"], ["merge.union.driver", "false"]]);
    // Not git(): its error has no exit code and no output, and 1 with a list of paths is a conflict.
    const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", `--merge-base=${commit}`, head, parent];
    const { code, stdout, stderr } = await new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
      execFile("git", args, { cwd: dir, env, signal, timeout: MERGE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL" }, (err, stdout, stderr) => resolve({ code: err === null ? 0 : err.code, stdout, stderr }));
    });
    const [tree = "", ...paths] = stdout.split("\0");
    if ((code !== 0 && code !== 1) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) throw new Error(`git could not make the revert: ${stderr.trim().slice(-300) || `exit ${String(code)}`}`);
    return code === 0 ? { tree } : { conflicts: [...new Set(paths.filter((path) => path !== ""))] };
  } finally {
    removeTree(dir);
  }
}

// The tree of the base with the change of the merge commit taken back.
async function revertedTree(clone: string, command: RevertCommand, signal: AbortSignal): Promise<string> {
  const { merge_commit } = command;
  const opts = { cwd: clone, signal };
  const [sha, ...parents] = (await git(["rev-list", "--parents", "-n", "1", merge_commit, "--"], opts)).trim().split(" ");
  if (sha !== merge_commit) throw new Error(`${merge_commit} is not a commit of the repo`);
  const common = await git(["merge-base", merge_commit, "HEAD"], opts).then((out) => out.trim(), () => "");
  if (common !== merge_commit) throw new Error(`the merge commit ${merge_commit} is not on the default branch any more, so there is nothing to revert there`);
  if (parents.length === 0) throw new Error(`the commit ${merge_commit} has no parent in the checkout of the runner, which may be a shallow clone`);
  if (parents.length > 2) throw new Error(`the commit ${merge_commit} has ${parents.length} parents; the runner reverts a commit with one or two`);
  // The change taken back must be the delivered one, not only a merge commit of the right name.
  if (parents.length === 2 && parents[1] !== command.delivered_commit) throw new Error(`the commit ${merge_commit} merged ${parents[1]}, not the delivered commit ${command.delivered_commit}`);
  const [head = "", before = ""] = (await git(["rev-parse", "HEAD", "HEAD^{tree}"], opts)).trim().split("\n");
  const merged = await treeWithout(clone, merge_commit, parents[0] as string, head, signal);
  if ("conflicts" in merged) {
    const { conflicts } = merged;
    const more = conflicts.length > 10 ? ` and ${conflicts.length - 10} more` : "";
    throw new Error(`later changes on the default branch conflict with the revert in ${conflicts.slice(0, 10).map((path) => forgeText(path, 200)).join(", ")}${more}`);
  }
  const { tree } = merged;
  if (tree === before) throw new Error("the revert changes nothing: the delivery may be taken back already on the default branch");
  return tree;
}

async function commitRevert(dir: string, clone: string, command: RevertCommand, tree: string, base: string, hook: string | null, signal: AbortSignal): Promise<string> {
  const file = join(dir, "commit-msg.txt");
  await step("commit_msg", signal, async () => {
    writeFileSync(file, `${command.title}\n\nThis reverts commit ${command.merge_commit}, which BRT run ${command.run_id} delivered automatically.\n`);
    if (hook === null || !existsSync(hook) || !isExecutable(hook)) return;
    // HEAD of the clone is the revert branch, which the kit's hook compares with the title.
    const check = await runHook(hook, file, clone);
    if (!check.ok) throw new Error(check.output || "the commit-msg hook refused the message");
  });
  return step("commit", signal, async () => {
    const problem = await gitIdentityProblem(clone);
    if (problem !== null) throw new Error(problem);
    return (await git(["commit-tree", "--no-gpg-sign", tree, "-p", base, "-F", file], { cwd: clone, signal })).trim();
  });
}

// The change request of the branch: the open one, else a new one. One that was closed or merged before is never
// followed by a second one.
async function openChangeRequest(dir: string, clone: string, command: RevertCommand, base: string, forge: Forge): Promise<string> {
  const { branch, title, project } = command;
  const open = await forge.findOpen(project.path, branch, clone);
  if (open !== null) return open;
  const earlier = await forge.status(project.path, branch);
  if (earlier?.state === "closed") throw new Error(`the change request ${earlier.url} of the branch ${branch} was closed on the forge; no second one is opened`);
  if (earlier !== null) return earlier.url;
  const body_file = join(dir, "pr-body.md");
  writeFileSync(body_file, command.body);
  try {
    return await forge.create({ project: project.path, branch, base, title, body_file }, clone);
  } catch (err) {
    // The forge may have made it although the call failed.
    const made = await forge.findOpen(project.path, branch, clone).catch(() => null);
    if (made !== null) return made;
    throw err;
  }
}

/**
 * checkout, revert, commit_msg, commit, push, pr. What was pushed is found on origin by the saved commit ids, so a step
 * repeated after a crash makes no second branch and no second change request. A branch on origin with any other commit is
 * refused. Throws only when it was cut by a shutdown.
 */
async function makeRevert(dir: string, command: RevertCommand, record: RevertRecord, save: () => void, ports: RevertPorts, signal: AbortSignal): Promise<RevertFinished> {
  const out: RevertFinished = { type: "revert.finished", command_id: command.command_id, ok: false, branch: command.branch };
  const clone = join(dir, "repo");
  try {
    const { forge, login, origin, base, base_branch, remote } = await step("checkout", signal, async () => {
      const source = ports.source(command.repo);
      if (source === undefined) throw new Error(`the runner has no repo ${command.repo}`);
      const own = await ports.own(command.repo);
      if (own === null || !sameForgeProject(own.project, command.project)) {
        throw new Error(`the repo ${command.repo} of this runner is ${own === null ? "on no forge project it can read" : forgeProjectText(own.project)}, not ${forgeProjectText(command.project)}`);
      }
      const forge = await ports.forge(command.project);
      if ("error" in forge) throw new Error(forge.error);
      removeTree(clone);
      const cloned = await ports.workspaces.checkout(source, clone, command.branch, signal);
      if (cloned.remote_branch?.error !== undefined && !cloned.remote_branch.found) throw new Error(cloned.remote_branch.error);
      return { forge, login: cloned.login, origin: own.origin, base: cloned.base_sha, base_branch: cloned.default_branch, remote: cloned.remote_branch?.found === true ? cloned.remote_branch.sha : undefined };
    });
    let commit = record.commits.find((c) => c.sha === remote);
    if (remote !== undefined && commit === undefined) throw new StepError("push", `the branch ${command.branch} is on origin already with other commits; nothing was pushed`);
    if (commit === undefined) {
      const tree = await step("revert", signal, () => revertedTree(clone, command, signal));
      const sha = await commitRevert(dir, clone, command, tree, base, ports.hook, signal);
      commit = { sha, base_sha: base, tree };
      record.commits.push(commit);
      record.base_branch = base_branch;
      signal.throwIfAborted();
      try {
        save();
        await push({ clone, branch: command.branch, origin_login: login, reported_origin: origin }, { commit_sha: sha }, false);
      } catch (err) {
        throw new StepError("push", pushRefusal(command.branch, message(err)));
      }
    }
    Object.assign(out, { commit_sha: commit.sha, base_sha: commit.base_sha, tree: commit.tree });
    await step("pr", signal, async () => {
      record.pr_url = await openChangeRequest(dir, clone, command, base_branch, forge);
      out.pr_url = record.pr_url;
    });
    await step("record", signal, async () => save());
    return { ...out, ok: true };
  } catch (err) {
    // A git call cut by the shutdown says nothing about the revert; the command comes again after the restart.
    if (signal.aborted || !(err instanceof StepError)) throw err;
    return { ...out, failed_step: err.step, error: forgeText(err.message, REVERT_LIMITS.error) };
  } finally {
    if (existsSync(clone)) removeTree(clone);
  }
}

// The one input of mergeRun, from the revert record only: the change request of the commit this runner pushed for the
// revert, with a merge commit. Anything else is refused before the forge is asked.
export async function revertInputs(record: RevertRecord | null, command: MergeCommand, forgeOf: RevertPorts["forge"]): Promise<MergeRepoInput[]> {
  const done = record?.finished;
  return Promise.all(
    command.repos.map(async (target): Promise<MergeRepoInput> => {
      const stored = record?.merges?.find((m) => m.commit_sha === target.commit_sha);
      const progress: MergeProgress = stored ?? { kind: "revert", project: target.repo, commit_sha: target.commit_sha };
      const base_branch = record?.base_branch ?? "";
      const refuse = (code: string, error: string, forge?: Forge): MergeRepoInput => ({ target, base_branch, tree: "", progress, refused: { code, error }, ...(forge === undefined ? {} : { forge }) });
      if (record === null || done?.ok !== true || command.repos.length !== 1) return refuse("not_delivered", "this runner pushed no revert for this run");
      if (target.repo.toLowerCase() !== record.project.path.toLowerCase()) return refuse("not_delivered", `the revert is in ${record.project.path}, not in ${target.repo}`);
      const forge = await forgeOf(record.project);
      if ("error" in forge) return refuse("forge_unsupported", forge.error);
      // A merge call already started is read on the forge whatever this command is, so the refusals below keep the forge.
      const kept = stored?.started === true ? forge : undefined;
      if (target.branch !== record.branch) return refuse("not_delivered", `the revert branch is ${record.branch}, not ${target.branch}`, kept);
      if (target.commit_sha !== done.commit_sha) return refuse("not_delivered", `commit ${target.commit_sha} is not the commit this runner pushed for the revert`, kept);
      if (target.base_sha !== done.base_sha) return refuse("not_delivered", `the revert was made on ${done.base_sha}, not on ${target.base_sha}`, kept);
      if (target.method !== "merge") return refuse("method_unsupported", "a revert is merged with a merge commit only", kept);
      if (stored === undefined) (record.merges ??= []).push(progress);
      return { target, base_branch, tree: done.tree ?? "", forge, progress };
    }),
  );
}

// making and merging: the ids of the commands at work.
type Work = { run_id: string; chain: Promise<void>; making: string | null; merging: string | null; open: number };

const revertAttempt = (id: string): number => Number(/:revert:(?:.*:)?(\d+)$/.exec(id)?.[1]);

// One revert: the run, and the folder of its record below the run folder.
type Place = { run_id: string; dir: string };
const keyOf = ({ run_id, dir }: Place): string => `${run_id}\n${dir}`;

export class Reverts {
  readonly #ports: RevertPorts;
  readonly #work = new Map<string, Work>();
  readonly #stop = new AbortController();

  constructor(ports: RevertPorts) {
    this.#ports = ports;
  }

  // Runs whose folder must not be removed now.
  busy(): string[] {
    return [...new Set([...this.#work.values()].map((work) => work.run_id))];
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    await Promise.all([...this.#work.values()].map((work) => work.chain));
  }

  // again: the command was answered ok before; only what is not done is done.
  make(command: RevertCommand, again = false): { ok: boolean; error?: string } {
    const { run_id } = command;
    const at: Place = { run_id, dir: revertDir(command.per_repo === true ? command.repo : undefined) };
    const bad = checkPathSegment("run id", run_id) ?? checkPathSegment("revert folder", at.dir);
    if (bad !== null) return { ok: false, error: bad };
    if (this.#work.get(keyOf(at))?.making === command.command_id) return { ok: true };
    const sameAs = (stored: RevertRecord | null): stored is RevertRecord => stored !== null && stored.branch === command.branch && stored.merge_commit === command.merge_commit && sameForgeProject(stored.project, command.project);
    if (again) {
      const stored = this.#read(at);
      const done = stored?.finished;
      const same = sameAs(stored);
      // A revert that is made is the answer to every command that asks for it.
      if (done !== undefined && same && (done.ok || done.command_id === command.command_id)) {
        this.#ports.emit(run_id, { ...done, command_id: command.command_id });
        return { ok: true };
      }
      if (done !== undefined && (done.command_id === command.command_id || revertAttempt(command.command_id) < revertAttempt(done.command_id))) {
        const error = `the runner has already seen this command, or a later one, for ${same ? "this revert" : "another revert"}, so it did nothing. The server may have been restored from a backup`;
        this.#ports.emit(run_id, { type: "revert.finished", command_id: command.command_id, ok: false, branch: command.branch, error });
        return { ok: true };
      }
    }
    this.#enqueue(at, { making: command.command_id }, async () => {
      const stored = this.#read(at);
      const record: RevertRecord = sameAs(stored) ? stored : { project: command.project, merge_commit: command.merge_commit, branch: command.branch, commits: [] };
      const dir = this.#dir(at);
      let finished: RevertFinished | undefined;
      try {
        mkdirSync(dir, { recursive: true });
        this.#ports.workspaces.touch(run_id);
        finished = await makeRevert(dir, command, record, () => this.#save(at, record), this.#ports, this.#stop.signal);
        record.finished = finished;
        this.#save(at, record);
      } catch (err) {
        if (this.#stop.signal.aborted) return;
        // Another failure is the better answer; an open change request must not read as not made.
        const known = finished ?? { type: "revert.finished", command_id: command.command_id, branch: command.branch, ...(record.pr_url === undefined ? {} : { pr_url: record.pr_url }) };
        if (finished?.ok !== false) finished = { ...known, ok: false, failed_step: "record", error: forgeText(message(err), REVERT_LIMITS.error) };
      }
      this.#ports.emit(run_id, finished);
    });
    return { ok: true };
  }

  merge(command: MergeCommand, id: string, again = false): { ok: boolean; error?: string } {
    const { run_id } = command;
    const bad = checkPathSegment("run id", run_id);
    if (bad !== null) return { ok: false, error: bad };
    const key = mergeKey(command);
    const at = this.#placeOf(command);
    const work = this.#work.get(keyOf(at));
    const record = this.#read(at);
    const last = record?.merge_last;
    const same = last?.id === id && last.key === key;
    const known = again || command.result_only === true;
    if (known && work?.merging === id && same) return { ok: true };
    if (known && same && work?.merging == null && record?.merge_open !== key && last.event !== undefined) {
      this.#ports.emit(run_id, last.event);
      return { ok: true };
    }
    if (record !== null && (command.result_only === true || (again && (work?.merging != null || record.merge_open !== key || !(same || last === undefined))))) {
      this.#repeatMerge(at, command);
      return { ok: true };
    }
    if (work !== undefined && work.making !== null) return { ok: false, error: `the revert of run ${run_id} is being made; its revert.finished follows` };
    if (work !== undefined && work.merging !== null) return { ok: false, error: `a merge step of the revert of run ${run_id} is at work; its merge.finished follows` };
    const save = (): boolean => record === null || this.#saved(at, record);
    if (record !== null) Object.assign(record, { merge_open: key, merge_last: { id, key } });
    save();
    this.#enqueue(at, { merging: id }, async () => {
      const inputs = await revertInputs(record, command, this.#ports.forge);
      const event = await mergeRun("revert", inputs, { save, signal: this.#stop.signal }, command.command_id);
      // Nothing was merged and nothing refused it: the shutdown came first, and the command comes again.
      if (this.#stop.signal.aborted && event.repos.some((r) => r.code === "stopped")) return;
      this.#ports.emit(run_id, event);
      if (record !== null) {
        delete record.merge_open;
        record.merge_last = { id, key, event };
      }
      save();
    });
    return { ok: true };
  }

  // As repeatMerge of the runner. The record is read when the steps before have ended.
  #repeatMerge(at: Place, command: MergeCommand): void {
    this.#enqueue(at, {}, async () => {
      const record = this.#read(at);
      if (record === null) return;
      const inputs = await revertInputs(record, command, this.#ports.forge);
      this.#ports.emit(command.run_id, await mergeSeen(command, inputs, { save: () => this.#saved(at, record), signal: this.#stop.signal }, record.merge_last));
    });
  }

  // The revert whose branch the command names: one repo of a workspace run, or the one of the run.
  #placeOf({ run_id, repos }: MergeCommand): Place {
    let names: string[] = [];
    try {
      names = readdirSync(join(this.#ports.workspaces.runs_dir, run_id)).filter((name) => name.startsWith(revertDir("")));
    } catch {
      // No folder of the run: its merge is refused below.
    }
    const [target] = repos;
    const named = (record: RevertRecord | null): boolean => record !== null && record.branch === target?.branch && record.project.path.toLowerCase() === target.repo.toLowerCase();
    return names.map((dir): Place => ({ run_id, dir })).find((at) => named(this.#read(at))) ?? { run_id, dir: revertDir() };
  }

  #enqueue(at: Place, what: Partial<Pick<Work, "making" | "merging">>, act: () => Promise<void>): void {
    const work: Work = this.#work.get(keyOf(at)) ?? { run_id: at.run_id, chain: Promise.resolve(), making: null, merging: null, open: 0 };
    this.#work.set(keyOf(at), Object.assign(work, what));
    work.open += 1;
    work.chain = work.chain
      .then(act)
      .catch((err: unknown) => this.#ports.log("error", `the revert step failed: ${message(err)}`, at.run_id))
      .then(() => {
        if (what.making !== undefined && work.making === what.making) work.making = null;
        if (what.merging !== undefined) work.merging = null;
        work.open -= 1;
        if (work.open === 0) this.#work.delete(keyOf(at));
      });
  }

  #dir(at: Place): string {
    return join(this.#ports.workspaces.runs_dir, at.run_id, at.dir);
  }

  #read(at: Place): RevertRecord | null {
    try {
      const record = JSON.parse(readFileSync(join(this.#dir(at), RECORD), "utf8")) as RevertRecord;
      return Array.isArray(record.commits) && typeof record.branch === "string" && typeof record.project?.path === "string" ? record : null;
    } catch {
      return null;
    }
  }

  #saved(at: Place, record: RevertRecord): boolean {
    try {
      this.#save(at, record);
      return true;
    } catch (err) {
      this.#ports.log("error", `the revert record could not be saved: ${message(err)}`, at.run_id);
      return false;
    }
  }

  #save(at: Place, record: RevertRecord): void {
    const path = join(this.#dir(at), RECORD);
    writeFileSync(`${path}.tmp`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
}
