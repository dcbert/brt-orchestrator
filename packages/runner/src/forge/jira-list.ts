import { jiraLabelProblem, MAX_LISTED_TICKETS, splitTicketKey } from "@brt/protocol";
import type { TicketList } from "./adapters.ts";
import { JSON_OUT, TwgError, twg, twgEnvelope } from "./jira.ts";

const PAGE = 100;
// Jira can give fewer than a full page and still have more.
const PAGES = 10;
const WHAT = "jira workitem query";
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/;

function checkProject(ticketKey: string): string {
  if (!PROJECT_KEY.test(ticketKey)) throw new TwgError(`TICKET_KEY ${JSON.stringify(ticketKey)} of workflow.env is not a Jira project key such as PROJ`);
  return ticketKey;
}

/**
 * The JQL of a schedule. Open is every status outside the category Done: the names of statuses differ per project, and
 * the three categories are fixed. Both values stand between quotes and cannot hold one.
 */
export function openTicketsJql(ticketKey: string, label: string): string {
  const problem = label === "" ? "the label is empty" : jiraLabelProblem(label);
  if (problem !== null) throw new TwgError(`refusing to look for the label ${JSON.stringify(label)}: ${problem}`);
  return `project = "${checkProject(ticketKey)}" AND labels = "${label}" AND statusCategory != Done ORDER BY created ASC`;
}

async function query(bin: string, jql: string, limit: number, after: string | undefined, signal: AbortSignal | undefined): Promise<{ issues: unknown[]; next?: string | null }> {
  // Only `created` is asked for, so no title and no description leaves Jira.
  const args = ["jira", "workitem", "query", `--jql=${jql}`, "--fields=created", `--first=${limit}`, ...(after === undefined ? [] : [`--after=${after}`]), ...JSON_OUT];
  try {
    const answer = await twgEnvelope(bin, args, WHAT, undefined, signal);
    const issues = (answer.data as { issues?: unknown } | null)?.issues;
    if (!Array.isArray(issues)) throw new TwgError(`twg ${WHAT} printed no list of work items`);
    const page = answer.pageInfo as { hasNextPage?: unknown; nextCursor?: unknown } | undefined;
    // A full page that says nothing about more pages: there can be more.
    if (page === undefined && issues.length >= limit) return { issues, next: null };
    if (page?.hasNextPage !== true) return { issues };
    return { issues, next: typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : null };
  } catch (err) {
    if (signal?.aborted === true) throw new TwgError(`twg ${WHAT} did not answer in time`);
    throw err;
  }
}

// The open tickets of one Jira project with the label, the oldest first. A read only.
export async function listJiraWorkItems(bin: string, ticketKey: string, label: string, signal?: AbortSignal): Promise<TicketList> {
  const jql = openTicketsJql(ticketKey, label);
  const tickets: TicketList["tickets"] = [];
  let after: string | undefined;
  for (let page = 1; page <= PAGES; page++) {
    const { issues, next } = await query(bin, jql, PAGE, after, signal);
    for (const issue of issues) {
      const key = (issue as { key?: unknown } | null)?.key;
      const parts = typeof key === "string" ? splitTicketKey(key) : null;
      if (parts === null) throw new TwgError(`twg ${WHAT} printed a work item without a ticket key`);
      // `project = "X"` also matches a project by its name: a key of another project must not become a run.
      if (parts.project !== ticketKey) throw new TwgError(`twg ${WHAT} returned ${key as string}, which is not of the project ${ticketKey}`);
      if (tickets.length === MAX_LISTED_TICKETS) return { tickets, truncated: true };
      tickets.push({ number: parts.number, key: key as string });
    }
    if (next === undefined) return { tickets, truncated: false };
    if (next === null) break;
    after = next;
  }
  return { tickets, truncated: true };
}

// For the preflight: the login works and it sees the project. A search cannot tell: Jira answers one of a project that
// does not exist with an empty list. A run by key needs only the login, so a project that is not there is returned as a
// note; without a working login this throws.
export async function checkJira(bin: string, ticketKey: string): Promise<{ note: string; no_project: boolean } | null> {
  let note: string;
  let no_project: boolean;
  try {
    const project = await twg(bin, ["jira", "space", "get", checkProject(ticketKey), ...JSON_OUT], "jira space get");
    const key = ((Array.isArray(project) ? project[0] : project) as { key?: unknown } | null)?.key;
    if (key === ticketKey) return null;
    // Jira still finds a renamed project by its old key, and gives its tickets with the new one.
    no_project = typeof key === "string";
    note = `twg jira space get returned ${typeof key === "string" ? `the project ${key}` : "no project"} for ${ticketKey}`;
  } catch (err) {
    no_project = err instanceof TwgError && err.status === 404;
    note = err instanceof Error ? err.message : String(err);
  }
  await query(bin, "assignee = currentUser()", 1, undefined, undefined);
  return { note, no_project };
}
