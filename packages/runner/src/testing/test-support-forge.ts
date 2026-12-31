import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MERGE_FIXTURES, gitT } from "./test-support.ts";

export interface ForgePr {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  head: string;
  base: string;
  merge_commit: string | null;
  merged_by?: string;
  // The forge's own automatic merge is set.
  auto_merge?: boolean;
  conflict?: boolean;
}

interface ForgeState {
  prs: ForgePr[];
  // The list fails: the forge cannot be read.
  unreadable: boolean;
  calls: string[][];
}

const PROGRAM = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { bare, branch, project, fixtures } = JSON.parse(readFileSync(join(__dirname, "forge.json"), "utf8"));
const file = join(__dirname, "state.json");
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
state.calls.push(args);
const git = (...a) => execFileSync("git", ["-C", bare, ...a], { encoding: "utf8" }).trim();
const ref = (name) => { try { return git("rev-parse", "--verify", "-q", "refs/heads/" + name); } catch { return null; } };
// In one step: other calls read it at the same time.
const end = (text, code = 0) => { writeFileSync(file + "." + process.pid, JSON.stringify(state)); renameSync(file + "." + process.pid, file); (code === 0 ? process.stdout : process.stderr).write(text + "\\n"); process.exitCode = code; };
const url = (n) => "https://github.com/" + project + "/pull/" + n;
const flag = (name) => args.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const urlArg = () => state.prs.find((pr) => url(pr.number) === args.at(-1) || args.includes(url(pr.number)));
for (const pr of state.prs) if (pr.state === "OPEN") pr.head = ref(branch) ?? pr.head;
const fixture = (name, base, commit) => readFileSync(join(fixtures, name), "utf8").replaceAll("owner/repo", project).replaceAll("1".repeat(40), base).replaceAll("2".repeat(40), commit);
const call = args[0] + " " + args[1];
if (args[0] === "api") {
  const path = args.at(-1).replace("repos/" + project, "");
  const main = ref("main");
  let at;
  if (path === "user") end(JSON.stringify({ login: "Brt-Runner" }));
  else if (path === "") end(fixture("github-repo.handmade.json", main, main));
  else if (path === "/branches/main") end(fixture("github-branch-main.handmade.json", main, main));
  else if (path.startsWith("/rules/branches/")) end("[]");
  else if ((at = /^\\/commits\\/([0-9a-f]{40})\\/(check-runs|check-suites|status)\\?/.exec(path))) end(fixture("github-" + at[2] + ".handmade.json", main, at[1]));
  else if ((at = /^\\/commits\\/([0-9a-f]{40})$/.exec(path))) end(JSON.stringify({ sha: at[1], parents: git("rev-list", "--parents", "-n", "1", at[1]).split(" ").slice(1).map((sha) => ({ sha })), commit: { tree: { sha: git("rev-parse", at[1] + "^{tree}") } } }));
  else if ((at = /^\\/compare\\/([0-9a-f]{40})\\.\\.\\.([0-9a-f]{40})$/.exec(path))) {
    const files = git("diff", "--numstat", at[1], at[2]).split("\\n").filter(Boolean).map((line) => { const [a, d, name] = line.split("\\t"); return { sha: "5".repeat(40), filename: name, status: "modified", additions: Number(a), deletions: Number(d), patch: "@@" }; });
    end(JSON.stringify({ merge_base_commit: { sha: git("merge-base", at[1], at[2]) }, behind_by: Number(git("rev-list", "--count", at[2] + ".." + at[1])), files }));
  } else end("gh: Not Found (HTTP 404)", 1);
} else if (call === "auth status") end(args.includes("--help") ? "  -a, --active" : "Logged in");
else if (call === "issue view") end(JSON.stringify({ title: "Add a file", body: "b", labels: [], url: "https://github.com/" + project + "/issues/12" }));
else if (call === "pr list") {
  if (state.unreadable) end("gh: the forge is away (HTTP 502)", 1);
  else end(JSON.stringify(state.prs.filter((pr) => flag("state") === "all" || pr.state === "OPEN").toReversed().map((pr) => ({
    number: pr.number, url: url(pr.number), state: pr.state, isDraft: pr.draft, headRefName: branch, headRefOid: pr.head, headRepositoryOwner: { login: project.split("/")[0] },
    isCrossRepository: false, baseRefName: pr.base, mergeable: pr.conflict === true ? "CONFLICTING" : "MERGEABLE", mergeStateStatus: pr.conflict === true ? "DIRTY" : "CLEAN", reviewDecision: "", mergeCommit: pr.merge_commit === null ? null : { oid: pr.merge_commit }, mergedBy: pr.state === "MERGED" ? { login: pr.merged_by ?? "some-person" } : null, autoMergeRequest: pr.auto_merge === true ? { mergeMethod: "MERGE" } : null, statusCheckRollup: [],
  }))));
} else if (call === "pr create") {
  const number = 7 + state.prs.length;
  state.prs.push({ number, state: "OPEN", draft: false, head: ref(branch), base: flag("base"), merge_commit: null });
  end(url(number));
} else if (call === "pr edit") end(urlArg() ? url(urlArg().number) : "no such pull request", urlArg() ? 0 : 1);
else if (call === "pr merge") {
  const pr = urlArg();
  if (pr?.state !== "OPEN" || pr.head !== flag("match-head-commit")) end("GraphQL: not mergeable", 1);
  else {
    const main = ref("main");
    pr.merge_commit = git("-c", "user.name=forge", "-c", "user.email=f@example.invalid", "commit-tree", pr.head + "^{tree}", "-p", main, "-p", pr.head, "-m", "Merge");
    pr.state = "MERGED";
    pr.merged_by = "brt-runner";
    git("update-ref", "refs/heads/main", pr.merge_commit);
    end("merged");
  }
} else end("unexpected gh call: " + args.join(" "), 3);
`;

/**
 * GitHub as the runner sees it through gh, on a bare repository: the pull requests follow the branch on it, a merge
 * makes a real merge commit, and a person can act at any moment.
 */
export class LiveForge {
  readonly bin: string;
  readonly dir: string;
  readonly bare: string;
  readonly branch: string;

  constructor(dir: string, bare: string, project: string, branch: string) {
    this.dir = dir;
    this.bin = join(dir, "gh");
    this.bare = bare;
    this.branch = branch;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "forge.json"), JSON.stringify({ bare, branch, project, fixtures: MERGE_FIXTURES }));
    this.#write({ prs: [], unreadable: false, calls: [] });
    writeFileSync(this.bin, PROGRAM);
    chmodSync(this.bin, 0o755);
  }

  #read = (): ForgeState => JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8")) as ForgeState;
  #write = (state: ForgeState): void => writeFileSync(join(this.dir, "state.json"), JSON.stringify(state));

  prs(): ForgePr[] {
    return this.#read().prs;
  }
  calls(name: string): string[][] {
    return this.#read().calls.filter((call) => `${call[0]} ${call[1]}` === name);
  }
  ref(name: string): string | null {
    return gitT(this.bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${name}`) || null;
  }

  change(over: Partial<ForgePr>, number = 7): void {
    const state = this.#read();
    state.prs = state.prs.map((pr) => (pr.number === number ? { ...pr, ...over } : pr));
    this.#write(state);
  }
  unreadable(on: boolean): void {
    this.#write({ ...this.#read(), unreadable: on });
  }

  // Another line in the program of the forge, for a call that fails or hangs.
  patch(from: string, to: string): void {
    const text = readFileSync(this.bin, "utf8");
    if (!text.includes(from)) throw new Error(`the forge has no line ${from}`);
    writeFileSync(this.bin, text.replace(from, () => to));
  }

  close(number = 7): void {
    this.change({ state: "CLOSED", head: this.ref(this.branch) ?? "" }, number);
  }
  commit(): void {
    const head = this.ref(this.branch) as string;
    gitT(this.bare, "update-ref", `refs/heads/${this.branch}`, gitT(this.bare, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "By hand"));
  }
  // by: the login that merges; the runner's own is brt-runner.
  merge(by = "some-person"): void {
    const head = this.ref(this.branch) as string;
    const tree = gitT(this.bare, "merge-tree", "--write-tree", "main", head).split("\n")[0] as string;
    const merge = gitT(this.bare, "commit-tree", tree, "-p", "main", "-p", head, "-m", "Merge by hand");
    gitT(this.bare, "update-ref", "refs/heads/main", merge);
    this.change({ state: "MERGED", head, merge_commit: merge, merged_by: by });
  }
  // merge() as a script, for a moment inside a git call of the runner.
  mergeScript(): string {
    const git = `git -C '${this.bare}'`;
    const edit = `const fs = require("node:fs"); const file = process.argv[1]; const s = JSON.parse(fs.readFileSync(file, "utf8")); Object.assign(s.prs[0], { state: "MERGED", head: process.argv[2], merge_commit: process.argv[3] }); fs.writeFileSync(file, JSON.stringify(s));`;
    return [
      "set -e",
      `head=$(${git} rev-parse 'refs/heads/${this.branch}')`,
      `tree=$(${git} merge-tree --write-tree main "$head" | head -n1)`,
      `merge=$(${git} commit-tree "$tree" -p main -p "$head" -m 'Merge by hand')`,
      `${git} update-ref refs/heads/main "$merge"`,
      `node -e '${edit}' '${join(this.dir, "state.json")}' "$head" "$merge"`,
      "",
    ].join("\n");
  }
  // closes false: a forge that has not closed the pull request of the deleted branch yet.
  deleteBranch(closes = true): void {
    const head = this.ref(this.branch) ?? "";
    gitT(this.bare, "update-ref", "-d", `refs/heads/${this.branch}`);
    this.change(closes ? { state: "CLOSED", head } : { head });
  }
  openAnother(): void {
    const state = this.#read();
    state.prs.push({ number: 7 + state.prs.length, state: "OPEN", draft: false, head: this.ref(this.branch) ?? "", base: "main", merge_commit: null });
    this.#write(state);
  }

  // Runs `act` while git push is at work: after the runner's last read of the forge, before the branch moves.
  duringPush(script: string): void {
    const hook = join(this.bare, "hooks", "pre-receive");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, `#!/usr/bin/env node\nconst fs = require("node:fs"); const file = ${JSON.stringify(join(this.dir, "state.json"))}; const state = JSON.parse(fs.readFileSync(file, "utf8")); const pr = state.prs[0]; ${script}; fs.writeFileSync(file, JSON.stringify(state));\n`, { mode: 0o755 });
  }
}
