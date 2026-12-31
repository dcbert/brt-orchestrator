import { z } from "zod";
import { FORGE_PROJECT_PATTERN, ForgeName, RepoAlias } from "../models.ts";

// A URL scheme://user:password@host/path without the part before the host. Any other form is returned as it is: the
// scp form user@host:path has no place for a password.
export function withoutLogin(url: string): string {
  const full = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/]*)(.*)$/s.exec(url);
  if (full === null) return url;
  const authority = full[2] as string;
  return `${full[1] as string}${authority.slice(authority.lastIndexOf("@") + 1)}${full[3] as string}`;
}

// What a runner says about where a repo is on the forge: the project and forge of workflow.env, FORGE_HOST when it is
// set, and the URL of `origin` (the fetch URL, which must also be its one push URL) without its login. origin_problem
// instead of origin: the runner could not report one address, for example "push_differs" (origin pushes to another
// address than it fetches from). It is the runner's claim; the server turns it into a ForgeProject with forgeProjectOf
// and never trusts a form it cannot read. A login in origin is removed when the frame or event is read, so it is
// never stored.
export const RepoRemote = z.object({
  alias: RepoAlias,
  forge: ForgeName.optional(),
  project: z.string().max(300).optional(),
  forge_host: z.string().max(255).optional(),
  origin: z.string().max(2048).transform(withoutLogin).optional(),
  origin_problem: z.string().regex(/^[a-z_]{1,40}$/).optional(),
});
export type RepoRemote = z.infer<typeof RepoRemote>;

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
// A DNS name in lower case with at least one dot (so "c" of a Windows path "C:x/y" is no host), with a port only
// when it is not the default one of its scheme.
const HOST_PATTERN = new RegExp(`^${LABEL}(?:\\.${LABEL})+(?::[1-9][0-9]{0,4})?$`);
const SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const PATH_PATTERN = /^[A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100}){1,9}$/;

// A forge project as the server compares it: equal only when forge, host and path are equal as strings.
export const ForgeProject = z.strictObject({
  forge: ForgeName,
  host: z.string().max(260).regex(HOST_PATTERN),
  path: z.string().max(300).regex(PATH_PATTERN),
});
export type ForgeProject = z.infer<typeof ForgeProject>;

// GitHub and GitLab find a project whatever the case of its path, and a second project that differs only in case
// cannot exist there. Any other forge: the case counts, so two spellings are two projects.
const CASE_FREE_FORGES = new Set(["github", "gitlab"]);
// A GitHub project is owner/name, nothing more; GitLab keeps its subgroups.
const SEGMENTS: Record<string, number> = { github: 2 };

const DEFAULT_PORTS: Record<string, string> = { https: "443", ssh: "22", "git+ssh": "22", "ssh+git": "22" };

function hostOf(raw: string, scheme: string): string | null {
  const lower = raw.toLowerCase();
  const colon = lower.lastIndexOf(":");
  const host = colon >= 0 && lower.slice(colon + 1) === DEFAULT_PORTS[scheme] ? lower.slice(0, colon) : lower;
  return HOST_PATTERN.test(host) && host.length <= 260 ? host : null;
}

function pathOf(raw: string): string | null {
  let path = raw.replace(/\/+$/, "");
  if (path.endsWith(".git")) path = path.slice(0, -4);
  if (path.length > 300 || !PATH_PATTERN.test(path)) return null;
  return path.split("/").every((segment) => SEGMENT_PATTERN.test(segment) && segment !== "." && segment !== "..") ? path : null;
}

