import { tmpdir } from "node:os";
import { MAX_LISTED_TICKETS } from "@brt/protocol";
import type { TicketList } from "./adapters.ts";
import { GhError, checkProject, gh } from "./forge.ts";
import { readOnlyApiArgs } from "./protection.ts";

const PAGE = 100;
// The endpoint lists pull requests too, so some pages can be needed for MAX_LISTED_TICKETS issues.
const PAGES = 5;
// Titles and bodies never leave gh: they are not needed, and they would make the answer large.
const FIELDS = "--jq=[.[] | {number, url: .html_url, pull: has(\"pull_request\")}]";

const encoded = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// The REST API with GET and not `gh issue list`: there a label goes into a search query, where its text could add
// another condition, also another repository.
export function issueListArgs(host: string, project: string, label: string, page: number): string[] {
  if (label === "" || /[,\p{Cc}]/u.test(label)) throw new GhError(`refusing to look for the label ${JSON.stringify(label)}`);
  if (checkProject(project).split("/").some((part) => part === "." || part === "..")) throw new GhError(`refusing to pass the repository ${JSON.stringify(project)} to gh`);
  const endpoint = `repos/${project}/issues?state=open&sort=created&direction=asc&per_page=${PAGE}&page=${page}&labels=${encoded(label)}`;
  return [...readOnlyApiArgs(endpoint, host), FIELDS];
}

export async function listGithubIssues(bin: string, host: string, project: string, label: string, signal?: AbortSignal): Promise<TicketList> {
  const tickets: TicketList["tickets"] = [];
  for (let page = 1; page <= PAGES; page++) {
    const out = await gh(bin, issueListArgs(host, project, label, page), tmpdir(), host, signal);
    let rows: unknown;
    try {
      rows = JSON.parse(out);
    } catch {
      rows = undefined;
    }
    if (!Array.isArray(rows)) throw new GhError(`gh api printed no list of issues: ${out.slice(0, 200)}`);
    for (const row of rows as { number?: unknown; url?: unknown; pull?: unknown }[]) {
      if (row.pull !== false) continue;
      const { number, url } = row;
      if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) throw new GhError("gh api printed an issue without a number");
      if (tickets.length === MAX_LISTED_TICKETS) return { tickets, truncated: true };
      tickets.push({ number, ...(typeof url === "string" && url.length <= 2000 ? { url } : {}) });
    }
    if (rows.length < PAGE) return { tickets, truncated: false };
  }
  return { tickets, truncated: true };
}
