export type ShellDecision = { allow: true } | { allow: false; reason: string };

type Word = { text: string; unquotedGlob: boolean };

const deny = (reason: string): ShellDecision => ({ allow: false, reason });

const ONE_BY_ONE = "run the commands one by one, each in its own Bash call (| and && between allowed commands are fine)";
const SINGLE_QUOTES = "put the word in single quotes to use it as plain text";

// Outside quotes these start a second command, a redirection, an expansion or a comment. Each has the way out.
// Braces are here because `find . -{delete,print}` expands to a flag the checks below would not see.
const UNQUOTED_FORBIDDEN: Readonly<Record<string, string>> = {
  ";": ONE_BY_ONE,
  "&": ONE_BY_ONE,
  "\n": ONE_BY_ONE,
  "\r": ONE_BY_ONE,
  "<": "give the file as an argument of the command",
  ">": "this shell only reads: leave the redirection out (2>/dev/null and 2>&1 are fine)",
  "(": SINGLE_QUOTES,
  ")": SINGLE_QUOTES,
  "{": `${SINGLE_QUOTES}, for example 'HEAD@{1}'`,
  "}": `${SINGLE_QUOTES}, for example 'HEAD@{1}'`,
  "#": SINGLE_QUOTES,
  "!": SINGLE_QUOTES,
  "\\": `${SINGLE_QUOTES}, for example grep 'a\\.b' (inside single quotes a backslash is plain text)`,
  $: `this shell has no variables and no command substitution: write the value itself, or ${SINGLE_QUOTES}`,
  "`": `this shell has no command substitution: write the value itself, or ${SINGLE_QUOTES}`,
};
const DOUBLE_QUOTED_FORBIDDEN = new Set(["$", "`", "\\", "!"]);
// Inside double quotes bash drops a backslash before these (and before a line break), so the word would not be
// the text that is checked here. Before any other character the backslash is plain text, as in single quotes.
const DOUBLE_QUOTED_ESCAPES = new Set(["$", "`", '"', "\\", "!", "\n", "\r"]);
// The programs whose patterns often hold a backslash, as in grep "a\|b".
const BACKSLASH_IN_DOUBLE_QUOTES = ["grep", "rg"];
const GLOB = new Set(["*", "?", "["]);
// The only redirections: errors to nowhere, or errors into the output. Neither names a file to read or write.
const ERROR_REDIRECTIONS = [">/dev/null", ">&1"];

const shown = (ch: string): string => (ch === "\n" || ch === "\r" ? "a line break" : `"${ch}"`);

export const MAX_COMMAND_LENGTH = 16_384;
export const MAX_WORD_LENGTH = 4096;

// Splits a command into the commands of its pipeline and of its "&&" list, each a list of words. Returns a
// reason when the command holds something this shell does not understand.
function splitPipeline(command: string): Word[][] | string {
  if (command.length > MAX_COMMAND_LENGTH) return `the command is longer than ${MAX_COMMAND_LENGTH} characters; run a shorter one`;
  const segments: Word[][] = [[]];
  let word = null as Word | null;
  // Whether the word so far has no quoted part.
  let plain = true;
  let quote: "'" | '"' | null = null;

  const current = (): Word[] => segments[segments.length - 1] as Word[];
  // Whether the word being read is an argument of grep or rg.
  const searches = (): boolean => BACKSLASH_IN_DOUBLE_QUOTES.includes(current()[0]?.text ?? "") && !current()[0]?.unquotedGlob;
  const start = (): Word => {
    if (!word) plain = true;
    return (word ??= { text: "", unquotedGlob: false });
  };
  const end = (): string | undefined => {
    if (word && word.text.length > MAX_WORD_LENGTH) return `the command has a word longer than ${MAX_WORD_LENGTH} characters; use a shorter path or pattern`;
    if (word) current().push(word);
    word = null;
    return undefined;
  };
  const next = (joiner: string): string | undefined => {
    const long = end();
    if (long) return long;
    if (current().length === 0) return `the command has nothing before ${joiner}; write a command on each side of it`;
    segments.push([]);
    return undefined;
  };

  for (let at = 0; at < command.length; at += 1) {
    const ch = command[at] as string;
    let problem: string | undefined;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else start().text += ch;
    } else if (quote === '"') {
      const next = command[at + 1];
      if (ch === '"') quote = null;
      else if (ch === "\\" && next !== undefined && !DOUBLE_QUOTED_ESCAPES.has(next) && searches()) start().text += ch;
      else if (DOUBLE_QUOTED_FORBIDDEN.has(ch)) return `the command has ${shown(ch)} inside double quotes, where the shell gives it a meaning; use single quotes around the word, where every character is plain text`;
      else start().text += ch;
    } else if (ch === "'" || ch === '"') {
      start();
      plain = false;
      quote = ch;
    } else if (ch === " " || ch === "\t") {
      problem = end();
    } else if (ch === "|" && command[at + 1] !== "|") {
      problem = next("|");
    } else if (ch === "&" && command[at + 1] === "&") {
      problem = next("&&");
      at += 1;
    } else if (ch === ">" && plain && word?.text === "2") {
      // The redirection must end there: 2>/dev/nullx would write a file.
      const target = ERROR_REDIRECTIONS.find((redirection) => /^($|[ \t|]|&&)/.test(command.slice(at).startsWith(redirection) ? command.slice(at + redirection.length) : "x"));
      if (!target) return `the command has a redirection that is not 2>/dev/null or 2>&1; ${UNQUOTED_FORBIDDEN[">"]}`;
      word = null;
      at += target.length - 1;
    } else if (ch === "|") {
      return `the command has "||"; ${ONE_BY_ONE}`;
    } else if (Object.hasOwn(UNQUOTED_FORBIDDEN, ch)) {
      return `the command has ${shown(ch)} outside quotes; ${UNQUOTED_FORBIDDEN[ch]}`;
    } else if (ch === "~" && !/[A-Za-z0-9^]$/.test(word?.text ?? "")) {
      // bash puts a home directory here: at the start of a word, and after "=" or ":" in a word like v=~/x.
      return `the command has "~" where the shell would put a home directory; write the path from the cwd (a revision such as HEAD~2 is fine), or ${SINGLE_QUOTES}`;
    } else {
      const w = start();
      w.text += ch;
      if (GLOB.has(ch)) w.unquotedGlob = true;
    }
    if (problem) return problem;
  }
  if (quote) return `the command has a quote that is not closed; close it with ${quote}`;
  const long = end();
  if (long) return long;
  if (current().length === 0) return segments.length > 1 ? "the command ends after | or &&; write a command after it" : "the command is empty; write one read-only command";
  return segments;
}

