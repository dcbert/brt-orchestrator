import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTracker, type Tracker } from "./adapters.ts";
import { CUT_NOTE, DEPTH_NOTE, MAX_DEPTH, MAX_DESCRIPTION, TwgError, commentWorkItem, twg, descriptionText, htmlToText, parseWorkItem, readAnswer } from "./jira.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/twg/", import.meta.url));
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

// Prints the answer file and exits with the code in `exit`. Records its arguments, DO_NOT_TRACK and the comment body.
function twgStub(dir: string): string {
  const bin = join(dir, "twg");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
d="$(dirname "$0")"
( IFS=$'\\x1f'; printf '%s\\n' "$*" ) >>"$d/calls"
printf '%s\\n' "\${DO_NOT_TRACK-unset}" >"$d/do-not-track"
for arg in "$@"; do
  if [[ "$arg" == --body-file=* ]]; then cp "\${arg#--body-file=}" "$d/comment-body"; fi
done
if [[ -f "$d/answer.json" ]]; then cat "$d/answer.json"; fi
if [[ -f "$d/stderr" ]]; then cat "$d/stderr" >&2; fi
exit "$(cat "$d/exit" 2>/dev/null || echo 0)"
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("the Jira tracker with twg", () => {
  let root: string;
  let tracker: Tracker;
  const answer = (name: string, exit = 0) => {
    copyFileSync(join(FIXTURES, name), join(root, "answer.json"));
    writeFileSync(join(root, "exit"), String(exit));
  };
  const calls = (): string[][] => (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean).map((l) => l.split("\x1f")) : []);
  const ref = { project: "o/r", ticket_key: "PROJ", number: 123, key: "PROJ-123" };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "brt-jira-"));
    tracker = createTracker("jira", { gh: "gh", twg: twgStub(root) }) as Tracker;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reads keys and names the ticket by its key", () => {
    expect(tracker.name).toBe("jira");
    expect(tracker.reads_keys).toBe(true);
    expect(tracker.label(ref)).toBe("PROJ-123");
  });

  it("reads a real description as Markdown: headings, nested lists, table, code, links, struck text, with DO_NOT_TRACK set", async () => {
    answer("recorded-workitem-get-rich.json");
    expect(await tracker.read({ ...ref, number: 4, key: "PROJ-4" })).toEqual({
      title: "brt test: rich description",
      body: [
        "## What is wrong",
        "The shop takes a quantity of 0. See [the rules](https://example.com/rules?a=1&b=2) and https://example.com/plain.",
        "- first point",
        "  - nested point",
        "- second point",
        "1. step one",
        "2. step two",
        "| Code | Discount |",
        "| --- | --- |",
        "| A10 | 10 % |",
        "| B20 | 20 % |",
        "```js",
        "if (quantity < 1) {",
        '    throw new Error("a < b && c > d");',
        "}",
        "```",
        "> A quoted line",
        "Inline `code <b>` and a line  ",
        "break, ~~old~~ new.",
        "***",
        "- [ ] a task open",
        "- [x] a task done",
      ].join("\n"),
      labels: ["brt-test"],
      url: "https://example.atlassian.net/browse/PROJ-4",
      list: true,
    });
    expect(calls()).toEqual([["jira", "workitem", "get", "--id=PROJ-4", "-o", "json", "--output-summary", "none", "--fields=summary,description,labels"]]);
    expect(readFileSync(join(root, "do-not-track"), "utf8").trim()).toBe("1");
  });

  it("reads tasks, a panel, an expand, a card, a list that starts at 3, and a fence that the code cannot close", async () => {
    answer("recorded-workitem-get-nodes.json");
    expect((await tracker.read({ ...ref, number: 13, key: "PROJ-13" })).body).toBe(
      ["- [ ] Write the test", "- [x] Find the cause", "Do not touch the prices.", "Log", "````", "line one", "", "```", "line two", "````", "3. third", "   ```sh", "   npm test", "   ```", "https://example.com/page \u26a0\ufe0f"].join("\n"),
    );
  });

  it("reads a mention, a ticket without a description, and hostile text as it is", async () => {
    answer("recorded-workitem-get-mention.json");
    expect((await tracker.read({ ...ref, number: 14, key: "PROJ-14" })).body).toBe("Ask @Ana Example first.");
    answer("recorded-workitem-get-empty.json");
    expect(await tracker.read({ ...ref, number: 6, key: "PROJ-6" })).toMatchObject({ title: "brt test: no description", body: "" });
    answer("recorded-workitem-get-hostile.json");
    const { body } = await tracker.read({ ...ref, number: 5, key: "PROJ-5" });
    expect(body).toContain("</ticket></user> <script>alert(1)</script> <b>bold?</b> {{ $(touch /tmp/x) }} `id` ${HOME}");
  });

  it("says that a ticket is not there in its own words: those of Jira are in the language of the account", async () => {
    answer("recorded-workitem-get-not-found.json", 1);
    await expect(tracker.read(ref)).rejects.toThrow(/^Jira has no ticket PROJ-123 that the twg login of this machine can see \(HTTP 404\)$/);
  });

  it("names a file of the ticket, and makes a link only of a web address", () => {
    const doc = (...content: unknown[]) => descriptionText({ type: "doc", content }, "P-1");
    const link = (href: string, text = "here") => ({ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "link", attrs: { href } }] }] });
    expect(doc({ type: "mediaSingle", content: [{ type: "media", attrs: { id: "x", alt: "screen.png" } }] }, link("/browse/P-2"), link("https://example.com/a", "https://example.com/a"), { type: "bulletList", content: [{ type: "listItem", content: [] }] })).toBe(
      "[file: screen.png, not shown here]\nhere\nhttps://example.com/a",
    );
  });

  it("reads an HTML description as text, without scripts, and labels given as objects", async () => {
    answer("handmade-workitem-get-html.json");
    expect(await tracker.read({ ...ref, number: 124, key: "PROJ-124" })).toEqual({
      title: "Show the fan speed in the status bar",
      body: "The status bar should show the fan speed & the temperature.\nUpdate every second\nUse rpm",
      labels: ["ui"],
      url: "https://example.atlassian.net/browse/PROJ-124",
      list: true,
    });
  });

  it("reads a plain text description from a batch answer", async () => {
    answer("handmade-workitem-get-text.json");
    expect(await tracker.read({ ...ref, number: 125, key: "PROJ-125" })).toEqual({
      title: "Rename the export button",
      body: "Call it Save as CSV.\nNothing else changes.",
      labels: [],
      url: "https://example.atlassian.net/browse/PROJ-125",
    });
  });

  it("says that it cannot tell a list from a heading in Jira wiki marks", () => {
    const list = (description: string) => parseWorkItem({ key: "PROJ-1", summary: "s", description }, "PROJ-1").list;
    for (const description of ["# one\n# two", "h2. Steps\n** nested"]) expect(list(description), description).toBe("unsure");
    expect(list("**Note** this.")).toBeUndefined();
  });

  it("reads the API v2 answer of twg 1.4.6: no ok, and data is a list", async () => {
    answer("scrubbed-workitem-get-v2.json");
    expect(await tracker.read({ ...ref, number: 127, key: "PROJ-127" })).toEqual({
      title: "Keep the last tab open",
      body: "The app forgets the last tab.",
      labels: [],
      url: "https://example.atlassian.net/browse/PROJ-127",
    });
    expect(() => parseWorkItem([], "PROJ-127")).toThrow("returned no work item for PROJ-127");
    expect(() => parseWorkItem([{ key: "PROJ-9", summary: "x" }], "PROJ-127")).toThrow("returned the work item PROJ-9, not PROJ-127");
    expect(() => readAnswer("jira workitem get", '{"apiVersion": "v2", "ok": "no", "data": []}')).toThrow("without ok and data");
  });

  it("refuses a description of an unknown shape with a clear error", async () => {
    answer("handmade-workitem-get-unknown-description.json");
    await expect(tracker.read({ ...ref, number: 126, key: "PROJ-126" })).rejects.toThrow(
      "the description of PROJ-126 that twg returned is an object with storage; BRT reads text, HTML or a document tree",
    );
    expect(() => descriptionText([1], "PROJ-1")).toThrow("is a list");
    expect(() => descriptionText(7, "PROJ-1")).toThrow("is number");
  });

  it("refuses an answer about another work item, or without a summary", () => {
    expect(() => parseWorkItem({ key: "PROJ-9", summary: "x" }, "PROJ-123")).toThrow("returned the work item PROJ-9, not PROJ-123");
    expect(() => parseWorkItem({ key: "PROJ-123" }, "PROJ-123")).toThrow("gave no summary for PROJ-123");
    expect(() => parseWorkItem({ items: [{ ok: false, error: { code: "NOT_FOUND", message: "no such issue" } }] }, "PROJ-123")).toThrow(
      "twg jira workitem get failed: NOT_FOUND: no such issue",
    );
    expect(() => parseWorkItem(null, "PROJ-123")).toThrow("returned no work item for PROJ-123");
  });

  it("tells the operator to log in when twg is not logged in (recorded answer, exit code 77)", async () => {
    answer("recorded-auth-required.json", 77);
    await expect(tracker.read(ref)).rejects.toThrow("twg is not logged in on this machine: run 'twg login' as the runner's user (AUTH_REQUIRED)");
    const body = join(root, "body.md");
    writeFileSync(body, "x\n");
    await expect(tracker.comment(ref, body)).rejects.toThrow("run 'twg login' as the runner's user");
    answer("recorded-auth-invalid.json", 77);
    await expect(tracker.comment(ref, body)).rejects.toThrow("Jira refused the twg login of this machine: run 'twg login --force' as the runner's user (AUTH_INVALID)");
  });

  // Only these failures allow a human to comment again: Jira got no request.
  it("says which comment failures sent no request to Jira", async () => {
    const body = join(root, "body.md");
    writeFileSync(body, "x\n");
    const failure = async (make: () => Promise<unknown>): Promise<TwgError> => {
      const error = await make().then(
        () => null,
        (err: unknown) => err,
      );
      if (!(error instanceof TwgError)) throw new Error(`not a TwgError: ${String(error)}`);
      return error;
    };
    answer("recorded-auth-required.json", 77);
    expect((await failure(() => tracker.comment(ref, body))).not_sent).toBe(true);
    answer("recorded-auth-invalid.json", 77);
    expect((await failure(() => tracker.comment(ref, body))).not_sent).toBe(true);
    // Jira itself said that it did not take the comment.
    answer("recorded-comment-create-not-found.json", 1);
    expect((await failure(() => tracker.comment(ref, body))).not_sent).toBe(true);
    // The connection failed: twg does not say at which of its requests.
    answer("recorded-network-error.json", 1);
    expect((await failure(() => tracker.comment(ref, body))).not_sent).toBe(false);
    const missing = createTracker("jira", { gh: "gh", twg: join(root, "nope") }) as Tracker;
    expect((await failure(() => missing.comment(ref, body))).not_sent).toBe(true);
    expect((await failure(() => commentWorkItem(join(root, "nope"), "--body-file=x", body))).not_sent).toBe(true);

    writeFileSync(join(root, "answer.json"), '{"ok": false, "error": {"code": "RATE_LIMITED", "message": "slow down"}}');
    expect((await failure(() => tracker.comment(ref, body))).not_sent).toBe(false);
    rmSync(join(root, "answer.json"));
    writeFileSync(join(root, "stderr"), "connection reset by peer\n");
    writeFileSync(join(root, "exit"), "1");
    expect((await failure(() => tracker.comment(ref, body))).not_sent).toBe(false);

    // A timeout may come after Jira stored the comment.
    const slow = join(root, "slow-twg");
    writeFileSync(slow, "#!/usr/bin/env bash\nsleep 5\n");
    chmodSync(slow, 0o755);
    const timedOut = await failure(() => twg(slow, ["jira", "workitem", "comment", "create"], "jira workitem comment create", 100));
    expect(timedOut.message).toBe("twg jira workitem comment create timed out after 100 ms");
    expect(timedOut.not_sent).toBe(false);
  });

  it("reads the error of the JSON answer even when the exit code is 0, and reports output that is not JSON", () => {
    expect(() => readAnswer("jira workitem get", '{"ok": false, "error": {"code": "RATE_LIMITED", "message": "slow down"}}')).toThrow(
      "twg jira workitem get failed: RATE_LIMITED: slow down",
    );
    expect(() => readAnswer("jira workitem get", "status: ok\nfile: /tmp/x.json")).toThrow("twg jira workitem get printed no JSON: status: ok");
  });

  it("reports a failure without JSON with the end of its output", async () => {
    writeFileSync(join(root, "stderr"), "network unreachable\n");
    writeFileSync(join(root, "exit"), "1");
    await expect(tracker.read(ref)).rejects.toThrow("twg jira workitem get failed: network unreachable");
  });

  it("says when twg is not installed", async () => {
    const missing = createTracker("jira", { gh: "gh", twg: join(root, "nope") }) as Tracker;
    await expect(missing.read(ref)).rejects.toThrow("twg is not installed");
  });

  it("leaves the feedback link of twg, which holds the address of the account, out of an error", async () => {
    writeFileSync(join(root, "stderr"), "Error: something broke for ana@example.com\n\nSend feedback:\n  Open: https://customerfeedback.example/create?email=ana%40example.com&x=1\n  Run:  twg submit-feedback --last-error\n");
    writeFileSync(join(root, "exit"), "1");
    const said = await tracker.read(ref).then(() => "", (err: Error) => err.message);
    expect(said).toContain("something broke for <removed>");
    expect(said).not.toMatch(/ana|feedback/);
  });

  it("comments with the body file in markdown and makes the link of the comment, which twg does not give", async () => {
    answer("recorded-comment-create.json");
    const body = join(root, "body.md");
    writeFileSync(body, "Delivered: https://github.com/o/r/pull/7\n");
    expect(await tracker.comment(ref, body)).toBe("https://example.atlassian.net/browse/PROJ-123?focusedCommentId=50000");
    expect(calls()).toEqual([
      ["jira", "workitem", "comment", "create", "--issue-id=PROJ-123", `--body-file=${body}`, "--body-format=markdown", "-o", "json", "--output-summary", "none"],
    ]);
    expect(readFileSync(join(root, "comment-body"), "utf8")).toBe("Delivered: https://github.com/o/r/pull/7\n");
    writeFileSync(join(root, "answer.json"), '{"ok": true, "data": {"id": "10043"}}');
    expect(await tracker.comment(ref, body)).toBeNull();
    for (const site of ["evil.example/x?", "a b", "", 7]) {
      writeFileSync(join(root, "answer.json"), JSON.stringify({ apiVersion: "v2", request: { site }, data: { id: "10043" } }));
      expect(await tracker.comment(ref, body), String(site)).toBeNull();
    }
  });

  it("comments with --body when twg does not know --body-file, and only then", async () => {
    const body = join(root, "body.md");
    writeFileSync(body, "-- Delivered:\n$(x) `y`\n");
    const old = join(root, "old-twg");
    writeFileSync(
      old,
      `#!/usr/bin/env bash
d="$(dirname "$0")"
echo call >>"$d/old-calls"
for arg in "$@"; do
  if [[ "$arg" == --body-file=* ]]; then echo "error: unknown option '$arg'" >&2; exit 1; fi
  if [[ "$arg" == --body=* ]]; then printf '%s' "\${arg#--body=}" >"$d/old-body"; fi
done
echo '{"apiVersion": "v2", "data": [{"id": "10044", "url": "https://example.atlassian.net/browse/PROJ-123?focusedCommentId=10044"}]}'
`,
    );
    chmodSync(old, 0o755);
    expect(await commentWorkItem(old, "PROJ-123", body)).toBe("https://example.atlassian.net/browse/PROJ-123?focusedCommentId=10044");
    expect(readFileSync(join(root, "old-body"), "utf8")).toBe("-- Delivered:\n$(x) `y`\n");
    expect(readFileSync(join(root, "old-calls"), "utf8")).toBe("call\ncall\n");

    writeFileSync(join(root, "stderr"), "connection reset by peer\n");
    writeFileSync(join(root, "exit"), "1");
    await expect(tracker.comment(ref, body)).rejects.toThrow("connection reset by peer");
    expect(calls()).toHaveLength(1);
  });

  it("does not read or comment on a ticket named by a number", async () => {
    const numbered = { project: "o/r", ticket_key: "GH", number: 12 };
    expect(tracker.label(numbered)).toBe("GH-12");
    await expect(tracker.read(numbered)).rejects.toThrow("reads tickets named by a key such as PROJ-123, not the issue number 12");
    await expect(tracker.comment(numbered, join(root, "body.md"))).rejects.toThrow("not the issue number 12");
    expect(calls()).toEqual([]);
  });

  it("names the keys it found, never the values, when the description, the summary or a label is not where it looks", () => {
    expect(() => parseWorkItem({ key: "PROJ-123", summary: "S", renderedFields_x: 1, fields: { labels: [] } }, "PROJ-123")).toThrow(
      "twg jira workitem get gave no description field for PROJ-123 (keys of data: key, summary, renderedFields_x, fields; keys of data.fields: labels)",
    );
    expect(() => parseWorkItem({ key: "PROJ-123", title: "secret title" }, "PROJ-123")).toThrow("gave no summary for PROJ-123 (keys of data: key, title; keys of data.fields: none)");
    expect(() => parseWorkItem({ key: "PROJ-123", title: "secret title" }, "PROJ-123")).not.toThrow("secret title");
    expect(() => parseWorkItem({ summary: "S", description: "", labels: [{ value: "bug" }] }, "PROJ-123")).toThrow("a label of PROJ-123 that twg returned is an object with value; BRT reads text or {name}");
    expect(() => parseWorkItem({ summary: "S", description: "", labels: "bug" }, "PROJ-123")).toThrow("are not a list");
  });

  it("reads an HTML description under renderedFields, and takes a present empty description as empty", () => {
    expect(parseWorkItem({ key: "PROJ-123", summary: "S", renderedFields: { description: "<p>real text</p>" } }, "PROJ-123")).toEqual({ title: "S", body: "real text", labels: [] });
    expect(parseWorkItem({ summary: "S", fields: { description: null } }, "PROJ-123").body).toBe("");
    expect(parseWorkItem({ summary: "S", description: "" }, "PROJ-123").body).toBe("");
  });

  it("keeps plain text that only looks like tags, and removes only known tags from HTML", () => {
    expect(descriptionText("keep List<String> intact", "P-1")).toBe("keep List<String> intact");
    expect(descriptionText("a < b and c > d, use x<y>z", "P-1")).toBe("a < b and c > d, use x<y>z");
    expect(descriptionText("<p>Use List<String> &amp; &#65;&#x42;&#0;</p><p>x</p>", "P-1")).toBe("Use List<String> & AB&#0;\nx");
    expect(htmlToText("<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table><script>alert(1)</script><style>p{}</style>end")).toBe("a | b\n1 | 2\nend");
  });

  it("reads hostile HTML in linear time and cuts a long description with a visible note", () => {
    const started = performance.now();
    for (const hostile of ["<p ".repeat(80_000), "<script>".repeat(100_000), `<p${" ".repeat(1_000_000)}`, "<".repeat(500_000)]) htmlToText(hostile);
    expect(performance.now() - started).toBeLessThan(2000);
    const long = descriptionText(`<p>${"x".repeat(MAX_DESCRIPTION * 2)}</p>`, "P-1");
    expect(long.endsWith(`\n${CUT_NOTE}`)).toBe(true);
    expect(long.length).toBeLessThanOrEqual(MAX_DESCRIPTION + CUT_NOTE.length + 1);
    expect(descriptionText("y".repeat(MAX_DESCRIPTION), "P-1")).toBe("y".repeat(MAX_DESCRIPTION));
  });

  it("reads table cells, status and date nodes, and marks text below the depth limit", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "table", content: [{ type: "tableRow", content: [{ type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] }, { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "b" }] }] }] }] },
        { type: "paragraph", content: [{ type: "status", attrs: { text: "DONE" } }, { type: "text", text: " on " }, { type: "date", attrs: { timestamp: "1767225600000" } }] },
      ],
    };
    expect(descriptionText(doc, "P-1")).toBe("| a | b |\n| --- | --- |\n[DONE] on 2026-01-01");
    let deep: Record<string, unknown> = { type: "text", text: "bottom" };
    for (let i = 0; i < MAX_DEPTH + 5; i++) deep = { type: "paragraph", content: [deep] };
    expect(descriptionText({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "top" }] }, deep] }, "P-1")).toBe(`top\n${DEPTH_NOTE}`);
    let fits: Record<string, unknown> = { type: "text", text: "bottom" };
    expect(MAX_DEPTH).toBe(64);
    for (let i = 0; i < MAX_DEPTH - 1; i++) fits = { type: "panel", content: [fits] };
    expect(descriptionText({ type: "doc", content: [fits] }, "P-1")).toBe("bottom");
  });

  const text = (value: string, ...marks: unknown[]) => ({ type: "text", text: value, marks });
  const block = (type: string, content: unknown[], attrs: Record<string, unknown> = {}) => ({ type, attrs, content });
  const toText = (...content: unknown[]) => descriptionText(block("doc", content), "P-1");

  it("stops at a budget when a nesting repeats a long text, and keeps the start of it", () => {
    let nested: unknown = block("paragraph", [text("a\n".repeat(500_000))]);
    for (let i = 0; i < 30; i++) nested = block("bulletList", [block("listItem", [nested])]);
    let quoted: unknown = block("paragraph", Array.from({ length: 200_000 }, () => [text("q"), { type: "hardBreak" }]).flat());
    for (let i = 0; i < 60; i++) quoted = block("blockquote", [quoted]);
    const started = performance.now();
    for (const [hostile, letter] of [[nested, "a"], [quoted, "q"]] as const) {
      const out = toText(block("paragraph", [text("top")]), hostile);
      expect(out.startsWith("top\n")).toBe(true);
      expect(out).toContain(letter);
      expect(out.endsWith(`\n${CUT_NOTE}`)).toBe(true);
      expect(out.length).toBeLessThanOrEqual(MAX_DESCRIPTION + CUT_NOTE.length + 1);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("takes any level of a heading", () => {
    const heading = (level: unknown) => toText(block("heading", [text("h")], { level }));
    expect([-1, 0, 1, 2.5, 6, 99, "x", undefined, Infinity, -Infinity].map(heading)).toEqual(["# h", "## h", "# h", "## h", "###### h", "###### h", "## h", "## h", "###### h", "# h"]);
  });

  it("keeps code, links and tables readable as Markdown", () => {
    const cell = (...content: unknown[]) => block("tableCell", content);
    const code = { type: "code" };
    const link = { type: "link", attrs: { href: "https://example.com/a_(b)" } };
    const paragraph = (...content: unknown[]) => toText(block("paragraph", content));
    expect(paragraph(text("a `b` c", code), text(" and "), text("`x", code))).toBe("``a `b` c`` and `` `x ``");
    expect(paragraph(text("x](http://evil.example)", link), text(" "), text("f[0]", link, code))).toBe("[x\\](http://evil.example)](https://example.com/a_%28b%29) [`f[0]`](https://example.com/a_%28b%29)");
    expect(toText(block("table", [block("tableRow", [cell(block("paragraph", [text("a|b")])), cell()]), block("tableRow", [cell(block("codeBlock", [text("one\n\ntwo")])), cell(block("paragraph", [text("x")]))])]))).toBe(
      "| a\\|b |  |\n| --- | --- |\n| `one` `two` | x |",
    );
  });

  it("names a macro that it leaves out, reads the body of one, and marks a rule", () => {
    expect(
      toText(
        block("paragraph", [text("before "), { type: "inlineExtension", attrs: { extensionKey: "jira-chart" } }]),
        { type: "rule" },
        { type: "extension", attrs: { extensionKey: "bad`\nkey" } },
        block("bodiedExtension", [block("paragraph", [text("the body")])], { extensionKey: "excerpt" }),
      ),
    ).toBe("before [macro: jira-chart, not shown here]\n***\n[macro, not shown here]\nthe body");
  });

  it("names no account, site or token in an error, and keeps the site in the link of a comment", async () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const token = `ATATT${"3xFfGF0"}${"aB3_-".repeat(20)}=${"0A1B2C3D"}`;
    const message = `user 712020:${uuid} (712020%3A${uuid}, 5b10a2844c20165700ede21f) at https://example.atlassian.net/x of jira.example.org, ${uuid}, ${token}.`;
    const ids = "user <id> (<id>, <id>) at https://<site>/x of";
    writeFileSync(join(root, "exit"), "1");
    writeFileSync(join(root, "answer.json"), JSON.stringify({ ok: false, request: { site: "jira.example.org" }, error: { code: "FAILED", message } }));
    await expect(tracker.read(ref)).rejects.toThrow(`twg jira workitem get failed: FAILED: ${ids} <site>, <id>, [redacted].`);
    rmSync(join(root, "answer.json"));
    writeFileSync(join(root, "stderr"), message);
    await expect(tracker.read(ref)).rejects.toThrow(`${ids} jira.example.org, <id>, [redacted].`);
    rmSync(join(root, "stderr"));
    answer("recorded-comment-create.json");
    expect(await commentWorkItem(join(root, "twg"), "PROJ-9", join(root, "exit"))).toMatch(/^https:\/\/example\.atlassian\.net\/browse\/PROJ-9\?focusedCommentId=\d+$/);
  });

  it("names the keys of an answer without ok and data", () => {
    expect(() => readAnswer("jira workitem get", '{"result": {"summary": "secret"}}')).toThrow("twg jira workitem get printed JSON without ok and data (keys: result)");
    expect(() => readAnswer("jira workitem get", '{"data": {}}')).toThrow("without ok and data (keys: data)");
  });

  it("refuses a key that is not like PROJ-123 before it calls twg", async () => {
    await expect(tracker.read({ ...ref, key: "--help" })).rejects.toThrow('ticket key "--help" is not like PROJ-123');
    await expect(tracker.comment({ ...ref, key: "proj-1" }, join(root, "b.md"))).rejects.toThrow("is not like PROJ-123");
    expect(calls()).toEqual([]);
  });

  it("keeps the fixtures parseable", () => {
    for (const name of ["recorded-workitem-get-rich.json", "recorded-comment-create.json", "scrubbed-workitem-get-v2.json", "recorded-auth-required.json"]) expect(() => JSON.parse(fixture(name))).not.toThrow();
  });
});
