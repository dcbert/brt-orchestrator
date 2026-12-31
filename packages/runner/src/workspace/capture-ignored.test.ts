import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_CHANGED_DURING, captureDiff, newlyIgnored } from "./diff.ts";
import { gitT, makeRepo, type GitFixture } from "../testing/test-support.ts";

// The gates see ignored files, the diff does not. A rule the base does not have is the way to hide a file.
describe("ignored paths in the capture of a round", () => {
  let root: string;
  let repo: GitFixture;
  let clone: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-capture-ignored-")));
    repo = makeRepo(root, { "a.txt": "a\n", ".gitignore": "node_modules/\n*.log\n", "pkg/.gitignore": "build/\n" });
    clone = repo.source;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const write = (rel: string, text: string): void => {
    mkdirSync(join(clone, rel, ".."), { recursive: true });
    writeFileSync(join(clone, rel), text);
  };

  it("lists the paths hidden by a .gitignore that ignores itself, and none that the base already ignores", async () => {
    write("node_modules/p/index.js", "x\n");
    write("x.log", "l\n");
    write("pkg/build/out.js", "o\n");
    write("hid/.gitignore", "*\n");
    write("hid/gates.json", "{}\n");
    write("ok.txt", "ok\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files.map((file) => file.path)).toEqual(["ok.txt"]);
    expect(captured.ignored).toEqual(["hid/.gitignore", "hid/gates.json"]);
    expect(captured).not.toHaveProperty("ignored_incomplete");
    expect(readdirSync(join(clone, ".git")).filter((name) => name.startsWith("brt-"))).toEqual([]);
  });

  it("lists a path that a changed .gitignore of the base now ignores", async () => {
    write(".gitignore", "node_modules/\n*.log\nsecret/\n");
    write("secret/input.txt", "s\n");
    write("x.log", "l\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files.map((file) => file.path)).toEqual([".gitignore"]);
    expect(captured.ignored).toEqual(["secret/input.txt"]);
  });

  it("has no ignored field when only the rules of the base ignore files", async () => {
    write("node_modules/p/index.js", "x\n");
    write("ok.txt", "ok\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured).not.toHaveProperty("ignored");
    expect(captured).not.toHaveProperty("ignored_incomplete");
  });

  it("does not list files in folders that the rules of the base already ignore file by file", async () => {
    write(".gitignore", "node_modules/\n*.log\n*.o\n*.pyc\n");
    gitT(clone, "commit", "-qam", "more rules");
    const base = gitT(clone, "rev-parse", "HEAD");
    write("build/a.o", "o\n");
    write("build/sub/b.o", "o\n");
    write("src/__pycache__/m.pyc", "p\n");
    write("ok.txt", "ok\n");
    const captured = await captureDiff(clone, base, 1);
    expect(captured).not.toHaveProperty("ignored");
    expect(captured).not.toHaveProperty("ignored_incomplete");
  });

  it("checks a hidden folder before many files that the base already ignores", async () => {
    write("hid/.gitignore", "*\n");
    write("hid/input.json", "{}\n");
    for (let i = 0; i < 300; i++) write(`x-${i}.log`, "l\n");
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const index = join(root, "index");
    gitT(clone, "read-tree", `--index-output=${index}`, repo.base_sha);
    expect(await newlyIgnored(clone, repo.base_sha, { GIT_INDEX_FILE: index }, scratch, { entries: 100, files: 100 })).toEqual({ paths: ["hid/.gitignore", "hid/input.json"], complete: false });
  });

  it("does not count the files that the base rules ignore too against the limit of hidden files", async () => {
    write(".gitignore", "node_modules/\n*.log\n*.o\n");
    gitT(clone, "commit", "-qam", "more rules");
    const base = gitT(clone, "rev-parse", "HEAD");
    for (let i = 0; i < 30; i++) write(`out-${i % 3}/f-${i}.o`, "o\n");
    write("hid/.gitignore", "*\n");
    write("hid/input.json", "{}\n");
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const index = join(root, "index");
    gitT(clone, "read-tree", `--index-output=${index}`, base);
    expect(await newlyIgnored(clone, base, { GIT_INDEX_FILE: index }, scratch, { entries: 1_000, files: 5 })).toEqual({ paths: ["hid/.gitignore", "hid/input.json"], complete: true });
    for (let i = 0; i < 6; i++) write(`hid/more-${i}`, "x\n");
    expect(await newlyIgnored(clone, base, { GIT_INDEX_FILE: index }, scratch, { entries: 1_000, files: 5 })).toMatchObject({ complete: false });
  });

  it("cuts a long list and says that it is not complete", async () => {
    write("hid/.gitignore", "*\n");
    for (let i = 0; i < MAX_CHANGED_DURING + 5; i++) write(`hid/f-${String(i).padStart(4, "0")}`, "x\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.ignored).toHaveLength(MAX_CHANGED_DURING);
    expect(captured.ignored_incomplete).toBe(true);
  });

  it("says that the list is not complete when it cannot be made", async () => {
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    expect(await newlyIgnored(clone, repo.base_sha, {}, scratch)).toEqual({ paths: [], complete: true });
    write("hid/.gitignore", "*\n");
    expect(await newlyIgnored(clone, "0".repeat(40), {}, scratch)).toMatchObject({ complete: false });
  });
});