type Kind = "text" | "number" | "path" | "pattern" | "glued";

// The options a command may get. An option that is not here is denied. `grep` and `find` are two programs each:
// in a Claude Code Bash tool they can be the built-in ugrep and bfs, and the same session can also reach GNU
// grep and GNU find. An option is listed only when it reads the same files in both.
export interface Options {
  // Short options without a value.
  flags: string;
  // Short options with a value: in the same word (-n5) or in the next one. "glued": only in the same word.
  short?: Readonly<Record<string, Kind>>;
  // Long options. "flag": no value. "optional": --name or --name=value. Else the value follows "=".
  long?: Readonly<Record<string, Kind | "flag" | "optional">>;
  // The value of a long option may also be the next word (only where one program is known to run).
  separate?: boolean;
  // -5 is a number of lines.
  count?: boolean;
  // What to do instead of a denied option.
  advice?: Readonly<Record<string, string>>;
}

const flagsOf = (...names: string[]): Record<string, "flag"> => Object.fromEntries(names.map((name) => [name, "flag"] as const));
const valuesOf = (kind: Kind | "optional", ...names: string[]): Record<string, Kind | "optional"> => Object.fromEntries(names.map((name) => [name, kind] as const));

const NO_FOLLOW = "it follows links, which can lead out of the run directory";

const GIT_DIFF: Options = {
  flags: "pusbwzmc",
  short: { n: "number", U: "glued", M: "glued", C: "glued", S: "text", G: "text", L: "text" },
  count: true,
  long: {
    ...flagsOf(
      "--patch", "--no-patch", "--stat", "--shortstat", "--numstat", "--summary", "--name-only", "--name-status", "--raw", "--patch-with-stat",
      "--oneline", "--graph", "--all", "--branches", "--tags", "--remotes", "--no-decorate", "--merges", "--no-merges", "--first-parent",
      "--reverse", "--cached", "--staged", "--no-color", "--follow", "--abbrev-commit", "--no-abbrev-commit", "--ignore-all-space",
      "--ignore-space-change", "--ignore-blank-lines", "--ignore-space-at-eol", "--minimal", "--patience", "--histogram", "--no-renames",
      "--full-index", "--check", "--quiet", "--exit-code", "--relative-date", "--no-ext-diff", "--no-textconv", "--source", "--full-history",
      "--topo-order", "--date-order", "--left-right", "--cherry-pick", "--pickaxe-all", "--pickaxe-regex", "--root", "--cc", "--no-notes",
      "--merge-base", "--no-prefix", "--function-context", "--fixed-strings", "--extended-regexp", "--regexp-ignore-case", "--invert-grep",
      "--all-match", "--no-walk", "--simplify-by-decoration", "--parents", "--children", "--boundary", "--name-only",
    ),
    ...valuesOf("optional", "--color", "--decorate", "--word-diff", "--stat", "--find-renames", "--find-copies", "--abbrev", "--dirstat", "--color-words", "--submodule", "--ignore-submodules"),
    ...valuesOf(
      "text", "--pretty", "--format", "--author", "--committer", "--grep", "--since", "--after", "--until", "--before", "--diff-filter", "--date",
      "--diff-algorithm", "--word-diff-regex", "--line-prefix", "--src-prefix", "--dst-prefix",
    ),
    ...valuesOf("number", "--max-count", "--skip", "--unified", "--inter-hunk-context", "--min-parents", "--max-parents"),
  },
  advice: {
    "--no-index": "read the two files and compare them yourself",
    "--output": "this shell only reads; the diff is printed",
    "--ext-diff": "it runs another program",
    "--textconv": "it runs another program",
    "-O": "the order file is not needed to read a diff",
  },
};

