import { describe, expect, it } from "vitest";
import { RepoRemote, changeRequestLink, forgeProjectOf, linkProjectOf, remoteHostAndPath, sameForgeProject, sameRemoteAddress } from "./forge-project.ts";

const remote = (origin: string, over: Partial<RepoRemote> = {}): RepoRemote => ({ alias: "solar", forge: "github", project: "acme/solar", origin, ...over });
const SOLAR = { forge: "github", host: "github.com", path: "acme/solar" };

describe("forgeProjectOf", () => {
  it.each([
    "https://github.com/acme/solar",
    "https://github.com/acme/solar.git",
    "https://github.com/acme/solar/",
    "https://github.com/acme/solar.git/",
    "https://GitHub.COM/acme/solar",
    "https://github.com:443/acme/solar",
    "HTTPS://github.com/acme/solar",
    "git@github.com:acme/solar.git",
    "github.com:acme/solar",
    "ssh://git@github.com/acme/solar.git",
    "ssh://git@github.com:22/acme/solar",
    "git+ssh://git@github.com/acme/solar",
    "https://x-access-token@github.com/acme/solar.git",
    "https://github.com/Acme/Solar",
  ])("reads %s as github.com/acme/solar", (origin) => {
    expect(forgeProjectOf(remote(origin))).toEqual(SOLAR);
  });

  it.each([
    ["a local path", "/srv/git/solar"],
    ["a relative path", "../solar"],
    ["file://", "file:///srv/git/acme/solar"],
    ["http:// (not https)", "http://github.com/acme/solar"],
    ["git://", "git://github.com/acme/solar"],
    ["a query", "https://github.com/acme/solar?x=1"],
    ["a fragment", "https://github.com/acme/solar#x"],
    ["a %-escape", "https://github.com/acme/sor%79n"],
    ["a backslash", "https://github.com\\acme/solar"],
    ["a Cyrillic look-alike in the host", "https://gіthub.com/acme/solar"],
    ["a Cyrillic look-alike in the path", "https://github.com/acme/sоryn"],
    ["full-width letters", "https://ｇithub.com/acme/solar"],
    ["a space", "https://github.com/acme/ solar"],
    ["an IPv6 host", "https://[::1]/acme/solar"],
    ["two @", "https://a@b@github.com/acme/solar"],
    ["a login in the path", "https://github.com/acme@x/solar"],
    ["a host with no dot", "git@github:acme/solar"],
    ["a Windows path", "C:acme/solar"],
    ["only one segment", "https://github.com/solar"],
    ["a .. segment", "https://github.com/acme/../solar"],
    ["an empty segment", "https://github.com/acme//solar"],
    ["an absolute scp path", "git@github.com:/acme/solar"],
    ["a helper form", "ext::ssh -i key github.com/acme/solar"],
    ["a trailing dot in the host", "https://github.com./acme/solar"],
    ["a port with a leading zero", "https://github.com:0443/acme/solar"],
  ])("is unknown for %s", (_name, origin) => {
    expect(forgeProjectOf(remote(origin))).toBeNull();
  });

  it("is unknown when a part is missing or the parts disagree", () => {
    expect(forgeProjectOf(undefined)).toBeNull();
    expect(forgeProjectOf({ alias: "solar", forge: "github", project: "acme/solar" })).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { forge: undefined }))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { project: undefined }))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/other"))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { project: "acme" }))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { forge: "GitHub" }))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { forge_host: "gitlab.example.com" }))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { forge_host: "https://github.com" }))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { forge_host: "GitHub.com" }))).toEqual(SOLAR);
  });

  it("keeps the case of the path for a forge other than GitHub and GitLab", () => {
    expect(forgeProjectOf(remote("https://gitlab.example.com/Group/Sub/Repo.git", { forge: "gitlab", project: "group/sub/repo" }))).toEqual({ forge: "gitlab", host: "gitlab.example.com", path: "group/sub/repo" });
    expect(forgeProjectOf(remote("https://git.example.com/Acme/Solar", { forge: "gitea", project: "Acme/Solar" }))).toEqual({ forge: "gitea", host: "git.example.com", path: "Acme/Solar" });
    expect(forgeProjectOf(remote("https://git.example.com/Acme/Solar", { forge: "gitea", project: "acme/solar" }))).toBeNull();
  });

  it("keeps a port that is not the default one, so ssh and https on other ports are not equal", () => {
    const ssh = forgeProjectOf(remote("ssh://git@git.example.com:2222/acme/solar", { forge: "gitlab" }));
    const https = forgeProjectOf(remote("https://git.example.com/acme/solar", { forge: "gitlab" }));
    expect(ssh?.host).toBe("git.example.com:2222");
    expect(ssh !== null && https !== null && sameForgeProject(ssh, https)).toBe(false);
  });

  it("needs exactly owner/name on GitHub, and keeps the subgroups of GitLab", () => {
    expect(forgeProjectOf(remote("https://github.com/acme/team/solar", { project: "acme/team/solar" }))).toBeNull();
    expect(forgeProjectOf(remote("https://github.com/acme/solar/extra", { project: "acme/solar/extra" }))).toBeNull();
    expect(forgeProjectOf(remote("https://gitlab.com/acme/team/solar", { forge: "gitlab", project: "acme/team/solar" }))).toEqual({ forge: "gitlab", host: "gitlab.com", path: "acme/team/solar" });
  });

  it("is unknown when the runner says origin pushes elsewhere", () => {
    expect(forgeProjectOf(remote("https://github.com/acme/solar", { origin_problem: "push_differs" }))).toBeNull();
  });

  it("compares two remote addresses by host and path", () => {
    expect(sameRemoteAddress("git@github.com:acme/solar.git", "https://github.com/acme/solar")).toBe(true);
    expect(sameRemoteAddress("git@github.com:acme/solar.git", "git@github.com:acme-fork/solar.git")).toBe(false);
    expect(sameRemoteAddress("/srv/git/a.git", "/srv/git/a.git")).toBe(true);
    expect(sameRemoteAddress("/srv/git/a.git", "/srv/git/b.git")).toBe(false);
    expect(sameRemoteAddress("/srv/git/a.git", "git@github.com:acme/solar.git")).toBe(false);
  });

  it("removes a login from origin when a frame or event is read", () => {
    const parsed = RepoRemote.parse({ alias: "solar", origin: "https://user:p4ss@github.com/acme/solar.git" });
    expect(parsed.origin).toBe("https://github.com/acme/solar.git");
    expect(RepoRemote.parse({ alias: "solar", origin: "https://a@b:c@github.com/acme/solar" }).origin).toBe("https://github.com/acme/solar");
    expect(RepoRemote.parse({ alias: "solar", origin: "git@github.com:acme/solar.git" }).origin).toBe("git@github.com:acme/solar.git");
  });

  it("never returns a login", () => {
    expect(remoteHostAndPath("https://user:secret@github.com/acme/solar")).toEqual({ scheme: "https", host: "github.com", path: "acme/solar" });
    expect(JSON.stringify(forgeProjectOf(remote("https://user:secret@github.com/acme/solar")))).not.toContain("secret");
  });
});

