import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GATE_TEMPLATES, newRepoCommand } from "@brt/protocol";
import { repoRoot } from "@brt/testkit/sources";
import { readGateTemplate } from "./gate-templates.ts";
import { STARTER_FILES, newRepo, readStarter, type NewRepoOptions } from "./new-repo.ts";

const CHECKOUT = repoRoot;
const STARTERS = fileURLToPath(new URL("./starters/", import.meta.url));
const REAL_PATH = process.env.PATH ?? "";
const REAL_GIT = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const IDENTITY = "[user]\n\tname = A Person\n\temail = person@example.com\n";
const WORKFLOW = 'DEFAULT_BRANCH="main"\nFORGE="github"\nFORGE_HOST="github.com"\nREPOS=(\n  "old-dir|old|example/old"\n)\n';
// As the kit's loader: WORKSPACE_ROOT and REPOS of the file.
const LIB = `wf_load() { source "$1/workflow.env"; }\nwf_repos() { local e p a j; for e in "\${REPOS[@]}"; do IFS='|' read -r p a j <<<"$e"; printf '%s\\t%s\\t%s\\n' "$p" "$a" "$j"; done; }\n`;

let root: string;
let ws: string;
let home: string;
let bin: string;
let log: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "brt-new-repo-")));
  ws = join(root, "ws");
  home = join(root, "home");
  bin = join(root, "bin");
  log = join(root, "calls.log");
  for (const dir of [join(ws, "agent-docs"), home, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), IDENTITY);
  writeFileSync(join(ws, "agent-docs", "workflow.env"), WORKFLOW);
  writeFileSync(log, "");
  tool("git", `echo "git $*" >> '${log}'\nexec '${REAL_GIT}' "$@"`);
  for (const name of ["gh", "glab"]) tool(name, `echo "${name} $*" >> '${log}'`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function tool(name: string, script: string, dir = bin): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/bash\n${script}\n`);
  chmodSync(join(dir, name), 0o755);
}
const env = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: `${bin}:${REAL_PATH}`, HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...over });
const make = (over: Partial<NewRepoOptions> = {}) =>
  newRepo({ alias: "shop", project: "example/shop", template: "node-npm", workspace_root: ws, repos: new Map([["old", join(ws, "old-dir")]]), repos_from_env: false, env: env(), ...over });
const git = (cwd: string, ...args: string[]): string => execFileSync(REAL_GIT, args, { cwd, env: env(), encoding: "utf8" }).trim();
const calls = (): string[] => readFileSync(log, "utf8").split("\n").filter(Boolean);
const gatesFile = () => join(ws, "agent-docs", "gates.json");

// Every path under the test folder with its content, without the log of the fake tools.
function tree(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
    const full = join(root, path);
    const stat = lstatSync(full);
    if (full !== log) out[path] = stat.isSymbolicLink() ? `-> ${readlinkSync(full)}` : stat.isFile() ? readFileSync(full, "utf8") : "dir";
  }
  return out;
}

describe("new-repo", () => {
  it.each(GATE_TEMPLATES.map((template) => template.name).filter((name) => name !== "java-gradle"))("makes %s with one commit of the person, a clean tree and its gates, and calls no forge", (template) => {
    const made = make({ template });
    const repo = join(ws, "shop");
    expect(made).toMatchObject({ path: repo });
    expect(git(repo, "log", "--format=%an <%ae>|%cn|%s")).toBe(`A Person <person@example.com>|A Person|feat: start from the ${template} starter`);
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(git(repo, "status", "--porcelain", "--untracked-files=all", "--ignored")).toBe("");
    expect(git(repo, "ls-files").split("\n").sort()).toEqual([...readStarter(template).keys()].sort());
    expect(git(repo, "remote")).toBe("");
    expect(JSON.parse(readFileSync(gatesFile(), "utf8"))).toEqual({ shop: readGateTemplate(template) });
    expect(readFileSync(join(ws, "agent-docs", "workflow.env"), "utf8")).toBe(WORKFLOW);
    expect(calls().filter((call) => !/^git (-c user\.useConfigOnly=true var|-c core\.excludesFile=\/dev\/null add|check-ref-format|init|commit|rev-list|status) /.test(call))).toEqual([]);
  });

  it("prints the steps that are left, for GitHub", () => {
    const made = make();
    expect("text" in made && made.text).toBe(`made ${ws}/shop from the starter node-npm: one commit on main, nothing pushed
added the gates of shop to ${ws}/agent-docs/gates.json

These steps are left for you:

1. Make the private remote repo and push the first commit, with your own gh login:
   cd ${ws}/shop && GH_HOST=github.com gh repo create example/shop --private --source=. --remote=origin --push && git remote set-head origin --auto

2. Add this line to REPOS in ${ws}/agent-docs/workflow.env:
   "shop|shop|example/shop"

3. Start the runner again. For the user service:
   systemctl --user restart brt-runner

4. Check the repo and its gates:
   node packages/runner/src/main.ts doctor shop

Then write the first issue in the project and start a ticket run.
`);
  });

  it("uses the folder, the branch and the forge of workflow.env, and quotes a folder with shell characters", () => {
    const folder = join(root, "it's $(touch pwned) `id`; dir");
    mkdirSync(folder);
    mkdirSync(join(ws, "agent-docs", "lib"));
    writeFileSync(join(ws, "agent-docs", "lib", "lib.sh"), LIB);
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `WORKSPACE_ROOT="$HOME"\nDEFAULT_BRANCH=trunk\nFORGE=gitlab\nFORGE_HOST=git.example.com\nREPOS=()\n`.replace('"$HOME"', `'${folder.replaceAll("'", `'\\''`)}'`));
    const made = make({ project: "group/sub/shop", repos_from_env: true });
    expect(made).toMatchObject({ path: join(folder, "shop") });
    const text = "text" in made ? made.text : "";
    expect(git(join(folder, "shop"), "branch", "--show-current")).toBe("trunk");
    expect(text).toContain(`   shop=${join(folder, "shop")}\n`);
    const push = text.split("\n").find((line) => line.startsWith("   cd ")) ?? "";
    expect(push).toContain("GITLAB_HOST=git.example.com glab repo create group/sub/shop --private --skipGitInit && git remote add origin https://git.example.com/group/sub/shop.git && git push");

    for (const name of ["git", "glab"]) tool(name, `echo "${name} $* in $PWD" >> '${log}'`);
    writeFileSync(log, "");
    expect(spawnSync("bash", ["-c", push], { cwd: root, env: env() }).status).toBe(0);
    expect(calls()).toEqual(["glab repo create group/sub/shop --private --skipGitInit", "git remote add origin https://git.example.com/group/sub/shop.git", "git push --set-upstream origin HEAD", "git remote set-head origin --auto"].map((call) => `${call} in ${join(folder, "shop")}`));
    expect(existsSync(join(root, "pwned"))).toBe(false);
  });

  it("commits every starter file, also one that an ignore rule of the person names, and does not follow GIT_DIR", () => {
    writeFileSync(join(home, "ignore"), "*.lock\n*.rs\n");
    writeFileSync(join(home, ".gitconfig"), `${IDENTITY}[core]\n\texcludesFile = ${join(home, "ignore")}\n`);
    expect(make({ template: "rust", env: env({ GIT_DIR: join(root, "elsewhere"), GIT_WORK_TREE: root, GIT_INDEX_FILE: join(root, "index") }) })).toMatchObject({ path: join(ws, "shop") });
    expect(git(join(ws, "shop"), "ls-files").split("\n")).toEqual([".gitignore", "Cargo.lock", "Cargo.toml", "src/lib.rs"]);
    expect(existsSync(join(root, "elsewhere"))).toBe(false);
  });

  const refusals: [string, RegExp, () => Partial<NewRepoOptions> | undefined][] = [
    ["a folder that exists", /shop exists already/, () => void mkdirSync(join(ws, "shop"))],
    ["a broken link", /shop exists already/, () => void symlinkSync(join(root, "gone"), join(ws, "shop"))],
    ["an alias of REPOS", /knows a repo "old" already/, () => ({ alias: "old", repos: new Map() })],
    ["an alias of BRT_REPOS, in another case", /knows a repo "SHOP" already/, () => ({ repos: new Map([["SHOP", "/x"]]) })],
    ["a project of REPOS, in another case", /Example\/Old|example\/old/, () => ({ project: "Example/Old" })],
    ...["../shop", "a/b", "/abs", "-shop", ".", "..", ".git", "a b", "a;id", "$(id)", "Shop", ""].map((alias): [string, RegExp, () => Partial<NewRepoOptions>] => [`the alias ${JSON.stringify(alias)}`, /cannot be the alias/, () => ({ alias })]),
    ...["shop", "example/$(id)", "example/shop;id", "-x/shop", "example/shop.git", "example/..", "a/b/c", "example/`id`", "example/shop\nx"].map((project): [string, RegExp, () => Partial<NewRepoOptions>] => [`the project ${JSON.stringify(project)}`, /cannot be the project/, () => ({ project })]),
    ["the path of a repo of REPOS under another alias", /shop is the path of the repo "web" that this worker knows already/, () => void writeFileSync(join(ws, "agent-docs", "workflow.env"), 'REPOS=("x/../shop/|web|example/web")\n')],
    ["the path of a repo of BRT_REPOS under another alias", /shop is the path of the repo "web"/, () => ({ repos: new Map([["web", join(ws, "shop")]]) })],
    ["the path of a repo that is written through a link", /shop is the path of the repo "web"/, () => {
      symlinkSync(ws, join(root, "link"));
      return { repos: new Map([["web", join(root, "link", "shop")]]) };
    }],
    ...["\u202e", "\u200b", "\u2028", "\u0007"].map((char): [string, RegExp, () => Partial<NewRepoOptions>] => [`a workspace folder with ${JSON.stringify(char)} (U+${char.charCodeAt(0).toString(16)})`, /control character or an invisible format character/, () => {
      const odd = join(root, `w${char}s`);
      cpSync(ws, odd, { recursive: true });
      return { workspace_root: odd };
    }]),
    ["an unknown template", /unknown template "cobol"; the templates are node-npm/, () => ({ template: "cobol" })],
    ["a template with a path", /unknown template/, () => ({ template: "../starters/go" })],
    ["no git identity", /git has no identity/, () => void writeFileSync(join(home, ".gitconfig"), "")],
    ["a gates.json that is not JSON", /gates\.json is not valid JSON/, () => void writeFileSync(gatesFile(), "{ no")],
    ["a gates.json that is a folder", /gates\.json is not valid JSON/, () => void mkdirSync(gatesFile())],
    ["a gates.json with a wrong entry", /gates\.json is not valid/, () => void writeFileSync(gatesFile(), '{"old":{"gates":[{"id":"no good!","cmd":"x"}]}}')],
    ["an entry in gates.json", /has an entry for "shop" already/, () => void writeFileSync(gatesFile(), '{"shop":{"gates":[]}}')],
    ["no gradle", /needs gradle on the PATH/, () => {
      for (const name of ["bash", "env"]) symlinkSync(join("/bin", name), join(bin, name));
      return { template: "java-gradle", env: env({ PATH: bin }) };
    }],
    ["a workspace folder inside a git repo", /inside the git repo .*: a new repo there would be a repo in a repo/, () => void git(root, "init", "-q")],
    ["no workspace", /no workspace root/, () => ({ workspace_root: null })],
    ["no workflow.env", /workflow\.env does not exist/, () => void rmSync(join(ws, "agent-docs", "workflow.env"))],
    ["another forge", /FORGE "bitbucket" of workflow\.env is not supported/, () => void writeFileSync(join(ws, "agent-docs", "workflow.env"), "FORGE=bitbucket\n")],
    ["a host with shell characters", /FORGE_HOST .* is not a host name/, () => void writeFileSync(join(ws, "agent-docs", "workflow.env"), "FORGE_HOST='x;id'\n")],
    ["a branch that is no branch name", /DEFAULT_BRANCH "-x" of workflow\.env is not a branch name/, () => void writeFileSync(join(ws, "agent-docs", "workflow.env"), "DEFAULT_BRANCH=-x\n")],
  ];
  it.each(refusals)("refuses %s and writes nothing", (_, reason, prepare) => {
    const over = prepare() ?? {};
    const before = tree();
    expect(make(over)).toEqual({ refused: expect.stringMatching(reason) });
    expect(tree()).toEqual(before);
  });

  it.skipIf(process.getuid?.() === 0)("refuses a workspace folder it cannot write to", () => {
    chmodSync(ws, 0o555);
    try {
      expect(make()).toEqual({ refused: `${ws} is not a folder that you can write to` });
    } finally {
      chmodSync(ws, 0o755);
    }
  });

  it("runs the hooks of the person, and names what it left when one refuses the commit", () => {
    const hooks = join(home, "hooks");
    tool("commit-msg", `cp "$1" '${join(root, "subject")}'\nexit 1`, hooks);
    writeFileSync(join(home, ".gitconfig"), `${IDENTITY}[core]\n\thooksPath = ${hooks}\n`);
    expect(make()).toEqual({
      stopped: '"git commit" ended with 1; its own message is above',
      left: `the folder ${ws}/shop without a commit, and no gates entry. Nothing was deleted. Correct the cause, remove that folder yourself, then run the command again`,
    });
    expect(readFileSync(join(root, "subject"), "utf8")).toBe("feat: start from the node-npm starter\n");
    expect(existsSync(join(ws, "shop", "package.json"))).toBe(true);
    expect(existsSync(gatesFile())).toBe(false);
    expect(calls().filter((call) => call.includes("--no-verify"))).toEqual([]);
    expect(make()).toEqual({ refused: `${ws}/shop exists already` });
  });

  it("stops when a hook leaves a change behind", () => {
    const hooks = join(home, "hooks");
    tool("post-commit", "echo more > extra.txt", hooks);
    writeFileSync(join(home, ".gitconfig"), `${IDENTITY}[core]\n\thooksPath = ${hooks}\n`);
    expect(make()).toEqual({ stopped: expect.stringContaining("?? extra.txt"), left: expect.stringContaining("with its commit, and no gates entry") });
    expect(existsSync(gatesFile())).toBe(false);
  });

  it("says how to go on when only the gates entry is missing", () => {
    const hooks = join(home, "hooks");
    tool("post-commit", `echo '{ no' > '${gatesFile()}'`, hooks);
    writeFileSync(join(home, ".gitconfig"), `${IDENTITY}[core]\n\thooksPath = ${hooks}\n`);
    expect(make()).toEqual({ stopped: expect.stringContaining("is not valid JSON"), left: expect.stringContaining('add the line "shop|shop|example/shop" to REPOS, then run: node packages/runner/src/main.ts gates-init shop node-npm') });
  });

  it("commits the wrapper that the gradle of the worker writes, and stops when gradle fails", () => {
    tool("gradle", `echo "gradle $*" >> '${log}'\nmkdir -p gradle/wrapper .gradle\nfor f in gradlew gradlew.bat gradle/wrapper/gradle-wrapper.jar gradle/wrapper/gradle-wrapper.properties .gradle/state; do echo x > "$f"; done\nchmod 755 gradlew`);
    writeFileSync(join(home, "ignore"), "*.jar\n");
    writeFileSync(join(home, ".gitconfig"), `${IDENTITY}[core]\n\texcludesFile = ${join(home, "ignore")}\n`);
    expect(make({ template: "java-gradle" })).toMatchObject({ path: join(ws, "shop") });
    expect(calls()).toContain("gradle --no-daemon --quiet wrapper");
    const files = git(join(ws, "shop"), "ls-files", "--stage");
    expect(files).toMatch(/^100755 .*\tgradlew$/m);
    expect(files).toContain("gradle/wrapper/gradle-wrapper.jar");
    expect(files).not.toContain(".gradle/state");

    tool("gradle", "exit 3");
    expect(make({ alias: "two", project: "example/two", template: "java-gradle" })).toEqual({ stopped: '"gradle wrapper" ended with 3; its own message is above', left: expect.stringContaining(`the folder ${ws}/two without a commit`) });
    expect(Object.keys(JSON.parse(readFileSync(gatesFile(), "utf8")))).toEqual(["shop"]);
  });

  it("prints absolute paths for a relative WORKSPACE_ROOT", () => {
    mkdirSync(join(ws, "agent-docs", "lib"));
    writeFileSync(join(ws, "agent-docs", "lib", "lib.sh"), LIB);
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `WORKSPACE_ROOT='${relative(process.cwd(), ws)}'\nREPOS=()\n`);
    const made = make({ repos_from_env: true });
    expect(made).toMatchObject({ path: join(ws, "shop") });
    expect("text" in made && made.text).toContain(`   cd ${ws}/shop && `);
    expect("text" in made && made.text).toContain(`   shop=${ws}/shop\n`);
  });

  it("has every file of the starter folders in its list, and no other", () => {
    for (const { name } of GATE_TEMPLATES) {
      const onDisk = readdirSync(join(STARTERS, name), { recursive: true, encoding: "utf8" }).filter((path) => lstatSync(join(STARTERS, name, path)).isFile());
      expect([...(STARTER_FILES[name] ?? [])].sort(), name).toEqual(onDisk.sort());
    }
  });

  it("ships no binary file, and a starter for each template", () => {
    expect(readdirSync(STARTERS).sort()).toEqual(GATE_TEMPLATES.map((template) => template.name).sort());
    for (const { name, markers } of GATE_TEMPLATES) {
      const files = readStarter(name);
      if (name !== "java-gradle") expect(markers.some((file) => files.has(file)), name).toBe(true);
      for (const [path, content] of files) expect(content.equals(Buffer.from(content.toString("utf8"))) && !content.includes(0), path).toBe(true);
    }
  });

  it("is reached from the command line only: no other file of the server or the runner imports it", () => {
    const importers = ["runner", "server"].flatMap((name) => {
      const src = join(CHECKOUT, "packages", name, "src");
      return readdirSync(src, { recursive: true, encoding: "utf8" })
        .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && /["'][^"']*\/new-repo\.ts["']/.test(readFileSync(join(src, path), "utf8")))
        .map((path) => `${name}/${path}`);
    });
    expect(importers).toEqual(["runner/main.ts"]);
  });
});

