import type { Event, GateResult } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { stored } from "../testing/fixtures.ts";
import { buildStageTimeline, stageTitle } from "./build.ts";
import { gateRoundsFromEvents, gateRows, roundsAfterBaseline } from "./gates.ts";
import { decodeGitPath, matchPatch, safeName, splitPatch } from "./patch.ts";

const evs = (list: Event[]) => list.map((e, i) => stored(i + 1, e));

const result = (gate_id: string, round: number, status: GateResult["status"], extra: Partial<GateResult> = {}): GateResult => ({
  gate_id,
  round,
  required: true,
  status,
  exit_code: status === "passed" ? 0 : 1,
  duration_ms: 1200,
  output_tail: "",
  ...extra,
});

describe("buildStageTimeline", () => {
  it("returns every stage as not reached with no events", () => {
    const t = buildStageTimeline([]);
    expect(t.map((s) => s.stage)).toEqual(["prepare", "baseline", "implement", "gates", "fix", "review", "evaluate", "deliver"]);
    expect(t.every((s) => s.status === "not_reached" && !s.current)).toBe(true);
  });

  it("follows passed, failed, running and skipped stages and keeps the rounds", () => {
    const t = buildStageTimeline(
      evs([
        { type: "stage.started", stage: "prepare" },
        { type: "stage.ended", stage: "prepare", outcome: "passed" },
        { type: "stage.started", stage: "baseline" },
        { type: "stage.ended", stage: "baseline", outcome: "skipped", reason: "no gates" },
        { type: "stage.started", stage: "implement" },
        { type: "stage.ended", stage: "implement", outcome: "passed" },
        { type: "stage.started", stage: "gates", round: 1 },
        { type: "stage.ended", stage: "gates", round: 1, outcome: "failed", reason: "1 new failing test" },
        { type: "stage.started", stage: "fix", round: 1 },
        { type: "stage.ended", stage: "fix", round: 1, outcome: "passed" },
        { type: "stage.started", stage: "gates", round: 2 },
      ]),
    );
    const by = Object.fromEntries(t.map((s) => [s.stage, s]));
    expect(by.prepare?.status).toBe("passed");
    expect(by.baseline).toMatchObject({ status: "skipped", attempts: [{ reason: "no gates" }] });
    expect(by.gates?.status).toBe("running");
    expect(by.gates?.current).toBe(true);
    expect(by.gates?.attempts.map((a) => [a.round, a.status])).toEqual([
      [1, "failed"],
      [2, "running"],
    ]);
    expect(stageTitle(by.gates ?? { stage: "gates", attempts: [] })).toBe("Check · round 2");
    expect(stageTitle(by.implement ?? { stage: "implement", attempts: [] })).toBe("Build");
    expect(by.review?.status).toBe("not_reached");
  });

  it("numbers repeated stages without a round and marks open stages of a final run as stopped", () => {
    const events = evs([
      { type: "stage.started", stage: "review" },
      { type: "stage.ended", stage: "review", outcome: "failed", reason: "1 blocker" },
      { type: "stage.started", stage: "review" },
    ]);
    const live = buildStageTimeline(events, "running").find((s) => s.stage === "review");
    expect(live?.attempts.map((a) => [a.round, a.status])).toEqual([
      [1, "failed"],
      [2, "running"],
    ]);
    expect(stageTitle(live ?? { stage: "review", attempts: [] })).toBe("Review · round 2");
    expect(buildStageTimeline(events, "discarded").find((s) => s.stage === "review")?.status).toBe("stopped");
  });

  it("marks the gates stage as unchecked when the last gate round ran no configured gate", () => {
    const rounds = (configured: boolean) =>
      evs([
        { type: "stage.started", stage: "gates", round: 1 },
        { type: "gates.finished", round: 1, configured },
        { type: "stage.ended", stage: "gates", round: 1, outcome: "passed" },
      ]);
    expect(buildStageTimeline(rounds(false)).find((s) => s.stage === "gates")).toMatchObject({ status: "passed", unchecked: true });
    expect(buildStageTimeline(rounds(true)).find((s) => s.stage === "gates")?.unchecked).toBeUndefined();
    expect(buildStageTimeline(rounds(false)).find((s) => s.stage === "fix")?.unchecked).toBeUndefined();
  });

  it("keeps an end without a start", () => {
    const t = buildStageTimeline(evs([{ type: "stage.ended", stage: "deliver", outcome: "failed", reason: "push refused" }]));
    expect(t.find((s) => s.stage === "deliver")).toMatchObject({ status: "failed", attempts: [{ round: 1, reason: "push refused" }] });
  });
});