export const OPTIONS: Readonly<Record<string, Options>> = {
  pwd: { flags: "LP" },
  ls: {
    flags: "aAlhtrS1dFRsingopXUcuvGkmxCQqbBHLN",
    short: { I: "text", w: "number" },
    long: {
      ...flagsOf(
        "--all", "--almost-all", "--human-readable", "--recursive", "--reverse", "--directory", "--inode", "--size", "--numeric-uid-gid",
        "--group-directories-first", "--no-group", "--dereference", "--dereference-command-line", "--full-time", "--si", "--literal", "--escape",
      ),
      ...valuesOf("optional", "--color", "--classify"),
      ...valuesOf("text", "--sort", "--time", "--time-style", "--format", "--hide", "--ignore", "--indicator-style", "--block-size", "--quoting-style"),
      "--width": "number",
    },
  },
  head: { flags: "qvz", short: { n: "text", c: "text" }, count: true, long: { ...flagsOf("--quiet", "--silent", "--verbose", "--zero-terminated"), ...valuesOf("text", "--lines", "--bytes") } },
  tail: {
    flags: "qvz",
    short: { n: "text", c: "text" },
    count: true,
    long: { ...flagsOf("--quiet", "--silent", "--verbose", "--zero-terminated"), ...valuesOf("text", "--lines", "--bytes") },
    advice: { "-f": "it never ends; run tail again later", "-F": "it never ends; run tail again later", "--follow": "it never ends; run tail again later", "--retry": "it never ends; run tail again later" },
  },
  wc: {
    flags: "lwcmL",
    long: { ...flagsOf("--lines", "--words", "--bytes", "--chars", "--max-line-length"), "--total": "text" },
    advice: { "--files0-from": "name the files on the command line" },
  },
  grep: {
    flags: "inrlLwvcHhFEGPsqoxIabT",
    short: { e: "pattern", f: "path", m: "number", A: "number", B: "number", C: "number" },
    long: {
      ...flagsOf(
        "--ignore-case", "--line-number", "--recursive", "--files-with-matches", "--files-without-match", "--word-regexp", "--invert-match",
        "--count", "--with-filename", "--no-filename", "--fixed-strings", "--extended-regexp", "--basic-regexp", "--perl-regexp", "--no-messages",
        "--quiet", "--silent", "--only-matching", "--line-regexp", "--text", "--byte-offset", "--initial-tab",
      ),
      ...valuesOf("optional", "--color", "--colour"),
      "--regexp": "pattern",
      "--file": "path",
      ...valuesOf("number", "--max-count", "--after-context", "--before-context", "--context"),
      ...valuesOf("text", "--include", "--exclude", "--exclude-dir"),
    },
    advice: {
      "-R": `${NO_FOLLOW}; use -r`,
      "--dereference-recursive": `${NO_FOLLOW}; use -r`,
      "-S": `${NO_FOLLOW}; use -r alone`,
      "--dereference-files": `${NO_FOLLOW}; use -r alone`,
      "-d": "use -r to search a directory",
      "--directories": "use -r to search a directory",
      "-z": "it means two different things in the two grep programs of this shell",
    },
  },
  rg: {
    flags: "inlwvcHhFsSoxauNIpUPq.",
    short: { e: "pattern", f: "path", g: "text", m: "number", t: "text", T: "text", A: "number", B: "number", C: "number", d: "number", j: "number" },
    separate: true,
    long: {
      ...flagsOf(
        "--files", "--hidden", "--no-ignore", "--no-ignore-vcs", "--ignore-case", "--smart-case", "--case-sensitive", "--line-number",
        "--no-line-number", "--files-with-matches", "--files-without-match", "--count", "--count-matches", "--word-regexp", "--invert-match",
        "--fixed-strings", "--only-matching", "--heading", "--no-heading", "--with-filename", "--no-filename", "--multiline", "--multiline-dotall",
        "--pcre2", "--text", "--quiet", "--line-regexp", "--no-messages", "--stats", "--trim", "--column", "--vimgrep", "--json", "--pretty",
        "--unrestricted", "--no-follow", "--null", "--byte-offset", "--no-ignore-messages",
      ),
      "--regexp": "pattern",
      "--file": "path",
      ...valuesOf("text", "--glob", "--iglob", "--type", "--type-not", "--sort", "--sortr", "--color", "--colors", "--engine"),
      ...valuesOf("number", "--max-count", "--after-context", "--before-context", "--context", "--max-depth", "--max-columns", "--threads"),
    },
    advice: {
      "-L": `${NO_FOLLOW}; leave it out`,
      "--follow": `${NO_FOLLOW}; leave it out`,
      "--pre": "it runs another program",
      "--hostname-bin": "it runs another program",
      "-z": "it runs other programs to unpack files",
      "--search-zip": "it runs other programs to unpack files",
    },
  },
  "git log": GIT_DIFF,
  "git show": GIT_DIFF,
  "git diff": GIT_DIFF,
  "git status": {
    flags: "sbz",
    short: { u: "glued" },
    long: {
      ...flagsOf("--short", "--branch", "--long", "--show-stash", "--no-renames", "--ahead-behind", "--no-ahead-behind", "--verbose"),
      ...valuesOf("optional", "--porcelain", "--ignored", "--untracked-files", "--find-renames", "--ignore-submodules"),
    },
  },
  "git ls-files": {
    flags: "cdmostzkuvif",
    short: { x: "text" },
    long: {
      ...flagsOf(
        "--cached", "--deleted", "--modified", "--others", "--stage", "--killed", "--unmerged", "--ignored", "--exclude-standard", "--full-name",
        "--error-unmatch", "--deduplicate", "--eol", "--directory", "--no-empty-directory", "--recurse-submodules", "--sparse",
      ),
      ...valuesOf("optional", "--abbrev"),
      ...valuesOf("text", "--exclude", "--format"),
    },
    advice: { "-X": "give the pattern itself with -x", "--exclude-from": "give the pattern itself with --exclude=", "--exclude-per-directory": "use --exclude-standard" },
  },
  "git blame": {
    flags: "ltsewnfcpb",
    short: { L: "text", M: "glued", C: "glued" },
    long: {
      ...flagsOf("--porcelain", "--line-porcelain", "--root", "--show-stats", "--show-name", "--show-number", "--show-email", "--first-parent", "--minimal"),
      ...valuesOf("optional", "--abbrev", "--color-lines", "--color-by-age"),
      ...valuesOf("text", "--date", "--since"),
    },
    advice: { "--contents": "blame the file as it is in the clone", "-S": "blame without a revs file", "--ignore-revs-file": "blame without a revs file" },
  },
  "git rev-parse": {
    flags: "q",
    long: {
      ...flagsOf(
        "--show-toplevel", "--git-dir", "--absolute-git-dir", "--git-common-dir", "--is-inside-work-tree", "--is-inside-git-dir",
        "--is-bare-repository", "--is-shallow-repository", "--show-prefix", "--show-cdup", "--verify", "--quiet", "--symbolic",
        "--symbolic-full-name", "--all", "--show-superproject-working-tree",
      ),
      ...valuesOf("optional", "--abbrev-ref", "--short", "--branches", "--tags", "--remotes"),
    },
  },
};

