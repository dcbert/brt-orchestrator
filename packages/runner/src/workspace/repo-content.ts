import { git } from "./workspace.ts";

// What a commit names and a run does not get: BRT fetches no submodule and no file of Git LFS.
export interface MissingContent {
  submodules: string[];
  lfs_files: number;
}

const SCAN_TIMEOUT_MS = 20_000;
const MAX_NAMED = 3;

// git grep ends with exit code 1 and no message when nothing matches.
const grep = (args: string[], cwd: string, signal?: AbortSignal): Promise<string> =>
  git(["grep", ...args], { cwd, signal, timeoutMs: SCAN_TIMEOUT_MS }).catch((err: unknown) => {
    if (signal?.aborted || /timed out|fatal:|error:/.test(String(err))) throw err;
    return "";
  });

/** Reads the tree of `commit` in a checkout or a clone, never the work tree. */
export async function missingContent(cwd: string, commit: string, signal?: AbortSignal): Promise<MissingContent> {
  const submodules = (await git(["ls-tree", "-r", "-z", commit], { cwd, signal, timeoutMs: SCAN_TIMEOUT_MS })).split("\0").flatMap((line) => /^160000 [^\t]*\t(.*)$/s.exec(line)?.[1] ?? []);
  // The second search reads every file, so only a repo with a rule for LFS pays for it.
  const rules = await grep(["-l", "-z", "-F", "-e", "filter=lfs", commit, "--", ":(glob)**/.gitattributes"], cwd, signal);
  const pointers = rules === "" ? "" : await grep(["-l", "-z", "-I", "-e", "^version https://git-lfs\\.github\\.com/spec/v1$", commit], cwd, signal);
  return { submodules, lfs_files: pointers.split("\0").filter(Boolean).length };
}

// A name in a repo can hold characters that change a line of a log or a terminal, turn its direction or are not visible.
// The same ones that terminalText takes away, but here each leaves a mark, since the name is not the real one any more.
export const plainPath = (path: string): string => path.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, "?");

const named = (all: readonly string[], paths = all.map(plainPath)): string => `${paths.slice(0, MAX_NAMED).join(", ")}${paths.length > MAX_NAMED ? ` and ${paths.length - MAX_NAMED} more` : ""}`;

/** One sentence per kind of content that a run does not get; empty when nothing is missing. */
export function missingContentTexts({ submodules, lfs_files }: MissingContent): string[] {
  const out: string[] = [];
  if (submodules.length > 0) {
    const one = submodules.length === 1;
    out.push(
      `this repo has ${one ? "a git submodule" : `${submodules.length} git submodules`} (${named(submodules)}), and BRT does not fetch submodules: in a run ${one ? "its folder is" : "their folders are"} empty, so a build or a test that needs ${one ? "it" : "them"} fails. A setup command must not fill ${one ? "the folder" : "the folders"}: BRT could then not record the change of the run`,
    );
  }
  if (lfs_files > 0) {
    out.push(`${lfs_files} ${lfs_files === 1 ? "file" : "files"} of this repo ${lfs_files === 1 ? "is" : "are"} stored with Git LFS, and BRT does not download ${lfs_files === 1 ? "it" : "them"}: a run and its gates see small pointer files in place of the content`);
  }
  return out;
}
