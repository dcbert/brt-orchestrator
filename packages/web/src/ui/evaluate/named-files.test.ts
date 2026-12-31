import { describe, expect, it } from "vitest";
import { namedFiles } from "./named-files.ts";
import type { FileEntry } from "./path.ts";

const files = ["src/pay.ts", "src/jobs/index.ts", "src/web/index.ts", "Makefile", "docs/runbook.md"].map((path) => ({ id: path, path }) as FileEntry);
const names = (text: string) => namedFiles(text, files).map((f) => f.path);

describe("the files that a text names", () => {
  it("are those with the whole path or a file name that only one has", () => {
    expect(names("I changed `src/pay.ts`, and the runbook.md.")).toEqual(["src/pay.ts", "docs/runbook.md"]);
    expect(names("(src/jobs/index.ts:12)")).toEqual(["src/jobs/index.ts"]);
  });

  it("are not guessed from a name that two files have, a part of a word or a plain word", () => {
    expect(names("index.ts holds the list")).toEqual([]);
    expect(names("repay.ts, src/pay.tsx, pay.ts.bak, other/src/pay.ts, old/pay.ts")).toEqual([]);
    expect(names("The payment runs by the Makefile rules of pay")).toEqual(["Makefile"]);
    expect(names("")).toEqual([]);
  });
});
