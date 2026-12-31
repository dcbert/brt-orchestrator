import { execFileSync } from "node:child_process";
import { RepoRemote, sameRemoteAddress } from "@brt/protocol";
import { DEFAULT_FORGE } from "../forge/adapters.ts";
import type { RepoMap } from "./repos.ts";
import type { WorkflowInfo } from "./workflow-env.ts";
import { GIT_ENV, git, splitRemoteUrl } from "./workspace.ts";

// The origin URL without a login, or undefined when there is none or a login could stay in it.
export function cleanOrigin(url: string): string | undefined {
  const trimmed = url.trim();
  if (trimmed === "") return undefined;
  try {
    return splitRemoteUrl(trimmed).url;
  } catch {
    return undefined;
  }
}

// Where origin really goes, as git resolves it with the runner's config (insteadOf, pushInsteadOf, pushurl): the fetch
// URL, and only when origin has exactly one push URL and it names the same place. A push that goes elsewhere is a
// problem the person sees, never an origin.
export type EffectiveOrigin = { origin: string } | { problem: "push_differs" | "no_origin" };

export function effectiveOrigin(fetchUrl: string, pushUrls: string): EffectiveOrigin {
  const fetch = cleanOrigin(fetchUrl);
  const pushes = pushUrls
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (fetch === undefined) return { problem: "no_origin" };
  if (pushes.length !== 1 || !sameRemoteAddress(fetch, cleanOrigin(pushes[0] as string) ?? "")) return { problem: "push_differs" };
  return { origin: fetch };
}

const GET_URL = ["remote", "get-url", "origin"];
const GET_PUSH_URLS = ["remote", "get-url", "--push", "--all", "origin"];

export async function readEffectiveOrigin(cwd: string): Promise<EffectiveOrigin> {
  try {
    const [fetch, push] = await Promise.all([git(GET_URL, { cwd }), git(GET_PUSH_URLS, { cwd })]);
    return effectiveOrigin(fetch, push);
  } catch {
    return { problem: "no_origin" };
  }
}

export function readEffectiveOriginSync(cwd: string): EffectiveOrigin {
  const run = (args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: GIT_ENV, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  try {
    return effectiveOrigin(run(GET_URL), run(GET_PUSH_URLS));
  } catch {
    return { problem: "no_origin" };
  }
}

// What the runner says about one repo. A value the protocol would refuse is left out, so one odd repo never makes the
// whole frame invalid.
export function repoRemote(alias: string, info: WorkflowInfo | null, origin: EffectiveOrigin): RepoRemote | undefined {
  const entry = info?.repos.find((repo) => repo.alias === alias);
  const remote: RepoRemote = { alias, forge: info?.forge ?? DEFAULT_FORGE };
  if (entry !== undefined) remote.project = entry.project;
  if (info?.forge_host !== undefined) remote.forge_host = info.forge_host;
  if ("origin" in origin) remote.origin = origin.origin;
  else if (origin.problem !== "no_origin") remote.origin_problem = origin.problem;
  const parsed = RepoRemote.safeParse(remote);
  return parsed.success ? parsed.data : undefined;
}

// For the hello: one entry per repo of the runner. The runner reads them once at start, so a hello never waits for git.
export function repoRemotes(repos: RepoMap, info: WorkflowInfo | null): RepoRemote[] {
  return [...repos.entries()].flatMap(([alias, path]) => {
    const remote = repoRemote(alias, info, readEffectiveOriginSync(path));
    return remote === undefined ? [] : [remote];
  });
}
