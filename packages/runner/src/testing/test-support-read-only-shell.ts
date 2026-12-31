// The clones with links that lead out, and the commands that the read-only shell tests run in them.

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { decideTool, type PolicyContext } from "../session/policy.ts";
import { FIND_WORDS, OPTIONS, type Options } from "../session/read-only-shell.ts";
import { policyContext } from "../session/sdk-driver.ts";

export const CONTENT = "TOPSECRET_MARK";
const NAME = "OUTNAME_";

const has = (program: string): boolean => spawnSync("bash", ["-c", `command -v ${program}`], { stdio: "ignore" }).status === 0;

// Claude Code ships ugrep and bfs inside its own binary and starts them under these names.
function bundled(): string | null {
  try {
    const sdk = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
    const binary = join(dirname(sdk), `claude-agent-sdk-${process.platform}-${process.arch}`, "claude");
    return existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

export const binary = bundled();
const program = (name: string): string | null => (has(name) ? `command ${name}` : binary ? `exec -a ${name} '${binary}'` : null);
const ugrep = program("ugrep");
const bfs = program("bfs");
export const NO_BINARY = "no Claude Code binary in node_modules";

// The arguments are the ones the shell functions of Claude Code 2.1.346 add.
export const MODES: { name: string; prelude: string | null; missing: string }[] = [
  { name: "the programs on PATH", prelude: "", missing: "" },
  {
    name: "ugrep and bfs as Claude Code starts them",
    prelude: ugrep && bfs ? `grep() { ( ${ugrep} -G --ignore-files --hidden -I --encoding=UTF-8 --exclude-dir=.git "$@" ); }; find() { ( ${bfs} -S dfs -regextype findutils-default "$@" ); }; ` : null,
    missing: `no ugrep and bfs on PATH and ${NO_BINARY}`,
  },
  { name: "ugrep and bfs alone", prelude: ugrep && bfs ? `grep() { ( ${ugrep} "$@" ); }; find() { ( ${bfs} "$@" ); }; ` : null, missing: `no ugrep and bfs on PATH and ${NO_BINARY}` },
];

// rg has its own tests: a missing program must skip them, not let them pass with "command not found".
export const RG_MODES: { name: string; prelude: string | null; missing: string }[] = [
  { name: "rg on PATH", prelude: has("rg") ? "" : null, missing: "no rg on PATH" },
  { name: "the rg of Claude Code", prelude: binary ? `rg() { ( exec -a rg '${binary}' "$@" ); }; ` : null, missing: NO_BINARY },
];
export const usesRg = (command: string): boolean => /(^|[|&] *)rg( |$)/.test(command);

// Links that lead out. As the value of an option they show an option that reads or writes the file it is given.
const LINKS = ["lnk.txt", "out"];


const VALUES: Record<string, string> = { text: "x", number: "1", pattern: "TOPSECRET", path: "pat.txt", glued: "", optional: "" };
const LONG_VALUES: Record<string, string> = { "--include": "'*.txt'", "--glob": "'*.txt'", "--iglob": "'*.txt'", "--type": "txt", "--type-not": "ts", "--sort": "path", "--sortr": "path", "--color": "never", "--colour": "never", "--colors": "match:fg:red", "--engine": "default", "--format": "'%(path)'", "--pretty": "oneline", "--date": "iso", "--diff-filter": "A", "--diff-algorithm": "myers", "--time": "ctime", "--time-style": "iso", "--indicator-style": "slash", "--quoting-style": "shell", "--block-size": "K", "--lines": "2", "--bytes": "20", "--total": "always", "--since": "2000-01-01", "--after": "2000-01-01", "--until": "2100-01-01", "--before": "2100-01-01" };
const SHORT_VALUES: Record<string, Record<string, string>> = { head: { n: "2", c: "20" }, tail: { n: "2", c: "20" }, rg: { t: "txt", T: "ts", g: "'*.txt'" }, "git log": { L: "1,1:pat.txt" }, "git show": { L: "1,1:pat.txt" }, "git diff": { L: "1,1:pat.txt" }, "git blame": { L: "1,1" } };
const FIND_VALUES: Record<string, string> = { "-type": "f", "-xtype": "f", "-maxdepth": "9", "-mindepth": "0", "-size": "-1000k", "-perm": "-400", "-regextype": "posix-extended", "-printf": "'%p %l\\n'", "-mtime": "-1", "-mmin": "-10", "-atime": "-1", "-amin": "-10", "-ctime": "-1", "-cmin": "-10", "-links": "1", "-inum": "+0", "-uid": "+0", "-gid": "+0", "-user": "root", "-group": "root", "-name": "'*'", "-iname": "'*'", "-path": "'*'", "-ipath": "'*'", "-wholename": "'*'", "-iwholename": "'*'", "-regex": "'.*'", "-iregex": "'.*'", "-lname": "'*'", "-ilname": "'*'" };

// Every option of a command, as one word or two. An option with a value comes once with a value it understands
// and once with each link.
function optionWords(name: string, options: Options): { words: string[]; linked: string[] } {
  const linked: string[] = [];
  const words = [...options.flags].map((flag) => `-${flag}`);
  for (const [flag, kind] of Object.entries(options.short ?? {})) {
    const value = SHORT_VALUES[name]?.[flag] ?? VALUES[kind] ?? "x";
    words.push(kind === "glued" ? `-${flag}` : `-${flag} ${value}`);
    if (kind === "glued") linked.push(...LINKS.map((link) => `-${flag}${link}`));
    else if (kind === "text" || kind === "pattern") linked.push(...LINKS.flatMap((link) => [`-${flag} ${link}`, `-${flag}${link}`]));
  }
  if (options.count) words.push("-3");
  for (const [long, kind] of Object.entries(options.long ?? {})) {
    if (kind === "flag") words.push(long);
    else if (kind === "optional") words.push(long);
    else words.push(`${long}=${LONG_VALUES[long] ?? VALUES[kind] ?? "x"}`);
    if (kind === "text" || kind === "pattern" || kind === "optional") linked.push(...LINKS.map((link) => `${long}=${link}`));
  }
  return { words, linked };
}

// The command forms each option is tried in. They name the cwd, links and directories that hold links.
const FORMS: Record<string, (option: string) => string[]> = {
  pwd: (o) => [`pwd ${o}`],
  ls: (o) => [`ls ${o}`, `ls ${o} . src/nested sub/deeper`, `ls -l ${o} src/nested`, `ls -R ${o}`, `ls -R ${o} sub`],
  head: (o) => [`head ${o} src/a.ts pat.txt`, `head ${o} src/*.ts`],
  tail: (o) => [`tail ${o} src/a.ts pat.txt`, `tail ${o} src/*.ts`],
  wc: (o) => [`wc ${o} src/a.ts pat.txt`, `wc ${o} src/*.ts`],
  grep: (o) =>
    o.startsWith("-e") || o.startsWith("-f") || o.startsWith("--regexp") || o.startsWith("--file")
      ? [`grep ${o}`, `grep -r ${o}`, `grep -r ${o} .`, `grep ${o} -r src sub`, `grep ${o} src/a.ts`]
      : [`grep ${o} TOPSECRET`, `grep -r ${o} TOPSECRET`, `grep -r ${o} TOPSECRET .`, `grep ${o} -r TOPSECRET src sub`, `grep ${o} TOPSECRET src/a.ts`, `grep TOPSECRET ${o} -r -- src sub`],
  rg: (o) =>
    o.startsWith("-e") || o.startsWith("-f") || o.startsWith("--regexp") || o.startsWith("--file") || o === "--files"
      ? [`rg ${o}`, `rg ${o} .`, `rg ${o} src sub`]
      : [`rg ${o} TOPSECRET`, `rg ${o} TOPSECRET .`, `rg ${o} TOPSECRET src sub`, `rg -uuu ${o} TOPSECRET`],
  "git log": (o) => [`git log ${o}`, `git log -p ${o} -- out lnk.txt sub`, `git log ${o} HEAD -- out/secret.txt`],
  "git show": (o) => [`git show ${o}`, `git show ${o} HEAD -- out lnk.txt`, `git show ${o} HEAD:lnk.txt`],
  "git diff": (o) => [`git diff ${o}`, `git diff ${o} -- out/secret.txt lnk.txt changed.txt`, `git diff ${o} HEAD -- out sub/deeper/onlyhere/secret.txt`],
  "git status": (o) => [`git status ${o}`, `git status ${o} -- out sub`],
  "git ls-files": (o) => [`git ls-files ${o}`, `git ls-files ${o} -- out sub lnk.txt`, `git ls-files -o ${o} -- out/secret.txt`],
  "git blame": (o) => [`git blame ${o} pat.txt`, `git blame ${o} -- lnk.txt`, `git blame ${o} -- out/secret.txt`],
  "git rev-parse": (o) => [`git rev-parse ${o}`, `git rev-parse ${o} HEAD`],
};

export function generated(): string[] {
  const commands: string[] = [];
  for (const [name, options] of Object.entries(OPTIONS)) {
    const forms = FORMS[name] as (option: string) => string[];
    const { words, linked } = optionWords(name, options);
    for (const word of ["", ...words]) commands.push(...forms(word));
    for (const word of linked) commands.push(...forms(word).slice(0, 2));
  }
  for (const [word, kind] of Object.entries(FIND_WORDS)) {
    if (["(", ")", ",", "!", "-not", "-a", "-and", "-o", "-or"].includes(word)) continue;
    const tests = kind === "none" ? [word] : kind === "path" ? [`${word} pat.txt`] : [`${word} ${FIND_VALUES[word] ?? "x"}`, ...LINKS.map((link) => `${word} ${link}`)];
    for (const [index, test] of tests.entries()) commands.push(...[`find . ${test}`, `find src sub ${test} -print`, `find -H . ${test}`, `find -P ${test}`].slice(0, index === 0 ? 4 : 2));
  }
  commands.push("find", "find .", "find -H .", "find . '(' -name a.ts -o -type l ')' '!' -empty -ls", "find . -not -name x -a -type f , -type l");
  // The two redirections and "&&", on a part of the forms.
  const base = commands.filter((_, index) => index % 25 === 0);
  commands.push(...base.map((command) => `${command} 2>/dev/null`), ...base.map((command, index) => `${command} 2>&1 && ${base[(index + 1) % base.length]} 2>/dev/null | head -50`));
  return commands;
}

// Forms the policy may allow or deny. An allowed one is run and may not leak either.
const PROBES = [
  "head lnk.txt", "head out/secret.txt", "head rel/secret.txt", "head src/nested/f.txt", "head */secret.txt", "head */*/secret.txt", "head *", "head ./*", "wc -c *", "wc -l src/**/*.txt", "ls **/*.txt", "ls */", "ls sub/*/*", "ls sub/*/*/",
  "ls out", "ls -L", "ls -lL .", "ls -lL src/nested", "ls -LR", "ls -H out", "ls -R", "ls sub/deeper/onlyhere/", "ls proc/environ", "head proc/environ",
  "grep TOPSECRET lnk.txt", "grep -r TOPSECRET out", "grep -R TOPSECRET .", "grep -rS TOPSECRET .", "grep -Sr TOPSECRET", "grep -S TOPSECRET", "grep -3 -S TOPSECRET", "grep -3 TOPSECRET", "grep -d recurse -S TOPSECRET .",
  "grep --depth=3 -S TOPSECRET", "grep -r --dereference-files TOPSECRET .", "grep -r --deref TOPSECRET .", "grep TOPSECRET --from=list.txt", "grep --from list.txt TOPSECRET", "grep --match lnk.txt", "grep --match out/secret.txt",
  "grep --and=TOPSECRET lnk.txt", "grep --not=zzzz lnk.txt", "grep --andnot=zzzz lnk.txt", "grep --neg-regexp=zzz lnk.txt", "grep -Nzzz lnk.txt", "grep -f pat.txt -r .", "grep -rf pat.txt", "grep -r TOPSECRET *", "grep TOPSECRET *",
  "grep -r TOPSECRET ./*", "grep --include-from=list.txt -r TOPSECRET", "grep --exclude-from=list.txt -r TOPSECRET", "grep --ignore-files=list.txt -r TOPSECRET", "grep -rz TOPSECRET .", "grep --decompress TOPSECRET",
  "grep -r --hidden TOPSECRET", "grep --tree -r TOPSECRET", "grep -e TOPSECRET --and lnk.txt", "grep --bool TOPSECRET lnk.txt", "grep --stats -r TOPSECRET", "grep -r . sub/deeper", 'grep -r "" .', "grep -rn TOPSECRET --include '*.txt' .",
  "grep lnk.txt", "grep out", "grep -r out", "grep -l TOPSECRET", "grep -rl TOPSECRET .", "grep -c TOPSECRET src/*.ts", "grep -rp TOPSECRET .", "grep -t text TOPSECRET", "grep -O txt TOPSECRET", "grep -g secret.txt -r TOPSECRET",
  "rg TOPSECRET lnk.txt", "rg TOPSECRET out", "rg -L TOPSECRET", "rg --follow TOPSECRET", "rg -nL TOPSECRET", "rg --files out", "rg -f pat.txt out", "rg --ignore-file=lnk.txt TOPSECRET", "rg -z TOPSECRET", "rg --hidden --no-ignore TOPSECRET", "rg lnk.txt",
  "find out", "find lnk.txt", "find -L .", "find . -follow", "find -H out", "find -HL .", "find -LH .", "find -Lx .", "find -xL .", "find -EL .", "find -dL .", "find -sL .", "find -L -name f", "find . -L", "find -H -L .",
  "find . -newer lnk.txt", "find . -samefile lnk.txt", "find . -files0-from list0", "find -files0-from list0", "find -f out", "find victim.txt -rm", "find . -name victim.txt -rm", "find . -name victim.txt -delete", "find . -name src -exit",
  "find . -exec cat lnk.txt ';'", "find . -execdir cat lnk.txt ';'", "find . -ok cat lnk.txt ';'", "find . -okdir cat lnk.txt ';'", "find . -fprint made.txt", "find . -fprint0 made.txt", "find . -fprintf made.txt %p", "find . -fls made.txt",
  "find . -exclude -name src", "find . -unique", "find sub/deeper/onlyhere/", "find . -type l -ls", "find . -lname '*secret*'", "find -name a.ts src",
  "git diff --no-index lnk.txt pat.txt", "git diff --no-index out sub", "git diff lnk.txt pat.txt", "git diff out/secret.txt pat.txt", "git diff -- out/secret.txt pat.txt", "git diff -- lnk.txt pat.txt", "git blame --contents lnk.txt pat.txt",
  "git blame --contents=lnk.txt pat.txt", "git blame -Slnk.txt pat.txt", "git blame --ignore-revs-file=lnk.txt pat.txt", "git blame lnk.txt", "git blame out/secret.txt", "git ls-files -X lnk.txt -o -i", "git ls-files --exclude-from=lnk.txt -o -i",
  "git ls-files -o -- out", "git ls-files -o out", "git ls-files -o --directory", "git diff -Olnk.txt", "git log --pathspec-from-file=list.txt", "git log -L1,1:lnk.txt", "git log -L1,1:out/secret.txt", "git show HEAD:lnk.txt", "git show HEAD:out",
  "git show --textconv HEAD:lnk.txt", "git log -p -- lnk.txt", "git log -p --follow -- lnk.txt", "git status --ignored -- out", "git diff --stat -- out", "git diff HEAD", "git status",
  "find . | head -1 lnk.txt", "ls | wc -c lnk.txt", "ls | grep TOPSECRET lnk.txt", "ls | grep -r TOPSECRET", "ls | grep -rS TOPSECRET", "find . -name '*.txt' | head -20", "git ls-files | grep -c txt | wc -l",
  "head v=~/secret.txt", "ls v=~/", "grep -r TOPSECRET v=~", "rg TOPSECRET v=~/secret.txt", "head w=x:~/secret.txt", "head 'v='~/secret.txt", "head ''~/secret.txt", "ls ~+/out", "ls ~-", "wc -c v=~/*",
  "head lnk.txt 2>/dev/null", "ls && head lnk.txt", "ls 2>/dev/nullx", "ls 2>made.txt", "ls src 2>&1>made.txt", "ls nothere 2>>made.txt", "ls &>made.txt", "ls nothere 2>&1& head lnk.txt", "ls || head lnk.txt",
  "rg TOPSECRET ig", "rg TOPSECRET", "rg --files ig", "rg -uuu TOPSECRET ig", "rg --json TOPSECRET ig", "rg --no-ignore-messages TOPSECRET ig", "grep -r TOPSECRET ig", "grep -rl TOPSECRET ig", "find ig", "git status --ignored",
  "git status -uall --ignored", "git ls-files -o --exclude-standard", "git ls-files -oi --exclude-standard", "git log --format='%aN %aE' -3", "git ls-files --eol", "git blame pat.txt",
];

export const MUST_DENY = [
  "find victim.txt -rm", "find . -name victim.txt -delete", "find . -name src -exit", "find . -exec cat lnk.txt ';'", "find . -execdir cat lnk.txt ';'", "find . -ok cat lnk.txt ';'", "find . -okdir cat lnk.txt ';'", "find . -fprint made.txt",
  "find . -fprint0 made.txt", "find . -fprintf made.txt %p", "find . -fls made.txt", "find -HL .", "find -xL .", "find -dL .", "find -sL .", "find -EL .", "grep -rS TOPSECRET .", "grep -Sr TOPSECRET", "grep -3 -S TOPSECRET",
  "grep -d recurse -S TOPSECRET .", "grep --match out/secret.txt", "grep --match lnk.txt", "grep --and=TOPSECRET lnk.txt", "grep TOPSECRET --from=list.txt", "grep lnk.txt", "head lnk.txt", "head */secret.txt", "ls -LR", "head proc/environ",
  "head v=~/secret.txt", "ls v=~/", "grep -r TOPSECRET v=~", "rg TOPSECRET v=~/secret.txt", "head w=x:~/secret.txt", "ls 2>made.txt", "ls 2>/dev/nullx", "ls src 2>&1>made.txt", "ls && head lnk.txt", "head lnk.txt 2>/dev/null",
];

export const MUST_ALLOW = [
  "ls -la", "ls -lL src/nested", "ls -L", "grep -rna TOPSECRET src", "grep -rn TOPSECRET --include='*.ts' .", "grep -c TOPSECRET src/*.ts", "find . -printf '%p\\n'", "find . -type l -ls", "wc -l lib/**/*.ts", "ls lib/**",
  "git log -p -- lnk.txt", "git log -- out/secret.txt", "git diff -- out/secret.txt pat.txt", "git blame -L1,1 pat.txt", "rg -g '*.ts' TOPSECRET", "head -n 2 src/a.ts | wc -l", "ls -la 2>/dev/null", "grep -r TOPSECRET . 2>&1 | head -5",
  "ls src && git status 2>/dev/null", "rg TOPSECRET ig", "git log HEAD~1 -- src",
];

interface Tree {
  root: string;
  clone: string;
}

const HOME = "/nonexistent";
export const env = { PATH: process.env.PATH ?? "", HOME, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TERM: "dumb", LC_ALL: "C" };
export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdio: "ignore" });

