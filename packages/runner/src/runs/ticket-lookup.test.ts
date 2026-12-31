import { CUT_NOTE } from "../forge/jira.ts";
import { bodyFacts } from "./forge-questions.ts";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_LOOKUP_ERROR, RunnerFrame, TICKET_LOOKUP, type ServerFrame } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { createRunner, lookupNotFound, type Runner } from "./runner.ts";
import { FakeHub, GhStub, TOKEN, makeRepo, type GitFixture } from "../testing/test-support.ts";
import { removeTree } from "../workspace/workspace.ts";

const WORKFLOW_ENV = `DEFAULT_BRANCH="main"
TICKET_KEY="GH"
REPOS=(
  "solar|solar|acmeco/solar"
)
`;

type Lookup = Extract<RunnerFrame, { type: "ticket.lookup" }>;

describe("the ticket.lookup frame", () => {
  let root: string;
  let ws: string;
  let repo: GitFixture;
  let gh: GhStub;
  let hub: FakeHub;
  const runners: Runner[] = [];

  const makeRunner = (workspaceRoot: string | null = ws) => {
    const runner = createRunner({
      config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: join(root, "state"), capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
      repos: new Map([["solar", repo.source]]),
      workspace_root: workspaceRoot,
      gh: gh.bin,
      driver: createFakeDriver({ messages: [] }),
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    runners.push(runner);
    runner.start();
  };
  const ask = (id: string, over: Partial<Extract<ServerFrame, { type: "ticket.lookup" }>> = {}): Promise<Lookup> =>
    hub.ask({ type: "ticket.lookup", lookup_id: id, repo: "solar", number: 42, ...over }, "ticket.lookup", (f) => f.lookup_id === id);

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-lookup-")));
    repo = makeRepo(root, { "README.md": "hi\n" });
    ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), WORKFLOW_ENV);
    gh = new GhStub(join(root, "bin"));
    hub = new FakeHub();
  });

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    removeTree(root);
  });

  it("says the capability with ticket runs, and answers with the title and link of the issue", async () => {
    gh.issue({ title: "Add a --csv flag", body: "b", labels: [], url: "https://github.com/acmeco/solar/issues/42" });
    makeRunner();
    expect(await ask("l1")).toEqual({ type: "ticket.lookup", lookup_id: "l1", title: "Add a --csv flag", url: "https://github.com/acmeco/solar/issues/42", body_chars: 1, body_list: false });
    const hello = hub.frames.find((f) => f.type === "hello");
    expect(hello?.type === "hello" && hello.capabilities).toContain(TICKET_LOOKUP);
    expect(gh.calls().at(-1)).toEqual(["issue", "view", "--repo=acmeco/solar", "--json=title,body,labels,url", "--", "42"]);
    // Nothing of a run is kept: no command result, no event.
    expect(hub.frames.filter((f) => f.type === "command.result" || f.type === "events")).toEqual([]);
  });

  it("says how long the text is and whether it holds a list, without the text and the hidden comments of a template", async () => {
    gh.issue({ title: "t", body: "<!-- describe the change -->\nDo these:\n- one\n- two\n", labels: [], url: "https://github.com/acmeco/solar/issues/42" });
    makeRunner();
    const answer = await ask("l1b");
    expect(answer).toMatchObject({ body_chars: 21, body_list: true });
    expect(JSON.stringify(answer)).not.toContain("Do these");
  });

  it("says a list only when it is sure of one, and nothing about a list when it is not", () => {
    const list = (body: string) => bodyFacts({ body }).body_list;
    for (const body of ["- one", "Steps:\n\n1. one", "<ul><li>one</li></ul>", "<ol>\n<li class=\"a\">one</li>\n</ol>", "• one\n• two"]) expect(list(body), body).toBe(true);
    for (const body of ["* * *", "- - -", "Text.\n\n```\n- not a list\n```", "```\n1. open to the end", "~~~md\n* x\n~~~", "{code}\n- x\n{code}", "<pre><li>x</li></pre>", "Use `<li>` here.", "# A heading\n\nText."]) {
      expect(list(body), body).toBe(false);
    }
    expect(list("Text.\n\n    - maybe code")).toBeUndefined();
  });

  it("gives no length for a text that was cut", () => {
    expect(bodyFacts({ body: `- one\n${CUT_NOTE}` })).toEqual({ body_list: true });
    expect(bodyFacts({ body: `text\n${CUT_NOTE}` })).toEqual({});
  });

  it("tells a ticket that does not exist from a tracker that cannot be read", async () => {
    gh.set("fail-issue", "GraphQL: Could not resolve to an issue or pull request with the number of 42. (repository.issue)");
    makeRunner();
    expect(await ask("l2")).toMatchObject({ lookup_id: "l2", not_found: true });
    gh.set("fail-issue", "error connecting to api.github.com");
    const failed = await ask("l3");
    expect(failed.not_found).toBeUndefined();
    expect(failed.error).toBe("ticket acmeco/solar#42 could not be read: gh issue view failed: error connecting to api.github.com");
  });

  it("refuses a repo that is not in REPOS and a lookup on a runner without a workspace root, without calling gh", async () => {
    makeRunner();
    expect((await ask("l4", { repo: "nope" })).error).toContain('repo "nope" is not in REPOS');
    expect((await ask("l5", { workspace: "other" })).error).toContain('not "other"');
    expect(gh.calls()).toEqual([]);
  });

  it("cuts a long error to the frame limit, so the server does not close the socket", async () => {
    gh.set("fail-issue", "x".repeat(5000));
    makeRunner();
    const answer = await ask("l7");
    expect(answer.error?.length).toBe(MAX_LOOKUP_ERROR);
    expect(RunnerFrame.safeParse(answer).success).toBe(true);
  });

  it("is not said by a runner without a workspace root, which answers with the reason", async () => {
    makeRunner(null);
    expect((await ask("l6")).error).toContain("has no workspace root");
    const hello = hub.frames.find((f) => f.type === "hello");
    expect(hello?.type === "hello" && hello.capabilities).not.toContain(TICKET_LOOKUP);
  });
});

describe("lookupNotFound", () => {
  it("reads gh's and twg's answers for a missing ticket, and not a missing CLI", () => {
    expect(lookupNotFound("GraphQL: Could not resolve to an issue or pull request with the number of 9.")).toBe(true);
    expect(lookupNotFound("twg jira workitem get failed: NOT_FOUND: Issue does not exist")).toBe(true);
    expect(lookupNotFound("HTTP 404: Not Found")).toBe(true);
    expect(lookupNotFound("Jira has no ticket PROJ-9 that the twg login of this machine can see (HTTP 404)")).toBe(true);
    expect(lookupNotFound("twg is not installed (/usr/bin/twg not found); a Jira worker needs the Atlassian twg CLI")).toBe(false);
    expect(lookupNotFound("error connecting to api.github.com")).toBe(false);
  });
});