describe("changeRequestLink", () => {
  it("keeps only a change request of the project, on its host", () => {
    expect(changeRequestLink("https://github.com/acme/solar/pull/9", SOLAR)).toBe("https://github.com/acme/solar/pull/9");
    expect(changeRequestLink("https://github.com/Acme/Solar/pull/9", SOLAR)).toBe("https://github.com/Acme/Solar/pull/9");
    for (const url of [
      "https://evil.example/acme/solar/pull/9",
      "https://github.com/other/repo/pull/9",
      "https://github.com/acme/solar-x/pull/9",
      "https://github.com/acme/solar/issues/9",
      "https://github.com/acme/solar/pull/9/../../../other/repo/pull/1",
      "https://github.com/acme/solar/pull/9?x=1",
      "https://user@github.com/acme/solar/pull/9",
      "https://github.com.evil.example/acme/solar/pull/9",
      "http://github.com/acme/solar/pull/9",
      "javascript:alert(1)//github.com/acme/solar/pull/9",
    ]) {
      expect(changeRequestLink(url, SOLAR), url).toBeUndefined();
    }
    expect(changeRequestLink("https://github.com/acme/solar/pull/9", null)).toBeUndefined();
    const lab = { forge: "gitlab", host: "git.example.com", path: "group/sub/solar" };
    expect(changeRequestLink("https://git.example.com/group/sub/solar/-/merge_requests/4", lab)).toBe("https://git.example.com/group/sub/solar/-/merge_requests/4");
    expect(changeRequestLink("https://git.example.com/group/sub/solar/pull/4", lab)).toBeUndefined();
  });
});