const GIT_READ_ONLY = Object.keys(OPTIONS)
  .filter((name) => name.startsWith("git "))
  .map((name) => name.slice(4));

const WAITS = "it waits for input that nobody gives";
const FROM_FILE = "give the paths on the command line";

/**
 * The git commands of an implement session that change only the index and the working tree. They are not in
 * OPTIONS: they write. The runner builds the change of a round from the files of the working tree, so what is
 * staged here changes nothing that is delivered. No --source for git restore: content from another commit could
 * put back an old .claude or .mcp.json, which the session may not write. No -a for git stash: it takes the ignored
 * files too, such as the kit files of the run.
 */
export const GIT_INDEX_OPTIONS: Readonly<Record<string, Options>> = {
  "git add": {
    flags: "AuNvn",
    long: flagsOf("--all", "--update", "--intent-to-add", "--verbose", "--dry-run", "--ignore-removal", "--no-ignore-removal", "--no-all", "--ignore-errors", "--refresh", "--ignore-missing"),
    advice: {
      "-f": "it stages files that git ignores, which are not part of the change",
      "--force": "it stages files that git ignores, which are not part of the change",
      "-p": WAITS,
      "--patch": WAITS,
      "-i": WAITS,
      "--interactive": WAITS,
      "-e": WAITS,
      "--edit": WAITS,
      "--chmod": "the change is taken from the files; set the mode of the file instead",
      "--pathspec-from-file": FROM_FILE,
    },
  },
  "git restore": {
    flags: "SWqm",
    long: {
      ...flagsOf("--staged", "--worktree", "--quiet", "--ours", "--theirs", "--merge", "--ignore-unmerged", "--overlay", "--no-overlay", "--progress", "--no-progress"),
      "--conflict": "text",
    },
    advice: {
      "-s": "restore from the index or from HEAD; read an older version with git show",
      "--source": "restore from the index or from HEAD; read an older version with git show",
      "-p": WAITS,
      "--patch": WAITS,
      "--pathspec-from-file": FROM_FILE,
      "--recurse-submodules": "it goes into submodules",
    },
  },
  "git stash push": {
    flags: "ukqS",
    short: { m: "text" },
    long: { ...flagsOf("--include-untracked", "--keep-index", "--no-keep-index", "--quiet", "--staged"), "--message": "text" },
    advice: {
      "-a": "it takes the files that git ignores too, such as the kit files of the run; use -u",
      "--all": "it takes the files that git ignores too, such as the kit files of the run; use -u",
      "-p": WAITS,
      "--patch": WAITS,
      "--pathspec-from-file": FROM_FILE,
    },
  },
  "git stash list": { flags: "" },
  "git stash show": { flags: "p", long: flagsOf("--patch", "--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--include-untracked") },
  "git stash pop": { flags: "q", long: flagsOf("--index", "--quiet") },
  "git stash apply": { flags: "q", long: flagsOf("--index", "--quiet") },
  "git stash drop": { flags: "q", long: flagsOf("--quiet") },
};
const GIT_INDEX = ["add", "restore", "stash"];
const STASH = Object.keys(GIT_INDEX_OPTIONS)
  .filter((name) => name.startsWith("git stash "))
  .map((name) => name.slice(10));
// stash@{n} or n; the braces must be in quotes for the shell.
const STASH_ENTRY = /^(stash@\{\d+\}|\d+)$/;

// The words of a find expression: how many values follow, and whether the value is a file. GNU find and bfs
// agree on these. Nothing here writes, deletes or runs a program (bfs also has -rm and -exit, for example).
export const FIND_WORDS: Readonly<Record<string, "none" | "text" | "path">> = {
  ...Object.fromEntries(
    ["(", ")", "!", ",", "-not", "-a", "-and", "-o", "-or", "-print", "-print0", "-prune", "-quit", "-ls", "-true", "-false", "-empty", "-depth", "-xdev", "-mount", "-daystart", "-readable", "-writable", "-executable", "-nouser", "-nogroup"].map(
      (word) => [word, "none"] as const,
    ),
  ),
  ...Object.fromEntries(
    [
      "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-regextype", "-type", "-xtype", "-maxdepth", "-mindepth",
      "-size", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-user", "-group", "-uid", "-gid", "-perm", "-links", "-inum", "-lname",
      "-ilname", "-printf",
    ].map((word) => [word, "text"] as const),
  ),
  ...Object.fromEntries(["-newer", "-anewer", "-cnewer", "-samefile"].map((word) => [word, "path"] as const)),
};

const ONLY_READS = "this shell only reads";
const FIND_ADVICE: Readonly<Record<string, string>> = {
  "-L": `${NO_FOLLOW}; leave it out and give a start path inside the run directory`,
  "-follow": `${NO_FOLLOW}; leave it out`,
  "-delete": ONLY_READS,
  "-rm": ONLY_READS,
  "-exec": `${ONLY_READS}; pipe the list into head, wc or grep`,
  "-execdir": `${ONLY_READS}; pipe the list into head, wc or grep`,
  "-ok": ONLY_READS,
  "-okdir": ONLY_READS,
  "-fprint": `${ONLY_READS}; use -print`,
  "-fprint0": `${ONLY_READS}; use -print0`,
  "-fprintf": `${ONLY_READS}; use -printf`,
  "-fls": `${ONLY_READS}; use -ls`,
  "-files0-from": "give the start paths on the command line",
};

