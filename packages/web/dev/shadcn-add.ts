// Adds shadcn/ui components to src/components/ui and rewrites them to the rules of this repo.
//   node packages/web/dev/shadcn-add.ts <component>...   e.g. node packages/web/dev/shadcn-add.ts popover
// The shadcn CLI writes `@/` imports (resolved through the `paths` entry in packages/web/tsconfig.json, which exists
// only for the CLI) and imports `cn` from an npm package named "cn". Both become relative imports with the extension.
// Only the files the CLI created or changed in this run are rewritten. See docs/development/contributing.md,
// "Web UI components".
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SHADCN = "shadcn@4.24.1";
const PRETTIER = "prettier@3.10.3";
// npm packages the CLI may add that this UI does not want: "cn" stands for our src/lib/utils.ts, and src/theme.ts sets the theme.
const UNWANTED = ["cn", "next-themes"];

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const uiDir = join(web, "src", "components", "ui");
const cssPath = join(web, "src", "styles.css");
const pkgPath = join(web, "package.json");
const names = process.argv.slice(2);
if (names.length === 0) {
  console.error("usage: node packages/web/dev/shadcn-add.ts <component>...");
  process.exit(2);
}

type Deps = Record<string, string>;
type Pkg = Record<string, unknown> & { dependencies?: Deps; devDependencies?: Deps };

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const snapshot = () => new Map(readdirSync(uiDir).map((f) => [f, hash(join(uiDir, f))]));
const readPkg = () => JSON.parse(readFileSync(pkgPath, "utf8")) as Pkg;
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: web, stdio: "inherit" });
const fail = (message: string): never => {
  console.error(`\nshadcn-add: ${message}\nLook at \`git diff packages/web\`, undo what is wrong, and add the component by hand if needed.`);
  process.exit(1);
};

// The CLI may add dependencies. Anything else in package.json (scripts, other fields, the version of a dependency that
// was already there) must stay as it was.
function pkgChanges(before: Pkg, after: Pkg): string[] {
  const problems: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === "dependencies" || key === "devDependencies") continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) problems.push(`the field "${key}" changed`);
  }
  for (const group of ["dependencies", "devDependencies"] as const) {
    for (const [dep, version] of Object.entries(before[group] ?? {})) {
      if (after[group]?.[dep] !== version) problems.push(`${group}.${dep} changed from ${version} to ${after[group]?.[dep] ?? "nothing"}`);
    }
  }
  return problems;
}

// `muted` is the colour of the second line of a text in this UI (text-muted) and there is no accent colour, so the shadcn
// background utilities with those names point at the matching surfaces instead.
function toRepoStyle(source: string): string {
  return source
    .replace(/^"use client";?\n\n?/m, "")
    .replace(/from "(?:cn|@\/lib\/utils)"/g, 'from "../../lib/utils.ts"')
    .replace(/from "@\/components\/ui\/([a-z-]+)"/g, 'from "./$1.tsx"')
    .replace(/from "@\/hooks\/([a-z-]+)"/g, 'from "../../hooks/$1.ts"')
    .replace(/(?<=[\s:"'`])bg-accent(?![-\w])/g, "bg-hover")
    .replace(/(?<=[\s:"'`])bg-muted(?![-\w])/g, "bg-raised");
}

const filesBefore = snapshot();
const cssBefore = hash(cssPath);
const pkgBefore = readPkg();

run("npx", ["-y", SHADCN, "add", "-y", ...names]);

if (hash(cssPath) !== cssBefore) fail("the CLI changed src/styles.css. The theme lives in @theme and the shadcn block there; the CLI must not add a second one.");
const pkgAfter = readPkg();
const pkgProblems = pkgChanges(pkgBefore, pkgAfter);
if (pkgProblems.length > 0) fail(`the CLI changed package.json in a way this script does not expect: ${pkgProblems.join("; ")}.`);

const touched = [...snapshot()].filter(([file, sum]) => file.endsWith(".tsx") && filesBefore.get(file) !== sum).map(([file]) => file);
if (touched.length === 0) {
  console.log("The CLI wrote no file in src/components/ui.");
  process.exit(0);
}
const overwritten = touched.filter((f) => filesBefore.has(f));
if (overwritten.length > 0) fail(`the CLI overwrote ${overwritten.join(", ")}, which hold changes of this repo. Restore them with git and add only new components.`);
for (const file of touched) {
  const path = join(uiDir, file);
  writeFileSync(path, toRepoStyle(readFileSync(path, "utf8")));
}

const unwanted = UNWANTED.filter((dep) => pkgAfter.dependencies?.[dep] !== undefined && pkgBefore.dependencies?.[dep] === undefined);
if (unwanted.length > 0) run("npm", ["uninstall", "-w", "@brt/web", ...unwanted]);

run("npx", ["-y", PRETTIER, "--print-width", "160", "--write", ...touched.map((f) => join(uiDir, f))]);
const themed = touched.filter((f) => readFileSync(join(uiDir, f), "utf8").includes("next-themes"));
if (themed.length > 0) console.warn(`shadcn-add: ${themed.join(", ")} import next-themes. Read the class dark of <html> instead (src/theme.ts sets it).`);
console.log(`Added: ${touched.join(", ")}. Read them, then run npm run check.`);
