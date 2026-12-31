import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createForge, type Forge } from "./adapters.ts";
import { glabConfigDirs, glabEnv, hostOfRemote, ignoredGlabVariables, pipelineChecks, removeRecoveryFile } from "./gitlab.ts";
import { GlabStub, gitT, glabFixture } from "../testing/test-support.ts";

const view = (name: string, over: Record<string, unknown> = {}): string => JSON.stringify({ ...(JSON.parse(glabFixture(name)) as object), ...over });
const items = (name: string, over: Record<string, unknown> = {}): object[] => (JSON.parse(glabFixture(name)) as object[]).map((mr) => ({ ...mr, ...over }));
const CREATED = "http://127.0.0.1:18471/group/sub/solar/-/merge_requests/12";

describe("hostOfRemote", () => {
  it("reads the host of an http, ssh or scp remote, without its login and without an ssh port", () => {
    expect(hostOfRemote("https://gitlab.example.com/group/sub/p.git")).toBe("gitlab.example.com");
    expect(hostOfRemote("https://oauth2:glpat-secret@GitLab.Example.com:8443/group/p.git")).toBe("gitlab.example.com:8443");
    expect(hostOfRemote("ssh://git@gitlab.example.com:2222/group/p.git")).toBe("gitlab.example.com");
    expect(hostOfRemote("git@gitlab.example.com:group/sub/p.git")).toBe("gitlab.example.com");
    expect(hostOfRemote("gitlab.example.com:group/p.git")).toBe("gitlab.example.com");
    expect(hostOfRemote("/srv/git/p.git")).toBeNull();
    expect(hostOfRemote("file:///srv/git/p.git")).toBeNull();
    expect(hostOfRemote("https://[::1]/p.git")).toBeNull();
  });
});

describe("pipelineChecks", () => {
  it("maps the head pipeline of a merge request to one word", () => {
    expect(pipelineChecks(null)).toBe("none");
    expect(pipelineChecks(undefined)).toBe("none");
    expect(pipelineChecks({ status: "skipped" })).toBe("none");
    expect(pipelineChecks({ status: "success" })).toBe("passing");
    for (const status of ["failed", "canceled", "canceling"]) expect(pipelineChecks({ status })).toBe("failing");
    for (const status of ["created", "waiting_for_resource", "preparing", "pending", "running", "manual", "scheduled"]) expect(pipelineChecks({ status })).toBe("pending");
  });
});

