import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SAMPLE_REPO, SAMPLE_TASKS, type RepoGatesInput } from "@brt/protocol";
import { gatesFilePath } from "../gates/gates.ts";
import { initGates } from "./gate-templates.ts";

// No dependency and no download: its setup and its gates work on a machine without a package registry.
const GATES: RepoGatesInput = { gates: [{ id: "test", cmd: "node --test" }] };

const FILES: Readonly<Record<string, string>> = {
  "package.json": `${JSON.stringify({ name: SAMPLE_REPO, private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "src/cart.js": `// The total of a shopping cart, in cents.
export function total(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}
`,
  "test/cart.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { total } from "../src/cart.js";

test("an empty cart costs nothing", () => {
  assert.equal(total([]), 0);
});

test("adds price times quantity of each item", () => {
  assert.equal(total([{ name: "tea", price: 350, quantity: 2 }, { name: "cup", price: 900, quantity: 1 }]), 1600);
});
`,
  "README.md": `# ${SAMPLE_REPO}

A small project to try BRT. It has no dependencies. Its test: \`node --test\`.

## Tasks to try
${SAMPLE_TASKS.map((task) => `\n### ${task.title}\n\n${task.text}\n`).join("")}`,
};

export type SampleRepoResult = { error: string } | { path: string; made: boolean; gates: "added" | "there" | "no_kit" };

const hasEntry = (root: string): boolean => {
  try {
    return Object.hasOwn(JSON.parse(readFileSync(gatesFilePath(root), "utf8")) as object, SAMPLE_REPO);
  } catch {
    return false;
  }
};

// The first commit of the sample starts its README with these words. What a person does in it later changes nothing.
const MARK = `# ${SAMPLE_REPO}\n\nA small project to try BRT.`;
// A folder that a stopped setup left. It is inside the workspace folder, so the rename to the sample stays on one disk.
const MAKING = ".brt-sample-making-";

const NO_IDENTITY = "git has no user name and e-mail, so the sample repo was not made. Run the setup again and give both.";

/**
 * Makes the sample repo in `folder`, with one commit, and its entry in gates.json of the workspace. Safe to run again:
 * a sample and an entry that are there stay as they are. Any other folder of that name is refused.
 */
export function makeSampleRepo(folder: string, workspaceRoot: string | null, env: NodeJS.ProcessEnv): SampleRepoResult {
  const path = join(folder, SAMPLE_REPO);
  // No ignore rule of the machine leaves a file of the sample out, and git never guesses an identity.
  const settings = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: "/dev/null", GIT_CONFIG_KEY_1: "user.useConfigOnly", GIT_CONFIG_VALUE_1: "true" };
  const git = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, env: { ...env, ...settings }, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  const quiet = (call: () => string): string | null => {
    try {
      return call();
    } catch {
      return null;
    }
  };
  const there = lstatSync(path, { throwIfNoEntry: false });
  if (there !== undefined) {
    const own = there.isDirectory() && existsSync(join(path, ".git"));
    const root = own ? quiet(() => git(["rev-list", "--max-parents=0", "HEAD"], path))?.trim() : undefined;
    const sample = root !== undefined && quiet(() => git(["show", `${root}:README.md`], path))?.startsWith(MARK) === true && quiet(() => git(["config", "--get", "remote.origin.url"], path)) === null;
    if (!sample) return { error: `${path} is there and is not the sample repo of BRT (it has no commit, another content or an "origin" remote), so nothing was changed. Move it away or remove it, then run the setup again.` };
  } else {
    let making: string | undefined;
    try {
      mkdirSync(folder, { recursive: true });
      if (quiet(() => git(["var", "GIT_AUTHOR_IDENT"], folder)) === null || quiet(() => git(["var", "GIT_COMMITTER_IDENT"], folder)) === null) return { error: NO_IDENTITY };
      for (const left of readdirSync(folder).filter((name) => name.startsWith(MAKING))) rmSync(join(folder, left), { recursive: true, force: true });
      making = mkdtempSync(join(folder, MAKING));
      for (const [file, content] of Object.entries(FILES)) {
        mkdirSync(dirname(join(making, file)), { recursive: true });
        writeFileSync(join(making, file), content, { flag: "wx" });
      }
      git(["init", "--quiet", "--initial-branch=main"], making);
      git(["add", "--", ...Object.keys(FILES)], making);
      git(["commit", "--quiet", "-m", "feat: start the sample"], making);
      // mkdtemp makes it for its owner only, and a repo is read by others too.
      chmodSync(making, 0o755);
      renameSync(making, path);
    } catch (err) {
      if (making !== undefined) rmSync(making, { recursive: true, force: true });
      const stderr = (err as { stderr?: string }).stderr?.trim();
      return { error: `the sample repo could not be made in ${path}: ${stderr || (err instanceof Error ? err.message : String(err))}` };
    }
  }
  const made = there === undefined;
  if (workspaceRoot === null || !existsSync(dirname(gatesFilePath(workspaceRoot)))) return { path, made, gates: "no_kit" };
  if (hasEntry(workspaceRoot)) return { path, made, gates: "there" };
  const written = initGates(workspaceRoot, SAMPLE_REPO, GATES);
  return "error" in written ? written : { path, made, gates: "added" };
}