describe("gate rounds", () => {
  const events = evs([
    { type: "gate.started", gate_id: "tests", round: 0 },
    { type: "gate.finished", ...result("tests", 0, "failed", { failing_tests: ["a::old"] }) },
    { type: "gate.started", gate_id: "lint", round: 0 },
    { type: "gate.finished", ...result("lint", 0, "passed") },
    { type: "gates.finished", round: 0, configured: true },
    { type: "gate.started", gate_id: "tests", round: 1 },
    { type: "gate.finished", ...result("tests", 1, "failed", { failing_tests: ["a::new", "a::old"] }) },
    { type: "gate.started", gate_id: "lint", round: 1 },
  ]);

  it("builds the baseline and the running round", () => {
    const g = gateRoundsFromEvents(events);
    expect(g.configured).toBe(true);
    expect(g.baseline?.results.map((r) => r.gate_id)).toEqual(["tests", "lint"]);
    expect(g.rounds).toHaveLength(1);
    expect(g.rounds[0]).toMatchObject({ round: 1, running: ["lint"], finished: false });
    const rows = gateRows(g.baseline, g.rounds[0], g.rounds[0]?.running);
    expect(rows.map((r) => [r.gateId, r.baseline?.status, r.latest?.status, r.running])).toEqual([
      ["tests", "failed", "failed", false],
      ["lint", "passed", undefined, true],
    ]);
  });

  it("adds the verdict when the round ends", () => {
    const g = gateRoundsFromEvents([
      ...events,
      stored(9, { type: "gate.finished", ...result("lint", 1, "passed") }),
      stored(10, { type: "gates.finished", round: 1, configured: true }),
      stored(11, {
        type: "gates.verdict",
        round: 1,
        passed: false,
        verdicts: [
          { gate_id: "tests", required: true, verdict: "failed", new_failures: ["a::new"], fixed: [] },
          { gate_id: "lint", required: true, verdict: "passed", new_failures: [], fixed: [] },
        ],
      }),
    ]);
    expect(g.rounds[0]).toMatchObject({ passed: false, finished: true, running: [] });
    expect(gateRows(g.baseline, g.rounds[0]).find((r) => r.gateId === "tests")?.verdict?.new_failures).toEqual(["a::new"]);
  });

  it("keeps a row per repo when two repos of a workspace run have a gate with the same id", () => {
    const g = gateRoundsFromEvents(
      evs([
        { type: "gate.finished", ...result("tests", 0, "passed", { repo: "api" }) },
        { type: "gate.finished", ...result("tests", 0, "failed", { repo: "web" }) },
        { type: "gate.started", repo: "api", gate_id: "tests", round: 1 },
        { type: "gate.started", repo: "web", gate_id: "tests", round: 1 },
        { type: "gate.finished", ...result("tests", 1, "failed", { repo: "web" }) },
      ]),
    );
    expect(g.rounds[0]?.running).toEqual(["api/tests"]);
    expect(g.baseline?.finished).toBe(false);
    expect(gateRoundsFromEvents([...evs([{ type: "gate.finished", ...result("tests", 0, "passed", { repo: "api" }) }]), stored(2, { type: "gates.finished", round: 1, configured: true, repos: [] })]).baseline?.finished).toBe(true);
    expect(g.rounds[0]?.results.map((r) => [r.repo, r.status])).toEqual([["web", "failed"]]);
    const rows = gateRows(g.baseline, g.rounds[0], g.rounds[0]?.running);
    expect(rows.map((r) => [r.key, r.repo, r.gateId, r.baseline?.status, r.latest?.status, r.running])).toEqual([
      ["api/tests", "api", "tests", "passed", undefined, true],
      ["web/tests", "web", "tests", "failed", "failed", false],
    ]);
    const judged = gateRows(g.baseline, {
      round: 1,
      results: [],
      verdicts: [
        { repo: "web", gate_id: "tests", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] },
        { gate_id: "brt:diff-size", required: true, verdict: "passed", new_failures: [], fixed: [] },
      ],
    });
    expect(judged.map((r) => [r.key, r.verdict?.verdict])).toEqual([
      ["api/tests", undefined],
      ["web/tests", "baseline_broken"],
      ["brt:diff-size", "passed"],
    ]);
  });

  it("keeps the reason of a round the runner did not capture", () => {
    const g = gateRoundsFromEvents([...events, stored(9, { type: "gates.finished", round: 1, configured: true, capture_error: ".git/config changed in the clone" })]);
    expect(g.rounds[0]?.capture_error).toBe(".git/config changed in the clone");
    expect(g.baseline?.capture_error).toBeUndefined();
  });

  it("knows a repo without gates", () => {
    expect(gateRoundsFromEvents(evs([{ type: "gates.finished", round: 0, configured: false }])).configured).toBe(false);
  });

  it("lists every round after the baseline once", () => {
    const r = (round: number) => ({ round, results: [] });
    expect(roundsAfterBaseline([r(0), r(1), r(2)], r(2)).map((x) => x.round)).toEqual([1, 2]);
    expect(roundsAfterBaseline([r(1)], r(3)).map((x) => x.round)).toEqual([1, 3]);
  });
});

