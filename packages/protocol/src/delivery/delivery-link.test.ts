import { describe, expect, it } from "vitest";
import { claimedProject, deliveryLink, deliveryProject, emptyDeliveryClaims, foldDeliveryClaims, type DeliveryClaims } from "./delivery-link.ts";
import type { Event } from "../wire/events.ts";

type Prepared = Extract<Event, { type: "workspace.prepared" }>;

const SOLAR = { forge: "github", host: "github.com", path: "acme/solar" };
const prepared = (over: Partial<Prepared> = {}): Prepared => ({ type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, ...over });
const ticket = (repo: string): Event => ({ type: "ticket.fetched", repo, number: 12, title: "t", body: "", labels: [], ticket_key: "GH" });
const remote = (origin: string, project = "acme/solar") => ({ alias: "solar", forge: "github" as const, project, origin });
const decided = (levels: { name: string; bound_project?: string; level?: "repo" | "workspace" }[]): Event => ({
  type: "delivery.decided",
  mode: "person",
  shadow: true,
  version: 3,
  checks: [],
  policy: {
    levels: levels.map((l) => ({ level: l.level ?? "repo", name: l.name, stored: true, enabled: true, bound: true, allowed: true, ...(l.bound_project === undefined ? {} : { bound_project: l.bound_project }) })),
    login_required: true,
    setting_readable: true,
    limits: [],
    builtin_protected_paths: [],
  },
});

// Folds the events with the prepare stage open, as the runner sends them while it prepares the run.
function claimsOf(events: readonly Event[], prepareOpen = true): DeliveryClaims {
  const claims = emptyDeliveryClaims();
  for (const event of events) foldDeliveryClaims(claims, event, prepareOpen);
  return claims;
}

