import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createWorkspaceManager } from "./workspace.ts";

// Before the import of workspace.ts: it reads the environment of its git calls once.
const root = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const dir = fs.realpathSync(fs.mkdtempSync(`${(await import("node:os")).tmpdir()}/brt-date-`));
  fs.writeFileSync(`${dir}/gitconfig`, "[log]\n\tshowSignature = true\n");
  process.env.GIT_CONFIG_GLOBAL = `${dir}/gitconfig`;
  return dir;
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the date of a base commit that was not fetched", () => {
  it("is a plain date also when the person's git shows signatures", async () => {
    const source = mkdtempSync(join(root, "source-"));
    const git = (args: string[], input?: string) => execFileSync("git", args, { cwd: source, encoding: "utf8", ...(input === undefined ? {} : { input }) }).trim();
    git(["init", "--quiet", "--initial-branch=main"]);
    writeFileSync(join(source, "a.txt"), "a\n");
    git(["add", "-A"]);
    // A commit with a signature, as every merge made on GitHub has.
    const signed = `tree ${git(["write-tree"])}\nauthor A <a@b> 1766000000 +0000\ncommitter A <a@b> 1766000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abcd\n -----END PGP SIGNATURE-----\n\nsigned\n`;
    git(["update-ref", "refs/heads/main", git(["hash-object", "-t", "commit", "-w", "--stdin"], signed)]);
    const manager = createWorkspaceManager({ state_dir: join(root, "state"), skills_root: null, kit_root: null, log() {} });
    const prepared = await manager.prepare("r1", source, { branch: "feature/x", local: true });
    expect(prepared.base_date).toBe("2025-12-17");
  });
});