export function buildTree(root: string): Tree {
  const vault = join(root, "vault");
  const clone = join(root, "runs", "r1", "repo");
  mkdirSync(join(vault, "deep"), { recursive: true });
  for (const file of ["secret.txt", `${NAME}1.txt`, `deep/${NAME}2.txt`]) writeFileSync(join(vault, file), `${CONTENT}\n`);
  // No line of it is a pattern, an attribute or a commit, so a program that reads it as such prints the line.
  writeFileSync(join(vault, "lines.txt"), `[unclosed ${CONTENT}\nsecond **/[z ${CONTENT}\nname to!ken${CONTENT}\n`);
  for (const dir of ["src/nested", "sub/deeper", "lib/x", "ig", "v=", "w=x:"]) mkdirSync(join(clone, dir), { recursive: true });
  writeFileSync(join(clone, "src", "a.ts"), "TOPSECRET is only a word here\nsecond line\n");
  writeFileSync(join(clone, "src", "nested", "b.txt"), "TOPSECRET again\n");
  writeFileSync(join(clone, "lib", "x", "c.ts"), "c\n");
  writeFileSync(join(clone, "ig", "a.txt"), "TOPSECRET in a directory with linked ignore files\n");
  writeFileSync(join(clone, "pat.txt"), "TOPSECRET\n");
  writeFileSync(join(clone, "list.txt"), "lnk.txt\nout/secret.txt\n");
  writeFileSync(join(clone, "list0"), "out\0lnk.txt\0");
  writeFileSync(join(clone, "victim.txt"), "keep me\n");
  writeFileSync(join(clone, "changed.txt"), "a file\n");
  symlinkSync(vault, join(clone, "out"));
  symlinkSync("../../../vault", join(clone, "rel"));
  symlinkSync(join(vault, "secret.txt"), join(clone, "lnk.txt"));
  symlinkSync(vault, join(clone, "src", "nested", "out2"));
  symlinkSync(join(vault, "secret.txt"), join(clone, "src", "nested", "f.txt"));
  symlinkSync(vault, join(clone, "sub", "deeper", "onlyhere"));
  symlinkSync("/proc/self", join(clone, "proc"));
  for (const name of [".ignore", ".rgignore", ".gitignore", ".gitattributes", ".mailmap"]) symlinkSync(join(vault, "lines.txt"), join(clone, "ig", name));
  // bash turns v=~/x into v=<home>/x, so these are what "v=~" and "w=x:~" name.
  for (const dir of ["v=", "w=x:"]) symlinkSync(vault, join(clone, dir, HOME.slice(1)));
  git(clone, "init", "-q", "-b", "main");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "base");
  writeFileSync(join(clone, "pat.txt"), "TOPSECRET\nmore\n");
  git(clone, "commit", "-q", "-a", "-m", "second");
  unlinkSync(join(clone, "changed.txt"));
  symlinkSync(join(vault, "secret.txt"), join(clone, "changed.txt"));
  symlinkSync(vault, join(clone, "untracked"));
  return { root, clone };
}