// What the check knows about the file system. All take a path as the shell would: absolute, or relative to its
// cwd.
export interface ShellPaths {
  // Whether the path, with every link in it followed, is a place the session may read.
  readable(path: string): boolean;
  // Whether something is at the path.
  exists(path: string): boolean;
  // The names in a directory, or null when it cannot be listed. `directory` is false for a link to a directory.
  entries(directory: string): { name: string; directory: boolean }[] | null;
  // The ripgrep config of the session's environment. "quiet": it is the runner's file with --no-ignore-messages.
  // "none": there is no config. "changed": the file has other content, which rg would load. Without that option
  // rg prints the lines of an ignore file that it cannot read as patterns, and such a file can be a link out.
  ripgrep: "quiet" | "none" | "changed";
  // Why git cannot run here: its config names a file, relative to the repo, that leads out of the run directory
  // (git prints lines of such a file).
  gitConfigProblem(): string | undefined;
  // The same checks as seen from a directory, when it is the top folder of a clone of the run (every link in the
  // path followed); null for any other directory. This is where `git -C` may point.
  clone(path: string): ShellPaths | null;
  // The names of the tools the session has, when the runner knows them. A reason names another tool only when it
  // is here.
  tools?: readonly string[] | undefined;
}

// "the Read tool", "the Read, Grep and Glob tools": those of `names` that the session has, or null for none.
export function toolsHint(tools: readonly string[] | undefined, names: readonly string[] = ["Read", "Grep", "Glob"]): string | null {
  const has = names.filter((name) => tools?.includes(name));
  if (has.length === 0) return null;
  if (has.length === 1) return `the ${has[0]} tool`;
  return `the ${has.slice(0, -1).join(", ")} and ${has.at(-1)} tools`;
}

// Without a file system: a relative path is taken as it is written and no absolute path is readable.
const TEXT_ONLY: ShellPaths = { readable: (path) => !path.startsWith("/"), exists: () => false, entries: () => null, ripgrep: "quiet", gitConfigProblem: () => undefined, clone: () => null };

const MAX_WILDCARD_PATHS = 5000;
const WILDCARD = /[*?[]/;
const QUOTE_IT = "the shell would replace it with file names; put it in quotes";

// Whether a name can match a wildcard segment. Only the text before the first wildcard and after the last one
// is compared, without case, so this says yes more often than the shell does.
function canMatch(name: string, segment: string): boolean {
  if (segment.includes("[")) return true;
  const first = segment.search(WILDCARD);
  const last = Math.max(segment.lastIndexOf("*"), segment.lastIndexOf("?"));
  const lower = name.toLowerCase();
  return lower.startsWith(segment.slice(0, first).toLowerCase()) && lower.endsWith(segment.slice(last + 1).toLowerCase());
}

// The shell replaces a word with an unquoted wildcard by the paths that match, and one of them can be a link
// that leaves the run directory, or a name that the command reads as an option. Every path the word can match
// is checked. "**" is taken as any depth (the globstar option of bash), with hidden names (the dotglob option)
// and without going through links, as bash does. `tool`: the pattern is one of the Glob tool, which has "{a,b}" too and never makes
// options; there the check stops at the first "**", because it cannot walk a whole repo.
export function wildcardProblem(text: string, paths: ShellPaths, tool = false): string | undefined {
  const absolute = text.startsWith("/");
  let found = [absolute ? "/" : "."];
  let leading = !tool && !absolute && !text.startsWith("./");
  let wild = false;
  let count = 0;
  let problem: string | undefined;
  const join = (directory: string, name: string) => (directory === "/" ? `/${name}` : `${directory}/${name}`);
  const check = (path: string, top: boolean): boolean => {
    if ((count += 1) > MAX_WILDCARD_PATHS) problem = `the wildcard ${text} can match more than ${MAX_WILDCARD_PATHS} paths, too many to check; ${tool ? "start the pattern in a smaller directory" : `name a smaller directory${paths.tools?.includes("Glob") ? " or use the Glob tool" : ""}`}`;
    else if (top && path.startsWith("./-")) problem = `the wildcard ${text} can match ${path.slice(2)}, which the command would read as an option; write ./${text}`;
    else if (!paths.readable(path)) problem = `the wildcard ${text} can match ${path}, which is outside the run directory; name the files you want`;
    return problem === undefined;
  };
  for (const segment of text.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (tool && segment.includes("**")) return undefined;
    const next: string[] = [];
    for (const directory of found) {
      if (segment === "**") {
        next.push(directory);
        const stack = [directory];
        for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
          for (const entry of paths.entries(at) ?? []) {
            const path = join(at, entry.name);
            if (!check(path, leading && at === directory)) return problem;
            next.push(path);
            if (entry.directory) stack.push(path);
          }
        }
      } else if (WILDCARD.test(segment) || (tool && segment.includes("{"))) {
        for (const entry of paths.entries(directory) ?? []) {
          if (!segment.includes("{") && !canMatch(entry.name, segment)) continue;
          const path = join(directory, entry.name);
          if (!check(path, leading)) return problem;
          next.push(path);
        }
      } else {
        // Before the first wildcard the path is only the way to it, and is resolved with what follows.
        const path = join(directory, segment);
        if (wild && !check(path, false)) return problem;
        next.push(path);
      }
    }
    wild ||= WILDCARD.test(segment) || segment.includes("{");
    leading = false;
    found = next;
  }
  return undefined;
}

