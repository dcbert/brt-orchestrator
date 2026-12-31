import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_LISTED_TICKETS } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTracker, type Tracker } from "./adapters.ts";
import { listJiraWorkItems, openTicketsJql } from "./jira-list.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/twg/", import.meta.url));
const source = { project: "acme/web-shop", ticket_key: "PROJ" };

describe("the list of Jira tickets by label", () => {
  let root: string;
  let bin: string;
  let tracker: Tracker;
  // One answer per call, in order.
  const answers = (...pages: unknown[]): void => pages.forEach((page, i) => writeFileSync(join(root, `answer-${i + 1}`), typeof page === "string" ? page : JSON.stringify(page)));
  const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");
  const calls = (): string[][] => (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean).map((line) => line.split("\x1f")) : []);
  const list = (label = "brt") => (tracker.list as NonNullable<Tracker["list"]>)(source, label);
  const issues = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ key: `PROJ-${from + i}` }));
  const page = (rows: unknown[], cursor?: string | null) => ({ apiVersion: "v2", data: { issues: rows }, ...(cursor === undefined ? {} : { pageInfo: { hasNextPage: true, nextCursor: cursor } }) });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "brt-jira-list-"));
    bin = join(root, "twg");
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
d="$(dirname "$0")"
( IFS=$'\\x1f'; printf '%s\\n' "$*" ) >>"$d/calls"
n="$(wc -l <"$d/calls")"
cat "$d/answer-$n"
exit "$(cat "$d/exit" 2>/dev/null || echo 0)"
`,
    );
    chmodSync(bin, 0o755);
    tracker = createTracker("jira", { gh: "gh", twg: bin }) as Tracker;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("asks for the open tickets of the project, the oldest first, and for no text of them", async () => {
    answers(fixture("recorded-workitem-query-last.json"));
    expect(await list()).toEqual({ tickets: [{ number: 7, key: "PROJ-7" }, { number: 8, key: "PROJ-8" }], truncated: false });
    expect(calls()).toEqual([
      ["jira", "workitem", "query", '--jql=project = "PROJ" AND labels = "brt" AND statusCategory != Done ORDER BY created ASC', "--fields=created", "--first=100", "-o", "json", "--output-summary", "none"],
    ]);
  });

  it("refuses a label or a project key that could change the query, before any call", async () => {
    for (const label of ['a" OR labels = "b', "a\\", "a'", "two words", "a\nb", ""]) await expect(list(label), label).rejects.toThrow("refusing to look for the label");
    for (const key of ['PROJ" OR project = "X', "proj", "", "PR OJ"]) await expect(listJiraWorkItems(bin, key, "brt"), key).rejects.toThrow("is not a Jira project key");
    expect(openTicketsJql("A_1", "a)ORDER-BY;$(x)")).toBe('project = "A_1" AND labels = "a)ORDER-BY;$(x)" AND statusCategory != Done ORDER BY created ASC');
    expect(calls()).toEqual([]);
  });

  it("goes on from the cursor of a real page", async () => {
    answers(fixture("recorded-workitem-query-page.json"), fixture("recorded-workitem-query-last.json"));
    expect(await list()).toEqual({ tickets: [4, 5, 7, 8].map((number) => ({ number, key: `PROJ-${number}` })), truncated: false });
    expect(calls()[1]).toContain("--after=ZXhhbXBsZS1jdXJzb3I=");
  });

  it("follows the pages and stops at its limit", async () => {
    answers(page(issues(1, 100), "c1"), page(issues(101, 20)));
    expect((await list()).tickets).toHaveLength(120);
    expect(calls()[1]).toContain("--after=c1");

    rmSync(join(root, "calls"));
    answers(page(issues(1, 100), "c1"), page(issues(101, 100), "c2"), page(issues(201, 100), "c3"));
    const full = await list();
    expect(full.tickets).toHaveLength(MAX_LISTED_TICKETS);
    expect(full.truncated).toBe(true);

    // More pages and no cursor: what is there, and it says that there can be more.
    rmSync(join(root, "calls"));
    answers(page(issues(1, 2), null));
    expect(await list()).toMatchObject({ truncated: true });
  });

  it("takes no key of another project and no answer of another shape", async () => {
    answers(page([{ key: "OTHER-1" }]));
    await expect(list()).rejects.toThrow("OTHER-1, which is not of the project PROJ");
    rmSync(join(root, "calls"));
    answers(page([{ id: "1" }]));
    await expect(list()).rejects.toThrow("without a ticket key");
    rmSync(join(root, "calls"));
    answers({ apiVersion: "v2", data: [] });
    await expect(list()).rejects.toThrow("no list of work items");
    rmSync(join(root, "calls"));
    answers(page([]));
    expect(await list("no-such-label")).toEqual({ tickets: [], truncated: false });
  });

  it("says why Jira could not be asked, and names no account", async () => {
    answers(fixture("recorded-auth-required.json"));
    writeFileSync(join(root, "exit"), "77");
    await expect(list()).rejects.toThrow("twg is not logged in on this machine: run 'twg login'");

    rmSync(join(root, "calls"));
    answers({ ok: false, error: { code: "FORBIDDEN", message: "ana@example.com has no access to https://bob:secret@jira.example.com/x" } });
    const denied = await list().then(() => "", (err: Error) => err.message);
    expect(denied).toBe("twg jira workitem query failed: FORBIDDEN: <removed> has no access to <removed>");

    rmSync(join(root, "calls"));
    answers("");
    await expect(listJiraWorkItems(join(root, "nope"), "PROJ", "brt")).rejects.toThrow("twg is not installed");
  });

  it("says that there can be more after a full page without pageInfo", async () => {
    answers(page(issues(1, 100)));
    expect(await list()).toMatchObject({ truncated: true });
    expect(calls()).toHaveLength(1);
  });

  it("removes an encoded address and a request header", async () => {
    answers({ ok: false, error: { code: "FORBIDDEN", message: "no access for ana%40example.com at /user?who=bob%40example.com\nAuthorization: Basic dXNlcjpwYXNz" } });
    const denied = await list().then(() => "", (err: Error) => err.message);
    expect(denied).toBe("twg jira workitem query failed: FORBIDDEN: no access for <removed> at /user?who=<removed>\nAuthorization: <removed>");
  });

  // Before the cut this took more than 20 seconds; the limit is far above what the call takes now.
  it("does not block on a long error without spaces", async () => {
    answers({ ok: false, error: { code: "FAILED", message: "a".repeat(160_000) } });
    const started = Date.now();
    const said = await list().then(() => "", (err: Error) => err.message);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(said).toBe("twg jira workitem query failed: FAILED:  (cut)");
  });

  it("checks the login and the project with one read of the project", async () => {
    answers(fixture("recorded-space-get.json"));
    expect(await (tracker.login as NonNullable<Tracker["login"]>)("PROJ")).toBeNull();
    expect(calls()).toEqual([["jira", "space", "get", "PROJ", "-o", "json", "--output-summary", "none"]]);
  });

  // A search of a project that does not exist gives an empty list and no error, so it cannot be the check.
  it("gives a note when only the project is not there, and fails without a login", async () => {
    const login = tracker.login as NonNullable<Tracker["login"]>;
    answers(fixture("recorded-workitem-query-empty.json"));
    expect(await list()).toEqual({ tickets: [], truncated: false });
    rmSync(join(root, "calls"));
    answers(fixture("recorded-space-get-not-found.json"), page([]));
    const missing = await login("NOPE");
    expect(missing?.no_project).toBe(true);
    expect(missing?.note).toMatch(/^twg jira space get failed: TWG_TOOL_EXECUTION_FAILED \(HTTP 404\): /);
    expect(calls()[1]).toContain("--jql=assignee = currentUser()");

    // A renamed project answers to its old key.
    rmSync(join(root, "calls"));
    answers(fixture("recorded-space-get.json"), page([]));
    expect(await login("OLD")).toEqual({ note: "twg jira space get returned the project PROJ for OLD", no_project: true });

    // Any other failure says nothing about TICKET_KEY.
    for (const [status, code] of [[500, "TWG_TOOL_EXECUTION_FAILED"], [429, "RATE_LIMITED"], [403, "FORBIDDEN"], [undefined, "NETWORK_ERROR"]] as const) {
      rmSync(join(root, "calls"));
      answers(JSON.stringify({ ok: false, error: { code, statusCode: status, message: "me@example.com at example.atlassian.net" } }), page([]));
      const unsure = await login("PROJ");
      expect(unsure?.no_project).toBe(false);
      expect(unsure?.note).toBe(`twg jira space get failed: ${code}${status === undefined ? "" : ` (HTTP ${status})`}: <removed> at <site>`);
    }

    rmSync(join(root, "calls"));
    answers(fixture("recorded-auth-required.json"), fixture("recorded-auth-required.json"));
    writeFileSync(join(root, "exit"), "77");
    await expect(login("GH")).rejects.toThrow("not logged in");
  });
});
