import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_LISTED_TICKETS, TICKET_LIST, TICKET_LIST_KEYS } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { createRunner, type Runner } from "../runs/runner.ts";
import { FakeHub, TOKEN, makeRepo, type GitFixture } from "../testing/test-support.ts";
import { removeTree } from "../workspace/workspace.ts";
import { issueListArgs, listGithubIssues } from "./issue-list.ts";

const WORKFLOW_ENV = `DEFAULT_BRANCH="main"
TICKET_KEY="GH"
REPOS=(
  "web-shop|web-shop|acme/web-shop"
)
`;

// One answer of `gh api` per page, as the --jq of the call prints it.
const row = (number: number, pull = false) => ({ number, url: `https://github.com/acme/web-shop/${pull ? "pull" : "issues"}/${number}`, pull });

describe("the list of tickets by label", () => {
  let root: string;
  let gh: string;
  let repo: GitFixture;
  let hub: FakeHub;
  const runners: Runner[] = [];

  const page = (n: number, rows: unknown): void => writeFileSync(join(root, `page-${n}.json`), JSON.stringify(rows));
  const calls = (): string[][] => {
    try {
      return readFileSync(join(root, "calls"), "utf8").trim().split("\n").map((line) => line.split("\x1f"));
    } catch {
      return [];
    }
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-list-")));
    gh = join(root, "gh");
    writeFileSync(
      gh,
      `#!/usr/bin/env bash
d="$(dirname "$0")"
( IFS=$'\\x1f'; printf '%s\\n' "$*" ) >>"$d/calls"
if [[ -f "$d/fail" ]]; then cat "$d/fail" >&2; exit 1; fi
page="$(printf '%s' "$*" | sed -n 's/.*[?&]page=\\([0-9]*\\).*/\\1/p')"
cat "$d/page-$page.json"
`,
    );
    chmodSync(gh, 0o755);
    repo = makeRepo(root, { "README.md": "hi\n" });
    hub = new FakeHub();
  });

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    removeTree(root);
  });

  const makeRunner = (env = WORKFLOW_ENV, extra: { twg?: string } = {}): void => {
    const ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), env);
    const runner = createRunner({
      config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: join(root, "state"), capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
      repos: new Map([["web-shop", repo.source]]),
      workspace_root: ws,
      gh,
      ...extra,
      driver: createFakeDriver({ messages: [] }),
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    runners.push(runner);
    runner.start();
  };

  const ask = (id: string, over: { repo?: string; label?: string } = {}) =>
    hub.ask({ type: "ticket.list", list_id: id, repo: "web-shop", label: "brt", ...over }, "ticket.list", (f) => f.list_id === id);

  it("is one GET per page, with the label as one encoded value of the address", () => {
    expect(issueListArgs("github.com", "acme/web-shop", "brt", 1)).toEqual([
      "api",
      "--method",
      "GET",
      "--hostname=github.com",
      "repos/acme/web-shop/issues?state=open&sort=created&direction=asc&per_page=100&page=1&labels=brt",
      '--jq=[.[] | {number, url: .html_url, pull: has("pull_request")}]',
    ]);
    const hostile = issueListArgs("github.com", "acme/web-shop", `--method=DELETE" repo:other/x &state=all #'()*`, 1);
    expect(hostile.slice(0, 4)).toEqual(["api", "--method", "GET", "--hostname=github.com"]);
    expect(hostile[4]).toMatch(/&labels=[A-Za-z0-9._~%-]+$/);
    for (const [project, label] of [["acme/web-shop", "a,b"], ["acme/web-shop", "a\nb"], ["acme/web-shop", ""], ["../x", "brt"], ["acme/web-shop/../../user", "brt"]] as const) {
      expect(() => issueListArgs("github.com", project, label, 1), `${project} ${label}`).toThrow("refusing");
    }
  });

  it("leaves out pull requests, reads more pages, and stops at its limit", async () => {
    page(1, Array.from({ length: 100 }, (_, i) => row(i + 1, i % 2 === 0)));
    page(2, [row(101), row(102, true)]);
    const found = await listGithubIssues(gh, "github.com", "acme/web-shop", "brt");
    expect(found.tickets).toHaveLength(51);
    expect(found.tickets[0]).toEqual({ number: 2, url: "https://github.com/acme/web-shop/issues/2" });
    expect(found.truncated).toBe(false);

    for (let n = 1; n <= 5; n++) page(n, Array.from({ length: 100 }, (_, i) => row(n * 1000 + i)));
    const full = await listGithubIssues(gh, "github.com", "acme/web-shop", "brt");
    expect(full.tickets).toHaveLength(MAX_LISTED_TICKETS);
    expect(full.truncated).toBe(true);

    page(1, [{ url: "x", pull: false }]);
    await expect(listGithubIssues(gh, "github.com", "acme/web-shop", "brt")).rejects.toThrow("without a number");
    page(1, { message: "Not Found" });
    await expect(listGithubIssues(gh, "github.com", "acme/web-shop", "brt")).rejects.toThrow("no list of issues");
  });

  it("says the capability and answers for a repo it has", async () => {
    page(1, [row(3), row(4, true)]);
    makeRunner();
    expect(await ask("a")).toEqual({ type: "ticket.list", list_id: "a", tickets: [{ number: 3, url: "https://github.com/acme/web-shop/issues/3" }] });
    const hello = hub.frames.find((f) => f.type === "hello");
    expect(hello?.type === "hello" && hello.capabilities).toContain(TICKET_LIST);

    expect((await ask("b", { repo: "billing" })).error).toContain('no repo "billing"');
    expect(calls()).toHaveLength(1);
    writeFileSync(join(root, "fail"), "error connecting to api.github.com");
    expect((await ask("c")).error).toBe("gh api --method failed: error connecting to api.github.com");
    // Nothing of a run is kept: no command result, no event.
    expect(hub.frames.filter((f) => f.type === "command.result" || f.type === "events")).toEqual([]);
  });

  it("lists the Jira project of TICKET_KEY with keys, under a capability of its own", async () => {
    const twg = join(root, "twg");
    writeFileSync(twg, `#!/usr/bin/env bash\ncat "$(dirname "$0")/jira.json"\n`);
    chmodSync(twg, 0o755);
    writeFileSync(join(root, "jira.json"), JSON.stringify({ apiVersion: "v2", data: { issues: [{ key: "PROJ-7" }] } }));
    makeRunner(`${WORKFLOW_ENV.replace('TICKET_KEY="GH"', 'TICKET_KEY="PROJ"')}TRACKER="jira"\n`, { twg });
    expect(await ask("d")).toEqual({ type: "ticket.list", list_id: "d", tickets: [{ number: 7, key: "PROJ-7" }] });
    const hello = hub.frames.find((f) => f.type === "hello");
    expect(hello?.type === "hello" && hello.capabilities).toContain(TICKET_LIST_KEYS);
    expect(hello?.type === "hello" && hello.capabilities).not.toContain(TICKET_LIST);
    expect((await ask("e", { label: "two words" })).error).toContain("no space, quote or backslash");
    expect(calls()).toEqual([]);
  });
});
