// For the tests that read source files: they find a file at any folder depth, so a move inside a package breaks none.
import { readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dirname, "../../..");

// Every .ts and .tsx file in the src folder of a package that is not a test, as an absolute path.
export function sourceFiles(pkg: string): string[] {
  const src = join(repoRoot, "packages", pkg, "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
    .map((path) => join(src, path))
    .sort();
  if (files.length === 0) throw new Error(`no source file in ${src}`);
  return files;
}

// The one source file of a package with this name. A name that no file or two files have is an error.
export function sourceFile(pkg: string, name: string): string {
  const found = sourceFiles(pkg).filter((path) => basename(path) === name);
  if (found.length !== 1) throw new Error(`${found.length} source files of ${pkg} are named ${name}: ${found.join(", ")}`);
  return found[0] as string;
}
