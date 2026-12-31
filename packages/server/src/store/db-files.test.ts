import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabasePathError, prepareDatabaseFiles } from "./db-files.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "brt-db-files-"));
});
afterEach(() => {
  chmodSync(folder, 0o700);
  rmSync(folder, { recursive: true, force: true });
});

// root may write everything, so there is nothing to refuse.
describe.skipIf(process.getuid?.() === 0)("a database that this user may not write", () => {
  it.each([["there", true], ["not there yet", false]])("is refused with a reason when the database is %s and its folder is closed", (_, exists) => {
    const path = join(folder, "orchestrator.sqlite");
    if (exists) writeFileSync(path, "");
    chmodSync(folder, 0o500);
    expect(() => prepareDatabaseFiles(path)).toThrow(DatabasePathError);
    expect(() => prepareDatabaseFiles(path)).toThrow(`may not read and write ${path}`);
  });
});
