import { readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot, sourceFile, sourceFiles } from "@brt/testkit/sources";

// Every source file of the runner package except tests and their helper files, so a new file is covered
// too. What this cannot see: a flag or a command built from parts ("--ad" + "min"), read from a file or the
// environment, or run by a program the runner starts.
const TEST_HELPERS = [
  ...["test-support.ts", "test-support-forge.ts", "ticket-test-support.ts", "local-forge-test-support.ts", "test-support-ssh.ts"],
  ...["test-support-act-in-command.ts", "test-support-joined-delivery.ts", "test-support-person-on-forge.ts", "test-support-read-only-shell.ts", "test-support-workspace-run.ts"],
];
const production = (): string[] =>
  sourceFiles("runner")
    .filter((path) => !TEST_HELPERS.includes(basename(path)))
    .map((path) => relative(repoRoot, path));

// The only places where these words are allowed, each with why. Each must exist exactly once, so the list stays true.
const ALLOWED: readonly { file: string; text: string }[] = [
  // The one merge call on GitHub: bound to the commit, flags checked by a test below.
  { file: "github-merge.ts", text: '["pr", "merge", flag,' },
  // The one merge call on GitLab.
  { file: "gitlab-merge.ts", text: '["mr", "merge",' },
  // Turns GitLab's own automatic merge off.
  { file: "gitlab-merge.ts", text: '"--auto-merge=false"' },
  // Advice to a person in a preflight text, not a command the runner runs.
  { file: "preflight.ts", text: '"git remote set-head origin --auto"' },
  // Advice to a person to log in to Jira again. The runner never runs it.
  { file: "jira.ts", text: "run 'twg login --force'" },
  // The read-only shell names flags and subcommands it refuses for a session.
  { file: "read-only-shell.ts", text: '"--force": "it stages files' },
  { file: "read-only-shell.ts", text: '? "push" : first' },
  // The one push: the run branch only, checked by its own rule.
  { file: "deliver.ts", text: '["push",' },
];

// The git calls whose arguments are not a list that starts with the name of the subcommand: the helpers themselves, two
// constants that start with "remote", and two calls with an option first.
const NAMED_ARGS: readonly { file: string; text: string }[] = [
  { file: "workspace.ts", text: "function git(args: string[]," },
  { file: "workspace.ts", text: "=> git(args, options)" },
  { file: "workspace.ts", text: "gitGroup(argv, {" },
  { file: "workspace.ts", text: "function gitGroup(" },
  { file: "repo-remote.ts", text: "git(GET_URL," },
  { file: "repo-remote.ts", text: "git(GET_PUSH_URLS," },
  { file: "deliver.ts", text: 'git(["-c", "user.useConfigOnly=true", "var",' },
  { file: "preflight.ts", text: 'git(["--version"],' },
];

const code = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");