describe("the environment of glab", () => {
  const inherited = {
    PATH: "/bin",
    HOME: "/home/u",
    GITLAB_HOST: "inherited.example",
    GITLAB_API_HOST: "api.inherited.example",
    GITLAB_URI: "u",
    GL_HOST: "g",
    GITLAB_REPO: "x/y",
    GLAB_ENABLE_CI_AUTOLOGIN: "true",
    GLAB_DEBUG_HTTP: "1",
    NO_PROMPT: "1",
    GIT_DIR: "/elsewhere/.git",
    GITLAB_TOKEN: "glpat-kept",
  };

  it("names the host of the call only, never a project, and drops inherited git variables", () => {
    const env = glabEnv(inherited, "gitlab.example.com", "/tmp");
    expect(env).toMatchObject({ GITLAB_HOST: "gitlab.example.com", GLAB_NO_PROMPT: "true", NO_COLOR: "1", GIT_CEILING_DIRECTORIES: "/tmp", GITLAB_TOKEN: "glpat-kept" });
    for (const name of ["GITLAB_API_HOST", "GITLAB_URI", "GL_HOST", "GITLAB_REPO", "GLAB_ENABLE_CI_AUTOLOGIN", "GLAB_DEBUG_HTTP", "NO_PROMPT", "GIT_DIR"]) {
      expect(env).not.toHaveProperty(name);
    }
    // Without a host of its own, the host the runner's user chose stays.
    expect(glabEnv(inherited, undefined, "/tmp")).toMatchObject({ GITLAB_HOST: "inherited.example", GITLAB_API_HOST: "api.inherited.example" });
    expect(glabEnv(inherited, undefined, "/tmp")).not.toHaveProperty("GITLAB_REPO");
    expect(ignoredGlabVariables(inherited)).toEqual([
      "GITLAB_API_HOST", "GITLAB_HOST", "GITLAB_REPO", "GITLAB_URI", "GLAB_DEBUG_HTTP", "GLAB_ENABLE_CI_AUTOLOGIN", "GL_HOST", "NO_PROMPT",
    ]);
  });

  it("finds glab's config folder the way glab does", () => {
    expect(glabConfigDirs({ GLAB_CONFIG_DIR: "/c", XDG_CONFIG_HOME: "/x", HOME: "/h" })).toEqual(["/c"]);
    expect(glabConfigDirs({ XDG_CONFIG_HOME: "/x", HOME: "/h" })).toEqual(["/h/.config/glab-cli", "/x/glab-cli"]);
    expect(glabConfigDirs({ XDG_CONFIG_HOME: "/h/.config", HOME: "/h" })).toEqual(["/h/.config/glab-cli"]);
    expect(glabConfigDirs({ HOME: "/h" })).toEqual(["/h/.config/glab-cli"]);
  });

  it("removes the recovery file of the project under ~/.config and XDG_CONFIG_HOME, and the folders left empty", () => {
    const root = mkdtempSync(join(tmpdir(), "brt-glab-recover-"));
    try {
      const home = join(root, "home");
      const xdg = join(root, "xdg");
      const file = (dir: string, project: string) => join(dir, "glab-cli", "recover", ...project.split("/"), "mr.json");
      for (const path of [file(join(home, ".config"), "group/sub/solar"), file(xdg, "group/sub/solar"), file(xdg, "group/other"), file(xdg, "group/sub/solar2")]) {
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "{}");
      }
      writeFileSync(join(xdg, "glab-cli", "recover", "group", "sub", "solar", "notes"), "x");
      removeRecoveryFile({ HOME: home, XDG_CONFIG_HOME: xdg }, "group/sub/solar");
      expect(existsSync(join(home, ".config", "glab-cli", "recover", "group"))).toBe(false);
      expect(existsSync(join(home, ".config", "glab-cli", "recover"))).toBe(true);
      expect(existsSync(file(xdg, "group/sub/solar"))).toBe(false);
      // A folder that holds anything else stays, and so do the files of other projects.
      expect(existsSync(join(xdg, "glab-cli", "recover", "group", "sub", "solar", "notes"))).toBe(true);
      expect(existsSync(file(xdg, "group/other"))).toBe(true);
      expect(existsSync(file(xdg, "group/sub/solar2"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("GitLab forge", () => {
  let root: string;
  let glab: GlabStub;
  let forge: Forge;
  let configDir: string;
  const tools = () => ({ gh: "gh-unused", glab: glab.bin });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-gitlab-")));
    glab = new GlabStub(join(root, "bin"));
    configDir = join(root, "glab-config");
    vi.stubEnv("GLAB_CONFIG_DIR", configDir);
    vi.stubEnv("GITLAB_API_HOST", "api.inherited.example");
    vi.stubEnv("NO_PROMPT", "1");
    forge = createForge("gitlab", tools(), { host: "gitlab.example.com" }) as Forge;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("takes group/name and subgroups, and refuses a host it cannot pass to glab", () => {
    expect(forge.name).toBe("gitlab");
    for (const ok of ["group/name", "group/sub/sub2/my.repo", "g_1/n-2"]) expect(forge.project_pattern.test(ok)).toBe(true);
    for (const bad of ["name", "-x/y", "group//name", "group/name/", "group/-name", "a b/c"]) expect(forge.project_pattern.test(bad)).toBe(false);
    expect(createForge("gitlab", tools(), { host: "https://gitlab.example.com" })).toEqual({
      error: 'FORGE_HOST "https://gitlab.example.com" is not a host name (host or host:port)',
    });
    expect(createForge("gitlab", tools(), { host: "gitlab.example.com:8443" })).toHaveProperty("name", "gitlab");
  });

  it("finds the open merge request of a branch of the project itself, at the host it was given, outside any clone", async () => {
    glab.set("mr-list.json", glabFixture("mr-list-open.json"));
    expect(await forge.findOpen("gitlab-org/cli", "docs/fork-mr-target", root)).toBe("https://gitlab.com/gitlab-org/cli/-/merge_requests/4750");
    expect(glab.calls().at(-1)).toEqual([
      "mr", "list", "--repo=https://gitlab.example.com/gitlab-org/cli", "--source-branch=docs/fork-mr-target", "--per-page=100", "--output=json",
    ]);
    const env = glab.env();
    expect(env).toMatchObject({ GITLAB_HOST: "gitlab.example.com", GLAB_NO_PROMPT: "true", NO_PROMPT: "unset", GITLAB_API_HOST: "unset", GIT_CEILING_DIRECTORIES: tmpdir() });
    expect(env.PWD?.startsWith(join(tmpdir(), "brt-glab-"))).toBe(true);
    expect(existsSync(env.PWD as string)).toBe(false);

    glab.set("mr-list.json", glabFixture("mr-list-fork.json"));
    expect(await forge.findOpen("gitlab-org/cli", "doc-job-artifact", root)).toBeNull();
    glab.set("mr-list.json", JSON.stringify(items("mr-list-open.json", { state: "closed" })));
    expect(await forge.findOpen("gitlab-org/cli", "docs/fork-mr-target", root)).toBeNull();
    glab.set("mr-list.json", JSON.stringify(items("mr-list-open.json", { state: "locked" })));
    expect(await forge.findOpen("gitlab-org/cli", "docs/fork-mr-target", root)).toBe("https://gitlab.com/gitlab-org/cli/-/merge_requests/4750");

    const noHost = createForge("gitlab", tools()) as Forge;
    await noHost.findOpen("gitlab-org/cli", "b", root);
    expect(glab.calls().at(-1)?.[2]).toBe("--repo=gitlab-org/cli");
    expect(glab.env()).toMatchObject({ GITLAB_HOST: "unset", GITLAB_API_HOST: "api.inherited.example" });
  });

  it("never lets a part of the project name a host", async () => {
    const calls = glab.calls().length;
    const noHost = createForge("gitlab", tools()) as Forge;
    await expect(noHost.status("gitlab.com/a/b", "b")).rejects.toThrow("starts with a part that glab could read as a host; set FORGE_HOST");
    await expect(noHost.findOpen("h.invalid/a/b", "b", root)).rejects.toThrow("could read as a host");
    await expect(forge.status("--repo=x/y", "b")).rejects.toThrow('refusing to pass the project "--repo=x/y" to glab');
    expect(glab.calls()).toHaveLength(calls);
    // With a host the project is a path of a URL on that host.
    await forge.status("gitlab.com/a/b", "b");
    expect(glab.calls().at(-1)?.[2]).toBe("--repo=https://gitlab.example.com/gitlab.com/a/b");
  });

  it("reads the state and the pipeline of the open merge request, else the newest", async () => {
    const closed = items("mr-list-closed.json", { source_branch: "docs/fork-mr-target" });
    glab.set("mr-status.json", JSON.stringify([...closed, ...items("mr-list-open.json")]));
    glab.set("mr-view.json", glabFixture("mr-view-opened.json"));
    expect(await forge.status("gitlab-org/cli", "docs/fork-mr-target")).toEqual({ url: "https://gitlab.com/gitlab-org/cli/-/merge_requests/4750", state: "open", checks: "passing", base_branch: "main" });
    expect(glab.calls().slice(-2)).toEqual([
      ["mr", "list", "--repo=https://gitlab.example.com/gitlab-org/cli", "--source-branch=docs/fork-mr-target", "--per-page=100", "--output=json", "--all"],
      ["mr", "view", "--repo=https://gitlab.example.com/gitlab-org/cli", "--output=json", "--", "4750"],
    ]);

    // locked is a short state while GitLab merges: still open, and preferred over a closed one.
    glab.set("mr-status.json", JSON.stringify([...closed, ...items("mr-list-open.json", { state: "locked" })]));
    glab.set("mr-view.json", view("mr-view-opened.json", { state: "locked" }));
    expect(await forge.status("gitlab-org/cli", "docs/fork-mr-target")).toMatchObject({ state: "open" });
    expect(glab.calls().at(-1)?.at(-1)).toBe("4750");

    glab.set("mr-status.json", glabFixture("mr-list-closed.json"));
    glab.set("mr-view.json", view("mr-view-merged.json", { head_pipeline: { status: "failed" } }));
    expect(await forge.status("gitlab-org/cli", "bump-golangci-lint-2.16.0")).toMatchObject({ state: "merged", checks: "failing" });
    expect(glab.calls().at(-1)?.at(-1)).toBe("4736");

    glab.set("mr-view.json", view("mr-view-opened.json", { state: "closed", head_pipeline: null }));
    expect(await forge.status("gitlab-org/cli", "bump-golangci-lint-2.16.0")).toMatchObject({ state: "closed", checks: "none" });
  });

  it("is null only when no merge request has the branch, and fails when all of them come from forks", async () => {
    glab.set("mr-status.json", "[]");
    expect(await forge.status("gitlab-org/cli", "b")).toBeNull();
    glab.set("mr-status.json", glabFixture("mr-list-fork.json"));
    await expect(forge.status("gitlab-org/cli", "doc-job-artifact")).rejects.toThrow(
      "1 merge request(s) have the source branch doc-job-artifact, but none of them comes from the branch of gitlab-org/cli itself",
    );
    glab.set("fail-status", '{"error":{"message":"404 Not Found"}}');
    await expect(forge.status("gitlab-org/cli", "b")).rejects.toThrow("404 Not Found");
    await expect(forge.status("gitlab-org/cli", "b")).rejects.toThrow(
      "GitLab answers 404 when glab has no login for gitlab.example.com (run 'glab auth login' as the runner's user), when the token cannot see the project, or when the project path in REPOS is wrong",
    );
    glab.set("fail-status", null);
    glab.set("mr-status.json", glabFixture("mr-list-open.json"));
    glab.set("mr-view.json", view("mr-view-opened.json", { state: "weird" }));
    await expect(forge.status("gitlab-org/cli", "docs/fork-mr-target")).rejects.toThrow("no known state or URL for !4750");
  });

  it("creates a merge request without a push, from the project itself, with values that look like flags kept as values", async () => {
    const body = join(root, "pr-body.md");
    writeFileSync(body, "Closes #12\n");
    const input = { project: "group/sub/solar", branch: "--weird", base: "main", title: "--help me", body_file: body };
    expect(await forge.create(input, root)).toBe(CREATED);
    expect(glab.calls().at(-1)).toEqual([
      "mr", "create", "--repo=https://gitlab.example.com/group/sub/solar", "--head=https://gitlab.example.com/group/sub/solar", "--source-branch=--weird",
      "--target-branch=main", "--title=--help me", `--description-file=${body}`, "--push=false", "--yes",
    ]);
    expect(glab.read("created-body")).toBe("Closes #12");
    expect(glab.env().GITLAB_HOST).toBe("gitlab.example.com");

    // No URL in the output: the merge request is looked up.
    glab.set("mr-create.txt", "done\n");
    glab.set("mr-list.json", glabFixture("mr-list-open.json"));
    expect(await forge.create({ ...input, project: "gitlab-org/cli", branch: "docs/fork-mr-target" }, root)).toBe(
      "https://gitlab.com/gitlab-org/cli/-/merge_requests/4750",
    );
    glab.set("mr-list.json", "[]");
    await expect(forge.create(input, root)).rejects.toThrow("glab mr create printed no URL");
  });

  it("opens a draft merge request when asked and marks it ready with mr update", async () => {
    const body = join(root, "pr-body.md");
    writeFileSync(body, "b\n");
    await forge.create({ project: "group/sub/solar", branch: "b", base: "main", title: "t", body_file: body, draft: true }, root);
    expect(glab.calls().at(-1)).toContain("--draft");
    await forge.ready?.("group/sub/solar", CREATED, root);
    expect(glab.calls().at(-1)).toEqual(["mr", "update", "--repo=https://gitlab.example.com/group/sub/solar", "--ready", "--yes", "--", CREATED.split("/").at(-1)]);
  });

  it("leaves the clone alone: an ssh alias origin and FORGE_HOST, on success and on failure", async () => {
    const clone = join(root, "clone");
    mkdirSync(clone);
    gitT(clone, "init", "-q");
    gitT(clone, "remote", "add", "origin", "git@gitlab-work:group/sub/solar.git");
    const config = () => readFileSync(join(clone, ".git", "config"), "utf8");
    const before = config();
    const body = join(root, "pr-body.md");
    writeFileSync(body, "b\n");
    const input = { project: "group/sub/solar", branch: "feature/GH-12", base: "main", title: "t", body_file: body };
    expect(await forge.create(input, clone)).toBe(CREATED);
    expect(config()).toBe(before);
    expect(glab.env().PWD).not.toBe(clone);
    expect(glab.calls().at(-1)).toContain("--head=https://gitlab.example.com/group/sub/solar");
    glab.set("fail-create", "500 Internal Server Error");
    await expect(forge.create(input, clone)).rejects.toThrow("500 Internal Server Error");
    await forge.edit("group/sub/solar", CREATED, "t", body, clone);
    await forge.findOpen("group/sub/solar", "feature/GH-12", clone);
    expect(config()).toBe(before);
  });

  it("uses a stub that writes into a repository it runs in, as glab does", () => {
    const clone = join(root, "clone");
    mkdirSync(clone);
    gitT(clone, "init", "-q");
    try {
      execGlabIn(clone, glab.bin);
    } catch {
      // mr view with no answer file fails; the write comes first.
    }
    expect(readFileSync(join(clone, ".git", "config"), "utf8")).toContain("glab-resolved-head = head");
  });

  it("removes the recovery file that a failed create leaves in glab's config folder, and nothing else", async () => {
    const body = join(root, "pr-body.md");
    writeFileSync(body, "secret plan\n");
    const other = join(configDir, "recover", "group", "other", "mr.json");
    mkdirSync(join(other, ".."), { recursive: true });
    writeFileSync(other, "{}");
    glab.set("fail-create", "422 Another open merge request already exists for this source branch");
    await expect(forge.create({ project: "group/sub/solar", branch: "b", base: "main", title: "t", body_file: body }, root)).rejects.toThrow(
      "Another open merge request already exists",
    );
    expect(existsSync(join(configDir, "recover", "group", "sub"))).toBe(false);
    expect(existsSync(join(configDir, "recover", "group"))).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it("edits the title and description of the merge request it found", async () => {
    const body = join(root, "pr-body.md");
    writeFileSync(body, "new body\n");
    await forge.edit("group/sub/solar", CREATED, "-t x", body, root);
    expect(glab.calls().at(-1)).toEqual([
      "mr", "update", "--repo=https://gitlab.example.com/group/sub/solar", "--title=-t x", `--description-file=${body}`, "--yes", "--", "12",
    ]);
    expect(glab.read("updated-body")).toBe("new body");
    await expect(forge.edit("group/sub/solar", "https://gitlab.example.com/group/sub/solar", "t", body, root)).rejects.toThrow("is not the URL of a merge request");
  });

  it("says when glab is not logged in or not installed", async () => {
    glab.set("fail-list", "x gitlab.example.com has not been authenticated with glab; run `glab auth login --hostname gitlab.example.com` to authenticate.");
    await expect(forge.findOpen("g/p", "b", root)).rejects.toThrow("glab is not logged in to gitlab.example.com on this machine");
    const missing = createForge("gitlab", { gh: "gh", glab: join(root, "no-glab") }) as Forge;
    await expect(missing.status("g/p", "b")).rejects.toThrow("glab is not installed");
  });
});

function execGlabIn(cwd: string, bin: string): void {
  execFileSync(bin, ["mr", "view"], { cwd, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}