describe("new-repo from the command line", { timeout: 60_000 }, () => {
  const shell = (command: string, cwd = CHECKOUT) => spawnSync("bash", ["-c", command], { cwd, env: env({ BRT_WORKSPACE_ROOT: ws, BRT_REPOS: `old=${join(ws, "old-dir")}`, BRT_STATE_DIR: join(root, "state") }), encoding: "utf8" });

  it("takes the command of the page as it is, lists the starters without a template, and has its exit codes", () => {
    const made = shell(newRepoCommand({ alias: "shop", project: "example/shop" }, "go") ?? "");
    expect(made.stderr).toBe("");
    expect(made.status).toBe(0);
    expect(made.stdout).toContain(`made ${ws}/shop from the starter go: one commit on main, nothing pushed`);
    expect(made.stdout).toContain(`   shop=${ws}/shop\n`);

    const again = shell("node packages/runner/src/main.ts new-repo shop --project example/shop --template go");
    expect([again.status, again.stdout, again.stderr]).toEqual([1, "", `[error] nothing was made: ${ws}/shop exists already\n`]);
    const before = tree();
    const listed = shell("node packages/runner/src/main.ts new-repo web --project example/web");
    expect(listed.status).toBe(0);
    for (const { name, title } of GATE_TEMPLATES) expect(listed.stdout).toContain(`  ${name.padEnd(14)} ${title}\n`);
    expect(listed.stdout).toContain("for example: node packages/runner/src/main.ts new-repo web --project example/web --template node-npm\n");
    expect(shell("node packages/runner/src/main.ts new-repo ../web --project example/web").status).toBe(1);
    for (const args of ["", "web", "web --template go", "web more --project a/b", "-web --project a/b --template go", "web --project a/b --push"]) {
      const wrong = shell(`node packages/runner/src/main.ts new-repo ${args}`);
      expect([args, wrong.status, wrong.stderr.startsWith("usage:")]).toEqual([args, 2, true]);
    }
    expect(tree()).toEqual(before);
  });

  it("finds the starters in the files that the runner image has", () => {
    const image = join(root, "image");
    const copies = [...readFileSync(join(CHECKOUT, "deploy", "Dockerfile.runner"), "utf8").matchAll(/^COPY (packages\/\S+) (packages\/\S+)$/gm)].map((match) => match[1] as string).filter((path) => path.endsWith("/src"));
    expect(copies).toContain("packages/runner/src");
    const ignored = readFileSync(join(CHECKOUT, ".dockerignore"), "utf8").split("\n").filter(Boolean);
    for (const path of copies) cpSync(join(CHECKOUT, path), join(image, path), { recursive: true });
    for (const path of readdirSync(STARTERS, { recursive: true, encoding: "utf8" })) {
      const inContext = relative(CHECKOUT, join(STARTERS, path));
      const names = [inContext, ...inContext.split("/").map((part) => `**/${part}`)];
      expect(ignored.filter((pattern) => names.includes(pattern))).toEqual([]);
    }
    symlinkSync(join(CHECKOUT, "node_modules"), join(image, "node_modules"));
    for (const { name } of GATE_TEMPLATES) expect(readdirSync(join(image, relative(CHECKOUT, STARTERS), name)).length).toBeGreaterThan(1);
    const made = shell("node packages/runner/src/main.ts new-repo shop --project example/shop --template python-pytest", image);
    expect([made.stderr, made.status]).toEqual(["", 0]);
    expect(git(join(ws, "shop"), "ls-files")).toContain("sample/__init__.py");
  });
});
