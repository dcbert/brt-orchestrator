import type { DiffFile, EvidencePack } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { matchPatch, splitPatch } from "../../pipeline/patch.ts";
import { rowReasons, unreadableCount } from "./change.tsx";

const first = "diff --git a/src/cli.py b/src/cli.py\n--- a/src/cli.py\n+++ b/src/cli.py\n@@ -1 +1,2 @@\n x\n+csv = True\n";
const secretHeader = "diff --git a/secret.ts b/secret.ts\nnew file mode 100644\n--- /dev/null\n+++ b/secret.ts\n";
const secretHunk = `@@ -0,0 +1,40 @@\n${Array.from({ length: 40 }, (_, i) => `+line ${i}`).join("\n")}\n`;
const files: DiffFile[] = [
  { path: "src/cli.py", status: "modified", added: 1, removed: 0, binary: false },
  { path: "secret.ts", status: "added", added: 40, removed: 0, binary: false },
];

const reasons = (patch: string, truncated: boolean, list = files) => {
  const diff: NonNullable<EvidencePack["diff"]> = { files: list, added: 41, removed: 0, patch, truncated };
  const matched = matchPatch(list, splitPatch(patch));
  const byPath = new Map(matched.rows.map((row, i) => [row.file?.path ?? row.block?.path ?? "", rowReasons(diff, matched)[i] ?? null]));
  return { byPath, unreadable: unreadableCount(diff, matched) };
};

describe("rowReasons", () => {
  it("shows every line of a whole patch without a mark", () => {
    const { byPath, unreadable } = reasons(first + secretHeader + secretHunk, false);
    expect(byPath.get("src/cli.py")).toBeNull();
    expect(byPath.get("secret.ts")).toBeNull();
    expect(unreadable).toBe(0);
  });

  it.each([
    ["in the diff --git line", first + "diff --git a/secr"],
    ["in the --- line", first + "diff --git a/secret.ts b/secret.ts\nnew file mode 100644\n--- /dev/nu"],
    ["right after the +++ line", first + secretHeader],
    ["in the hunk header", first + secretHeader + "@@ -0,0 +1,4"],
  ])("marks a file cut %s as not shown, never as harmless", (_, patch) => {
    const { byPath, unreadable } = reasons(patch, true);
    expect(byPath.get("secret.ts")).toMatchObject({ mark: "not shown: patch cut", problem: true });
    expect(byPath.get("src/cli.py")).toBeNull();
    expect(unreadable).toBeGreaterThanOrEqual(1);
  });

  it("says how many lines a file cut in its hunk shows", () => {
    const patch = first + secretHeader + secretHunk.split("\n").slice(0, 11).join("\n");
    const { byPath, unreadable } = reasons(patch, true);
    expect(byPath.get("secret.ts")).toMatchObject({ mark: "cut: 10 of 40 lines shown", problem: true, partial: true });
    expect(unreadable).toBe(1);
  });

  it("marks a file with fewer lines than the file list says even when the patch is not cut", () => {
    const patch = first + secretHeader + secretHunk.split("\n").slice(0, 6).join("\n") + "\n";
    expect(reasons(patch, false).byPath.get("secret.ts")).toMatchObject({ mark: "cut: 5 of 40 lines shown", problem: true });
  });

  it("keeps the harmless labels only when the file list agrees and the cut is after the file", () => {
    const list: DiffFile[] = [
      { path: "new.txt", status: "renamed", added: 0, removed: 0, binary: false },
      { path: "run.sh", status: "modified", added: 0, removed: 0, binary: false },
      { path: "src/cli.py", status: "modified", added: 1, removed: 0, binary: false },
    ];
    const head = "diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\ndiff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n";
    const whole = reasons(head + first, true, list).byPath;
    expect(whole.get("new.txt")).toMatchObject({ mark: "renamed, no line changed", problem: false });
    expect(whole.get("run.sh")).toMatchObject({ mark: "no line changed", problem: false });
    // The same mode change as the last block of a cut patch may have lost its lines.
    expect(reasons(head, true, list.slice(0, 2)).byPath.get("run.sh")).toMatchObject({ mark: "not shown: patch cut", problem: true });
  });
});