// The host and path of a remote URL, or null for any form this cannot read for sure: a local path, a file:// or
// http:// URL, a query, a fragment, a %-escape, a backslash, a character outside printable ASCII (so a look-alike
// letter never equals the real one), an IPv6 address, two @ signs. A login before the host is dropped.
export function remoteHostAndPath(url: string): { scheme: string; host: string; path: string } | null {
  if (!/^[\x21-\x7e]{1,2048}$/.test(url) || /[%?#\\[\]]/.test(url)) return null;
  const full = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]+)\/(.+)$/.exec(url);
  let scheme: string;
  let authority: string;
  let rest: string;
  if (full !== null) {
    scheme = (full[1] as string).toLowerCase();
    if (!(scheme in DEFAULT_PORTS)) return null;
    authority = full[2] as string;
    rest = full[3] as string;
  } else {
    // The scp form, user@host:owner/name: no "/" before the first ":", and a path relative to the host.
    const scp = /^([^/:]+):([^/].*)$/.exec(url);
    if (scp === null) return null;
    scheme = "ssh";
    authority = scp[1] as string;
    rest = scp[2] as string;
  }
  if ((authority.match(/@/g) ?? []).length > 1 || rest.includes("@") || rest.includes(":")) return null;
  const host = hostOf(authority.slice(authority.indexOf("@") + 1), scheme);
  const path = pathOf(rest);
  return host === null || path === null ? null : { scheme, host, path };
}

// The forge project of a repo, from what a runner reported. null ("unknown") unless every part is there and agrees:
// the origin URL can be read, its path is the project of workflow.env, and FORGE_HOST, when set, is the host of the
// origin. Unknown never binds and never matches.
export function forgeProjectOf(remote: Partial<RepoRemote> | undefined): ForgeProject | null {
  if (remote?.forge === undefined || remote.project === undefined || remote.origin === undefined || remote.origin_problem !== undefined) return null;
  if (!ForgeName.safeParse(remote.forge).success || !FORGE_PROJECT_PATTERN.test(remote.project)) return null;
  const origin = remoteHostAndPath(remote.origin);
  const project = pathOf(remote.project);
  if (origin === null || project === null) return null;
  if (remote.forge_host !== undefined) {
    const host = hostOf(remote.forge_host, "https");
    if (host === null || host !== origin.host) return null;
  }
  const caseFree = CASE_FREE_FORGES.has(remote.forge);
  const path = caseFree ? origin.path.toLowerCase() : origin.path;
  if ((caseFree ? project.toLowerCase() : project) !== path) return null;
  const segments = SEGMENTS[remote.forge];
  if (segments !== undefined && path.split("/").length !== segments) return null;
  return { forge: remote.forge, host: origin.host, path };
}

// Whether two remote URLs name the same place: the same host and path when both can be read, else the same text.
export function sameRemoteAddress(a: string, b: string): boolean {
  const x = remoteHostAndPath(a);
  const y = remoteHostAndPath(b);
  if (x === null || y === null) return x === null && y === null && withoutLogin(a) === withoutLogin(b);
  return x.host === y.host && x.path === y.path;
}

export const sameForgeProject = (a: ForgeProject, b: ForgeProject): boolean => a.forge === b.forge && a.host === b.host && a.path === b.path;

// How a page and the log show a project: host/path.
export const forgeProjectText = (project: ForgeProject): string => `${project.host}/${project.path}`;

const DEFAULT_FORGE_HOSTS: Record<string, string> = { github: "github.com", gitlab: "gitlab.com" };
// What follows the project path in the web URL of one change request.
const CHANGE_REQUEST_TAILS: Record<string, RegExp> = { github: /^\/pull\/[1-9][0-9]{0,9}\/?$/, gitlab: /^\/-\/merge_requests\/[1-9][0-9]{0,9}\/?$/ };
// Whether the server knows the form of a change request link of the forge, so it can check one.
export const knowsChangeRequestForm = (forge: string | undefined): boolean => Object.hasOwn(CHANGE_REQUEST_TAILS, forge ?? "github");

// The forge project of a repo whose project path and host a runner reported in workflow.env terms (a workspace
// repo, or an older runner without origin); the host defaults to the forge's own. null when any part cannot be read.
export function projectOfRepo(forge: string | undefined, host: string | undefined, path: string | undefined): ForgeProject | null {
  const name = forge ?? "github";
  const rawHost = host ?? DEFAULT_FORGE_HOSTS[name];
  if (rawHost === undefined || path === undefined) return null;
  const checkedHost = hostOf(rawHost, "https");
  const checkedPath = pathOf(path);
  if (checkedHost === null || checkedPath === null) return null;
  const project = { forge: name, host: checkedHost, path: CASE_FREE_FORGES.has(name) ? checkedPath.toLowerCase() : checkedPath };
  return ForgeProject.safeParse(project).success ? project : null;
}

