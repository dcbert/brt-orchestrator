import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitFixture } from "./test-support.ts";

// What a person does to the open pull request of a project. replace: closes it and opens another one.
export const FORGE_ACTS = ["close", "merge", "draft", "base", "commit", "delete_branch", "replace"] as const;
export type ForgeAct = (typeof FORGE_ACTS)[number];

export interface LocalPr {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  base: string;
}

/**
 * A GitHub made of local bare repositories. `ssh` serves git@github.com:<project>.git from them (GIT_SSH_COMMAND), and
 * `gh` answers from their real commits and merges in them, so the runner reads the ids that it pushed. Every commit has
 * one passed check run, which the default branch requires.
 */
export class LocalForge {
  readonly dir: string;
  readonly gh: string;

  constructor(dir: string) {
    this.dir = dir;
    this.gh = join(dir, "gh");
    mkdirSync(join(dir, "prs"), { recursive: true });
    writeFileSync(this.gh, `#!${process.execPath}\nconst dir = ${JSON.stringify(dir)};\n${GH}`);
    chmodSync(this.gh, 0o755);
  }

  // Gives the bare repository of a makeRepo to a project, and names it as the origin of the clone.
  add(project: string, repo: GitFixture, setOrigin: (clone: string, url: string) => void = () => {}): void {
    mkdirSync(join(this.dir, "git", project, ".."), { recursive: true });
    symlinkSync(repo.origin, join(this.dir, "git", `${project}.git`));
    // A real push only: git runs no hook for --dry-run. Without the environment of the hook, which forbids ref changes.
    writeFileSync(join(repo.origin, "hooks", "pre-receive"), `#!/usr/bin/env bash\nexec env -i PATH="$PATH" '${this.gh}' push received '--repo=${project}' </dev/null\n`, { mode: 0o755 });
    setOrigin(repo.source, `git@github.com:${project}.git`);
  }

  #lines(name: string): string[] {
    const path = join(this.dir, name);
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
  }

  // The projects in which brt merged, in order.
  merges = (): string[] => this.#lines("merges");
  // "pr create o/api": the calls that change the forge.
  writes = (): string[] => this.#lines("writes");
  // The pushes, new pull requests and merge calls that started after the person acted.
  startedAfterAct(): string[] {
    const lines = this.#lines("timeline");
    const at = lines.indexOf("act");
    return at === -1 ? [] : lines.slice(at + 1);
  }
  // Calls of gh and pushes.
  calls = (): number => this.#lines("calls").length;

  prs(project: string): LocalPr[] {
    const path = join(this.dir, "prs", project.replace("/", "_"));
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as LocalPr[]) : [];
  }

  person(project: string, act: ForgeAct): void {
    execFileSync(this.gh, ["person", act, project]);
  }
  // The same at the n-th call of gh or push, or at the first one after it at which the project has an open pull request. after:
  // when that call has done its work, and before its caller knows.
  personAt(call: number, project: string, act: ForgeAct, after = false): void {
    writeFileSync(join(this.dir, "plan"), JSON.stringify({ call, project, act, after }));
  }
  // The same when the first such call ends, for example "pr merge o/api", "pr list o/docs" or "api commits o/api". push_base:
  // a new commit on the base branch.
  personAfter(call: string, project: string, act: ForgeAct | "push_base"): void {
    writeFileSync(join(this.dir, "after"), JSON.stringify({ call, project, act }));
  }
  // Right before the forge does what the first such call asks.
  personBefore(call: string, project: string, act: ForgeAct): void {
    writeFileSync(join(this.dir, "after"), JSON.stringify({ call, project, act, before: true }));
  }
  // The same moment as personAfter, and from then on the forge gives no answer for the project.
  failAfter(call: string, what: "list", project: string): void {
    writeFileSync(join(this.dir, "after"), JSON.stringify({ call, project, fail: what }));
  }
  // Still false: the moment did not come.
  acted = (): boolean => existsSync(join(this.dir, "acted"));

  // The labels of the issue.
  label = (...names: string[]): void => writeFileSync(join(this.dir, "labels"), JSON.stringify(names));

  // The next calls of this command of gh wait until release().
  hold = (command: string): void => writeFileSync(join(this.dir, "hold"), command);
  held = (): boolean => existsSync(join(this.dir, "held"));
  release(): void {
    for (const name of ["hold", "held"]) rmSync(join(this.dir, name), { force: true });
  }

  // create_before and create_after: gh pr create fails before or after it made the pull request. list: no answer.
  fail(what: "create_before" | "create_after" | "list", project: string, on = true): void {
    const path = join(this.dir, `fail-${what}-${project.replace("/", "_")}`);
    if (on) writeFileSync(path, "");
    else rmSync(path, { force: true });
  }
}