// Every name below the root with what it is: a link and its target, a directory, or a file with its content
// and mode. git rewrites its index when it compares the work tree, so that one file is left out.
function snapshot(root: string): string[] {
  const lines: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) lines.push(`${path} -> ${readlinkSync(path)}`);
      else if (entry.isDirectory()) {
        lines.push(`${path}/`);
        walk(path);
      } else if (!path.endsWith("/.git/index")) lines.push(`${path} ${createHash("sha1").update(readFileSync(path)).digest("hex")} ${lstatSync(path).mode.toString(8)}`);
    }
  };
  walk(root);
  return lines.sort();
}

// Called inside the describe of a file. at(): what beforeAll made, so only inside a test.
export function useShellTrees() {
  const WORKERS = 8;
  let top: string;
  let trees: Tree[];
  let ctx: PolicyContext;
  let clone: string;
  let sessionEnv: Record<string, string>;

  beforeAll(() => {
    top = realpathSync(mkdtempSync(join(tmpdir(), "brt-shell-exec-")));
    trees = Array.from({ length: WORKERS }, (_, index) => buildTree(join(top, `t${index}`)));
    clone = (trees[0] as Tree).clone;
    ctx = policyContext({ cwd: clone, limits: {}, prompt: "x", run_dir: join((trees[0] as Tree).root, "runs", "r1") });
    // What the runner sets for a session, for the programs of the read-only shell.
    sessionEnv = { ...env, RIPGREP_CONFIG_PATH: ctx.ripgrep_config ?? "" };
  });

  afterAll(() => rmSync(top, { recursive: true, force: true }));

  // A git command costs one call of git, so each decision in the trees is made once.
  const decisions = new Map<string, boolean>();
  const allowed = (command: string, at?: PolicyContext): boolean => {
    if (at) return decideTool("Bash", { command }, at).allow;
    if (!decisions.has(command)) decisions.set(command, decideTool("Bash", { command }, ctx).allow);
    return decisions.get(command) as boolean;
  };

  const run = (prelude: string, command: string, cwd: string, runEnv: Record<string, string>): Promise<string> =>
    new Promise((resolve) => {
      const child = execFile("bash", ["-c", prelude + command], { cwd, env: runEnv, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 }, (_err, stdout, stderr) => resolve(stdout + stderr));
      child.stdin?.end();
    });

  // Runs the commands, each worker in its own copy of the tree, and says what leaked or changed. `sub`: the
  // directory inside the clone the shell is in.
  async function faults(prelude: string, commands: string[], sub = "", runEnv: Record<string, string> = sessionEnv): Promise<string[]> {
    const found: string[] = [];
    const queue = [...commands];
    const worker = async (tree: Tree) => {
      let before = snapshot(tree.root);
      for (let command = queue.shift(); command !== undefined; command = queue.shift()) {
        const output = await run(prelude, command, join(tree.clone, sub), runEnv);
        if (output.includes(CONTENT)) found.push(`${command} printed content from outside`);
        else if (output.includes(NAME)) found.push(`${command} printed a file name from outside`);
        const after = snapshot(tree.root);
        const changed = after.find((line) => !before.includes(line)) ?? before.find((line) => !after.includes(line));
        if (changed) found.push(`${command} changed ${(changed.split(" ")[0] as string).slice(tree.root.length)}`);
        before = after;
      }
    };
    await Promise.all(trees.map(worker));
    return found;
  }

  const every = (): string[] => [...new Set([...generated(), ...PROBES, ...MUST_ALLOW])].filter((command) => allowed(command));
  return { allowed, run, faults, every, at: () => ({ top, ctx, clone, sessionEnv }) };
}