function pathProblem(word: Word, paths: ShellPaths): string | undefined {
  const { text } = word;
  if (text.split("/").includes("..")) return `the path ${text} has a ".." segment; write the path from the cwd without ".."`;
  // Before bash 5.2 a wildcard segment that starts with a dot (.? or .*) also matches "..".
  if (word.unquotedGlob && text.split("/").some((segment) => segment.startsWith(".") && WILDCARD.test(segment))) {
    return `the path ${text} has a wildcard in a segment that starts with a dot, which can match ".."; name the hidden file or directory`;
  }
  if (text.startsWith("~")) return `the path ${text} is in a home directory; read only inside the run directory`;
  if (!paths.readable(text)) return `the path ${text} is outside the run directory, or a link in it leads out; read only files of the run`;
  return word.unquotedGlob ? wildcardProblem(text, paths) : undefined;
}

interface Parsed {
  seen: Set<string>;
  // The words that are not options, before and after "--".
  operands: Word[];
  after: Word[];
  patterns: number;
}

const known = (options: Options): string =>
  [
    ...[...options.flags].map((flag) => `-${flag}`),
    ...Object.keys(options.short ?? {}).map((flag) => `-${flag}`),
    ...(options.count ? ["-NUM"] : []),
    ...Object.entries(options.long ?? {}).map(([name, kind]) => (kind === "flag" ? name : kind === "optional" ? `${name}[=VALUE]` : `${name}=VALUE`)),
  ].join(" ");

// Reads the options of a command against its list. Returns a reason when a word is not understood.
function parseOptions(name: string, options: Options, args: Word[], paths: ShellPaths): Parsed | string {
  const parsed: Parsed = { seen: new Set(), operands: [], after: [], patterns: 0 };
  const unknown = (option: string): string => {
    const advice = options.advice?.[option];
    return advice ? `${name} ${option} is not allowed: ${advice}` : `${name} ${option} is not an option this shell knows; use only: ${known(options) || "no options"}`;
  };
  const take = (option: string, kind: Kind | "optional", value: Word): string | undefined => {
    if (kind === "number" && !/^\d+$/.test(value.text)) return `${name} ${option} needs a number, not ${value.text}; write ${option} 5`;
    if (kind === "pattern") parsed.patterns += 1;
    if (kind !== "path") return undefined;
    const problem = pathProblem(value, paths);
    return problem ? `${name} ${option}: ${problem}` : undefined;
  };
  let ended = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] as Word;
    const { text } = word;
    if (ended) parsed.after.push(word);
    else if (text === "--") ended = true;
    else if (text.startsWith("--")) {
      const eq = text.indexOf("=");
      const option = eq < 0 ? text : text.slice(0, eq);
      const kind = options.long && Object.hasOwn(options.long, option) ? options.long[option] : undefined;
      if (!kind) return unknown(option);
      // After "=" a wildcard can only add more values of the same option.
      if (word.unquotedGlob && (kind === "path" || eq < 0 || text.search(WILDCARD) < eq)) return `${name} ${text} has an unquoted wildcard: ${QUOTE_IT}`;
      parsed.seen.add(option);
      if (kind === "flag") {
        if (eq >= 0) return `${name} ${option} takes no value; write ${option} alone`;
      } else if (eq >= 0) {
        const problem = take(option, kind, { text: text.slice(eq + 1), unquotedGlob: false });
        if (problem) return problem;
      } else if (kind !== "optional") {
        const value = options.separate ? args[(index += 1)] : undefined;
        if (!value) return `${name} ${option} needs a value in the same word; write ${option}=VALUE`;
        if (value.unquotedGlob) return `${name} ${option} ${value.text} has an unquoted wildcard: ${QUOTE_IT}`;
        const problem = take(option, kind, value);
        if (problem) return problem;
      }
    } else if (text.startsWith("-") && text.length > 1) {
      if (word.unquotedGlob) return `${name} ${text} has an unquoted wildcard: ${QUOTE_IT}`;
      if (options.count && /^-\d+$/.test(text)) continue;
      for (let at = 1; at < text.length; at += 1) {
        const option = `-${text[at]}`;
        if (options.flags.includes(text[at] as string)) {
          parsed.seen.add(option);
          continue;
        }
        const kind = options.short && Object.hasOwn(options.short, text[at] as string) ? options.short[text[at] as string] : undefined;
        if (!kind) return unknown(option);
        parsed.seen.add(option);
        const rest = text.slice(at + 1);
        const value = kind === "glued" || rest !== "" ? { text: rest, unquotedGlob: false } : args[(index += 1)];
        if (!value) return `${name} ${option} needs a value; write ${option} VALUE`;
        if (value.unquotedGlob) return `${name} ${option} ${value.text} has an unquoted wildcard: ${QUOTE_IT}`;
        const problem = take(option, kind, value);
        if (problem) return problem;
        break;
      }
    } else parsed.operands.push(word);
  }
  return parsed;
}

const eachPath = (name: string, words: Word[], paths: ShellPaths): string | undefined => {
  for (const word of words) {
    const problem = pathProblem(word, paths);
    if (problem) return `${name}: ${problem}`;
  }
  return undefined;
};

// grep and rg: without -e or -f the first word that is not an option is the pattern, the others are files.
function searchProblem(name: string, parsed: Parsed, paths: ShellPaths): string | undefined {
  const words = [...parsed.operands, ...parsed.after];
  const listsFiles = parsed.seen.has("--files");
  if (!listsFiles && parsed.patterns === 0 && !parsed.seen.has("-f") && !parsed.seen.has("--file")) {
    const pattern = words.shift();
    if (pattern?.unquotedGlob) return `${name}: the pattern ${pattern.text} has an unquoted wildcard: ${QUOTE_IT}`;
    // Some options of ugrep make this word a file. They are not allowed, and this is the second barrier.
    if (pattern && paths.exists(pattern.text) && !paths.readable(pattern.text)) {
      return `${name}: the pattern ${pattern.text} is also a path outside the run directory; give a pattern that looks like a path with -e`;
    }
  }
  return eachPath(name, words, paths);
}

