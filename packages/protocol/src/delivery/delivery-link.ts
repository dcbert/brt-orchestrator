import type { Event } from "../wire/events.ts";
import { changeRequestLink, forgeProjectOf, knowsChangeRequestForm, linkProjectOf, projectOfRepo, type ForgeProject, type RepoRemote } from "./forge-project.ts";

type Prepared = Extract<Event, { type: "workspace.prepared" }>;

// What the delivery links of a run are checked against, folded from its stored events in stored order. The server's
// facts and the web's transcript both fold with foldDeliveryClaims, so both decide a link the same way.
export type DeliveryClaims = {
  // The first workspace.prepared and ticket.fetched of the server's prepare stage. Later ones are ignored: a runner
  // cannot move its run to another project after it prepared it, and a run prepared again keeps its project.
  prepared: Prepared | undefined;
  ticket_repo: string | undefined;
  // Repo alias to the host/path of the forge project a person bound to it, as the server's last
  // delivery.decided of the run recorded it.
  bound: Map<string, string>;
};

export const emptyDeliveryClaims = (): DeliveryClaims => ({ prepared: undefined, ticket_repo: undefined, bound: new Map() });

// Mutates `claims`. The caller passes only events whose origin may write them (delivery.decided is the server's), and
// whether the server's prepare stage is open at that point.
export function foldDeliveryClaims(claims: DeliveryClaims, event: Event, prepareOpen: boolean): void {
  switch (event.type) {
    case "workspace.prepared":
      if (prepareOpen && claims.prepared === undefined) claims.prepared = event;
      break;
    case "ticket.fetched":
      if (prepareOpen && claims.ticket_repo === undefined) claims.ticket_repo = event.repo;
      break;
    case "delivery.decided":
      claims.bound = new Map((event.policy?.levels ?? []).flatMap((l) => (l.level === "repo" && l.bound_project !== undefined ? [[l.name, l.bound_project] as const] : [])));
      break;
    default:
      break;
  }
}

function claimed(claims: DeliveryClaims, alias: string, read: (remote: Partial<RepoRemote>) => ForgeProject | null): ForgeProject | null {
  const remote = claims.prepared?.repo_remote;
  return remote?.alias === alias && claims.ticket_repo === remote.project ? read(remote) : null;
}

// The forge project the runner claimed for the run's repo `alias` while it prepared the run: its origin agrees with
// the project of workflow.env, and the ticket names the same project. The binding check of the delivery decision
// compares the bound project with this, so it takes no weaker reading.
// A repo of a workspace run: the claim of its own clone, which must name the project of the clone. The ticket can be in
// another repo, so its project says nothing here.
export function claimedProject(claims: DeliveryClaims, alias: string): ForgeProject | null {
  const repos = claims.prepared?.repos;
  if (repos === undefined) return claimed(claims, alias, forgeProjectOf);
  const listed = repos.filter((r) => r.repo === alias);
  const remote = listed.length === 1 ? listed[0]?.repo_remote : undefined;
  return remote?.alias === alias && remote.project === listed[0]?.project ? forgeProjectOf(remote) : null;
}

function boundProject(forge: string | undefined, text: string): ForgeProject | null {
  const slash = text.indexOf("/");
  return slash <= 0 ? null : projectOfRepo(forge, text.slice(0, slash), text.slice(slash + 1));
}

// The forge project a delivery of the run (repo: one repo of a workspace run) may link to. The bound project when the
// server recorded one; else the runner's first claim, read as claimedProject does, with two readings more that only
// a link gets: an ssh origin that names no web host (linkProjectOf), and a runner that reports no origin (the project
// of its ticket, on a host deliveryLink does not compare; a workspace repo: its project and FORGE_HOST). The forge of a bound
// project is the runner's: it changes only the form of the link, never its host or project.
export function deliveryProject(claims: DeliveryClaims, repo?: string): ForgeProject | null {
  const prepared = claims.prepared;
  if (prepared === undefined) return null;
  if (prepared.repos !== undefined) {
    const entry = repo === undefined ? undefined : prepared.repos.find((r) => r.repo === repo);
    if (entry === undefined) return null;
    const bound = claims.bound.get(entry.repo);
    return bound !== undefined ? boundProject(prepared.forge, bound) : projectOfRepo(prepared.forge, entry.forge_host, entry.project);
  }
  if (repo !== undefined) return null;
  // A decision of a one-repo run records only the run's own repo, whatever alias the runner names.
  if (claims.bound.size > 0) return claims.bound.size === 1 ? boundProject(prepared.forge, [...claims.bound.values()][0] as string) : null;
  if (prepared.repo_remote === undefined) return projectOfRepo(prepared.forge, undefined, claims.ticket_repo);
  // `repo` of workspace.prepared is the name of the folder, which can differ from the alias of workflow.env.
  return claimed(claims, prepared.repo_remote.alias, linkProjectOf);
}

// A one-repo run without a binding whose runner reported no origin (every runner before repo_remote, and one not
// updated): the host of its forge is not known, so a link is checked only for the project path and the form.
const hostUnknown = (claims: DeliveryClaims, repo: string | undefined): boolean =>
  repo === undefined && claims.bound.size === 0 && claims.prepared !== undefined && claims.prepared.repos === undefined && claims.prepared.repo_remote === undefined;

// The link a delivery of the run may show for the runner's `url`, by deliveryProject. judged false only when no
// binding applies to the repo and the server cannot check a link of the run at all (no claim of the prepare stage, or
// a forge whose change request form it does not know); the caller then keeps the runner's link as an unchecked claim,
// as before links were checked. A binding is always judged: an unknown forge then refuses the link. Forges that
// disagree (workspace.prepared against its repo_remote) refuse it too. A repo that is not one of a workspace run's
// repos is judged: it is no repo of the run.
export function deliveryLink(claims: DeliveryClaims, url: string | undefined, repo?: string): { link: string | undefined; judged: boolean } {
  const prepared = claims.prepared;
  const bound = repo === undefined ? claims.bound.size > 0 : claims.bound.has(repo);
  const claimed = prepared?.repo_remote?.forge;
  const agree = claimed === undefined || prepared?.forge === undefined || claimed === prepared.forge;
  if (!bound && (prepared === undefined || (agree && !knowsChangeRequestForm(claimed ?? prepared.forge)))) return { link: undefined, judged: false };
  if (!agree) return { link: undefined, judged: true };
  return { link: changeRequestLink(url, deliveryProject(claims, repo), hostUnknown(claims, repo)), judged: true };
}
