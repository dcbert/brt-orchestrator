import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitT, makeRepo, must, type GitFixture } from "../testing/test-support.ts";

// The runner reads its git environment once, at import: the global config of these tests must be set before.
const home = realpathSync(mkdtempSync(join(tmpdir(), "brt-filters-home-")));
const marker = join(home, "FILTER-RAN");
const globalConfig = join(home, "gitconfig");
writeFileSync(
  globalConfig,
  [
    '[filter "lfs"]',
    `\tclean = sh -c 'echo clean >> ${marker}; cat'`,
    `\tsmudge = sh -c 'echo smudge >> ${marker}; cat'`,
    `\tprocess = sh -c 'echo process >> ${marker}; exit 1'`,
    "\trequired = true",
    "[core]",
    "\tautocrlf = true",
    "",
  ].join("\n"),
);
vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
const { CaptureRefusedError, captureDiff, changedSince } = await import("./diff.ts");
const { createWorkspaceManager, filtersOff } = await import("./workspace.ts");
const { makeBaseCopy } = await import("../runs/workspace-run.ts");

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const POINTER = "version https://git-lfs.github.com/spec/v1\noid sha256:0000\nsize 4\n";

describe("filters of the user's global git config", () => {
  let root: string;
  let repo: GitFixture;
  let clone: string;

  beforeEach(async () => {
    rmSync(marker, { force: true });
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-filters-")));
    repo = makeRepo(root, {
      ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n[attr]heavy filter=lfs -text\n*.m heavy\n",
      "a.bin": POINTER,
      "y.m": POINTER,
      "a.txt": "a\n",
    });
    const kit = join(root, "kit");
    mkdirSync(kit);
    const manager = createWorkspaceManager({ state_dir: join(root, "state"), kit_root: kit, log: () => {} });
    clone = (await manager.prepare("r1", repo.source)).path;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("names every filter driver of the config and turns line-ending conversion off", async () => {
    expect(await filtersOff(clone)).toEqual([
      ["core.autocrlf", "false"],
      ["core.safecrlf", "false"],
      ["filter.lfs.clean", ""],
      ["filter.lfs.smudge", ""],
      ["filter.lfs.process", ""],
      ["filter.lfs.required", "false"],
    ]);
  });

  it("runs no filter when the runner checks out the base copy of a workspace run", async () => {
    const runDir = join(root, "run");
    mkdirSync(runDir);
    const base = await makeBaseCopy(runDir, [{ rel: "app", path: clone, base_sha: repo.base_sha }]);
    expect(readFileSync(join(base, "app", "a.bin"), "utf8")).toBe(POINTER);
    expect(existsSync(marker)).toBe(false);
  });

  it("runs no filter when the runner checks out the clone, captures and lists the files that changed", async () => {
    expect(readFileSync(join(clone, "a.bin"), "utf8")).toBe(POINTER);
    writeFileSync(join(clone, "b.txt"), "b\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(captured.files.map((f) => f.path)).toEqual(["b.txt"]);
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    writeFileSync(join(clone, "c.txt"), "c\n");
    expect(await changedSince(clone, must(captured.tree), scratch)).toEqual(["c.txt"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("stores the bytes of the workspace as they are, also when the global config converts line endings", async () => {
    writeFileSync(join(clone, "crlf.txt"), "x\r\ny\r\n");
    const captured = await captureDiff(clone, repo.base_sha, 1);
    expect(gitT(clone, "cat-file", "blob", `${must(captured.tree)}:crlf.txt`)).toBe("x\r\ny\r\n".trim());
    expect(captured.patch).toContain("+x\r\n");
  });

  it.each([
    ["a file of git-lfs", "a.bin"],
    ["a file whose macro sets the filter", "y.m"],
  ])("refuses a change to %s: the runner runs no filter", async (_name, path) => {
    writeFileSync(join(clone, path), "real content\n");
    await expect(captureDiff(clone, repo.base_sha, 1)).rejects.toThrow(
      new CaptureRefusedError(`the change edits ${path}, which the filter attribute (lfs) converts; the runner runs no filter, so the round cannot be captured`),
    );
    expect(existsSync(marker)).toBe(false);
  });
});
