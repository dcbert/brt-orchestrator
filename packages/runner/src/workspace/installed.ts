import { lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { COMPILED, ENVIRONMENT_LIMITS, changedSinceState, environmentStates, type EnvironmentStates } from "./gate-environments.ts";
import { removeInside, type Removal } from "./guard.ts";
import { git } from "./workspace.ts";

// The packages that the setup of a repo installed inside its clone: node_modules folders and Python environments. Git
// ignores them, so a change of a session there is in no diff, and the gates would use it.

const MAX_ENTRIES = 1_000_000;
const PACKAGES = "node_modules";
// What tools write into node_modules while tests and builds run. They make it again at any time.
const TOOL_CACHE = /^\.(cache|[\w-]+-cache|vite|vite-temp|vitest|tmp|vue-global-types|package-lock\.json)(\/|$)/;

const isPackages = (folder: string): boolean => basename(folder) === PACKAGES;
const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * The outermost node_modules folders. `environment`: a folder that is taken as one and not searched. Throws when the
 * search cannot be complete: a folder that nobody looked into can hold packages that Node finds first.
 */
async function packageFolders(root: string, environment: (rel: string, names: readonly string[]) => boolean, limit: number): Promise<string[]> {
  const found: string[] = [];
  const open = [""];
  let seen = 0;
  for (let rel = open.pop(); rel !== undefined; rel = open.pop()) {
    let entries;
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true });
    } catch (err) {
      const stat = lstatSync(join(root, rel), { throwIfNoEntry: false });
      // Gone, or made by a service with another user, which a session cannot do.
      if (!stat?.isDirectory() || stat.uid !== process.getuid?.()) continue;
      throw new Error(`the folder ${rel} cannot be read (${(err as NodeJS.ErrnoException).code ?? "unknown error"})`, { cause: err });
    }
    seen += entries.length;
    if (seen > limit) throw new Error(`there are more than ${limit.toLocaleString("en-US")} files and folders to search`);
    if (rel !== "" && environment(rel, entries.filter((entry) => entry.isFile()).map((entry) => entry.name))) {
      found.push(rel);
      continue;
    }
    for (const entry of entries) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.name === PACKAGES && (entry.isDirectory() || entry.isSymbolicLink())) found.push(path);
      else if (entry.isDirectory() && path !== ".git") open.push(path);
    }
  }
  return found.sort();
}

// The files of `tree` in `folders`: a part of the repo or of the change, which the diff shows.
async function treeFiles(clone: string, tree: string, folders: readonly string[]): Promise<string[]> {
  if (folders.length === 0) return [];
  const out = await git(["ls-tree", "-r", "-z", "--name-only", tree, "--", ...folders.map((folder) => `:(literal)${folder}`)], { cwd: clone });
  return out.split("\0").filter((path) => path !== "");
}

const holds = (files: readonly string[], folder: string): boolean => files.some((path) => path === folder || path.startsWith(`${folder}/`));

// Read right after the setup, before any other command. `tree`: the base commit.
export async function installedFolders(clone: string, tree: string, limit = MAX_ENTRIES): Promise<string[]> {
  const found = await packageFolders(clone, (_rel, files) => files.includes("pyvenv.cfg"), limit);
  const files = await treeFiles(clone, tree, found);
  return found.filter((folder) => !holds(files, folder));
}

// With every other node_modules folder: Node finds the packages of the nearest one first.
async function foldersNow(clone: string, installed: readonly string[], limit: number): Promise<string[]> {
  if (!installed.some(isPackages)) return [...installed];
  const known = new Set(installed);
  return [...new Set([...installed, ...(await packageFolders(clone, (rel) => known.has(rel), limit))])];
}

// Read after the gates of the baseline or after a later setup, before the code of a session can run again.
export const installedStates = async (clone: string, installed: readonly string[], limit = MAX_ENTRIES): Promise<EnvironmentStates> => environmentStates(clone, await foldersNow(clone, installed, limit), {});

/**
 * What changed in the installed packages since `states`, as texts for the log. Empty: the gates can use them as they
 * are. A folder that cannot be compared counts as changed. Files of `tree` do not count: the diff shows them. Caches
 * that changed are removed here and are no change.
 */
export async function installedChanges(clone: string, installed: readonly string[], tree: string, states: EnvironmentStates, removal: Removal, limits = ENVIRONMENT_LIMITS): Promise<string[]> {
  const until = Date.now() + limits.ms;
  const folders = [...new Set([...(await foldersNow(clone, installed, MAX_ENTRIES)), ...Object.keys(states)])];
  const inTree = await treeFiles(clone, tree, folders);
  const shown = new Set(inTree);
  const out: string[] = [];
  for (const folder of folders) {
    const before = states[folder];
    if (!isThere(join(clone, folder))) {
      if (before !== undefined) out.push(`${folder} is gone`);
      continue;
    }
    // A folder that came later has no state: everything in it is new.
    const known = before ?? (installed.includes(folder) ? undefined : {});
    if (known === undefined || typeof known === "string") {
      out.push(`${folder} (${known === "too_large" ? "too large to compare" : "no earlier state to compare with"})`);
      continue;
    }
    const changed = await changedSinceState(join(clone, folder), known, until, limits);
    if (typeof changed === "string") {
      out.push(`${folder} (${changed === "too_large" ? "too large to compare" : "a part of it cannot be read"})`);
      continue;
    }
    const caches = new Set<string>();
    let first: string | undefined;
    let count = 0;
    for (const { rel, there } of changed) {
      const path = rel === "" ? folder : `${folder}/${rel}`;
      if (shown.has(path)) continue;
      // The guard of the clone removes such files after each setup.
      if (!there && /(^|\/)(\.claude\/.*|\.mcp\.json|CLAUDE(\.local)?\.md)$/.test(rel)) continue;
      const cache = isPackages(folder) && TOOL_CACHE.test(rel) ? (rel.split("/")[0] as string) : COMPILED.test(rel) ? rel.slice(0, rel.lastIndexOf("/")) : undefined;
      if (cache !== undefined && !holds(inTree, `${folder}/${cache}`)) {
        if (there) caches.add(cache);
        continue;
      }
      first ??= path;
      count += 1;
    }
    if (first !== undefined) out.push(`${first}${count > 1 ? ` and ${count - 1} more` : ""}`);
    else for (const dir of caches) if (!removeInside(clone, `${folder}/${dir}`, removal)) out.push(`${folder}/${dir}`);
  }
  return out;
}

// Files of the change in a folder that the setup installs. A setup can delete the whole folder, and the work with it.
export const workInInstalled = async (clone: string, installed: readonly string[], tree: string): Promise<string[]> => treeFiles(clone, tree, installed);

/**
 * Before the setup installs again. Returns what could not be removed. In a folder that also holds files of `tree`,
 * for example the fixture of a test, only the other files are removed.
 */
export async function removeInstalled(clone: string, installed: readonly string[], tree: string, removal: Removal): Promise<string[]> {
  const folders = await foldersNow(clone, installed, MAX_ENTRIES);
  const inTree = await treeFiles(clone, tree, folders);
  const files = new Set(inTree);
  const left: string[] = [];
  const open = folders.filter((folder) => isThere(join(clone, folder)));
  for (let path = open.pop(); path !== undefined; path = open.pop()) {
    if (files.has(path)) continue;
    if (holds(inTree, path)) for (const name of await readdir(join(clone, path))) open.push(`${path}/${name}`);
    else if (!removeInside(clone, path, removal) && isThere(join(clone, path))) left.push(path);
  }
  return left;
}
