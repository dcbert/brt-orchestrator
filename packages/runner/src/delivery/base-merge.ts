import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_MERGE_LIMITS, type BaseMergeResult, type BaseMergeTarget, type Command } from "@brt/protocol";
import { checkPushTarget, gitIdentityProblem, isExecutable, runHook } from "./deliver.ts";
import { changedSince } from "../workspace/diff.ts";
import { forgeText } from "../forge/github-merge.ts";
import { removeInside, type Removal } from "../workspace/guard.ts";
import { GIT_ENV, appendGitConfig, filtersOff, git, type OriginLogin } from "../workspace/workspace.ts";

// The base merge step (repo rule 6): the new base commit is merged into the delivered commit, inside the run workspace.
// git itself makes the tree from the two commits, with no working tree, no hook and no command of a config. Nothing is
// pushed, no conflict is resolved, and the base branch is only read.

export type MergeBaseCommand = Extract<Command, { type: "run.merge_base" }>;

const FETCH_TIMEOUT_MS = 300_000;
const MERGE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 16 * 1024 * 1024;

export interface BaseMergeInput {
  clone: string;
  run_dir: string;
  run_id: string;
  target: BaseMergeTarget;
  base_branch: string;
  // From the run record: its base commit, and the commit and tree of its last delivery when that was pushed and
  // finished ok.
  base_sha: string;
  delivered: { commit_sha: string; tree: string } | null;
  hook: string | null;
  origin_login: OriginLogin | null;
  reported_origin: string | undefined;
  // The kit files that the runner copied into the clone, relative to it.
  kit_files: readonly string[];
  removal: Removal;
  signal: AbortSignal;
  untrusted: () => string | null;
  // Around the checkout, which changes files that the guards of the clone watch.
  checkout: { starts: () => void; ended: () => void };
}

export interface MergedBase {
  commit_sha: string;
  tree: string;
  base_commits: number;
}

class Refusal extends Error {
  readonly code: string;
  readonly extra: Partial<BaseMergeResult>;
  constructor(code: string, message: string, extra: Partial<BaseMergeResult> = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

// The clone could not be put back after a failed checkout: nothing in it can be trusted to be the delivered change.
export class CheckoutLost extends Error {}

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function pathsOf(paths: readonly string[]): Pick<BaseMergeResult, "paths" | "paths_left_out"> {
  const kept = paths.slice(0, BASE_MERGE_LIMITS.paths).map((path) => forgeText(path, BASE_MERGE_LIMITS.path));
  return paths.length > kept.length ? { paths: kept, paths_left_out: paths.length - kept.length } : { paths: kept };
}

/**
 * The tree git makes of the two commits. A merge driver, which is a command, can only come from a config: the user's and
 * the system's are not read, and a driver in the clone's own config is refused. An attribute that names a driver git then
 * does not know gives git's own text merge. The attributes are those of the delivered commit, not of files in the clone.
 */
async function mergedTree(clone: string, ours: string, theirs: string): Promise<{ tree: string } | { conflicts: string[] }> {
  const own = await git(["config", "--local", "--includes", "--list", "--name-only", "-z"], { cwd: clone });
  const driver = own.split("\0").find((key) => /^merge\./i.test(key));
  if (driver !== undefined) throw new Error(`the git config of the clone sets ${driver}, which no clone of the runner has`);
  const env = appendGitConfig(
    { ...GIT_ENV, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_ATTR_SOURCE: ours, LC_ALL: "C" },
    [["core.attributesFile", "/dev/null"], ["core.hooksPath", "/dev/null"]],
  );
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs], { cwd: clone, env, stdio: ["ignore", "pipe", "pipe"], timeout: MERGE_TIMEOUT_MS, killSignal: "SIGKILL" });
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      child[name].setEncoding("utf8").on("data", (chunk: string) => {
        out[name] += chunk;
        if (out[name].length > MAX_OUTPUT) child.kill("SIGKILL");
      });
    }
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, ...out }));
  });
  const [tree = "", ...rest] = stdout.split("\0");
  if ((code !== 0 && code !== 1) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) throw new Error(`git could not merge the two commits: ${stderr.trim().slice(-300) || `exit code ${code}`}`);
  return code === 0 ? { tree } : { conflicts: [...new Set(rest.filter((path) => path !== ""))] };
}