describe("the claims a delivery link is checked against", () => {
  it("keeps the first workspace.prepared and ticket.fetched of the prepare stage and ignores later ones", () => {
    const claims = emptyDeliveryClaims();
    foldDeliveryClaims(claims, ticket("acme/solar"), true);
    foldDeliveryClaims(claims, prepared({ repo_remote: remote("git@github.com:acme/solar.git") }), true);
    foldDeliveryClaims(claims, ticket("evil/repo"), true);
    foldDeliveryClaims(claims, prepared({ repo_remote: remote("git@github.com:evil/repo.git", "evil/repo") }), true);
    foldDeliveryClaims(claims, ticket("evil/repo"), false);
    expect(deliveryProject(claims)).toEqual(SOLAR);
    expect(claimedProject(claims, "solar")).toEqual(SOLAR);
  });

  it("takes no claim made outside the prepare stage", () => {
    const late = claimsOf([ticket("evil/repo"), prepared({ repo_remote: remote("git@github.com:evil/repo.git", "evil/repo") })], false);
    expect(deliveryProject(late)).toBeNull();
    expect(claimedProject(late, "solar")).toBeNull();
  });

  it("takes the project of the run's own workspace.prepared", () => {
    expect(deliveryProject(claimsOf([ticket("acme/solar"), prepared({ repo_remote: remote("git@github.com:acme/solar.git") })]))).toEqual(SOLAR);
    expect(deliveryProject(claimsOf([ticket("acme/solar"), prepared({ repo_remote: { ...remote("git@github.com:acme/solar.git"), alias: "web" } })]))).toEqual(SOLAR);
    expect(deliveryProject(claimsOf([ticket("acme/other"), prepared({ repo_remote: remote("git@github.com:acme/solar.git") })]))).toBeNull();
    expect(deliveryProject(claimsOf([ticket("acme/solar"), prepared()]))).toEqual(SOLAR);
    expect(deliveryProject(claimsOf([ticket("acme/solar"), prepared({ forge: "gitlab" })]))).toEqual({ forge: "gitlab", host: "gitlab.com", path: "acme/solar" });
    expect(deliveryProject(claimsOf([ticket("acme/solar"), prepared({ forge: "forgejo" })]))).toBeNull();
    expect(deliveryProject(claimsOf([ticket("acme/solar"), prepared()]), "solar")).toBeNull();
    expect(deliveryProject(claimsOf([ticket("acme/solar")]))).toBeNull();
  });

  it("reads an ssh host alias for a link, never for the binding check", () => {
    const claims = claimsOf([ticket("acme/solar"), prepared({ repo_remote: remote("github-work:acme/solar.git") })]);
    expect(deliveryProject(claims)).toEqual(SOLAR);
    expect(claimedProject(claims, "solar")).toBeNull();
  });

  it("checks each repo of a workspace run against its own project", () => {
    const workspace = claimsOf([prepared({ repo: "work", repos: [{ repo: "api", project: "acme/api", forge_host: "git.example.com", path: "/w/api", base_ref: "main", base_sha: "b", fetched: true }] })]);
    expect(deliveryProject(workspace, "api")).toEqual({ forge: "github", host: "git.example.com", path: "acme/api" });
    expect(deliveryProject(workspace, "web")).toBeNull();
    expect(deliveryProject(workspace)).toBeNull();
  });

  it("takes the bound project of the server's last decision over the runner's claim", () => {
    const one = claimsOf([ticket("evil/repo"), prepared({ repo_remote: remote("git@github.com:evil/repo.git", "evil/repo") })]);
    foldDeliveryClaims(one, decided([{ name: "solar", bound_project: "github.com/acme/solar" }, { level: "workspace", name: "work" }]), false);
    expect(deliveryProject(one)).toEqual(SOLAR);
    expect(claimedProject(one, "solar")).toEqual({ forge: "github", host: "github.com", path: "evil/repo" });
    // A later decision without a binding: the runner's first claim again.
    foldDeliveryClaims(one, decided([{ name: "solar" }]), false);
    expect(deliveryProject(one)).toEqual({ forge: "github", host: "github.com", path: "evil/repo" });

    const workspace = claimsOf([prepared({ repo: "work", repos: [{ repo: "api", project: "evil/api", path: "/w/api", base_ref: "main", base_sha: "b", fetched: true }] })]);
    foldDeliveryClaims(workspace, decided([{ name: "api", bound_project: "github.com/acme/api" }]), false);
    expect(deliveryProject(workspace, "api")).toEqual({ forge: "github", host: "github.com", path: "acme/api" });
  });

  it("checks the link of a runner that reported no origin for the project and the form, on any host", () => {
    const old = claimsOf([ticket("group/solar"), prepared({ forge: "gitlab" })]);
    expect(deliveryLink(old, "https://git.example.com/group/solar/-/merge_requests/4")).toEqual({ link: "https://git.example.com/group/solar/-/merge_requests/4", judged: true });
    expect(deliveryLink(old, "https://git.example.com/group/other/-/merge_requests/4")).toEqual({ link: undefined, judged: true });
    expect(deliveryLink(old, "https://git.example.com/group/solar/pull/4").link).toBeUndefined();
    // With an origin or a binding the host counts again.
    const reported = claimsOf([ticket("acme/solar"), prepared({ repo_remote: remote("git@github.com:acme/solar.git") })]);
    expect(deliveryLink(reported, "https://ghe.example.com/acme/solar/pull/4").link).toBeUndefined();
    const bound = claimsOf([ticket("group/solar"), prepared({ forge: "gitlab" })]);
    foldDeliveryClaims(bound, decided([{ name: "solar", bound_project: "git.example.com/group/solar" }]), false);
    expect(deliveryLink(bound, "https://evil.example/group/solar/-/merge_requests/4").link).toBeUndefined();
    expect(deliveryLink(claimsOf([]), "https://github.com/acme/solar/pull/4")).toEqual({ link: undefined, judged: false });
  });

  it("judges a link of a bound repo whatever forge the runner names, and refuses forges that disagree", () => {
    const forgejo = claimsOf([ticket("acme/solar"), prepared({ forge: "forgejo", repo_remote: remote("git@github.com:acme/solar.git") })]);
    expect(deliveryLink(forgejo, "https://evil.example/phish/pull/1")).toEqual({ link: undefined, judged: true });
    foldDeliveryClaims(forgejo, decided([{ name: "solar", bound_project: "github.com/acme/solar" }]), false);
    expect(deliveryLink(forgejo, "https://evil.example/phish/pull/1")).toEqual({ link: undefined, judged: true });
    expect(deliveryLink(forgejo, "https://github.com/acme/solar/pull/1")).toEqual({ link: undefined, judged: true });
    const unknown = claimsOf([ticket("acme/solar"), prepared({ forge: "forgejo" })]);
    expect(deliveryLink(unknown, "https://code.example/acme/solar/pulls/1").judged).toBe(false);
    foldDeliveryClaims(unknown, decided([{ name: "solar", bound_project: "github.com/acme/solar" }]), false);
    expect(deliveryLink(unknown, "https://code.example/acme/solar/pulls/1")).toEqual({ link: undefined, judged: true });
  });
});
