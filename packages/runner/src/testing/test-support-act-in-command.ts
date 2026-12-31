// Three repos on a local forge, for the tests in which a person acts inside a command of the runner.

import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MergeTarget, type Event } from "@brt/protocol";
import { githubForge } from "../forge/adapters.ts";
import { deliverWorkspace, type RepoDelivery, type WorkspaceDelivered } from "../delivery/deliver.ts";
import { LocalForge, type ForgeAct } from "./local-forge-test-support.ts";
import { mergeRun } from "../delivery/merge.ts";
import { gitT, makeRepo, type GitFixture } from "./test-support.ts";
import { removeTree } from "../workspace/workspace.ts";

export const REPOS = ["api", "web", "docs"] as const;
const BRANCH = "feature/GH-12";
const roots: string[] = [];
// For afterEach.
export function removeWorlds(): void {
  for (const root of roots.splice(0)) removeTree(root);
}

export class World {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "brt-act-")));
  readonly forge = new LocalForge(join(this.root, "forge"));
  readonly repos: { repo: string; made: GitFixture; progress: RepoDelivery["progress"] }[];

  constructor() {
    roots.push(this.root);
    this.repos = REPOS.map((repo) => {
      const made = makeRepo(this.root, { "README.md": `${repo}\n` }, repo);
      this.forge.add(`o/${repo}`, made);
      return { repo, made, progress: {} };
    });
  }

  // New work in every repo, delivered without a person.
  async deliver(text: string): Promise<WorkspaceDelivered> {
    const items = this.repos.map(({ repo, made, progress }): RepoDelivery => {
      writeFileSync(join(made.source, "fix.txt"), `${text}\n`);
      gitT(made.source, "add", "-A");
      const last = progress.finished;
      return {
        repo,
        progress,
        input: {
          clone: made.source,
          run_dir: this.root,
          branch: BRANCH,
          base_sha: made.base_sha,
          base_branch: "main",
          project: `o/${repo}`,
          tree: gitT(made.source, "write-tree"),
          commit_title: "feat(GH-12): x",
          pr_title: "feat(GH-12): x",
          pr_body: "Body.",
          pr_body_file: `body-${repo}.md`,
          hook: null,
          forge: githubForge(this.forge.gh),
          automatic: true,
          ...(last?.ok === true ? { earlier: { pr_url: last.pr_url as string, commit_sha: last.commit_sha as string } } : {}),
        },
      };
    });
    return deliverWorkspace(items, [], () => true);
  }

  merge(only: readonly string[] = REPOS): Promise<Extract<Event, { type: "merge.finished" }>> {
    const inputs = this.repos
      .filter(({ repo }) => only.includes(repo))
      .map(({ repo, made, progress }) => {
        const commit_sha = progress.commit_sha as string;
        const target = MergeTarget.parse({ repo: `o/${repo}`, branch: BRANCH, commit_sha, base_sha: made.base_sha, require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } });
        return { target, base_branch: "main", tree: progress.tree as string, number: 7, forge: githubForge(this.forge.gh), progress: { kind: "delivery" as const, project: target.repo, commit_sha } };
      });
    return mergeRun("delivery", inputs, { save: () => true });
  }

  // When the push of this repo has reached its bare repository.
  afterPush(repo: string, project: string, act: ForgeAct): void {
    const { made } = this.repos.find((one) => one.repo === repo) as (typeof this.repos)[number];
    const hook = join(made.origin, "hooks", "post-receive");
    writeFileSync(hook, `#!/usr/bin/env bash\nexec env -i PATH="$PATH" '${this.forge.gh}' person ${act} ${project}\n`);
    chmodSync(hook, 0o755);
  }
  heads = (): string[] => this.repos.map(({ made }) => gitT(made.origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${BRANCH}`));
  mains = (): boolean[] => this.repos.map(({ made }) => gitT(made.origin, "rev-parse", "main") !== made.base_sha);
}

export const CODES: Record<ForgeAct, string> = { close: "not_open", merge: "not_open", draft: "draft", base: "base_branch_differs", commit: "head_moved", delete_branch: "not_open", replace: "not_open" };
