import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIDDEN_CREDENTIALS, createForge, createTracker, type Forge, type Tracker } from "./adapters.ts";
import { GhStub } from "../testing/test-support.ts";
import { withoutForgeCredentials } from "../workspace/workspace.ts";

describe("forge and tracker adapters", () => {
  let root: string;
  let gh: GhStub;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "brt-adapters-"));
    gh = new GhStub(join(root, "bin"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("gives every gh call of the GitHub forge and tracker the host, and edits only a PR on that host", async () => {
    // An origin host is checked against gh's config: an empty one here, not the user's.
    vi.stubEnv("GH_CONFIG_DIR", root);
    const forge = createForge("github", { gh: gh.bin }, { host: "ghe.example.com", host_source: "FORGE_HOST" }) as Forge;
    const tracker = createTracker("github", { gh: gh.bin }, { host: "tenant.ghe.com" }) as Tracker;
    await tracker.read({ project: "o/r", ticket_key: "GH", number: 12 });
    gh.set("pr-status.json", "[]");
    await forge.status("o/r", "b");
    await forge.edit("o/r", "https://GHE.example.com/o/r/pull/3", "t", join(root, "body"), root);
    await expect(forge.edit("o/r", "https://github.com/o/r/pull/3", "t", join(root, "body"), root)).rejects.toThrow("refusing to pass the URL");
    await (createForge("github", { gh: gh.bin }) as Forge).status("o/r", "b");
    expect(gh.hosts()).toEqual(["issue view tenant.ghe.com", "pr list ghe.example.com", "pr edit ghe.example.com", "pr list github.com"]);
    for (const host of ["github-work", "github.com-work"]) {
      expect(createForge("github", { gh: gh.bin }, { host, host_source: "origin" })).toEqual({ error: expect.stringContaining("set FORGE_HOST in workflow.env") });
      expect(createTracker("github", { gh: gh.bin }, { host })).toEqual({ error: expect.stringContaining(`"${host}" comes from the origin URL`) });
    }
    vi.unstubAllEnvs();
  });

  it("uses GitHub when workflow.env names no forge or tracker, and refuses a name it does not know", () => {
    expect((createForge(undefined, { gh: gh.bin }) as Forge).name).toBe("github");
    expect((createTracker(undefined, { gh: gh.bin }) as Tracker).name).toBe("github");
    expect(createForge("bitbucket", { gh: gh.bin })).toEqual({ error: 'FORGE "bitbucket" of workflow.env is not supported (github, gitlab)' });
    expect((createForge("gitlab", { gh: gh.bin }) as Forge).name).toBe("gitlab");
    expect((createTracker("jira", { gh: gh.bin }) as Tracker).name).toBe("jira");
    expect(createTracker("redmine", { gh: gh.bin })).toEqual({ error: 'TRACKER "redmine" of workflow.env is not supported (github, jira)' });
    expect(createForge("toString", { gh: gh.bin })).toHaveProperty("error");
  });

  it("checks the shape of a GitHub project", () => {
    const forge = createForge("github", { gh: gh.bin }) as Forge;
    expect(forge.project_pattern.test("acmeco/solar")).toBe(true);
    expect(forge.project_pattern.test("group/sub/name")).toBe(false);
    expect(forge.project_hint).toBe("owner/name");
  });

  it("reads a GitHub issue and comments on it with gh", async () => {
    const tracker = createTracker("github", { gh: gh.bin }) as Tracker;
    const ref = { project: "o/r", ticket_key: "GH", number: 12 };
    expect(tracker.label(ref)).toBe("o/r#12");
    expect(await tracker.read(ref)).toEqual({ title: "Fix the thing", body: "It breaks.", labels: [], url: "https://github.com/o/r/issues/12" });
    const body = join(root, "comment.md");
    writeFileSync(body, "Delivered: https://github.com/o/r/pull/7\n");
    expect(await tracker.comment(ref, body)).toBeNull();
    expect(gh.calls().at(-1)).toEqual(["issue", "comment", "--repo=o/r", `--body-file=${body}`, "--", "12"]);
    expect(readFileSync(join(gh.dir, "comment-body"), "utf8")).toBe("Delivered: https://github.com/o/r/pull/7\n");
    gh.set("fail-comment", "HTTP 403");
    await expect(tracker.comment(ref, body)).rejects.toThrow("HTTP 403");
  });

  it("does not read or comment on a ticket named by a key with the GitHub tracker", async () => {
    const tracker = createTracker("github", { gh: gh.bin }) as Tracker;
    const ref = { project: "o/r", ticket_key: "PROJ", number: 123, key: "PROJ-123" };
    expect(tracker.reads_keys).toBe(false);
    expect(tracker.label(ref)).toBe("PROJ-123");
    await expect(tracker.read(ref)).rejects.toThrow("cannot read the ticket key PROJ-123");
    await expect(tracker.comment(ref, join(root, "comment.md"))).rejects.toThrow("cannot read the ticket key PROJ-123");
    expect(gh.calls()).toEqual([]);
  });

  it("hides the credentials the adapters name from sessions and gates", () => {
    expect(HIDDEN_CREDENTIALS.token_vars).toEqual([
      "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "TWG_TOKEN", "TWG_USER", "TWG_SITE", "TWG_PROFILE",
    ]);
    expect(HIDDEN_CREDENTIALS.config_dirs).toEqual(["GH_CONFIG_DIR", "GLAB_CONFIG_DIR", "TWG_CONFIG_DIR"]);
    expect(HIDDEN_CREDENTIALS.env_prefixes).toEqual(["TWG_"]);
    expect(HIDDEN_CREDENTIALS.home_dirs).toEqual([".config/gh", ".config/glab-cli", ".config/twg"]);
    expect(HIDDEN_CREDENTIALS.set_vars).toEqual({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null" });
    const env = withoutForgeCredentials(
      {
        PATH: "/bin",
        GH_TOKEN: "x",
        GITHUB_ENTERPRISE_TOKEN: "y",
        GH_CONFIG_DIR: "/home/u/.config/gh",
        GITLAB_TOKEN: "glpat-a",
        GITLAB_ACCESS_TOKEN: "glpat-b",
        OAUTH_TOKEN: "c",
        GITLAB_HOST: "gitlab.example.com",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        TWG_TOKEN: "t",
        TWG_SITE: "s",
        TWG_OAUTH_ACCESS_TOKEN: "o",
        TWG_CONFIG_DIR: "/home/u/.config/twg",
      },
      join(root, "run"),
    );
    for (const name of ["GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "TWG_TOKEN", "TWG_SITE", "TWG_OAUTH_ACCESS_TOKEN"]) expect(env).not.toHaveProperty(name);
    expect(env.GH_CONFIG_DIR).toBe(join(root, "run", "no-forge"));
    expect(env.GLAB_CONFIG_DIR).toBe(join(root, "run", "no-forge"));
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/dev/null");
    expect(env.GITLAB_HOST).toBe("gitlab.example.com");
    expect(env.TWG_CONFIG_DIR).toBe(join(root, "run", "no-forge"));
  });
});
