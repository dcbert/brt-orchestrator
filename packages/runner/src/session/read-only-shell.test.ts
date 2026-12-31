import { describe, expect, it } from "vitest";
import { decideTool } from "./policy.ts";
import { GIT_INDEX_OPTIONS, MAX_COMMAND_LENGTH, MAX_WORD_LENGTH, OPTIONS, READ_ONLY_COMMANDS, decideShellCommand, readOnlyShellNote, toolsHint } from "./read-only-shell.ts";

const REST = { ripgrep: "quiet" as const, gitConfigProblem: () => undefined, clone: () => null };

describe("read-only shell commands", () => {
  it.each([
    "ls",
    "ls -la src/",
    "pwd",
    "find . -name '*.py' -type f",
    'find tests -name "test_*.py" | head -20',
    "grep -rn 'def main' src",
    'grep -rn "a|b" src | wc -l',
    "rg --files | head",
    "rg -n 'TODO|FIXME' src",
    "git status",
    "git log --oneline -n 10",
    "git diff origin/main -- src/app.py",
    "git log HEAD..origin/feature/GH-12",
    "git diff HEAD...origin/feature/GH-12",
    "git show HEAD:README.md | tail -n 5",
    "git ls-files 'src/*.py'",
    "ls *.md",
    "wc -l src/a.py src/b.py",
    "grep -rn -e Run src",
    "grep -rn -eRun src",
    "grep -m1 -r Run src",
    "rg -tLua token",
    "ls -lw80 src",
    "ls -lL src",
    "ls -la",
    "ls -ltr --color=never src",
    "ls **/a.ts",
    "wc -l src/**/*.ts",
    "head -n 20 a.txt",
    "head -5 a.txt",
    "head -c5 a.txt",
    "tail -n +3 a.txt",
    "tail -5 a.txt",
    "wc -lc a.txt",
    "grep -rn --include=*.ts foo .",
    "grep -rn --include='*.ts' --exclude-dir=node_modules foo .",
    "grep -rna -A2 -B 2 foo src",
    "grep -c foo src/*.ts",
    "grep -rn -e -x src",
    "grep -rn -- -x src",
    "grep --color=never -Fn foo src/a.ts",
    "rg -g '*.ts' foo",
    "rg foo -g '.env*'",
    "rg --glob '*.ts' --type ts -C 2 foo src",
    "rg --files src",
    "rg -uuu --hidden --no-ignore foo",
    "find . -type f -name '*.test.ts'",
    "find . -maxdepth 2 -type d",
    "find . -path ./node_modules -prune -o -print",
    "find . -printf '%p %l'",
    "find -H src -xtype l -ls",
    "find src tests '(' -name a -o -name b ')' '!' -empty",
    "find . -newer a.txt -size +1k -mtime -2",
    "git log --oneline -5",
    "git log -n 5 --pretty=format:%h",
    "git log -p -5 --stat",
    "git log -S/api/v1",
    "git log -S foo --author=x",
    "git log -L1,2:a.txt",
    "git log -- out/x",
    "git diff -U5 -M --stat",
    "git diff HEAD~1 -- src",
    "git diff --name-only --cached",
    "git show --stat HEAD",
    "git blame -L1,2 a.txt",
    "git blame -L 1,2 -w a.txt",
    "git status --porcelain",
    "git status -sb -uno",
    "git ls-files -o --exclude-standard",
    "git ls-files src",
    "git rev-parse --show-toplevel",
    "git rev-parse --abbrev-ref HEAD",
    "pwd -P",
  ])("allows: %s", (command) => {
    expect(decideShellCommand(command)).toEqual({ allow: true });
  });

  it.each([
    ["another program", "rm -rf ."],
    ["another program", "cat /etc/passwd"],
    ["a program by path", "/usr/bin/find ."],
    ["a second command", "ls; rm x"],
    ["a second command", "ls && rm x"],
    ["a second command", "ls || rm x"],
    ["a background command", "ls & rm x"],
    ["a second line", "ls\nrm x"],
    ["a pipe into another program", "ls | xargs rm"],
    ["a pipe into a shell", "git log | sh"],
    ["an empty pipe part", "ls | | wc"],
    ["an output redirection", "ls > out.txt"],
    ["an append redirection", "git log >> out.txt"],
    ["an input redirection", "wc -l < /etc/passwd"],
    ["a command substitution", "ls $(rm x)"],
    ["a command substitution in backticks", "ls `rm x`"],
    ["a command substitution in double quotes", 'ls "$(rm x)"'],
    ["a variable", "ls $HOME"],
    ["a process substitution", "grep x <(rm y)"],
    ["an environment prefix", "GIT_EXTERNAL_DIFF=rm git diff"],
    ["a backslash", "l\\s"],
    ["an ANSI-C string", "ls $'\\x2d'"],
    ["an unclosed quote", "ls 'abc"],
    ["an empty command", "   "],
    ["a wildcard as the program", "l* x"],
    ["find -delete", "find . -name '*.pyc' -delete"],
    ["find -exec", "find . -exec rm {} +"],
    ["find -exec with quoted braces", "find . -exec rm '{}' +"],
    ["find -execdir", "find . -execdir sh -c x +"],
    ["find -ok", "find . -ok rm x +"],
    ["find -fprint", "find . -fprint out.txt"],
    ["find -fprintf", "find . -fprintf out.txt %p"],
    ["find -fls", "find . -fls out.txt"],
    ["a quoted find flag", 'find . "-delete"'],
    ["a find flag from brace expansion", "find . -{delete,print}"],
    ["a find flag from a file name", "find *"],
    ["rg --pre", "rg --pre ./x.sh foo"],
    ["rg --pre=", "rg --pre=./x.sh foo"],
    ["rg --hostname-bin", "rg --hostname-bin ./x.sh foo"],
    ["an rg flag from a file name", "rg foo *"],
    ["git with a writing subcommand", "git commit -m x"],
    ["git push", "git push origin main"],
    ["git checkout", "git checkout ."],
    ["git branch", "git branch new"],
    ["git config before the subcommand", "git -c core.pager=rm log"],
    ["git -C", "git -C /tmp status"],
    ["git -c before a read-only subcommand", "git -c core.fsmonitor=x status"],
    ["git --config-env", "git --config-env=core.fsmonitor=X status"],
    ["git --config-env as two words", "git --config-env core.fsmonitor=X diff"],
    ["git --exec-path", "git --exec-path=/tmp/x status"],
    ["git --git-dir", "git --git-dir=sub/.git log"],
    ["git --work-tree", "git --work-tree=sub status"],
    ["git --no-pager before the subcommand", "git --no-pager log"],
    ["git without a subcommand", "git"],
    ["git diff --output", "git diff --output=x.patch"],
    ["an abbreviated git --output", "git diff --outp=x.patch"],
    ["git log --output", "git log --output x.txt"],
    ["git --ext-diff", "git diff --ext-diff"],
    ["an abbreviated git --ext-diff", "git log -p --ext"],
    ["a git flag from a file name", "git diff *"],
    ["tail -f", "tail -f app.log"],
    ["tail --follow", "tail --follow=name app.log"],
    ["tail -fn5", "tail -fn5 app.log"],
    ["tail -F", "tail -F app.log"],
    ["tail --retry", "tail --retry app.log"],
    ["grep -R, which follows links", "grep -R token src"],
    ["grep -R in a cluster", "grep -nR token src"],
    ["grep --dereference-recursive", "grep --dereference-recursive token src"],
    ["an abbreviated grep --dereference-recursive", "grep --deref token src"],
    ["rg -L, which follows links", "rg -L token src"],
    ["rg --follow", "rg --follow token src"],
    ["find -L", "find -L . -name x"],
    ["find -follow", "find . -follow -name x"],
    ["find -files0-from", "find -files0-from list.txt"],
    ["ls -L", "ls -RL src"],
    ["ls --dereference", "ls -R --dereference src"],
    ["wc --files0-from", "wc --files0-from=list.txt"],
    ["an abbreviated wc --files0-from", "wc --files0=list.txt"],
    ["ls -L with -R", "ls -LR src"],
    ["ls --dereference with --recursive", "ls --recursive --dereference src"],
    ["ugrep -S, which follows links to files", "grep -rS token ."],
    ["ugrep -S in a cluster", "grep -Sr token"],
    ["ugrep -S after a depth", "grep -3 -S token"],
    ["ugrep -S with -d recurse", "grep -d recurse -S token ."],
    ["ugrep --dereference-files", "grep -r --dereference-files token ."],
    ["grep -d", "grep -d recurse token ."],
    ["grep --directories", "grep --directories=recurse token ."],
    ["a depth of ugrep", "grep -3 token"],
    ["ugrep --match, which makes the first word a file", "grep --match src/a.ts"],
    ["ugrep --and", "grep --and=token src/a.ts"],
    ["ugrep --not", "grep --not=token src/a.ts"],
    ["ugrep --andnot", "grep --andnot=token src/a.ts"],
    ["ugrep --from", "grep --from=list.txt token"],
    ["ugrep --from as two words", "grep --from list.txt token"],
    ["ugrep --include-from", "grep --include-from=list.txt -r token"],
    ["grep --exclude-from", "grep --exclude-from=list.txt -r token"],
    ["ugrep --ignore-files", "grep --ignore-files=list.txt -r token"],
    ["ugrep --filter", "grep --filter=cat token"],
    ["ugrep --config", "grep --config=x token"],
    ["ugrep --decompress", "grep --decompress token"],
    ["grep -z", "grep -z token src"],
    ["an abbreviated long option", "grep --recurs token src"],
    ["a long option with its value in the next word", "grep -rn token --include '*.ts' ."],
    ["a value for a flag", "grep --recursive=x token ."],
    ["a number that is not one", "grep -m 1, token src"],
    ["an option that is not known", "grep --stats -r token"],
    ["a wildcard in a short option", "ls -?"],
    ["a wildcard as the value of -g", "rg -g *.ts token"],
    ["a wildcard before =", "grep --incl*=x token"],
    ["a wildcard in a file option", "grep --file=*.txt src"],
    ["bfs -rm", "find victim.txt -rm"],
    ["bfs -rm after a test", "find . -name victim.txt -rm"],
    ["bfs -exit", "find . -name src -exit"],
    ["find -okdir", "find . -okdir rm x +"],
    ["find -fprint0", "find . -fprint0 out.txt"],
    ["bfs -f", "find -f src"],
    ["bfs -exclude", "find . -exclude -name src"],
    ["bfs -unique", "find . -unique"],
    ["bfs -HL", "find -HL ."],
    ["bfs -LH", "find -LH ."],
    ["bfs -xL", "find -xL ."],
    ["bfs -Lx", "find -Lx ."],
    ["bfs -dL", "find -dL ."],
    ["bfs -sL", "find -sL ."],
    ["bfs -EL", "find -EL ."],
    ["find -L after the path", "find . -L"],
    ["find -H -L", "find -H -L ."],
    ["a start path after the expression", "find -name x src"],
    ["bfs -depth with a number", "find . -depth 2"],
    ["find --version", "find --version"],
    ["a find word without its value", "find . -name"],
    ["git diff --no-index", "git diff --no-index a b"],
    ["git diff -O", "git diff -Oorder.txt"],
    ["git blame --contents", "git blame --contents x.txt src/a.ts"],
    ["git blame -S", "git blame -S revs src/a.ts"],
    ["git blame --ignore-revs-file", "git blame --ignore-revs-file=revs src/a.ts"],
    ["git ls-files -X", "git ls-files -X x.txt -o -i"],
    ["git log --pathspec-from-file", "git log --pathspec-from-file=x.txt"],
    ["git show --textconv", "git show --textconv HEAD:a.txt"],
    ["a git long option with its value in the next word", "git log --format %H"],
    ["wc --files0-from as two words", "wc --files0-from list.txt"],
    ["pwd with an option that is not known", "pwd -x"],
    ["rg --search-zip", "rg -z token"],
    ["rg --ignore-file", "rg --ignore-file=x token"],
    ["rg -r", "rg -r x token"],
  ])("denies %s: %s", (_name, command) => {
    expect(decideShellCommand(command).allow).toBe(false);
  });

  it("says why", () => {
    expect(decideShellCommand("rm x")).toMatchObject({ reason: expect.stringContaining("rm is not one of") });
    expect(decideShellCommand("find . -delete")).toMatchObject({ reason: "find -delete is not allowed: this shell only reads" });
  });

  it("names the way out for every refused character", () => {
    const reason = (command: string) => (decideShellCommand(command) as { reason: string }).reason;
    const oneByOne = "run the commands one by one, each in its own Bash call (| and && between allowed commands are fine)";
    expect(reason("ls; ls src")).toBe(`the command has ";" outside quotes; ${oneByOne}`);
    expect(reason("ls & ls")).toBe(`the command has "&" outside quotes; ${oneByOne}`);
    expect(reason("ls || ls")).toBe(`the command has "||"; ${oneByOne}`);
    expect(reason("ls\nls")).toBe(`the command has a line break outside quotes; ${oneByOne}`);
    expect(reason('ls "a\\.ts"')).toBe('the command has "\\" inside double quotes, where the shell gives it a meaning; use single quotes around the word, where every character is plain text');
    expect(reason('grep -n "TODO!" a.ts')).toContain('"!" inside double quotes');
    expect(reason('grep -rn "${" src')).toContain("use single quotes around the word");
    expect(reason("git show HEAD@{1}")).toBe(`the command has "{" outside quotes; put the word in single quotes to use it as plain text, for example 'HEAD@{1}'`);
    expect(reason("grep a\\.b src")).toContain("for example grep 'a\\.b'");
    expect(reason("ls > out.txt")).toBe('the command has ">" outside quotes; this shell only reads: leave the redirection out (2>/dev/null and 2>&1 are fine)');
    expect(reason("ls 2> err.txt")).toContain("a redirection that is not 2>/dev/null or 2>&1");
    expect(reason("wc -l < a.txt")).toContain("give the file as an argument of the command");
    expect(reason("ls $HOME")).toContain("write the value itself");
    expect(reason("ls `pwd`")).toContain("no command substitution");
    expect(reason("ls 'abc")).toBe("the command has a quote that is not closed; close it with '");
    expect(reason("ls |")).toBe("the command ends after | or &&; write a command after it");
    expect(reason("| ls")).toContain("nothing before |");
    expect(reason("ls ~/x")).toBe('the command has "~" where the shell would put a home directory; write the path from the cwd (a revision such as HEAD~2 is fine), or put the word in single quotes to use it as plain text');
  });

  it.each([
    "git show 'HEAD@{1}'",
    "grep -n '\\.ts\"' package.json",
    "grep -rn 'TODO\\|FIXME' src",
    "grep -n 'TODO!' a.ts",
    "grep -rn '${' src",
    "ls src 2>/dev/null",
    "ls src 2>&1 | head",
    "grep -rn x src 2>/dev/null | wc -l",
    "ls 2>/dev/null src",
    "ls src && ls docs",
    "ls src 2>&1&& git status 2>/dev/null",
    "git log HEAD~3 && git diff HEAD^~2 main~1",
    "ls | head && pwd",
  ])("allows: %s", (command) => {
    expect(decideShellCommand(command)).toEqual({ allow: true });
  });

  it.each([
    ["a file after 2>", "ls 2>err.txt"],
    ["a file that starts like /dev/null", "ls 2>/dev/nullx"],
    ["a longer file descriptor", "ls 2>&10"],
    ["a second redirection glued on", "ls 2>&1>x"],
    ["an append", "ls 2>>/dev/null"],
    ["another file descriptor", "ls 1>/dev/null"],
    ["a descriptor of two digits", "ls 12>/dev/null"],
    ["a word that only ends in 2", "ls x2>/dev/null"],
    ["a quoted 2", "ls '2'>/dev/null"],
    ["a redirection of both", "ls &>/dev/null"],
    ["a background job after a redirection", "ls 2>&1& ls"],
    ["a command that is not allowed after &&", "ls && rm x"],
    ["nothing after &&", "ls &&"],
    ["nothing before &&", "&& ls"],
    ["|&", "ls |& head"],
    ["a home directory after =", "head v=~/secret.txt"],
    ["a home directory after = alone", "grep -r M v=~"],
    ["a home directory after :", "head w=x:~/secret.txt"],
    ["a home directory after a quoted =", "head 'v='~/secret.txt"],
    ["a home directory after an empty quote", "head ''~/x"],
    ["the directory before", "ls ~-"],
    ["the cwd as ~+", "ls ~+/x"],
    ["the home of a user", "ls ~root"],
    ["a home directory in an option value", "grep --file=~/x src"],
    ["a home directory after a slash", "ls src/~"],
    ["a quoted home directory", "ls '~/x'"],
  ])("denies %s: %s", (_name, command) => {
    expect(decideShellCommand(command).allow).toBe(false);
  });

  it("denies a long command and a long word quickly", () => {
    const started = performance.now();
    expect(decideShellCommand(`ls ${"a/".repeat(20_000)}`)).toMatchObject({ reason: `the command is longer than ${MAX_COMMAND_LENGTH} characters; run a shorter one` });
    expect(decideShellCommand(`ls ${"a/".repeat(3000)}`)).toMatchObject({ reason: `the command has a word longer than ${MAX_WORD_LENGTH} characters; use a shorter path or pattern` });
    expect(decideShellCommand(`ls ${"a".repeat(MAX_WORD_LENGTH)}`)).toEqual({ allow: true });
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("needs --no-ignore-messages for rg when the session has no ripgrep config, and asks about the git config", () => {
    const paths = { readable: () => true, exists: () => false, entries: () => null, ripgrep: "none" as const, gitConfigProblem: () => "the git config key x names the file y", clone: () => null };
    expect(decideShellCommand("rg foo src", paths)).toMatchObject({ reason: expect.stringContaining("add --no-ignore-messages") });
    expect(decideShellCommand("ls | rg foo", paths).allow).toBe(false);
    expect(decideShellCommand("rg --no-ignore-messages foo src", paths)).toEqual({ allow: true });
    expect(decideShellCommand("rg --no-ignore-messages foo src", { ...paths, ripgrep: "changed" })).toMatchObject({ allow: false, reason: expect.stringMatching(/use grep -r$/) });
    expect(decideShellCommand("rg --no-ignore-messages foo src", { ...paths, ripgrep: "changed", tools: ["Read", "Grep"] })).toMatchObject({ allow: false, reason: expect.stringContaining("use grep -r or the Grep tool") });
    expect(decideShellCommand("git blame a.ts", paths)).toEqual({ allow: false, reason: "git blame: the git config key x names the file y" });
    expect(decideShellCommand("git log", paths).allow).toBe(false);
    expect(decideShellCommand("git stash", paths)).toMatchObject({ reason: expect.stringContaining("the first word after git") });
  });
});

describe("git -C in the read-only shell", () => {
  // Seen from the top folder, lnk.txt is a plain name; inside the clone it is a link that leads out.
  const inClone = { ...REST, readable: (path: string) => path !== "lnk.txt", exists: () => false, entries: () => null, gitConfigProblem: () => undefined as string | undefined };
  const paths = { ...REST, readable: (path: string) => !path.startsWith("/"), exists: () => false, entries: () => null, clone: (path: string) => (path === "api" ? inClone : null) };

  it("allows the commands the implement prompt gives to read a run branch that was already on the remote", () => {
    const nested = { ...paths, clone: (path: string) => (path === "apps/web" ? inClone : null) };
    for (const command of ["git -C apps/web log HEAD..origin/feature/GH-12", "git -C apps/web diff HEAD...origin/feature/GH-12"]) {
      expect(decideShellCommand(command, nested), command).toEqual({ allow: true });
    }
  });

  it("checks the words after the directory as a plain git command in that clone", () => {
    for (const command of ["git -C api log --oneline -n 5", "git -C api diff HEAD -- src/a.ts", "git -C api status", "git -C api show HEAD:lnk.txt | head -5", "ls && git -C api rev-parse HEAD"]) {
      expect(decideShellCommand(command, paths), command).toEqual({ allow: true });
    }
    expect(decideShellCommand("git diff lnk.txt a.txt", paths)).toEqual({ allow: true });
    expect(decideShellCommand("git -C api diff lnk.txt a.txt", paths)).toMatchObject({ allow: false, reason: expect.stringContaining("git diff: the path lnk.txt is outside the run directory") });
    expect(decideShellCommand("git -C api log --output=x", paths)).toMatchObject({ allow: false, reason: "git log --output is not allowed: this shell only reads; the diff is printed" });
    expect(decideShellCommand("git -C api diff *", paths)).toMatchObject({ allow: false, reason: expect.stringContaining("unquoted wildcard") });
    expect(decideShellCommand("git -C api blame a.ts", { ...paths, clone: () => ({ ...inClone, gitConfigProblem: () => "the config is odd" }) })).toEqual({ allow: false, reason: "git blame: the config is odd" });
  });

  it.each([
    ["git -C other status", "git -C other is not allowed: other is not the top folder of a clone of this run"],
    ["git -C /state/runs/r1/ws/api status", "git -C: the path /state/runs/r1/ws/api is outside the run directory"],
    ["git -C ../api status", 'git -C: the path ../api has a ".." segment'],
    ["git -C api/.. status", 'has a ".." segment'],
    ["git -C a* status", "git -C a* has an unquoted wildcard"],
    ["git -C", "git -C needs a directory"],
    ["git -C '' status", "git -C needs a directory"],
    ["git -C api", "git -C api is not allowed; the word after git -C api must be one of: log, show, diff, status, ls-files, blame, rev-parse"],
    ["git -C api commit -m x", "git -C api commit is not allowed"],
    ["git -C api -C api status", "git -C api -C is not allowed"],
    ["git -C api -c core.pager=x log", "git -C api -c is not allowed"],
    ["git -C api --git-dir=.git log", "git -C api --git-dir=.git is not allowed"],
    ["git -C api --work-tree=. status", "git -C api --work-tree=. is not allowed"],
    ["git -C api --exec-path=x status", "git -C api --exec-path=x is not allowed"],
    ["git -C api --namespace=x log", "git -C api --namespace=x is not allowed"],
    ["git -c core.pager=x -C api log", "git -c is not allowed"],
    ["git --git-dir=api/.git -C api log", "git --git-dir=api/.git is not allowed"],
    ["git -Capi log", "git -Capi is not allowed"],
  ])("denies %s", (command, reason) => {
    expect(decideShellCommand(command, paths)).toMatchObject({ allow: false, reason: expect.stringContaining(reason) });
  });

  it("denies every directory without a file system, and the commands of the index also where they are allowed", () => {
    expect(decideShellCommand("git -C api status")).toMatchObject({ allow: false, reason: expect.stringContaining("is not the top folder of a clone of this run") });
    for (const command of ["git -C api add -A", "git -C api restore a.ts", "git -C api stash"]) {
      expect(decideShellCommand(command, paths, { git_index: true }), command).toMatchObject({ allow: false, reason: expect.stringContaining("must be one of: log, show, diff, status, ls-files, blame, rev-parse") });
    }
    expect(decideShellCommand("git add -A", paths, { git_index: true })).toEqual({ allow: true });
  });
});

describe("paths in read-only shell commands", () => {
  const run = "/state/runs/r1";
  const readable = (path: string) => !path.startsWith("/") || path === run || path.startsWith(`${run}/`);
  const decide = (command: string) => decideShellCommand(command, { ...REST, readable, exists: () => false, entries: () => null });

  it.each([
    "head src/a.ts",
    "ls -la",
    "grep -rn token src",
    "rg -n '/api/runs' src",
    'grep -rn "/api/runs" src',
    "grep -e /api/runs -rn src",
    "rg --regexp=/api src",
    "git show HEAD:README.md",
    "git diff main..HEAD -- src",
    "git log HEAD~3",
    `ls ${run}/solar/src`,
    `head ${run}/CLAUDE.md`,
    `grep -rn x ${run}/solar`,
  ])("allows: %s", (command) => {
    expect(decide(command)).toEqual({ allow: true });
  });

  it.each([
    ["a file outside", "head /etc/passwd"],
    ["a directory outside after the pattern", "grep -r token /home/x/.config"],
    ["the root", "find / -name x"],
    ["a relative escape", "ls ../../.."],
    ["a .. inside a path", "head src/../../x"],
    ["a home directory", "rg x ~/.ssh"],
    ["a home directory alone", "ls ~"],
    ["a path after =", "git diff --no-index --relative=/etc a"],
    ["git diff --no-index outside", "git diff --no-index /etc/passwd a"],
    ["a path glued to a short option", "git diff -O/etc/passwd"],
    ["git blame --contents", "git blame --contents /etc/shadow x"],
    ["another run", "ls /state/runs/r2/solar"],
    ["a sibling with the same prefix", "ls /state/runs/r1-evil"],
    ["a file read by grep -f", "grep -f /etc/passwd x src"],
    ["the pattern file of rg as a glued option", "rg -f/etc/passwd src"],
    ["rg --files", "rg --files /etc"],
    ["rg --ignore-file", "rg --ignore-file /etc/passwd x src"],
    ["an abbreviated grep --file", "grep --fil=/etc/passwd src"],
    ["a file named after -e", "grep -e x /etc/passwd"],
    ["an unquoted glob as the pattern", "grep /e* src"],
    ["a path in a pipeline", "ls | grep -f /etc/passwd"],
  ])("denies %s: %s", (_name, command) => {
    expect(decide(command).allow).toBe(false);
  });

  it("denies every absolute path when nothing is readable, and says why", () => {
    expect(decideShellCommand(`ls ${run}`).allow).toBe(false);
    expect(decide("head /etc/passwd")).toEqual({
      allow: false,
      reason: "head: the path /etc/passwd is outside the run directory, or a link in it leads out; read only files of the run",
    });
    expect(decide("ls ../x")).toEqual({ allow: false, reason: 'ls: the path ../x has a ".." segment; write the path from the cwd without ".."' });
    expect(decide("rg x '~/.ssh'")).toMatchObject({ reason: "rg: the path ~/.ssh is in a home directory; read only inside the run directory" });
  });
});

describe("wildcards in dot segments", () => {
  it.each(["head .?/.?/x/s.txt", "ls .?/.?/", "head .*/.*/r2/s.txt", "grep -r SECRET .?/.?/", "ls .[.]/x"])("denies %s", (command) => {
    expect(decideShellCommand(command).allow).toBe(false);
  });

  it.each(["ls .github", "head .gitignore", "ls src/*.ts"])("still allows %s", (command) => {
    expect(decideShellCommand(command).allow).toBe(true);
  });
});

describe("paths that resolve outside", () => {
  // A fake clone: "out" and "s" are links that leave the run directory, "in" is a link that stays inside.
  const outside = new Set(["out", "s", "docs/out", ".hidden"]);
  const leaves = (path: string) => path.startsWith("/") || path.split("/").some((_, i, all) => outside.has(all.slice(0, i + 1).join("/").replace(/^\.\//, "")));
  const names: Record<string, string[]> = { ".": ["src", "out", "s", "in", "README.md", ".hidden"], "./src": ["a.ts"], "./docs": ["out", "a.md"], "./in": ["b.ts"] };
  const seen: string[] = [];
  const decide = (command: string) =>
    decideShellCommand(command, {
      ...REST,
      readable: (path) => {
        seen.push(path);
        return !leaves(path);
      },
      exists: (path) => path === "/abs/secret" || path === "src" || (!path.startsWith("/") && leaves(path)),
      entries: (directory) => names[directory]?.map((name) => ({ name, directory: Object.hasOwn(names, `${directory}/${name}`) && !outside.has(name) && name !== "in" })) ?? null,
    });

  it.each([
    "head in/b.ts",
    "ls src/*.ts",
    "wc -l docs/*.md",
    "grep -rn token in src",
    "grep -f in/b.ts src",
    "git log -L1,5:src/a.ts",
    "git show HEAD:out/x",
    "git log -- out/x",
    "git diff HEAD -- out/x src",
    "grep -e /abs/secret src",
    "grep src src",
    "grep /api/users src",
    "git log main..HEAD",
    "head R*.md",
  ])("allows: %s", (command) => {
    expect(decide(command)).toEqual({ allow: true });
  });

  it.each([
    "head out/secret.txt",
    "head s",
    "tail -n 3 out/secret.txt",
    "wc -l out/secret.txt",
    "ls out",
    "ls -la out/",
    "grep token out/secret.txt",
    "grep -rn token out",
    "grep -f out/patterns src",
    "grep -fs src",
    "grep --file=out/patterns src",
    "grep --exclude-from=out/x token src",
    "rg token out",
    "rg -fs src",
    "rg --ignore-file out/x token src",
    "rg --files out",
    "find out -name x",
    "find . -newer out/x",
    "git diff --no-index out/a src/a.ts",
    "git diff -Oin",
    "git diff out/x src/a.ts",
    "git log out/x",
    "grep /abs/secret src",
    "rg out src",
    "head ./*",
    "git blame --contents out/x src/a.ts",
    "git blame --contents=s src/a.ts",
    "git log --ignore-revs-file=out/x",
    "git ls-files -X out/x",
    "head *",
    "head */secret.txt",
    "wc -l docs/*",
    "ls */",
    "grep token s*",
    "head 's'*",
    "head .h*",
    "ls src | grep -f out/x",
  ])("denies: %s", (command) => {
    expect(decide(command).allow).toBe(false);
  });

  it("checks every word, relative or not", () => {
    seen.length = 0;
    decide("head -n5 src/a.ts");
    expect(seen).toContain("src/a.ts");
    expect(decide("head out/secret.txt")).toMatchObject({ reason: expect.stringContaining("head: the path out/secret.txt is outside the run directory, or a link in it leads out") });
    expect(decide("head */secret.txt")).toEqual({
      allow: false,
      reason: "head: the wildcard */secret.txt can match ./out, which is outside the run directory; name the files you want",
    });
    expect(decide("grep /abs/secret src")).toMatchObject({ reason: expect.stringContaining("give a pattern that looks like a path with -e") });
    expect(decide("git log -- /abs/x")).toMatchObject({ allow: false });
    expect(decide("git log -- src/../x")).toMatchObject({ allow: false });
  });

  it("gives the way out with every denied option", () => {
    const reason = (command: string) => (decide(command) as { reason: string }).reason;
    expect(reason("grep -R x src")).toBe("grep -R is not allowed: it follows links, which can lead out of the run directory; use -r");
    expect(reason("rg -L x")).toBe("rg -L is not allowed: it follows links, which can lead out of the run directory; leave it out");
    expect(reason("find -L . -name x")).toContain("leave it out and give a start path inside the run directory");
    expect(reason("ls -RL src")).toContain("use one of the two");
    expect(reason("tail -f a.log")).toContain("run tail again later");
    expect(reason("grep -rn x --include '*.ts' .")).toBe("grep --include needs a value in the same word; write --include=VALUE");
    expect(reason("grep -K x")).toMatch(/^grep -K is not an option this shell knows; use only: -i -n -r .* --include=VALUE/);
    expect(reason("find . -frobnicate")).toMatch(/^find -frobnicate is not a word this shell knows; use only: -H -P .* -name /);
    expect(reason("rg foo *")).toBe("rg * has an unquoted wildcard; give a directory and select files with -g '*'");
    expect(reason("git diff *")).toContain("put it in quotes");
    expect(reason("git stash")).toContain("the first word after git must be one of: log, show, diff, status, ls-files, blame, rev-parse");
  });

  it("checks a wildcard at any depth, and a name that would be an option", () => {
    const fs: Record<string, [string, boolean][]> = { ".": [["src", true], [".git", true], ["in", false]], "./src": [["deep", true], ["a.ts", false]], "./src/deep": [["out", false]], "./.git": [["out", false]], "./in": [["out", false]] };
    const paths = (dash: boolean) => ({
      ...REST,
      readable: (path: string) => !path.endsWith("/out"),
      exists: () => true,
      entries: (directory: string) => [...(fs[directory] ?? []), ...(dash && directory === "." ? [["-R", false] as [string, boolean]] : [])].map(([name, dir]) => ({ name, directory: dir })),
    });
    expect(decideShellCommand("ls src/**/a.ts", paths(false))).toMatchObject({ reason: expect.stringContaining("can match ./src/deep/out, which is outside") });
    expect(decideShellCommand("ls **/a.ts", paths(false))).toMatchObject({ reason: expect.stringContaining("can match ./.git/out, which is outside") });
    expect(decideShellCommand("ls src/*.ts", paths(false))).toEqual({ allow: true });
    expect(decideShellCommand("grep x *", paths(true))).toMatchObject({ reason: expect.stringContaining("can match -R, which the command would read as an option; write ./*") });
    expect(decideShellCommand("grep x **/a.ts", paths(true))).toMatchObject({ reason: expect.stringContaining("write ./**/a.ts") });
    expect(decideShellCommand("grep x ./*", paths(true))).toEqual({ allow: true });
  });

  it("does not expand a wildcard without a file system, and denies one that matches too much", () => {
    expect(decideShellCommand("head */a.ts").allow).toBe(true);
    const many = Array.from({ length: 6000 }, (_, i) => `f${i}`);
    expect(decideShellCommand("head */a.ts", { ...REST, readable: () => true, exists: () => true, entries: () => many.map((name) => ({ name, directory: false })) })).toMatchObject({ allow: false, reason: expect.stringContaining("too many") });
  });
});

describe("a backslash in double quotes", () => {
  it.each([
    'grep -rn "a\\|b" src',
    'grep -n "\\.ts" a.json',
    'grep -rnE "foo\\(bar\\)" src',
    'grep -rn -e "a\\|b" -e "c\\.d" src',
    'rg -n "a\\.b|c\\d" src',
    'rg --no-heading -e "\\bword\\b" src',
    'ls | grep "\\.ts"',
    'git ls-files | rg "\\.md"',
    `grep -rn "it\\'s" src`,
  ])("is plain text for grep and rg: %s", (command) => {
    expect(decideShellCommand(command)).toEqual({ allow: true });
  });

  // bash drops the backslash in these, or reads on past the quote, so the word is not the text that was checked.
  it.each([
    ["an escaped variable", 'grep -rn "a\\$HOME" src', '"\\" inside double quotes'],
    ["a variable after an allowed backslash", 'grep -rn "a\\|$HOME" src', '"$" inside double quotes'],
    ["a command substitution", 'grep -rn "a\\|$(id)" src', '"$" inside double quotes'],
    ["a backtick", 'grep -rn "a\\|`id`" src', '"`" inside double quotes'],
    ["an escaped backtick", 'grep -rn "a\\`id\\`" src', '"\\" inside double quotes'],
    ["a history mark", 'grep -rn "a\\|b!" src', '"!" inside double quotes'],
    ["an escaped history mark", 'grep -rn "a\\!" src', '"\\" inside double quotes'],
    ["an escaped quote", 'grep -rn "a\\" src; rm -rf x "', '"\\" inside double quotes'],
    ["an escaped quote before a second command", 'grep -rn "a\\" src && rm x', '"\\" inside double quotes'],
    ["an escaped backslash", 'grep -rn "a\\\\|b" src', '"\\" inside double quotes'],
    ["a backslash before a line break", 'grep -rn "a\\\nb" src', '"\\" inside double quotes'],
    ["a backslash at the end of the command", 'grep -rn "a\\', '"\\" inside double quotes'],
    ["another program", 'ls "a\\|b"', '"\\" inside double quotes'],
    ["find", 'find . -name "a\\.ts"', '"\\" inside double quotes'],
    ["git log", 'git log --grep="a\\|b"', '"\\" inside double quotes'],
    ["the program after a pipe", 'grep -rn x src | head "a\\b"', '"\\" inside double quotes'],
    ["the name of the program", '"gr\\ep" x src', '"\\" inside double quotes'],
    ["a backslash outside quotes", "grep -rn a\\|b src", '"\\" outside quotes'],
  ])("is still denied for %s", (_name, command, part) => {
    const decision = decideShellCommand(command);
    expect(decision).toMatchObject({ allow: false, reason: expect.stringContaining(part) });
    expect((decision as { reason: string }).reason).toContain("single quotes");
  });

  it("keeps the backslash in the word, so a path is checked as bash passes it", () => {
    const seen: string[] = [];
    const paths = { ...REST, readable: (path: string) => (seen.push(path), true), exists: () => true, entries: () => [] };
    expect(decideShellCommand('grep -n x "dir\\name/a.ts"', paths)).toEqual({ allow: true });
    expect(seen).toContain("dir\\name/a.ts");
    expect(decideShellCommand('grep -n x "..\\/../a.ts"', { ...paths, readable: () => false }).allow).toBe(false);
  });
});

describe("the tools a denial names", () => {
  const paths = { ...REST, readable: () => true, exists: () => true, entries: () => [] };

  it("names only the tools the session has", () => {
    expect(toolsHint(undefined)).toBeNull();
    expect(toolsHint(["Bash", "Edit"])).toBeNull();
    expect(toolsHint(["Bash", "Read"])).toBe("the Read tool");
    expect(toolsHint(["Glob", "Read"])).toBe("the Read and Glob tools");
    expect(toolsHint(["Read", "Grep", "Glob", "Bash"])).toBe("the Read, Grep and Glob tools");
  });

  it("offers no tool for another program when the tools are not known", () => {
    const allowed = READ_ONLY_COMMANDS.join(", ");
    expect(decideShellCommand("cat a.ts")).toEqual({ allow: false, reason: `cat is not one of ${allowed}; use one of these` });
    expect(decideShellCommand("cat a.ts", { ...paths, tools: ["Bash", "Read", "Write"] })).toEqual({ allow: false, reason: `cat is not one of ${allowed}; use one of these or the Read tool` });
    expect(decideShellCommand("cat a.ts", { ...paths, tools: ["Read", "Grep", "Glob"] })).toEqual({ allow: false, reason: `cat is not one of ${allowed}; use one of these or the Read, Grep and Glob tools` });
  });

  it("names no tool in a reason when the session does not have it", () => {
    const many = { ...paths, entries: () => Array.from({ length: 6000 }, (_, at) => ({ name: `f${at}.ts`, directory: false })) };
    const reasonOf = (command: string, with_: object) => (decideShellCommand(command, with_ as typeof paths) as { reason: string }).reason;
    expect(reasonOf("ls *.ts", many)).toMatch(/too many to check; name a smaller directory$/);
    expect(reasonOf("ls *.ts", { ...many, tools: ["Glob"] })).toMatch(/name a smaller directory or use the Glob tool$/);
    expect(reasonOf("git diff --no-index a b", paths)).not.toMatch(/\btool\b/);
  });
});

describe("the note on the shell in the first prompt", () => {
  const backticked = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1] as string);

  it("says what the shell accepts, in a few lines", () => {
    const note = readOnlyShellNote();
    expect(note.split("\n")).toHaveLength(6);
    expect(note).toMatch(/^Bash is a read-only shell\./);
    expect(note).toContain("single quotes");
    expect(note).toContain("One command per call");
    expect(note).toContain("No `cd`");
    expect(note).not.toContain("git -C");
    expect(readOnlyShellNote({ commands: true })).toMatch(/^For every other command, Bash is a read-only shell\./);
  });

  it("names every program and git subcommand of the shell, and no other", () => {
    const programs = (note: string): string[] => backticked((note.split("\n")[1] as string).split(". ")[0] as string);
    const git = Object.keys(OPTIONS).filter((name) => name.startsWith("git ")).map((name) => name.slice(4));
    expect(programs(readOnlyShellNote()).sort()).toEqual([...READ_ONLY_COMMANDS, ...git].sort());
    const index = [...new Set(Object.keys(GIT_INDEX_OPTIONS).map((name) => name.split(" ")[1] as string))];
    expect(programs(readOnlyShellNote({ git_index: true })).sort()).toEqual([...READ_ONLY_COMMANDS, ...git, ...index].sort());
    for (const name of READ_ONLY_COMMANDS.filter((program) => program !== "git" && program !== "find")) expect(decideShellCommand(`${name} -x-not-an-option`), name).toMatchObject({ reason: expect.stringContaining("is not an option this shell knows") });
    for (const sub of git) expect(decideShellCommand(`git ${sub}`), sub).toEqual({ allow: true });
    for (const sub of index) expect(decideShellCommand(`git ${sub} --not-an-option`, undefined, { git_index: true }), sub).toMatchObject({ reason: expect.stringContaining("is not an option this shell knows") });
  });

  it("names common programs that the shell denies, and what the policy allows in their place", () => {
    const line = readOnlyShellNote().split("\n").find((text) => text.startsWith("- Not here: ")) as string;
    const [denied, instead] = line.split(". Read a file") as [string, string];
    expect(backticked(denied)).toEqual(["cat", "sed", "od", "diff"]);
    for (const name of backticked(denied)) expect(decideShellCommand(`${name} a.txt`), name).toMatchObject({ allow: false, reason: expect.stringContaining(`${name} is not one of`) });
    expect(instead).toContain("with the Read tool");
    expect(decideTool("Read", { file_path: "/run/a.txt" }).allow).toBe(true);
    expect(backticked(instead)).toEqual(["git show <commit>:<path>", "git diff"]);
    for (const command of backticked(instead)) expect(decideShellCommand(command.replace("<commit>", "HEAD~1").replace("<path>", "src/a.ts")), command).toEqual({ allow: true });
  });

  it("gives examples that the shell accepts, and names forms that it denies", () => {
    const note = readOnlyShellNote({ clones: true });
    for (const example of ["grep -rn 'a\\|b' src", 'grep -rn "a\\|b" src', "ls src | head -5", "ls src && pwd", "ls src 2>/dev/null", "ls src 2>&1"]) expect(decideShellCommand(example), example).toEqual({ allow: true });
    expect(note).toContain("`grep -rn 'a\\|b' src`");
    expect(note).toContain('`"a\\|b"`');
    for (const denied of ["ls; pwd", "ls || pwd", "ls & pwd", "ls $(pwd)", "ls $HOME", "ls > out", "cd src", "ls ../x", 'grep "a$b" src', 'grep "a`b`" src', 'grep "a!" src']) expect(decideShellCommand(denied).allow, denied).toBe(false);
    for (const word of ["`;`", "`||`", "`&`", "`$(...)`", "variables", "redirections", "`2>/dev/null`", "`2>&1`", "`$`", "a backtick", "`!`", "`..`"]) expect(note, word).toContain(word);
  });

  it("names git -C only for a run with one clone per repository", () => {
    expect(readOnlyShellNote({ clones: true }).split("\n").at(-1)).toBe("- `git -C <clone>` takes the top folder of a clone and then a git subcommand that reads.");
    expect(readOnlyShellNote({ clones: true }).split("\n")).toHaveLength(7);
    expect(readOnlyShellNote({ git_index: true, commands: true })).not.toContain("git -C");
  });
});