const WORDS = /["'`](merge|pull|rebase|cherry-pick|push)["'`]/g;
const DELIVERY = ["deliver.ts", "run-push.ts", "merge.ts", "base-merge.ts", "github-merge.ts", "gitlab-merge.ts", "forge.ts", "gitlab.ts", "revert.ts", "run-delivery.ts", "run-merge.ts"];
// The revert step makes a new commit and a new branch only: it moves, deletes and rewrites nothing.
const REVERT_NEVER = ["--delete", "--mirror", "--prune", "update-ref", "reset", "branch", "tag", "--amend"];

// The problems in one file's source. The rules go by the base name of the file, so its folder does not matter.
function problems(path: string, source: string): string[] {
  const file = basename(path);
  let text = code(source);
  const found: string[] = [];
  const push = /\[\s*"push",[^\n]*/.exec(text)?.[0];
  if (push !== undefined && (!push.includes(":refs/heads/${input.branch}`]") || /["'`]\+|--force/.test(push))) found.push("a push that is not the plain run branch");
  for (const allowed of ALLOWED.filter((a) => a.file === file)) {
    const parts = text.split(allowed.text);
    if (parts.length > 2) found.push(`${allowed.text} more than once`);
    text = parts.join(" ");
  }
  for (const flag of ["--admin", "--delete-branch", "--remove-source-branch", "--merge-queue", "--force", "mergePullRequest", "enablePullRequestAutoMerge", "enqueuePullRequest"]) if (text.includes(flag)) found.push(flag);
  // Every gh or glab api call names GET right after "api" and sends no field: a field makes gh send a POST. The one
  // place that builds these arguments is readOnlyApiArgs in protection.ts; no write is allowed.
  for (const match of text.matchAll(/["'`]api["'`]([^\n]*)/g)) {
    const args = match[1] as string;
    if (!/^,\s*["'`]--method["'`],\s*["'`]GET["'`]/.test(args)) found.push("an api call without GET as its method");
    if (/["'`](-f|-F|--field|--raw-field|--input|-X|--method)(=|["'`])/.test(args.replace(/^,\s*["'`]--method["'`],\s*["'`]GET["'`]/, ""))) found.push("an api call with a field, a body or a second method");
  }
  for (const match of text.matchAll(/--auto\b[\w=-]*/g)) found.push(match[0]);
  // -d and -f mean other things for other tools in the rest of the package.
  if (DELIVERY.includes(file)) for (const match of text.matchAll(/["'`](-[df])["'`]/g)) found.push(match[1] as string);
  if (file === "revert.ts") for (const word of REVERT_NEVER) if (['"', "'", "`"].some((q) => text.includes(`${q}${word}${q}`))) found.push(word);
  if (/\bgit\s+(merge|pull|rebase|cherry-pick|push)\b/.test(text)) found.push("a git merge, pull, rebase, cherry-pick or push in a shell text");
  // A merge through the API: GitHub's PUT .../pulls/N/merge, GitLab's PUT .../merge_requests/N/merge, any write method.
  if (/\/merge(?![\w.-])/.test(text)) found.push("a merge path of the forge's API");
  if (/(--method[= ]|["'`]--method["'`],\s*|-X ?|["'`]-X["'`],\s*)["'`]?(PUT|POST|PATCH|DELETE)\b/.test(text) || /["'`](PUT|PATCH|DELETE)["'`]/.test(text)) {
    found.push("a write method of the forge's API");
  }
  if (/refs\/heads\/(main|master)\b/.test(text)) found.push("a default branch ref");
  if (/\[\s*["'`]push["'`]/.test(text)) found.push("a second push");
  // A git call names its subcommand as plain text, so the rules on words see it: not a variable, and no option before it.
  let calls = code(source);
  for (const named of NAMED_ARGS.filter((n) => n.file === file)) calls = calls.replace(named.text, " ");
  for (const match of calls.matchAll(/\bgit(?:OrNull|Group)?\((?!\s*\[\s*["'][a-z][a-z-]*["']\s*[,\]])[^\n]{0,40}/g)) found.push(`a git call that does not name its subcommand: ${match[0]}`);
  // merge, pull, rebase, cherry-pick or push as a word: only in a comparison, the type of a forge method, or the name
  // of the delivery step that failed.
  for (const match of text.matchAll(WORDS)) {
    const before = text.slice(Math.max(0, match.index - 30), match.index);
    if (!/([!=]==\s*|Forge,\s*|StepError\(|checkStop\(input,\s*|untouched\(r,\s*|failed_step:\s*)$/.test(before)) found.push(`${match[0]} after ${JSON.stringify(before)}`);
  }
  return found;
}

const read = (name: string): string => readFileSync(sourceFile("runner", name), "utf8");

describe("the runner's source", () => {
  it("covers every source file of the package, so also one added later", () => {
    const files = production().map((path) => basename(path));
    expect(files.filter((name, i) => files.indexOf(name) !== i), "two files of one name would share their rules").toEqual([]);
    for (const name of ["runner.ts", "deliver.ts", "merge.ts", "base-merge.ts", "github-merge.ts", "gitlab-merge.ts", "forge.ts", "gitlab.ts", "workspace.ts", "revert.ts", "run-delivery.ts", "run-merge.ts", "run-push.ts"]) expect(files).toContain(name);
    expect(files.length).toBeGreaterThan(40);
  });

  it("names only files that exist", () => {
    const named = [...TEST_HELPERS, ...DELIVERY, ...[...ALLOWED, ...NAMED_ARGS].map((a) => a.file)];
    for (const name of named) expect(() => sourceFile("runner", name), name).not.toThrow();
  });

  it.each(production())("%s passes no flag that skips a check, merges only through the one call, forces nothing", (path) => {
    expect(problems(path, readFileSync(join(repoRoot, path), "utf8"))).toEqual([]);
  });

  it("allows each listed place exactly once", () => {
    for (const { file, text } of ALLOWED) expect(code(read(file)).split(text).length - 1, `${file}: ${text}`).toBe(1);
  });

  it("binds every merge call to the delivered commit and turns the forge's own automatic merge off", () => {
    expect(code(read("github-merge.ts"))).toMatch(/\["pr", "merge", flag, `--match-head-commit=\$\{sha\(commit, [^)]*\)\}`, "--", change\.url\]/);
    expect(code(read("gitlab-merge.ts"))).toMatch(/\["mr", "merge", `--repo=[^`]*`, `--sha=\$\{sha\(commit, [^)]*\)\}`, "--auto-merge=false", "--yes", "--", String\(change\.id\)\]/);
  });

  it.each([
    ["--admin on the merge call", "github-merge.ts", (s: string) => s.replace('["pr", "merge", flag,', '["pr", "merge", "--admin", flag,')],
    ["--delete-branch", "github-merge.ts", (s: string) => s.replace('["pr", "merge", flag,', '["pr", "merge", flag, "--delete-branch",')],
    ["-d", "github-merge.ts", (s: string) => s.replace('["pr", "merge", flag,', '["pr", "merge", flag, "-d",')],
    ["--auto", "github-merge.ts", (s: string) => s.replace('["pr", "merge", flag,', '["pr", "merge", flag, "--auto",')],
    ["--auto-merge", "gitlab-merge.ts", (s: string) => s.replace('"--auto-merge=false"', '"--auto-merge"')],
    ["--remove-source-branch", "gitlab-merge.ts", (s: string) => s.replace('"--yes"', '"--remove-source-branch", "--yes"')],
    ["--force on the push", "deliver.ts", (s: string) => s.replace('"--no-verify",', '"--no-verify", "--force",')],
    ["--force-with-lease", "deliver.ts", (s: string) => s.replace('"--no-verify",', '"--no-verify", "--force-with-lease",')],
    ["a forced refspec", "deliver.ts", (s: string) => s.replace("`${progress.commit_sha}:refs/heads/", "`+${progress.commit_sha}:refs/heads/")],
    ["a push to the default branch", "deliver.ts", (s: string) => s.replace(":refs/heads/${input.branch}`", ":refs/heads/main`")],
    ["a push to the base branch", "deliver.ts", (s: string) => s.replace(":refs/heads/${input.branch}`", ":refs/heads/${input.base_branch}`")],
    ["a second push", "deliver.ts", (s: string) => `${s}\nawait git(["push", "origin", "HEAD"]);`],
    ["a forced push named by a parameter", "deliver.ts", (s: string) => s.replace(/(const untouched = [^\n]*\n)/, '$1    await git([step, "origin", "+HEAD:refs/heads/x"], { cwd: r.clone });\n')],
    ["git arguments from a variable", "deliver.ts", (s: string) => `${s}\nawait git(args, {});`],
    ["a subcommand from a variable after -C", "runner.ts", (s: string) => `${s}\nawait git(["-C", dir, step, "origin", "x"]);`],
    ["a subcommand from a variable without its error", "workspace.ts", (s: string) => `${s}\nawait gitOrNull([\n  step, "origin"], {});`],
    ["a push with -C", "runner.ts", (s: string) => `${s}\nawait git(["-C", dir, "push", "origin", "x"]);`],
    ["git merge", "deliver.ts", (s: string) => `${s}\nawait git(["merge", "--no-ff", "origin/x"]);`],
    ["git merge in the base merge step", "base-merge.ts", (s: string) => s.replace('["merge-tree", "--write-tree",', '["merge", "--no-ff",')],
    ["a push in the base merge step", "base-merge.ts", (s: string) => `${s}\nawait git(["push", "origin", "x"]);`],
    ["git pull", "deliver.ts", (s: string) => `${s}\nawait git(["pull", "origin", "main"]);`],
    ["git rebase", "deliver.ts", (s: string) => `${s}\nawait git(["rebase", "origin/main"]);`],
    ["git cherry-pick", "workspace.ts", (s: string) => `${s}\nawait git(["cherry-pick", sha]);`],
    ["git merge in a shell text", "gates.ts", (s: string) => `${s}\nrunShell("git merge origin/x");`],
    ["a push of its own in revert.ts", "revert.ts", (s: string) => `${s}\nawait git(["push", "origin", "HEAD:refs/heads/x"], {});`],
    ["--force in revert.ts", "revert.ts", (s: string) => `${s}\nconst flags = ["--force"];`],
    ["a default branch in revert.ts", "revert.ts", (s: string) => `${s}\nconst ref = "refs/heads/main";`],
    ["a deleted branch in revert.ts", "revert.ts", (s: string) => `${s}\nawait git(["branch", "-D", "x"], {});`],
    ["a moved ref in revert.ts", "revert.ts", (s: string) => `${s}\nawait git(["update-ref", "refs/heads/x", "HEAD"], {});`],
    ["--admin in runner.ts", "runner.ts", (s: string) => `${s}\nconst flags = ["--admin"];`],
    ["a GitHub REST merge with --method PUT", "forge.ts", (s: string) => `${s}\nawait gh(bin, ["api", "--method", "PUT", \`repos/\${project}/pulls/\${n}/merge\`]);`],
    ["a GitHub REST merge with -X PUT", "forge.ts", (s: string) => `${s}\nawait gh(bin, ["api", "-X", "PUT", "repos/o/r/pulls/1/merge"]);`],
    ["a GitLab API merge", "gitlab.ts", (s: string) => `${s}\nawait glab(bin, ["api", "--method=PUT", \`projects/\${id}/merge_requests/\${iid}/merge\`]);`],
    ["an api write implied by fields", "forge.ts", (s: string) => `${s}\nawait gh(bin, ["api", \`repos/\${o}/merges\`, "-f", "base=main", "-f", "head=x"]);`],
    ["an api call with GET and a field", "protection.ts", (s: string) => s.replace('["api", "--method", "GET",', '["api", "--method", "GET", "--raw-field", "x=1",')],
    ["an api call with a field after the endpoint", "protection.ts", (s: string) => s.replace("`--hostname=${host}`]), endpoint]", "`--hostname=${host}`]), endpoint, \"-F\", \"x=1\"]")],
    ["an api call with --input", "gitlab.ts", (s: string) => `${s}\nawait glab(bin, ["api", "--method", "GET", "--input", "body.json", "projects/1"]);`],
    ["a GraphQL enqueue", "forge.ts", (s: string) => `${s}\nconst q = "mutation { enqueuePullRequest(input: {}) { clientMutationId } }";`],
    ["a GraphQL merge", "forge.ts", (s: string) => `${s}\nconst q = "mutation { mergePullRequest(input: {}) { clientMutationId } }";`],
  ])("finds a mutant that adds %s", (_name, file, change) => {
    const source = read(file);
    const mutant = change(source);
    expect(mutant).not.toBe(source);
    expect(problems(file, mutant)).not.toEqual([]);
  });

  it("finds --admin in a new file of the package", () => {
    expect(problems("zz-new.ts", 'export const args = ["pr", "merge", "--admin"];')).not.toEqual([]);
  });
});