describe("splitPatch", () => {
  const patch = [
    "diff --git a/src/cli.py b/src/cli.py",
    "index 1111111..2222222 100644",
    "--- a/src/cli.py",
    "+++ b/src/cli.py",
    "@@ -1,3 +1,4 @@",
    " import argparse",
    "-x = 1",
    "+x = 2",
    "+y = 3",
    " ",
    "\\ No newline at end of file",
    "diff --git a/tests/test_new.py b/tests/test_new.py",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/tests/test_new.py",
    "@@ -0,0 +1,2 @@",
    "+def test_x():",
    "+    assert True",
    "diff --git a/old.txt b/new.txt",
    "similarity index 90%",
    "rename from old.txt",
    "rename to new.txt",
    "diff --git a/img.png b/img.png",
    "Binary files a/img.png and b/img.png differ",
    "diff --git a/gone.py b/gone.py",
    "deleted file mode 100644",
    "--- a/gone.py",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-print('bye')",
    "",
  ].join("\n");

  it("splits a git patch into files with counts", () => {
    const files = splitPatch(patch);
    expect(files.map((f) => [f.path, f.title, f.added, f.removed, f.binary])).toEqual([
      ["src/cli.py", "", 2, 1, false],
      ["tests/test_new.py", "new file", 2, 0, false],
      ["new.txt", "renamed from old.txt", 0, 0, false],
      ["img.png", "", 0, 0, true],
      ["gone.py", "deleted", 0, 1, false],
    ]);
    expect(files[0]?.lines).toEqual([
      { kind: "ctx", text: "import argparse", line: 1, oldLine: 1 },
      { kind: "del", text: "x = 1", oldLine: 2 },
      { kind: "add", text: "x = 2", line: 2 },
      { kind: "add", text: "y = 3", line: 3 },
      { kind: "ctx", text: "", line: 4, oldLine: 3 },
    ]);
  });

  it("keeps the lines of a patch cut in the middle of a hunk", () => {
    const cut = patch.split("\n").slice(0, 8).join("\n");
    expect(splitPatch(cut)).toMatchObject([{ path: "src/cli.py", added: 1, removed: 1 }]);
  });

  it("returns nothing for an empty patch", () => {
    expect(splitPatch("")).toEqual([]);
  });

  // Output of `git diff --cached` with the default core.quotePath, and the names of `--name-status -z`.
  const quoted = [
    'diff --git "a/back\\\\slash.ts" "b/back\\\\slash.ts"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/back\\\\slash.ts"',
    "@@ -0,0 +1 @@",
    "+z",
    "diff --git a/blob.bin b/blob.bin",
    "new file mode 100644",
    "Binary files /dev/null and b/blob.bin differ",
    'diff --git "a/q\\"uote.ts" "b/q\\"uote.ts"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/q\\"uote.ts"',
    "@@ -0,0 +1 @@",
    "+y",
    'diff --git "a/rlo\\342\\200\\256gnp.ts" "b/rlo\\342\\200\\256gnp.ts"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/rlo\\342\\200\\256gnp.ts"',
    "@@ -0,0 +1 @@",
    "+v",
    'diff --git "a/src/ut\\303\\257ls.ts" "b/src/ut\\303\\257ls.ts"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/src/ut\\303\\257ls.ts"',
    "@@ -0,0 +1 @@",
    "+x",
    'diff --git "a/tab\\there.ts" "b/tab\\there.ts"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/tab\\there.ts"',
    "@@ -0,0 +1 @@",
    "+w",
    "diff --git a/with space.ts b/with space.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/with space.ts\t",
    "@@ -0,0 +1 @@",
    "+u",
    "",
  ].join("\n");
  const names = ["back\\slash.ts", "blob.bin", 'q"uote.ts', "rlo\u202Egnp.ts", "src/ut\u00EFls.ts", "tab\there.ts", "with space.ts"];

  it("finds the block of every file whose name git quoted", () => {
    const byPath = new Map(splitPatch(quoted).map((p) => [p.path, p]));
    expect([...byPath.keys()]).toEqual(names);
    for (const name of names.filter((n) => n !== "blob.bin")) expect(byPath.get(name)?.lines).toHaveLength(1);
    expect(byPath.get("blob.bin")?.binary).toBe(true);
  });

  it("decodes C-style quoted names", () => {
    expect(decodeGitPath('"a\\303\\251\\"\\\\\\n\\t\\a\\001z"')).toBe('a\u00E9"\\\n\t\u0007\u0001z');
    expect(decodeGitPath('"\\360\\237\\230\\200.txt"')).toBe("\u{1F600}.txt");
    expect(decodeGitPath("plain name")).toBe("plain name");
    // Not closed: kept as it is.
    expect(decodeGitPath('"open')).toBe('"open');
  });

  it("reads quoted rename lines", () => {
    const rename = ['diff --git "a/src/ut\\303\\257ls.ts" "b/r\\303\\251\\"n.ts"', "similarity index 100%", 'rename from "src/ut\\303\\257ls.ts"', 'rename to "r\\303\\251\\"n.ts"'].join("\n");
    expect(splitPatch(rename)).toMatchObject([{ path: 'r\u00E9"n.ts', oldPath: "src/ut\u00EFls.ts", title: "renamed from src/ut\u00EFls.ts" }]);
  });

  it("keeps every block, also one that matches no file of the list, and counts files without a block", () => {
    const file = (path: string, binary = false) => ({ path, status: "added" as const, added: 1, removed: 0, binary });
    const blocks = splitPatch(quoted);
    const matched = matchPatch([file("src/ut\u00EFls.ts"), file("missing.ts"), file("blob.bin", true)], blocks);
    expect(matched.missing).toBe(1);
    expect(matched.extra).toBe(blocks.length - 2);
    expect(matched.rows).toHaveLength(3 + blocks.length - 2);
    expect(matched.rows[1]).toEqual({ file: file("missing.ts"), block: null });
    expect(matched.rows.filter((r) => r.block !== null)).toHaveLength(blocks.length);
  });

  it("shows unusual characters of a name as escapes", () => {
    expect(safeName("rlo\u202Egnp.ts")).toEqual({ text: "rlo\\u202Egnp.ts", unusual: true });
    expect(safeName("a\u200Bb\u2066c\u200Fd\te")).toEqual({ text: "a\\u200Bb\\u2066c\\u200Fd\\u0009e", unusual: true });
    expect(safeName("src/ut\u00EFls.ts")).toEqual({ text: "src/ut\u00EFls.ts", unusual: false });
  });
});

describe("patch details a human must see", () => {
  const block = (header: string[], body: string[] = []) => ["diff --git a/x b/x", ...header, ...body].join("\n");

  it("names a mode change, a symlink and a submodule in the title", () => {
    expect(splitPatch(block(["old mode 100644", "new mode 100755"]))[0]?.title).toBe("mode 100644 → 100755 (executable)");
    expect(splitPatch(block(["new file mode 120000", "index 0000000..abc", "--- /dev/null", "+++ b/x", "@@ -0,0 +1 @@", "+/home/u/.ssh/id"]))[0]?.title).toContain("symlink");
    expect(splitPatch(block(["deleted file mode 160000", "index abc..0000000"]))[0]?.title).toBe("submodule removed");
  });

  it("shows direction and invisible characters in the content as escapes and says so", () => {
    const [file] = splitPatch(block(["index a..b 100644", "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-ok", "+if (admin‮) {​}\tend\r"]));
    expect(file?.lines[1]?.text).toBe("if (admin\\u202E) {\\u200B}\tend\r");
    expect(file?.title).toContain("invisible or direction characters");
  });
});