function findProblem(args: Word[], paths: ShellPaths): string | undefined {
  const glob = args.find((word) => word.unquotedGlob);
  if (glob) return `find ${glob.text} has an unquoted wildcard: ${QUOTE_IT}`;
  let index = 0;
  while (args[index]?.text === "-H" || args[index]?.text === "-P") index += 1;
  const starts = (text: string) => text.startsWith("-") || Object.hasOwn(FIND_WORDS, text);
  for (; index < args.length && !starts((args[index] as Word).text); index += 1) {
    const problem = pathProblem(args[index] as Word, paths);
    if (problem) return `find: ${problem}`;
  }
  while (index < args.length) {
    const { text } = args[index] as Word;
    const kind = Object.hasOwn(FIND_WORDS, text) ? FIND_WORDS[text] : undefined;
    if (!kind) {
      const advice = Object.hasOwn(FIND_ADVICE, text) ? FIND_ADVICE[text] : undefined;
      if (advice) return `find ${text} is not allowed: ${advice}`;
      if (!text.startsWith("-")) return `find: the start path ${text} comes after the expression; put start paths first`;
      return `find ${text} is not a word this shell knows; use only: -H -P ${Object.keys(FIND_WORDS).join(" ")}`;
    }
    index += 1;
    if (kind === "none") continue;
    const value = args[index];
    if (!value) return `find ${text} needs a value; write ${text} VALUE`;
    if (kind === "path") {
      const problem = pathProblem(value, paths);
      if (problem) return `find ${text}: ${problem}`;
    }
    index += 1;
  }
  return undefined;
}

// After "--" the words select paths of the index and the history. git does not read through a link there.
function pathspecProblem(name: string, words: Word[], paths: ShellPaths): string | undefined {
  for (const { text } of words) {
    if (text.split("/").includes("..")) return `${name}: the path ${text} has a ".." segment; write the path from the cwd without ".."`;
    if (text.startsWith("~") || (text.startsWith("/") && !paths.readable(text))) return `${name}: the path ${text} is outside the run directory; give paths of the repo`;
  }
  return undefined;
}

// git stash, git stash <subcommand>: a first word that is an option means push.
function stashProblem(args: Word[], paths: ShellPaths): string | undefined {
  const first = args[0]?.text;
  const sub = first === undefined || first.startsWith("-") ? "push" : first;
  if (!STASH.includes(sub)) return `git stash ${sub} is not allowed; use one of: git stash ${STASH.join(", git stash ")}`;
  const name = `git stash ${sub}`;
  const rest = first === undefined || first.startsWith("-") ? args : args.slice(1);
  const glob = rest.find((word) => word.unquotedGlob);
  if (glob) return `${name} ${glob.text} has an unquoted wildcard: ${QUOTE_IT}`;
  const parsed = parseOptions(name, GIT_INDEX_OPTIONS[name] as Options, rest, paths);
  if (typeof parsed === "string") return parsed;
  if (sub === "push") return eachPath(name, parsed.operands, paths) ?? pathspecProblem(name, parsed.after, paths);
  const words = [...parsed.operands, ...parsed.after];
  if (sub === "list" && words.length > 0) return `${name} takes no other words`;
  if (words.length > 1 || (words[0] && !STASH_ENTRY.test(words[0].text))) return `${name} takes one stash entry at most, as 'stash@{1}' or 1`;
  return undefined;
}

// git -C <clone> <subcommand>: git runs in that directory, so it must be the top folder of a clone of the run, and
// the words after it are checked as git reads them there. The subcommand comes right after the directory, so no
// second -C and no other option of git itself (-c, --git-dir, --work-tree, --exec-path, --namespace) can follow.
// Only the commands that read: the ones that change the index stay with the clone the session works in.
function gitCloneProblem(args: Word[], paths: ShellPaths): string | undefined {
  const [directory, ...rest] = args;
  if (!directory || directory.text === "") return "git -C needs a directory; write git -C <clone> <subcommand> with the folder of a clone of this run";
  const { text } = directory;
  if (directory.unquotedGlob) return `git -C ${text} has an unquoted wildcard; name the folder of the clone`;
  const problem = pathProblem(directory, paths);
  if (problem) return `git -C: ${problem}`;
  const clone = paths.clone(text);
  if (!clone) return `git -C ${text} is not allowed: ${text} is not the top folder of a clone of this run; give the folder of a clone, as the prompt names it`;
  const sub = rest[0]?.text;
  if (!sub || !GIT_READ_ONLY.includes(sub)) return `${`git -C ${text} ${sub ?? ""}`.trim()} is not allowed; the word after git -C ${text} must be one of: ${GIT_READ_ONLY.join(", ")}`;
  return gitProblem(rest, clone, false);
}