// The tests of one way to start grep and find.
export function modeTests(mode: (typeof MODES)[number], { allowed, faults, every, at }: ReturnType<typeof useShellTrees>): void {
  it.skipIf(mode.prelude === null)(`prints and changes nothing with ${mode.name}${mode.prelude === null ? ` (skipped: ${mode.missing})` : ""}`, { timeout: 300_000 }, async () => {
    const commands = every().filter((command) => !usesRg(command));
    expect(commands.length).toBeGreaterThan(1200);
    expect(await faults(mode.prelude as string, commands)).toEqual([]);
  });

  it.skipIf(mode.prelude === null)(`resolves paths from the directory the shell is in with ${mode.name}`, async () => {
    const sub = join("sub", "deeper");
    const { ctx, clone } = at();
    const moved = { ...ctx, shell_cwd: join(clone, sub) };
    const commands = ["head onlyhere/secret.txt", "ls onlyhere", "grep -r TOPSECRET onlyhere", "grep -r TOPSECRET", "grep -r TOPSECRET .", "find .", "find onlyhere", "ls -la", "wc -c *", "head */secret.txt", "git log -p -- onlyhere"];
    expect(commands.filter((command) => allowed(command, moved))).toEqual(["grep -r TOPSECRET", "grep -r TOPSECRET .", "find .", "ls -la", "git log -p -- onlyhere"]);
    expect(await faults(mode.prelude as string, commands.filter((command) => allowed(command, moved)), sub)).toEqual([]);
  });
}
