import { describe, expect, it } from "vitest";
import { editDiffs, lineDiff, type DiffLine } from "./diff.ts";

const show = (lines: DiffLine[]) => lines.map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`);

describe("lineDiff", () => {
  it("marks changed lines and keeps common ones as context, removed before added", () => {
    expect(show(lineDiff("a\nb\nc\nd", "a\nB\nc\nd\ne"))).toEqual([" a", "-b", "+B", " c", " d", "+e"]);
    expect(show(lineDiff("x\ny\nz", "x\nnew1\nnew2\nz"))).toEqual([" x", "-y", "+new1", "+new2", " z"]);
  });

  it("handles empty sides and CRLF", () => {
    expect(show(lineDiff("", "one\ntwo"))).toEqual(["+one", "+two"]);
    expect(show(lineDiff("gone", ""))).toEqual(["-gone"]);
    expect(show(lineDiff("a\r\nb", "a\nb"))).toEqual([" a", " b"]);
    expect(show(lineDiff("", "x\n"))).toEqual(["+x"]);
  });

  it("falls back to remove-all add-all for very large inputs", () => {
    const big = (p: string) => Array.from({ length: 2000 }, (_, i) => `${p}${i}`).join("\n");
    const lines = lineDiff(big("a"), big("b"));
    expect(lines).toHaveLength(4000);
    expect(lines[0]?.kind).toBe("del");
    expect(lines[3999]?.kind).toBe("add");
  });
});

describe("editDiffs", () => {
  it("Edit: old_string to new_string", () => {
    const [d] = editDiffs("Edit", { file_path: "src/a.ts", old_string: "const x = 1;\nfoo();", new_string: "const x = 2;\nfoo();" }) ?? [];
    expect(d).toMatchObject({ path: "src/a.ts", title: "edit", added: 1, removed: 1, numbered: false });
    expect(show(d?.lines ?? [])).toEqual(["-const x = 1;", "+const x = 2;", " foo();"]);
    expect(editDiffs("Edit", { file_path: "a", old_string: "a", new_string: "b", replace_all: true })?.[0]?.title).toBe("edit, every occurrence");
  });

  it("MultiEdit: one diff per edit", () => {
    const diffs = editDiffs("MultiEdit", {
      file_path: "b.py",
      edits: [
        { old_string: "a", new_string: "b" },
        { old_string: "c", new_string: "c\nd" },
        { bad: true },
      ],
    });
    expect(diffs?.map((d) => [d.title, d.added, d.removed])).toEqual([
      ["edit 1 of 2", 1, 1],
      ["edit 2 of 2", 1, 0],
    ]);
  });

  it("Write: the whole new content, numbered", () => {
    const [d] = editDiffs("Write", { file_path: "new.md", content: "# Title\n\nbody" }) ?? [];
    expect(d).toMatchObject({ title: "new file content", added: 3, removed: 0, numbered: true });
  });

  it("NotebookEdit: new cell source or a deleted cell", () => {
    expect(editDiffs("NotebookEdit", { notebook_path: "n.ipynb", cell_id: "c3", new_source: "print(1)", edit_mode: "insert" })?.[0]).toMatchObject({
      path: "n.ipynb",
      title: "insert cell c3",
      added: 1,
    });
    expect(editDiffs("NotebookEdit", { notebook_path: "n.ipynb", edit_mode: "delete" })?.[0]).toMatchObject({ title: "delete cell", lines: [] });
  });

  it("returns null for other inputs", () => {
    expect(editDiffs("Read", { file_path: "a" })).toBeNull();
    expect(editDiffs("Write", "text")).toBeNull();
    expect(editDiffs("MultiEdit", { edits: [] })).toBeNull();
  });
});