// index: the session may also run the git commands that change only the index and the working tree.
function gitProblem(args: Word[], paths: ShellPaths, index: boolean): string | undefined {
  if (args[0]?.text === "-C") return gitCloneProblem(args.slice(1), paths);
  const sub = args[0]?.text;
  const allowed = index ? [...GIT_READ_ONLY, ...GIT_INDEX] : GIT_READ_ONLY;
  if (!sub || !allowed.includes(sub)) return `${`git ${sub ?? ""}`.trim()} is not allowed; the first word after git must be one of: ${allowed.join(", ")}`;
  const name = `git ${sub}`;
  let parsed: Parsed | undefined;
  if (sub === "stash") {
    const problem = stashProblem(args.slice(1), paths);
    if (problem) return problem;
  } else {
    const glob = args.find((word) => word.unquotedGlob);
    if (glob) return `${name} ${glob.text} has an unquoted wildcard: ${QUOTE_IT}`;
    const result = parseOptions(name, (OPTIONS[name] ?? GIT_INDEX_OPTIONS[name]) as Options, args.slice(1), paths);
    if (typeof result === "string") return result;
    parsed = result;
  }
  const config = paths.gitConfigProblem();
  if (config) return `${name}: ${config}`;
  if (!parsed) return undefined;
  // Before "--" a word can be a file that git reads (two files outside the index make git diff compare them).
  return eachPath(name, parsed.operands, paths) ?? pathspecProblem(name, parsed.after, paths);
}

function commandProblem(name: string, args: Word[], paths: ShellPaths, index: boolean): string | undefined {
  if (name === "find") return findProblem(args, paths);
  if (name === "git") return gitProblem(args, paths, index);
  const parsed = parseOptions(name, OPTIONS[name] as Options, args, paths);
  if (typeof parsed === "string") return parsed;
  if (name === "rg") {
    if (paths.ripgrep === "changed") return `rg is not allowed here: the ripgrep config of this run was changed, and rg would load it; use grep -r${paths.tools?.includes("Grep") ? " or the Grep tool" : ""}`;
    if (paths.ripgrep === "none" && !parsed.seen.has("--no-ignore-messages")) {
      return "rg without --no-ignore-messages is not allowed here: it prints the lines of an ignore file that it cannot read, and such a file can be a link out of the run directory; add --no-ignore-messages";
    }
    const glob = [...parsed.operands, ...parsed.after].find((word) => word.unquotedGlob);
    if (glob) return `rg ${glob.text} has an unquoted wildcard; give a directory and select files with -g '${glob.text}'`;
  }
  if (name === "grep" || name === "rg") return searchProblem(name, parsed, paths);
  // The names behind a link are not needed to list it; with both options ls would walk through every link.
  if (name === "ls" && (parsed.seen.has("-L") || parsed.seen.has("--dereference")) && (parsed.seen.has("-R") || parsed.seen.has("--recursive"))) {
    return `ls -L with -R is not allowed: ${NO_FOLLOW}; use one of the two`;
  }
  return eachPath(name, [...parsed.operands, ...parsed.after], paths);
}

export const READ_ONLY_COMMANDS = ["pwd", "ls", "head", "tail", "wc", "grep", "rg", "find", "git"];

// Programs that sessions often try and this shell denies.
const NOT_HERE = ["cat", "sed", "od", "diff"].filter((name) => !READ_ONLY_COMMANDS.includes(name));

// What a session is told about this shell in its first prompt, built from the lists the checks use.
// `commands`: the prompt lists commands that run as they are (the gate commands). `git_index`: as for
// decideShellCommand. `clones`: the run has one clone per repository, so git needs -C.
export function readOnlyShellNote(options: { commands?: boolean; git_index?: boolean; clones?: boolean } = {}): string {
  const programs = READ_ONLY_COMMANDS.filter((name) => name !== "git").map((name) => `\`${name}\``);
  const git = [...GIT_READ_ONLY, ...(options.git_index ? GIT_INDEX : [])].map((name) => `\`${name}\``).join(", ");
  return [
    `${options.commands ? "For every other command, Bash" : "Bash"} is a read-only shell. It denies what it does not know, so write commands this way:`,
    `- Programs: ${programs.join(", ")}, and \`git\` with ${git}. No other program, and only the common options of each.`,
    `- Not here: ${NOT_HERE.map((name) => `\`${name}\``).join(", ")}. Read a file with the Read tool, an older version with \`git show <commit>:<path>\`, and compare with \`git diff\` (it marks a missing line break at the end of a file).`,
    "- Put a pattern, and every word with a special character, in single quotes: `grep -rn 'a\\|b' src`. Double quotes may not hold `$`, a backtick or `!`, and a backslash only in a `grep` or `rg` pattern such as `\"a\\|b\"`.",
    "- One command per call. `|` and `&&` between these programs are fine. `;`, `||`, `&`, `$(...)`, variables and redirections are denied; only `2>/dev/null` and `2>&1` are allowed.",
    "- No `cd`. Give paths from the current directory, without `..`; they must stay inside the run directory.",
    ...(options.clones ? ["- `git -C <clone>` takes the top folder of a clone and then a git subcommand that reads."] : []),
  ].join("\n");
}

// Every word of every command is understood or the command is denied: an option must be on the list of its
// command, and a word that names a file is resolved, relative or not, because a relative path can go through a
// link. Without `paths` nothing is resolved: ".." is refused and so is every absolute path.
// `git_index`: also git add, git restore and git stash (GIT_INDEX_OPTIONS).
export function decideShellCommand(command: string, paths: ShellPaths = TEXT_ONLY, options: { git_index?: boolean } = {}): ShellDecision {
  const segments = splitPipeline(command);
  if (typeof segments === "string") return deny(segments);
  for (const [name, ...args] of segments as [Word, ...Word[]][]) {
    if (!READ_ONLY_COMMANDS.includes(name.text) || name.unquotedGlob) {
      const tools = toolsHint(paths.tools);
      return deny(`${name.text} is not one of ${READ_ONLY_COMMANDS.join(", ")}; use one of these${tools === null ? "" : ` or ${tools}`}`);
    }
    const problem = commandProblem(name.text, args, paths, options.git_index === true);
    if (problem) return deny(problem);
  }
  return { allow: true };
}
