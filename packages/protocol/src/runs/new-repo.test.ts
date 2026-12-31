import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FORGE_PROJECT_PATTERN, RepoAlias } from "../models.ts";
import { projectOfRepo } from "../delivery/forge-project.ts";
import { newRepoAliasProblem, newRepoCommand, newRepoProjectProblem, newRepoPushCommand, newRepoReposLine, shellWord } from "./new-repo.ts";

const BAD = ["", " ", "a b", "x;id", "$(id)", "`id`", "a'b", 'a"b', "a|b", "a\nb", "x\n", "-x", "--help", ".", "..", "../x", "/abs", "a\\b", "a&b", "é"];
const shop = { alias: "shop", project: "example/shop" };

describe("the values of a new repo", () => {
  it.each(["shop", "a", "0x", "web-shop-2", "constructor", "a".repeat(100)])("takes the alias %s, which every other rule for an alias takes too", (alias) => {
    expect(newRepoAliasProblem(alias)).toBeNull();
    expect(RepoAlias.safeParse(alias).success).toBe(true);
  });

  it.each([...BAD, "a/b", "Shop", "a_b", "a.b", ".git", "__proto__", "a".repeat(101)])("refuses the alias %j", (alias) => {
    expect(newRepoAliasProblem(alias)).toContain("an alias has");
    const repo = { ...shop, alias };
    expect([newRepoCommand(repo, "go"), newRepoReposLine(repo), newRepoPushCommand(repo, "github"), newRepoPushCommand(repo, "gitlab")]).toEqual([null, null, null, null]);
  });

  it.each(["example/shop", "Example/.github", "a-b/c_d.e"])("takes the project %s", (project) => {
    expect(newRepoProjectProblem(project, "github")).toBeNull();
    expect(FORGE_PROJECT_PATTERN.test(project)).toBe(true);
    expect(projectOfRepo("github", undefined, project)).not.toBeNull();
  });

  it("takes subgroups except on GitHub", () => {
    expect(newRepoProjectProblem("group/sub/shop", "gitlab")).toBeNull();
    expect(newRepoProjectProblem("group/sub/shop")).toBeNull();
    expect(newRepoProjectProblem("group/sub/shop", "github")).toContain("with one /");
    expect(newRepoPushCommand({ alias: "shop", project: "group/sub/shop" }, "github")).toBeNull();
  });

  it.each([...BAD, "shop", "/shop", "example/", "example//shop", "-example/shop", "example/..", "example/.", "a..b/c", "example/shop.git", "example/shop;id", "example/$(id)", "example/shop\n", "https://github.com/example/shop"])("refuses the project %j", (project) => {
    expect(newRepoProjectProblem(project)).not.toBeNull();
    const repo = { ...shop, project };
    expect([newRepoCommand(repo, "go"), newRepoReposLine(repo), newRepoPushCommand(repo, "github"), newRepoPushCommand(repo, "gitlab")]).toEqual([null, null, null, null]);
  });
});

describe("the commands of a new repo", () => {
  it("are complete", () => {
    expect(newRepoCommand(shop, "go")).toBe("node packages/runner/src/main.ts new-repo shop --project example/shop --template go");
    expect(newRepoCommand(shop, "go; id")).toBeNull();
    const sub = { alias: "shop", project: "group/sub/shop" };
    expect([newRepoCommand(sub, "go", "github"), newRepoCommand(sub, "go", "gitlab")]).toEqual([null, expect.stringContaining("--project group/sub/shop ")]);
    expect(newRepoReposLine(shop)).toBe('"shop|shop|example/shop"');
    expect(newRepoPushCommand(shop, "github", "github.com", "/ws/shop")).toBe(
      "cd /ws/shop && GH_HOST=github.com gh repo create example/shop --private --source=. --remote=origin --push && git remote set-head origin --auto",
    );
    expect(newRepoPushCommand(shop, "gitlab", "git.example.com:8443")).toBe(
      "GITLAB_HOST=git.example.com:8443 glab repo create example/shop --private --skipGitInit && git remote add origin https://git.example.com:8443/example/shop.git && git push --set-upstream origin HEAD && git remote set-head origin --auto",
    );
    expect(newRepoPushCommand(shop, "github", "x;id")).toBeNull();
  });

  it.each(["/plain/path", "/with space/a", "/it's/$(id)/`id`/\"q\"/;&|*", "/new\nline", "/é", ""])("quotes %j as one word of a shell", (value) => {
    expect(spawnSync("bash", ["-c", `printf %s ${shellWord(value)}`], { encoding: "utf8" }).stdout).toBe(value);
  });
});