// git calls it as `<ssh> git@github.com "git-upload-pack 'o/api.git'"`. The -G call asks which ssh this is.
export const sshScript = (dir: string): string => `#!/usr/bin/env bash
[[ "$1" == -G ]] && exit 1
cd "${dir}/git" && eval "\${@: -1}"
`;

const GH = String.raw`
const { execFileSync } = require("node:child_process");
const { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const command = args.slice(0, 2).join(" ");
const flag = (name) => args.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const print = (value) => (console.log(JSON.stringify(value)), process.exit(0));
const fail = (text) => (console.error(text), process.exit(1));
const git = (project, ...rest) => execFileSync("git", ["--git-dir=" + dir + "/git/" + project + ".git", "-c", "user.name=forge", "-c", "user.email=forge@example.invalid", ...rest], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const file = (project) => dir + "/prs/" + project.replace("/", "_");
const all = (project) => (existsSync(file(project)) ? JSON.parse(readFileSync(file(project), "utf8")) : []);
// In one step: other calls read it at the same time.
const save = (project, prs) => {
  writeFileSync(file(project) + "." + process.pid, JSON.stringify(prs));
  renameSync(file(project) + "." + process.pid, file(project));
};
const change = (project, number, over) => save(project, all(project).map((pr) => (pr.number === number ? { ...pr, ...over } : pr)));
const failing = (what, project) => existsSync(dir + "/fail-" + what + "-" + project.replace("/", "_"));
const branchHead = (project, name) => git(project, "for-each-ref", "--format=%(objectname)", "refs/heads/" + name) || null;
const open = (project, pr) => {
  const prs = all(project);
  const number = 7 + prs.length;
  const url = "https://github.com/" + project + "/pull/" + number;
  save(project, [...prs, { number, url, state: "OPEN", ...pr }]);
  return url;
};
const linked = () => {
  const project = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(args.at(-1))?.[1];
  const pr = project === undefined ? undefined : all(project).find((one) => one.url === args.at(-1));
  return pr === undefined ? fail("no pull request " + args.at(-1)) : { project, pr };
};
const mergeInto = (project, pr, head) => {
  const base = git(project, "rev-parse", "refs/heads/" + pr.base);
  if (git(project, "merge-base", base, head) !== base) fail("GraphQL: this forge merges only onto the base commit");
  const merge = git(project, "commit-tree", head + "^{tree}", "-p", base, "-p", head, "-m", "Merge pull request #" + pr.number);
  git(project, "update-ref", "refs/heads/" + pr.base, merge, base);
  change(project, pr.number, { state: "MERGED", merge, last_head: head });
};
const person = (act, project) => {
  const pr = all(project).find((one) => one.state === "OPEN");
  const head = pr === undefined ? null : branchHead(project, pr.head);
  // brt opens drafts and marks them ready: only one that was ready can be set back.
  if (pr === undefined || head === null || (act === "draft" && pr.draft)) return false;
  if (act === "push_base") {
    const base = "refs/heads/" + pr.base;
    git(project, "update-ref", base, git(project, "commit-tree", base + "^{tree}", "-p", base, "-m", "Other work"));
  }
  const close = () => change(project, pr.number, { state: "CLOSED", last_head: head });
  if (act === "close" || act === "replace") close();
  if (act === "replace") open(project, { head: pr.head, base: pr.base, draft: false });
  if (act === "merge") mergeInto(project, pr, head);
  if (act === "draft") change(project, pr.number, { draft: true });
  if (act === "base") {
    git(project, "update-ref", "refs/heads/next", "refs/heads/" + pr.base);
    change(project, pr.number, { base: "next" });
  }
  if (act === "commit") git(project, "update-ref", "refs/heads/" + pr.head, git(project, "commit-tree", head + "^{tree}", "-p", head, "-m", "By hand"));
  if (act === "delete_branch") {
    git(project, "update-ref", "-d", "refs/heads/" + pr.head);
    close();
  }
  return true;
};

if (args[0] === "person") process.exit(person(args[1], args[2]) ? 0 : 1);
appendFileSync(dir + "/calls", command + "\n");
// release() can delete the file at any moment, so there is no separate check that it exists.
const holds = () => {
  try {
    return readFileSync(dir + "/hold", "utf8") === command;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
};
while (holds()) {
  writeFileSync(dir + "/held", "");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
if (existsSync(dir + "/plan")) {
  const plan = JSON.parse(readFileSync(dir + "/plan", "utf8"));
  let locked = false;
  const alone = () => {
    try {
      writeFileSync(dir + "/acting", "", { flag: "wx" });
      return (locked = true);
    } catch {
      return false;
    }
  };
  const due = () => {
    if (readFileSync(dir + "/calls", "utf8").split("\n").length > plan.call && !existsSync(dir + "/acted") && alone() && person(plan.act, plan.project)) {
      writeFileSync(dir + "/acted", "");
      appendFileSync(dir + "/timeline", "act\n");
    } else if (locked) rmSync(dir + "/acting");
  };
  if (plan.after) process.on("exit", due);
  else due();
}
const project = flag("repo") ?? /github\.com\/([^/]+\/[^/]+)\/pull/.exec(args.at(-1))?.[1];
if (existsSync(dir + "/after")) {
  const { call, project: where, act, fail: what, before } = JSON.parse(readFileSync(dir + "/after", "utf8"));
  const path = args[0] === "api" ? /repos\/([^/]+\/[^/?]+)\/([a-z]+)/.exec(args.at(-1)) : null;
  if (call === (path === null ? command + " " + project : "api " + path[2] + " " + path[1])) {
    const due = () => {
      if (!existsSync(dir + "/after")) return;
      rmSync(dir + "/after");
      if (what !== undefined) return writeFileSync(dir + "/fail-" + what + "-" + where.replace("/", "_"), "");
      if (person(act, where)) appendFileSync(dir + "/timeline", "act\n");
    };
    if (before) due();
    else process.on("exit", due);
  }
}
if (["push received", "pr create", "pr merge"].includes(command)) appendFileSync(dir + "/timeline", command + " " + project + "\n");
if (command === "push received") process.exit(0);
if (args[0] === "pr" && args[1] !== "list") appendFileSync(dir + "/writes", command + " " + project + "\n");

if (command === "auth status") process.exit(0);
if (command === "issue view") print({ title: "Fix the thing", body: "It breaks.", labels: (existsSync(dir + "/labels") ? JSON.parse(readFileSync(dir + "/labels", "utf8")) : []).map((name) => ({ name })), url: "https://github.com/o/api/issues/12" });
if (command === "issue comment") process.exit(0);
if (command === "pr list") {
  const project = flag("repo");
  if (failing("list", project)) fail("HTTP 502");
  const passed = [{ status: "COMPLETED", conclusion: "SUCCESS" }];
  const listed = all(project).filter((pr) => pr.head === flag("head") && (flag("state") === "all" || pr.state === "OPEN")).reverse();
  print(listed.map((pr) => ({ number: pr.number, url: pr.url, state: pr.state, isDraft: pr.draft, headRefName: pr.head, headRefOid: pr.last_head ?? branchHead(project, pr.head), headRepositoryOwner: { login: project.split("/")[0] }, isCrossRepository: false, baseRefName: pr.base, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "", mergeCommit: pr.merge ? { oid: pr.merge } : null, mergedBy: pr.merge ? { login: pr.merged_by ?? "some-person" } : null, mergedAt: null, autoMergeRequest: null, statusCheckRollup: passed })));
}
if (command === "pr create") {
  const project = flag("repo");
  if (failing("create_before", project)) fail("HTTP 502");
  if (all(project).some((pr) => pr.state === "OPEN" && pr.head === flag("head"))) fail("a pull request already exists");
  const url = open(project, { head: flag("head"), base: flag("base"), draft: args.includes("--draft") });
  if (failing("create_after", project)) fail("HTTP 504");
  console.log(url);
  process.exit(0);
}
if (command === "pr edit") process.exit(0);
if (command === "pr ready") {
  const { project, pr } = linked();
  change(project, pr.number, { draft: false });
  process.exit(0);
}
if (command === "pr merge") {
  const { project, pr } = linked();
  const head = branchHead(project, pr.head);
  if (!args.includes("--merge") || pr.state !== "OPEN" || pr.draft || flag("match-head-commit") !== head) fail("GraphQL: the pull request cannot be merged");
  mergeInto(project, pr, head);
  change(project, pr.number, { merged_by: "brt-runner" });
  appendFileSync(dir + "/merges", project + "\n");
  process.exit(0);
}
if (args[0] === "api" && flag("method") === undefined && args[args.indexOf("--method") + 1] === "GET") {
  if (args.at(-1) === "user") print({ login: "Brt-Runner" });
  const [, project, rest] = /^repos\/([^/]+\/[^/?]+)(?:\/([^?]*))?(?:\?.*)?$/.exec(args.at(-1)) ?? fail("no answer for " + args.at(-1));
  const app = { slug: "github-actions" };
  if (rest === undefined) print({ full_name: project, default_branch: "main", private: false, permissions: { admin: false, push: true } });
  if (rest === "rules/branches/main") print([]);
  if (rest === "branches/main") {
    const required_status_checks = { enforcement_level: "everyone", contexts: ["check"], checks: [{ context: "check", app_id: 1 }] };
    print({ name: "main", commit: { sha: git(project, "rev-parse", "refs/heads/main") }, protected: true, protection: { enabled: true, required_status_checks } });
  }
  const compare = /^compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(rest);
  if (compare !== null) {
    const [, from, to] = compare;
    const files = git(project, "diff", "--numstat", from, to).split("\n").filter(Boolean).map((line) => {
      const [additions, deletions, filename] = line.split("\t");
      const added = git(project, "ls-tree", from, "--", filename) === "";
      return { filename, status: added ? "added" : "modified", additions: Number(additions), deletions: Number(deletions), changes: Number(additions) + Number(deletions), patch: git(project, "diff", from, to, "--", filename) };
    });
    const behind_by = Number(git(project, "rev-list", "--count", to + ".." + from));
    print({ status: "ahead", behind_by, merge_base_commit: { sha: git(project, "merge-base", from, to) }, files });
  }
  const [, sha, part] = /^commits\/([0-9a-f]{40})(?:\/(.*))?$/.exec(rest) ?? fail("no answer for " + rest);
  if (part === "check-runs") print({ total_count: 1, check_runs: [{ id: 1, name: "check", head_sha: sha, status: "completed", conclusion: "success", app }] });
  if (part === "check-suites") print({ total_count: 1, check_suites: [{ id: 1, head_sha: sha, status: "completed", conclusion: "success", app, latest_check_runs_count: 1 }] });
  if (part === "status") print({ state: "pending", sha, total_count: 0, statuses: [] });
  if (part === undefined) {
    const [tree, ...parents] = git(project, "show", "-s", "--format=%T %P", sha).split(" ");
    print({ sha, commit: { tree: { sha: tree } }, parents: parents.map((parent) => ({ sha: parent })) });
  }
}
console.error("unexpected gh call: " + args.join(" "));
process.exit(2);
`;
