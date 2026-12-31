import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_KEPT_PATCH_BYTES, type KeptChange } from "@brt/protocol";
import { git } from "../workspace/workspace.ts";
import { recordExpiry } from "./kept-files.ts";
import { StepError, checkMessage, checkStop, commitTree, type CommitInput, type DeliveryFinished, type DeliveryProgress, type Save } from "./deliver.ts";

// The end of a run with a typed task: the approved tree as one commit, and that commit as a patch file. No remote and no
// forge is called. As in a delivery no ref is moved: git would also write its reflog, a file that a session can turn into
// a link to a place outside the clone.

export const keptFile = (stateDir: string, runId: string): string => join(stateDir, "kept", `${runId}.patch`);

// Nothing of the worker's own git settings may change what the file holds (diff.noprefix, format.signature, textconv).
const PLAIN = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const MIB = 1024 * 1024;

const hasCommit = (clone: string, sha: string): Promise<boolean> =>
  git(["cat-file", "-e", `${sha}^{commit}`], { cwd: clone }).then(
    () => true,
    () => false,
  );

async function writePatch(input: CommitInput, sha: string, folder: string): Promise<string> {
  await git(
    ["format-patch", "-1", sha, "--output-directory", folder, "--binary", "--full-index", "--find-renames", "--no-signature", "--no-signoff", "--no-attach", "--no-thread", "--no-notes", "--no-ext-diff", "--no-textconv", "--subject-prefix=PATCH", "--src-prefix=a/", "--dst-prefix=b/"],
    { cwd: input.clone, env: PLAIN },
  );
  const [name, ...more] = readdirSync(folder);
  if (name === undefined || more.length > 0) throw new Error("git made no single patch file");
  return join(folder, name);
}

// The file must give the approved tree on the base: applied to a fresh index, never to the files of the clone.
async function checkPatch(input: CommitInput, file: string, folder: string): Promise<void> {
  const env = { ...PLAIN, GIT_INDEX_FILE: join(folder, "index") };
  await git(["read-tree", input.base_sha], { cwd: input.clone, env });
  await git(["apply", "--cached", "--binary", "--whitespace=nowarn", file], { cwd: input.clone, env });
  const tree = (await git(["write-tree"], { cwd: input.clone, env })).trim();
  if (tree !== input.tree) throw new Error(`the patch file gives the tree ${tree}, not the approved tree ${input.tree}, so it is not offered`);
}

async function makeFile(input: CommitInput, sha: string, target: string, days: number | null): Promise<KeptChange> {
  const folder = mkdtempSync(join(input.run_dir, "keep-"));
  try {
    const out = join(folder, "out");
    mkdirSync(out);
    const file = await writePatch(input, sha, out);
    const { size } = statSync(file);
    if (size > MAX_KEPT_PATCH_BYTES) {
      throw new Error(`the change is ${(size / MIB).toFixed(1)} MiB as a patch file, over the limit of ${MAX_KEPT_PATCH_BYTES / MIB} MiB for a download. Ask for a smaller change, for example without large files`);
    }
    await checkPatch(input, file, folder);
    const bytes = readFileSync(file);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // Copied next to the target first, so the file is never seen half written.
    const part = `${target}.part`;
    copyFileSync(file, part);
    chmodSync(part, 0o600);
    // Before the file is there, so no sweep finds it without its date.
    const expires_at = recordExpiry(target, days);
    renameSync(part, target);
    return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ...(expires_at === undefined ? {} : { expires_at }), ...(target.length > 1000 ? {} : { path: target }) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** commit_msg, commit, file. `save` keeps the commit, so a retry after a crash makes the file of the same commit. */
export async function keepChange(input: CommitInput, target: string, progress: DeliveryProgress, save: Save, days: number | null = null): Promise<DeliveryFinished> {
  const result: DeliveryFinished = { type: "delivery.finished", ok: false, branch: input.branch };
  if (progress.tree !== input.tree) {
    delete progress.commit_sha;
    delete progress.finished;
    progress.tree = input.tree;
  }
  try {
    const message = await checkMessage(input);
    checkStop(input, "commit");
    // No ref holds the commit, so git can have removed it since an earlier try.
    if (progress.commit_sha !== undefined && !(await hasCommit(input.clone, progress.commit_sha))) delete progress.commit_sha;
    if (progress.commit_sha === undefined) {
      // No list of earlier commits: nothing was ever pushed, so the parent is the base commit, and origin is not read.
      progress.commit_sha = await commitTree(input, {}, message);
      if (!save()) throw new StepError("commit", "the run record could not be saved, so the change was not kept");
    }
    checkStop(input, "commit");
    const kept = await makeFile(input, progress.commit_sha, target, days);
    return { ...result, ok: true, commit_sha: progress.commit_sha, kept };
  } catch (err) {
    return { ...result, failed_step: err instanceof StepError ? err.step : "commit", error: err instanceof Error ? err.message : String(err) };
  }
}
