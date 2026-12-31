import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, readdirSync, symlinkSync, utimesSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureRefusedError, captureDiff, changedSince, mismatchedObject } from "./diff.ts";
import { GIT_GUARDED, changedPaths, gitLinks, gitLinksLimit, snapshot } from "./guard.ts";
import { gitT, makeRepo, type GitFixture } from "../testing/test-support.ts";

// What a session may do to the index and to the loose objects must not change what the capture takes: the
// change is the files of the working tree, and the diff shows what the commit will hold.
describe("the capture of a round, after a session changed the index and the objects", () => {
  let root: string;
  let repo: GitFixture;
  let clone: string;

  const blobOf = (text: string): string => execFileSync("git", ["hash-object", "--stdin"], { cwd: clone, input: text, encoding: "utf8" }).trim();
  const objectPath = (id: string): string => join(clone, ".git", "objects", id.slice(0, 2), id.slice(2));
  // A loose object file under `id` that holds `text` as a blob, which does not hash to `id`.
  const plant = (id: string, text: string): void => {
    mkdirSync(join(clone, ".git", "objects", id.slice(0, 2)), { recursive: true });
    rmSync(objectPath(id), { force: true });
    writeFileSync(objectPath(id), deflateSync(Buffer.concat([Buffer.from(`blob ${Buffer.byteLength(text)}\0`), Buffer.from(text)])));
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-capture-index-")));
    repo = makeRepo(root, { "a.txt": "a\n", "b.txt": "b\n", ".gitignore": "secret.txt\n", "src/s.txt": "s\n" });
    clone = repo.source;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("takes a file changed behind assume-unchanged or skip-worktree", async () => {
    gitT(clone, "update-index", "--assume-unchanged", "a.txt");
    gitT(clone, "update-index", "--skip-worktree", "b.txt");
    writeFileSync(join(clone, "a.txt"), "a2\n");
    writeFileSync(join(clone, "b.txt"), "b2\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files.map((file) => file.path)).toEqual(["a.txt", "b.txt"]);
    expect(gitT(clone, "show", `${captured.tree}:a.txt`)).toBe("a2");
    expect(gitT(clone, "ls-files", "-v")).not.toMatch(/^[a-zS] /m);
  });

  it("takes the file, not what a session staged and then changed", async () => {
    writeFileSync(join(clone, "a.txt"), "staged\n");
    gitT(clone, "add", "a.txt");
    writeFileSync(join(clone, "a.txt"), "on disk\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(gitT(clone, "show", `${captured.tree}:a.txt`)).toBe("on disk");
  });

  it("drops an ignored file that a session forced into the index, and an index-only entry", async () => {
    writeFileSync(join(clone, "secret.txt"), "kit\n");
    gitT(clone, "add", "-f", "secret.txt");
    gitT(clone, "update-index", "--add", "--cacheinfo", `100644,${blobOf("ghost\n")},ghost.txt`);
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files).toEqual([]);
    expect(gitT(clone, "ls-files")).toBe(".gitignore\na.txt\nb.txt\nsrc/s.txt");
  });

  it("does not trust the stat data of the index", async () => {
    // An entry with the stat data of the new file and the id of the old content: git would take the file as
    // unchanged and stage the old content.
    writeFileSync(join(clone, "a.txt"), "y\n");
    // Older than the index, so git does not hash the file again as racily clean.
    utimesSync(join(clone, "a.txt"), 1_000_000, 1_000_000);
    gitT(clone, "add", "a.txt");
    const indexFile = join(clone, ".git", "index");
    const index = readFileSync(indexFile);
    const at = index.indexOf(Buffer.from(blobOf("y\n"), "hex"));
    expect(at).toBeGreaterThan(0);
    Buffer.from(gitT(clone, "rev-parse", `${repo.base_sha}:a.txt`), "hex").copy(index, at);
    createHash("sha1").update(index.subarray(0, index.length - 20)).digest().copy(index, index.length - 20);
    writeFileSync(indexFile, index);
    expect(gitT(clone, "status", "--porcelain")).toBe("");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(gitT(clone, "show", `${captured.tree}:a.txt`)).toBe("y");
  });

  it("refuses the round when a loose object does not hold what its id says", async () => {
    writeFileSync(join(clone, "c.txt"), "real\n");
    plant(blobOf("real\n"), "shown instead\n");
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(CaptureRefusedError);
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow("does not hold what its id says");
  });

  it("refuses the round when a loose object of the base was replaced", async () => {
    // The base holds "a\n"; planted under its id, the new content would make the diff look empty.
    const oldBlob = gitT(clone, "rev-parse", `${repo.base_sha}:a.txt`);
    writeFileSync(join(clone, "a.txt"), "a2\n");
    plant(oldBlob, "a2\n");
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(`the object ${oldBlob} in the clone does not hold what its id says`);
  });

  it("refuses the round when a tree of the base was replaced, so a new file would not show", async () => {
    writeFileSync(join(clone, "src", "evil.txt"), "evil\n");
    const scratch = join(root, "scratch-index");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_INDEX_FILE: scratch };
    execFileSync("git", ["read-tree", repo.base_sha], { cwd: clone, env });
    execFileSync("git", ["add", "-A"], { cwd: clone, env });
    const newTree = execFileSync("git", ["write-tree"], { cwd: clone, env, encoding: "utf8" }).trim();
    const newSrc = gitT(clone, "rev-parse", `${newTree}:src`);
    const baseSrc = gitT(clone, "rev-parse", `${repo.base_sha}:src`);
    // The base's src folder now lists evil.txt too: without the trees in the check, the diff would show no change.
    const content = execFileSync("git", ["cat-file", "tree", newSrc], { cwd: clone });
    rmSync(objectPath(baseSrc), { force: true });
    writeFileSync(objectPath(baseSrc), deflateSync(Buffer.concat([Buffer.from(`tree ${content.length}\0`), content])));
    expect(gitT(clone, "diff", "--name-only", repo.base_sha, newTree)).toBe("");
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(`the object ${baseSrc} in the clone does not hold what its id says`);
  });

  it("passes the objects that git wrote itself, and names a missing one", async () => {
    writeFileSync(join(clone, "c.txt"), "c\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(await mismatchedObject(clone, [repo.base_sha, captured.tree as string, blobOf("c\n")])).toBeNull();
    expect(await mismatchedObject(clone, ["0123456789012345678901234567890123456789"])).toBe("0123456789012345678901234567890123456789");
  });

  it("leaves the clone's index holding the captured tree", async () => {
    writeFileSync(join(clone, "c.txt"), "c\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(gitT(clone, "write-tree")).toBe(captured.tree);
    expect(readdirSync(join(clone, ".git")).filter((name) => name.startsWith("brt-"))).toEqual([]);
  });

  it("refuses the round when a link or a second hard link in .git could lead git's writes out of the clone", async () => {
    const outsideFile = join(root, "outside.txt");
    writeFileSync(outsideFile, "mine\n");
    writeFileSync(join(clone, "c.txt"), "c\n");
    rmSync(join(clone, ".git", "index"));
    symlinkSync(outsideFile, join(clone, ".git", "index"));
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(".git/index in the clone can lead a write of git out of the clone");
    rmSync(join(clone, ".git", "index"));
    const id = blobOf("c\n");
    mkdirSync(join(root, "elsewhere"));
    // The fanout directory already exists when another object of the clone shares this prefix. The commit
    // id depends on the git version, so the link has to take the place of that directory.
    const fanout = join(clone, ".git", "objects", id.slice(0, 2));
    rmSync(fanout, { recursive: true, force: true });
    symlinkSync(join(root, "elsewhere"), fanout);
    expect(gitLinks(clone)).toEqual([`.git/objects/${id.slice(0, 2)}`]);
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(CaptureRefusedError);
    rmSync(join(clone, ".git", "objects", id.slice(0, 2)));
    const reflog = join(clone, ".git", "logs", "HEAD");
    rmSync(reflog);
    linkSync(outsideFile, reflog);
    expect(gitLinks(clone)).toEqual([".git/logs/HEAD"]);
    expect(readFileSync(outsideFile, "utf8")).toBe("mine\n");
    expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
  });

  it("does not trust a .git with more entries than the walk checks", () => {
    const limit = readdirSync(join(clone, ".git"), { recursive: true }).length + 100;
    expect(gitLinks(clone, limit)).toEqual([]);
    for (let i = 0; i < 200; i += 1) writeFileSync(join(clone, ".git", `pad-${i}`), "");
    writeFileSync(join(root, "outside.txt"), "mine\n");
    rmSync(join(clone, ".git", "logs", "HEAD"));
    linkSync(join(root, "outside.txt"), join(clone, ".git", "logs", "HEAD"));
    expect(gitLinks(clone, limit)).toContain(gitLinksLimit(limit));
    expect(gitLinks(clone)).toEqual([".git/logs/HEAD"]);
  });

  it("lists a change hidden behind assume-unchanged after the capture", async () => {
    const { tree } = await captureDiff(clone, repo.base_sha, 1);
    gitT(clone, "update-index", "--assume-unchanged", "a.txt");
    writeFileSync(join(clone, "a.txt"), "later\n");
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    expect(await changedSince(clone, tree as string, scratch)).toEqual(["a.txt"]);
  });
});

describe("the guard of the git files, after the session sandbox ran", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("takes an empty file that the sandbox left for a missing name as missing, and sees anything else", () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-guard-empty-")));
    const repo = makeRepo(root, { "a.txt": "a\n" });
    const before = snapshot(repo.source, GIT_GUARDED);
    writeFileSync(join(repo.source, ".git", "config.worktree"), "");
    expect(changedPaths(before, snapshot(repo.source, GIT_GUARDED))).toEqual([]);
    writeFileSync(join(repo.source, ".git", "config.worktree"), "[core]\n\thooksPath = hk\n");
    expect(changedPaths(before, snapshot(repo.source, GIT_GUARDED))).toEqual([".git/config.worktree"]);
    writeFileSync(join(repo.source, ".git", "config.worktree"), "");
    writeFileSync(join(repo.source, ".git", "commondir"), "../elsewhere\n");
    expect(changedPaths(before, snapshot(repo.source, GIT_GUARDED))).toEqual([".git/commondir"]);
  });
});