const SSH_SCHEMES = "(?:ssh|git\\+ssh|ssh\\+git)";
// An ssh port of its own, which the web address of the forge does not have.
const SSH_PORT = new RegExp(`^(${SSH_SCHEMES}://(?:[^/@]+@)?[^/:@]+):[0-9]{1,5}/`, "i");
// An ssh host alias (a name of ~/.ssh/config, with no dot), in the scp form or in an ssh URL.
const SCP_ALIAS = /^(?:[^/@:]+@)?[A-Za-z0-9_-]{1,63}:(?!\/)/;
const URL_ALIAS = new RegExp(`^${SSH_SCHEMES}://(?:[^/@]+@)?[A-Za-z0-9_-]{1,63}/`, "i");
// GitHub's documented ssh host for port 443, whose web host is github.com.
const GITHUB_SSH_443 = new RegExp(`^((?:${SSH_SCHEMES}://)?(?:[^/@:]+@)?)ssh\\.github\\.com([:/])`, "i");

// The project a change request link of the repo may name, from the runner's report. As forgeProjectOf, and also for
// an ssh origin whose host is no web host: an ssh URL with a port (the web host is the same host without it), or an
// ssh host alias (the web host is FORGE_HOST, else the forge's default host), or GitHub's ssh.github.com. The origin
// path must still be the project of workflow.env, so an origin that cannot be read gives no project, never a looser
// one. Any other ssh host that is not the web host (ssh.git.example.com for git.example.com) gives no link.
export function linkProjectOf(remote: Partial<RepoRemote> | undefined): ForgeProject | null {
  if (remote?.origin === undefined || remote.forge === undefined) return forgeProjectOf(remote);
  const portless = remote.origin.replace(SSH_PORT, "$1/");
  const origin = remote.forge === "github" ? portless.replace(GITHUB_SSH_443, "$1github.com$2") : portless;
  const read = forgeProjectOf({ ...remote, origin });
  if (read !== null || remoteHostAndPath(origin) !== null) return read;
  const web = remote.forge_host ?? DEFAULT_FORGE_HOSTS[remote.forge];
  if (web === undefined || !/^[A-Za-z0-9.:-]{1,260}$/.test(web)) return null;
  const alias = SCP_ALIAS.exec(origin) ?? URL_ALIAS.exec(origin);
  return alias === null ? null : forgeProjectOf({ ...remote, origin: `ssh://git@${web}/${origin.slice(alias[0].length)}` });
}

// A change request URL a runner reported, kept as a link only when it is the https web URL of one change request of
// `project` on its host. Anything else is not a link: another host, another project, another shape. anyHost: the host
// is not compared (it cannot be known), only that it is one.
export function changeRequestLink(url: string | undefined, project: ForgeProject | null, anyHost = false): string | undefined {
  if (url === undefined || project === null) return undefined;
  const tail = CHANGE_REQUEST_TAILS[project.forge];
  if (tail === undefined || !/^[\x21-\x7e]{1,2048}$/.test(url) || /[%?#\\@]/.test(url)) return undefined;
  const parts = /^https:\/\/([^/]+)(\/.*)$/i.exec(url);
  const host = parts === null ? null : hostOf(parts[1] as string, "https");
  if (parts === null || host === null || (!anyHost && host !== project.host)) return undefined;
  const rest = parts[2] as string;
  const prefix = `/${project.path}`;
  const head = rest.slice(0, prefix.length);
  if ((CASE_FREE_FORGES.has(project.forge) ? head.toLowerCase() : head) !== prefix) return undefined;
  return tail.test(rest.slice(prefix.length)) ? url : undefined;
}

// To compare what two machines report: a forge does not tell upper from lower case.
export const forgeKey = (project: ForgeProject): string => forgeProjectText(project).toLowerCase();