const isAncestor = async (clone: string, older: string, newer: string): Promise<boolean> =>
  // Without the older commit in the history, rev-list lists it: no exit code to tell from an error.
  (await git(["rev-list", "--max-count=1", older, `^${newer}`], { cwd: clone })).trim() === "";

const treeOf = async (clone: string, commit: string): Promise<string> => (await git(["rev-parse", `${commit}^{tree}`], { cwd: clone })).trim();

async function leftFiles({ clone, kit_files }: BaseMergeInput, config: Awaited<ReturnType<typeof filtersOff>>): Promise<string[]> {
  const kit = new Set(kit_files);
  return (await git(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: clone, config })).split("\0").filter((path) => path !== "" && !kit.has(path));
}

// A folder that the checkout of one of the trees has to change and that a command of the run took the write permission
// from. Looked for before the checkout: in the middle of it nothing could put the clone back.
async function lockedFolder(input: BaseMergeInput, trees: readonly string[]): Promise<string | undefined> {
  const { clone } = input;
  const config = await filtersOff(clone);
  const paths = new Set((await leftFiles(input, config)).map((path) => path.replace(/\/$/, "")));
  for (const tree of trees) {
    const differ = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all", "--name-only", "-z", tree, "--"], { cwd: clone, config });
    for (const path of differ.split("\0")) if (path !== "") paths.add(path);
  }
  const isFolder = (rel: string): boolean => lstatSync(join(clone, rel), { throwIfNoEntry: false })?.isDirectory() === true;
  const locked = (rel: string): boolean => {
    try {
      accessSync(join(clone, rel), constants.R_OK | constants.W_OK | constants.X_OK);
      return false;
    } catch {
      return true;
    }
  };
  const inside = (rel: string): string | undefined => {
    if (locked(rel)) return rel;
    for (const entry of readdirSync(join(clone, rel), { withFileTypes: true })) {
      const found = entry.isDirectory() ? inside(join(rel, entry.name)) : undefined;
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const seen = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let n = 0; n < parts.length; n++) {
      const folder = parts.slice(0, n).join("/");
      if (seen.has(folder)) continue;
      if (!isFolder(folder)) break;
      if (locked(folder)) return folder;
      seen.add(folder);
    }
    if (isFolder(path)) {
      const found = inside(path);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// The files of `tree` in the clone and in its index, and nothing else that git would see: what a gate left behind goes.
// Ignored files (installed packages, build output) stay, as they do between two gate rounds.
async function checkOut(input: BaseMergeInput, tree: string, base: string): Promise<void> {
  const { clone } = input;
  const config = await filtersOff(clone);
  // The run branch of the clone stays at the base commit of the run, as prepare left it: the change is what differs from it.
  await git(["update-ref", `refs/heads/${input.target.branch}`, base], { cwd: clone });
  await git(["read-tree", "--reset", "-u", tree], { cwd: clone, config });
  for (const path of await leftFiles(input, config)) {
    if (!removeInside(clone, path.replace(/\/$/, ""), input.removal)) throw new Error(`${JSON.stringify(path)}, which a command of the run left in the clone, could not be removed`);
  }
  const differs = await changedSince(clone, tree, input.run_dir, input.kit_files);
  if (differs.length > 0) throw new Error(`after the checkout ${differs.slice(0, 5).map((path) => JSON.stringify(path)).join(", ")} differ from the merged commit`);
}

// After a crash during the checkout: the clone holds the delivered change on its old base again.
export async function putBack(input: BaseMergeInput): Promise<void> {
  if (input.delivered === null) throw new CheckoutLost("the clone was left in the middle of a base merge, and no delivered change is known");
  try {
    await checkOut(input, input.delivered.tree, input.base_sha);
  } catch (err) {
    throw new CheckoutLost(`the clone was left in the middle of a base merge and could not be put back: ${text(err)}`);
  }
}

async function kitCollisions(input: BaseMergeInput, tree: string): Promise<string[]> {
  const files = new Set((await git(["ls-tree", "-r", "-z", "--name-only", tree], { cwd: input.clone })).split("\0"));
  return input.kit_files.filter((file) => {
    const parts = file.split("/");
    return parts.some((_part, i) => files.has(parts.slice(0, i + 1).join("/")));
  });
}

/**
 * Merges the base commit of the command into the delivered commit and checks the result out in the clone. `save` stores
 * the new state of the run; when it fails, or the checkout does, the clone is put back to the delivered change.
 */
export async function mergeBase(input: BaseMergeInput, save: (merged: MergedBase) => void): Promise<Omit<BaseMergeResult, "command_id">> {
  const { clone, target } = input;
  const named = { commit_sha: target.commit_sha, from_base_sha: target.from_base_sha, base_sha: target.base_sha };
  const goOn = (): void => {
    if (input.signal.aborted) throw new Refusal("stopped", "the run was stopped during the base merge");
    const reason = input.untrusted();
    if (reason !== null) throw new Refusal("run_untrusted", reason);
  };
  try {
    goOn();
    const { delivered } = input;
    if (delivered === null || delivered.commit_sha !== target.commit_sha) throw new Refusal("not_delivered", `commit ${target.commit_sha} is not the last commit this runner delivered for the run`);
    if (target.from_base_sha !== input.base_sha) throw new Refusal("not_delivered", `the base commit of the run is ${input.base_sha}, not ${target.from_base_sha}`);
    if ((await treeOf(clone, delivered.commit_sha)) !== delivered.tree) throw new Refusal("not_delivered", "the delivered commit does not hold the delivered tree");

    await checkPushTarget(input);
    const ref = `refs/remotes/origin/${input.base_branch}`;
    await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "origin", `+refs/heads/${input.base_branch}:${ref}`], { cwd: clone, timeoutMs: FETCH_TIMEOUT_MS, signal: input.signal, ...input.origin_login });
    const now = (await git(["rev-parse", "--verify", `${ref}^{commit}`], { cwd: clone })).trim();
    if (now !== target.base_sha) throw new Refusal("base_moved", `the base branch is at ${now} now`, { base_sha_now: now });
    if (!(await isAncestor(clone, target.from_base_sha, now))) throw new Refusal("base_rewritten", `the new commit ${now} of the base branch does not contain the old one`);
    const count = Number((await git(["rev-list", "--count", `${target.from_base_sha}..${now}`], { cwd: clone })).trim());

    goOn();
    const merged = await mergedTree(clone, delivered.commit_sha, now);
    if ("conflicts" in merged) throw new Refusal("conflict", "git reports a conflict", pathsOf(merged.conflicts));
    if (merged.tree === (await treeOf(clone, now))) throw new Refusal("nothing_left", "the merged tree is the tree of the new base");
    const kit = await kitCollisions(input, merged.tree);
    if (kit.length > 0) throw new Refusal("kit_file", "the runner's own file would be replaced", pathsOf(kit));

    const message = join(input.run_dir, "base-merge-msg.txt");
    writeFileSync(message, `Merge branch '${input.base_branch}' into ${target.branch}\n\nThe base branch moved during the automatic delivery of BRT run ${input.run_id}.\nThis commit brings the new base into the run branch. It changes nothing on ${input.base_branch}.\n`);
    if (input.hook !== null && existsSync(input.hook) && isExecutable(input.hook)) {
      const checked = await runHook(input.hook, message, clone);
      if (!checked.ok) throw new Refusal("message_refused", checked.output);
    }
    const identity = await gitIdentityProblem(clone);
    if (identity !== null) throw new Error(identity);
    const commit = (await git(["commit-tree", "--no-gpg-sign", merged.tree, "-p", delivered.commit_sha, "-p", now, "-F", message], { cwd: clone })).trim();

    const locked = await lockedFolder(input, [merged.tree, delivered.tree]);
    if (locked !== undefined) throw new Error(`the folder ${JSON.stringify(locked === "" ? "." : locked)} of the clone cannot be changed: a command of the run took its write permission. The clone still holds the delivered change`);

    goOn();
    input.checkout.starts();
    try {
      await checkOut(input, merged.tree, now);
      save({ commit_sha: commit, tree: merged.tree, base_commits: count });
    } catch (err) {
      try {
        await checkOut(input, delivered.tree, target.from_base_sha);
      } catch (again) {
        throw new CheckoutLost(`the base merge failed (${text(err)}), and the clone could not be put back: ${text(again)}`);
      }
      throw err;
    } finally {
      input.checkout.ended();
    }
    return { ok: true, ...named, merge_commit_sha: commit, tree: merged.tree, base_commits: count };
  } catch (err) {
    if (err instanceof CheckoutLost) throw err;
    const code = err instanceof Refusal ? err.code : input.signal.aborted ? "stopped" : "failed";
    return { ok: false, ...named, code, error: forgeText(text(err), BASE_MERGE_LIMITS.error), ...(err instanceof Refusal ? err.extra : {}) };
  }
}
