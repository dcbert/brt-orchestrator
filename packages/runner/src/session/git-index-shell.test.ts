import { describe, expect, it } from "vitest";
import { decideShellCommand } from "./read-only-shell.ts";

// Without the session sandbox the policy is the only layer: git add, git restore and git stash may run, with options
// that change only the index and the working tree, and nothing that changes history, config, hooks or refs.
const index = { git_index: true };
const allowed = (command: string) => decideShellCommand(command, undefined, index);

describe("git commands of the index in the read-only shell", () => {
  it.each([
    "git add src/a.ts",
    "git add -A",
    "git add --all",
    "git add -u",
    "git add .",
    "git add -N new.ts",
    "git add -n -v -- src",
    "git restore src/a.ts",
    "git restore --staged src/a.ts",
    "git restore -S -W -- src/a.ts",
    "git restore --ours -- src/a.ts",
    "git stash",
    "git stash -u",
    "git stash push -m 'work in progress' -- src",
    "git stash --keep-index -q",
    "git stash list",
    "git stash show",
    "git stash show -p 'stash@{1}'",
    "git stash pop",
    "git stash pop --index 1",
    "git stash apply 'stash@{0}'",
    "git stash drop -q",
    "git add src/a.ts && git status --short",
  ])("allows %s", (command) => {
    expect(allowed(command)).toEqual({ allow: true });
  });

  it("allows them only in a session that has them", () => {
    for (const command of ["git add -A", "git restore src/a.ts", "git stash"]) {
      expect(decideShellCommand(command)).toMatchObject({ allow: false, reason: expect.stringContaining("is not allowed; the first word after git must be one of: log, show") });
    }
  });

  it.each([
    ["git commit -m x", "git commit is not allowed"],
    ["git commit --amend", "git commit is not allowed"],
    ["git push origin HEAD", "git push is not allowed"],
    ["git fetch origin", "git fetch is not allowed"],
    ["git branch x", "git branch is not allowed"],
    ["git checkout -b x", "git checkout is not allowed"],
    ["git switch -c x", "git switch is not allowed"],
    ["git reset --hard HEAD~1", "git reset is not allowed"],
    ["git tag v1", "git tag is not allowed"],
    ["git config user.name x", "git config is not allowed"],
    ["git config core.hooksPath hk", "git config is not allowed"],
    ["git remote set-url origin /x", "git remote is not allowed"],
    ["git update-ref refs/heads/main HEAD", "git update-ref is not allowed"],
    ["git update-index --assume-unchanged a.ts", "git update-index is not allowed"],
    ["git symbolic-ref HEAD refs/heads/x", "git symbolic-ref is not allowed"],
    ["git hash-object -w a.ts", "git hash-object is not allowed"],
    ["git checkout-index -a", "git checkout-index is not allowed"],
    ["git read-tree HEAD", "git read-tree is not allowed"],
    ["git -c core.hooksPath=hk add a.ts", "git -c is not allowed"],
    ["git -c alias.add='!touch x' add a.ts", "git -c is not allowed"],
    ["git -c filter.evil.clean='touch x' add a.ts", "git -c is not allowed"],
    ["git -C ../other add a.ts", 'has a ".." segment'],
    ["git -C other add a.ts", "is not the top folder of a clone of this run"],
    ["git --git-dir=../other/.git add a.ts", "git --git-dir=../other/.git is not allowed"],
    ["git --work-tree=/tmp add a.ts", "git --work-tree=/tmp is not allowed"],
    ["git st", "git st is not allowed"],
    ["GIT_DIR=../other/.git git add a.ts", "GIT_DIR=../other/.git is not one of"],
    ["GIT_INDEX_FILE=/tmp/index git add a.ts", "GIT_INDEX_FILE=/tmp/index is not one of"],
    ["env GIT_DIR=x git add a.ts", "env is not one of"],
    ["git add -f kit.md", "git add -f is not allowed: it stages files that git ignores"],
    ["git add --force kit.md", "git add --force is not allowed"],
    ["git add -p", "git add -p is not allowed: it waits for input"],
    ["git add --chmod=+x a.sh", "git add --chmod is not allowed"],
    ["git add --pathspec-from-file=list", "git add --pathspec-from-file is not allowed"],
    ["git add ../outside", 'has a ".." segment'],
    ["git add /etc/passwd", "outside the run directory"],
    ["git add -- ../x", 'has a ".." segment'],
    ["git add *.ts", "unquoted wildcard"],
    ["git restore --source=HEAD~3 .claude/settings.json", "git restore --source is not allowed"],
    ["git restore -s HEAD~3 a.ts", "git restore -s is not allowed"],
    ["git restore --recurse-submodules a.ts", "git restore --recurse-submodules is not allowed"],
    ["git stash -a", "git stash push -a is not allowed: it takes the files that git ignores too"],
    ["git stash push --all", "git stash push --all is not allowed"],
    ["git stash branch x", "git stash branch is not allowed"],
    ["git stash store abc", "git stash store is not allowed"],
    ["git stash create", "git stash create is not allowed"],
    ["git stash clear", "git stash clear is not allowed"],
    ["git stash pop main", "takes one stash entry at most"],
    ["git stash drop 1 2", "takes one stash entry at most"],
    ["git stash list --all", "git stash list --all is not an option this shell knows"],
    ["git stash show --ext-diff", "git stash show --ext-diff is not an option this shell knows"],
    ["git add a.ts; git commit -m x", '";" outside quotes'],
    ["git add $(cat list)", '"$" outside quotes'],
  ])("denies %s", (command, reason) => {
    expect(allowed(command)).toMatchObject({ allow: false, reason: expect.stringContaining(reason) });
  });

  it("asks about the git config for these too", () => {
    const paths = { readable: () => true, exists: () => false, entries: () => null, ripgrep: "quiet" as const, gitConfigProblem: () => "the config is odd", clone: () => null };
    for (const command of ["git add a.ts", "git restore a.ts", "git stash", "git stash pop"]) {
      expect(decideShellCommand(command, paths, index)).toMatchObject({ allow: false, reason: expect.stringContaining("the config is odd") });
    }
  });
});