describe("linkProjectOf", () => {
  it("reads what forgeProjectOf reads", () => {
    expect(linkProjectOf(remote("git@github.com:acme/solar.git"))).toEqual(SOLAR);
    expect(linkProjectOf(undefined)).toBeNull();
  });

  it("reads an ssh origin with a port of its own as the same host on the web", () => {
    const lab = { forge: "gitlab", project: "group/solar" };
    expect(forgeProjectOf(remote("ssh://git@git.example.com:2222/group/solar.git", lab))?.host).toBe("git.example.com:2222");
    expect(linkProjectOf(remote("ssh://git@git.example.com:2222/group/solar.git", lab))).toEqual({ forge: "gitlab", host: "git.example.com", path: "group/solar" });
    expect(linkProjectOf(remote("ssh://git@git.example.com:2222/group/solar.git", { ...lab, forge_host: "git.example.com" }))).toEqual({ forge: "gitlab", host: "git.example.com", path: "group/solar" });
    expect(linkProjectOf(remote("ssh://git@git.example.com:2222/group/other.git", lab))).toBeNull();
    expect(linkProjectOf(remote("ssh://git@git.example.com:2222/group/solar.git", { ...lab, forge_host: "other.example.com" }))).toBeNull();
  });

  it("reads an ssh host alias as FORGE_HOST, else the forge's default host", () => {
    expect(forgeProjectOf(remote("github-work:acme/solar.git"))).toBeNull();
    expect(linkProjectOf(remote("github-work:acme/solar.git"))).toEqual(SOLAR);
    expect(linkProjectOf(remote("git@github-work:acme/solar.git"))).toEqual(SOLAR);
    expect(linkProjectOf(remote("ssh://git@github-work/acme/solar.git"))).toEqual(SOLAR);
    expect(linkProjectOf(remote("ssh://git@lab:2222/group/solar", { forge: "gitlab", project: "group/solar", forge_host: "git.example.com" }))).toEqual({ forge: "gitlab", host: "git.example.com", path: "group/solar" });
  });

  it("reads GitHub's ssh.github.com as github.com, and no other ssh host as a web host", () => {
    expect(linkProjectOf(remote("ssh://git@ssh.github.com:443/acme/solar.git"))).toEqual(SOLAR);
    expect(linkProjectOf(remote("git@ssh.github.com:acme/solar.git"))).toEqual(SOLAR);
    expect(linkProjectOf(remote("ssh://git@ssh.github.com:443/acme/solar.git", { forge: "gitlab" }))?.host).toBe("ssh.github.com");
    expect(linkProjectOf(remote("ssh://git@ssh.github.com.evil.example/acme/solar.git"))?.host).toBe("ssh.github.com.evil.example");
    expect(linkProjectOf(remote("git@ssh.git.example.com:group/solar.git", { forge: "gitlab", project: "group/solar", forge_host: "git.example.com" }))).toBeNull();
  });

  it.each([
    ["an alias whose path is another project", remote("github-work:other/repo.git")],
    ["a readable origin of another project", remote("git@github.com:other/repo.git")],
    ["a readable origin on another host than FORGE_HOST", remote("git@evil.example.com:acme/solar.git", { forge_host: "github.com" })],
    ["origin pushes elsewhere", { alias: "solar", forge: "github", project: "acme/solar", origin_problem: "push_differs" }],
    ["no origin", { alias: "solar", forge: "github", project: "acme/solar" }],
    ["a local path", remote("/srv/git/acme/solar")],
    ["an http origin", remote("http://github.com/acme/solar")],
    ["a file origin", remote("file:///srv/acme/solar")],
    ["an alias on a forge without a default host", remote("lab:acme/solar", { forge: "forgejo" })],
    ["an alias with a FORGE_HOST that is no host", remote("work:acme/solar", { forge_host: "evil.example/x@" })],
  ])("gives no project for %s", (_name, value) => {
    expect(linkProjectOf(value as RepoRemote)).toBeNull();
  });
});
