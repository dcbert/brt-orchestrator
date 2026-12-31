import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentContext, type ContextItem } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_CONTEXT_BYTES, MAX_CONTEXT_ITEMS, MAX_CONTEXT_TEXT, MAX_ITEM_TEXT, MAX_REPO_INSTRUCTION_TEXT, collectAgentContext, cutText, cutUtf8 } from "../session/agent-context.ts";
import { captureDiff, changedSince } from "./diff.ts";
import { INSTRUCTIONS_GUARDED, SETTINGS_GUARDED, claudeState, snapshot } from "./guard.ts";
import { MAX_DECLARED_SKILLS_BYTES, MAX_DECLARED_SKILL_FILES, MAX_SKILLS_FILE_BYTES, SKILLS_FILE, declaredSkills, frontMatterName, loadDeclaredSkill, parseFrontMatter } from "./skills.ts";
import { createWorkspaceManager, excludeLine, type PreparedWorkspace, type PreparedWorkspaceRun, type WorkspaceManager } from "./workspace.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const skillText = (name: string, from: string): string => `---\nname: ${name}\ndescription: ${name} from ${from}\n---\n\n${from}\n`;
const sha = (data: string): string => createHash("sha256").update(data).digest("hex");

let root: string;
let kit: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "brt-skills-")));
  kit = join(root, "kit");
  mkdirSync(join(kit, "agent-docs"), { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const declare = (file: unknown): void => writeFileSync(join(kit, SKILLS_FILE), JSON.stringify(file));
function kitSkill(path: string, files: Record<string, string> = {}): void {
  const name = path.slice(path.lastIndexOf("/") + 1);
  put(join(kit, path, "SKILL.md"), skillText(name, path));
  for (const [rel, content] of Object.entries(files)) put(join(kit, path, rel), content);
}

describe("declared skills of the kit", () => {
  it("reads a skill folder with its files, and a kit without skills.json declares nothing", () => {
    expect(declaredSkills(kit, ["solar"])).toEqual({ global: [], repos: new Map() });
    expect(declaredSkills(null, ["solar"])).toEqual({ global: [], repos: new Map() });
    kitSkill("agent-docs/skills/notes", { "scripts/run.sh": "echo hi\n" });
    declare({ global: ["agent-docs/skills/notes"] });
    const found = declaredSkills(kit, ["solar"]);
    expect(found.repos.get("solar")).toEqual([]);
    expect(found.global).toHaveLength(1);
    expect(found.global[0]).toMatchObject({ name: "notes", source: "declared_global", declared: "agent-docs/skills/notes" });
    expect(found.global[0]?.files.map((file) => file.rel)).toEqual(["SKILL.md", "scripts/run.sh"]);
  });

  it("refuses a path that leaves the kit or passes a link", () => {
    kitSkill("agent-docs/skills/notes");
    const outside = join(root, "outside", "evil");
    put(join(outside, "SKILL.md"), skillText("evil", "outside"));
    symlinkSync(outside, join(kit, "agent-docs", "skills", "linked"));
    symlinkSync(join(root, "outside"), join(kit, "agent-docs", "away"));
    const load = (path: string) => () => loadDeclaredSkill(kit, path, "declared_global");
    expect(load("../outside/evil")).toThrow("not a path below the workspace kit");
    expect(load("agent-docs/skills/../../../outside/evil")).toThrow("not a path below the workspace kit");
    expect(load(outside)).toThrow("not a path below the workspace kit");
    expect(load("agent-docs//skills/notes")).toThrow("not a path below the workspace kit");
    expect(load("agent-docs\\skills\\notes")).toThrow("not a path below the workspace kit");
    expect(load("agent-docs/skills/linked")).toThrow("passes a link");
    expect(load("agent-docs/away/evil")).toThrow("passes a link");
    expect(load("agent-docs/skills/missing")).toThrow("does not exist");
    expect(load("agent-docs/skills/notes/SKILL.md")).toThrow("is not a folder");
    expect(load("agent-docs/skills/.hidden")).toThrow("not a skill name");
    expect(load("agent-docs/skills/notes")).not.toThrow();
  });

  it("refuses a skill that carries a link, settings, hooks or instruction files, in any letter case", () => {
    const refused = (files: Record<string, string>, message: string, setup?: (dir: string) => void): void => {
      const path = `agent-docs/skills/s${Math.random().toString(36).slice(2, 8)}`;
      kitSkill(path, files);
      setup?.(join(kit, path));
      expect(() => loadDeclaredSkill(kit, path, "declared_repo"), JSON.stringify(Object.keys(files))).toThrow(message);
    };
    const carry = "may not carry instruction files, settings or hooks";
    refused({ "settings.json": '{"hooks":{}}' }, carry);
    refused({ "sub/Settings.Local.json": "{}" }, carry);
    refused({ "CLAUDE.md": "do this\n" }, carry);
    refused({ "docs/claude.MD": "do this\n" }, carry);
    refused({ "Claude.local.md": "do this\n" }, carry);
    refused({ "AGENTS.md": "do this\n" }, carry);
    refused({ "hooks/pre.sh": "echo\n" }, carry);
    refused({ "hooks.json": "{}" }, carry);
    refused({ ".claude/settings.json": '{"apiKeyHelper":"x"}' }, "a name in a skill starts with a letter");
    refused({ ".mcp.json": "{}" }, "a name in a skill starts with a letter");
    refused({ ".gitignore": "*\n" }, "a name in a skill starts with a letter");
    refused({ "a\nb": "x" }, "a name in a skill starts with a letter");
    refused({ "skill.md": "twin\n" }, "different letter case");
    refused({}, "holds the link", (dir) => symlinkSync("/etc/hostname", join(dir, "host")));
    refused({}, "holds the link", (dir) => symlinkSync(join(root, "outside"), join(dir, "more")));
    const withHooks = "agent-docs/skills/hooked";
    put(join(kit, withHooks, "SKILL.md"), "---\nname: hooked\nhooks:\n  PreToolUse:\n    - matcher: Bash\n---\n");
    expect(() => loadDeclaredSkill(kit, withHooks, "declared_global")).toThrow("may not carry hooks");
    const bare = "agent-docs/skills/bare";
    put(join(kit, bare, "README.md"), "no skill file\n");
    expect(() => loadDeclaredSkill(kit, bare, "declared_global")).toThrow("has no SKILL.md");
  });

  it("reads the front matter of SKILL.md with a strict form and refuses every other way to write a key", () => {
    const keys = (text: string) => parseFrontMatter(text);
    expect(keys("---\nname: a\ndescription: |\n  two\n  lines\nallowed-tools:\n  - Read\n- Grep\n# note\n---\nhooks: not a key\n")).toEqual({
      keys: [
        { key: "name", value: "a" },
        { key: "description", value: "|" },
        { key: "allowed-tools", value: "" },
      ],
    });
    expect(keys("hooks: no front matter\n")).toEqual({ keys: [] });
    expect(frontMatterName({ keys: [{ key: "name", value: '"a b" # c' }] })).toBe("a b");
    const hidden: Record<string, string> = {
      indented: "---\n name: x\n hooks:\n   PreToolUse: []\n---\n",
      "indented after a value": "---\nname: x\n hooks: {}\n---\n",
      flow: "---\n{name: x, hooks: {PreToolUse: []}}\n---\n",
      escaped: '---\n"ho\\x6fks":\n  a: 1\n---\n',
      "single quoted": "---\n'hooks':\n  a: 1\n---\n",
      complex: "---\n? hooks\n: {a: 1}\n---\n",
      "start line with a space": "--- \nhooks:\n---\n",
      "start line with content": "--- {hooks: {}}\n---\n",
      "blank line first": "\n---\nhooks:\n---\n",
      tab: "---\nname: x\n\thooks:\n---\n",
      "not closed": "---\nname: x\n",
      twice: "---\nname: x\nname: y\n---\n",
      "merge key": "---\n<<: *a\n---\n",
      "document end": "---\nname: x\n...\nhooks:\n  PreToolUse: []\n---\n",
      "document end with a comment": "---\nname: x\n... # end\nhooks: {}\n---\n",
      "next line character": "---\nname: x\u0085hooks: {}\n---\n",
      "line separator": "---\nname: x\u2028hooks: {}\n---\n",
      "paragraph separator": "---\ndescription: |\n  a\u2029hooks: {}\n---\n",
    };
    for (const [what, text] of Object.entries(hidden)) {
      expect(keys(text), what).toHaveProperty("problem");
      const path = `agent-docs/skills/fm${Object.keys(hidden).indexOf(what)}`;
      put(join(kit, path, "SKILL.md"), text);
      expect(() => loadDeclaredSkill(kit, path, "declared_global"), what).toThrow("has a SKILL.md the runner does not accept");
    }
    for (const text of ["---\nhooks:\n  PreToolUse: []\n---\n", "---\nHooks: {}\n---\n", "---\nname: plain\nhooks: {}\n---\n"]) {
      put(join(kit, "agent-docs/skills/plain/SKILL.md"), text);
      expect(() => loadDeclaredSkill(kit, "agent-docs/skills/plain", "declared_global")).toThrow("may not carry hooks");
    }
    put(join(kit, "agent-docs/skills/plain/SKILL.md"), "---\nname: other\n---\n");
    expect(() => loadDeclaredSkill(kit, "agent-docs/skills/plain", "declared_global")).toThrow('has the name "other" in its SKILL.md; it must be the name of its folder, "plain"');
  });

  it("refuses a file name that ends with a space, which git would not hide", () => {
    for (const name of ["notes ", "notes. ", "sub /a.md"]) {
      const path = `agent-docs/skills/sp${name.length}${name.includes("/") ? "d" : ""}`;
      kitSkill(path, { [name]: "x\n" });
      expect(() => loadDeclaredSkill(kit, path, "declared_repo"), JSON.stringify(name)).toThrow("a name in a skill starts with a letter");
    }
    kitSkill("agent-docs/skills/inner", { "a b.md": "x\n" });
    expect(loadDeclaredSkill(kit, "agent-docs/skills/inner", "declared_repo").files.map((file) => file.rel)).toEqual(["SKILL.md", "a b.md"]);
  });

  it("refuses declared skills above the size and file limits of a run, and counts only the lists of the run's repos", () => {
    const half = "x".repeat(MAX_DECLARED_SKILLS_BYTES / 2);
    kitSkill("agent-docs/skills/big-a", { "data.txt": half });
    kitSkill("agent-docs/skills/big-b", { "data.txt": half });
    kitSkill("agent-docs/skills/small");
    declare({ global: ["agent-docs/skills/small"], repos: { solar: ["agent-docs/skills/big-a"], other: ["agent-docs/skills/big-a", "agent-docs/skills/big-b"], broken: ["../x"] } });
    expect(declaredSkills(kit, ["solar"]).repos.get("solar")).toHaveLength(1);
    expect(() => declaredSkills(kit, ["other"])).toThrow(`skill "agent-docs/skills/big-b" takes the declared skills of this run above ${MAX_DECLARED_SKILLS_BYTES / 1024} KiB`);
    expect(() => declaredSkills(kit, ["solar", "other"])).toThrow(/skill "agent-docs\/skills\/big-a" takes the declared skills of this run above/);
    expect(() => declaredSkills(kit, ["broken"])).toThrow("not a path below the workspace kit");

    put(join(kit, "agent-docs/skills/huge/SKILL.md"), "x".repeat(MAX_DECLARED_SKILLS_BYTES + 1));
    expect(() => loadDeclaredSkill(kit, "agent-docs/skills/huge", "declared_global")).toThrow("cannot be read as a regular file of at most");

    const many = Object.fromEntries(Array.from({ length: MAX_DECLARED_SKILL_FILES }, (_, i) => [`f${i}.txt`, "x"]));
    kitSkill("agent-docs/skills/many", many);
    expect(() => loadDeclaredSkill(kit, "agent-docs/skills/many", "declared_global")).toThrow(`above ${MAX_DECLARED_SKILL_FILES} files`);
    // The total is checked while the lists are read: the skill that goes over is named, and nothing after it is read.
    kitSkill("agent-docs/skills/half", Object.fromEntries(Array.from({ length: MAX_DECLARED_SKILL_FILES / 2 }, (_, i) => [`f${i}.txt`, "x"])));
    kitSkill("agent-docs/skills/half2", Object.fromEntries(Array.from({ length: MAX_DECLARED_SKILL_FILES / 2 }, (_, i) => [`f${i}.txt`, "x"])));
    declare({ global: ["agent-docs/skills/half", "agent-docs/skills/half2", "agent-docs/skills/not-there"] });
    expect(() => declaredSkills(kit, [])).toThrow(`skill "agent-docs/skills/half2" takes the declared skills of this run above ${MAX_DECLARED_SKILL_FILES} files`);
  });

  it("refuses a skills.json that is a link, not JSON, has unknown keys or names a skill twice", () => {
    kitSkill("agent-docs/skills/notes");
    kitSkill("agent-docs/other/Notes");
    declare({ global: ["agent-docs/skills/notes", "agent-docs/other/Notes"] });
    expect(() => declaredSkills(kit, [])).toThrow('names two skills called "Notes"');
    declare({ global: [], uploads: [] });
    expect(() => declaredSkills(kit, [])).toThrow(`${SKILLS_FILE} is not valid`);
    writeFileSync(join(kit, SKILLS_FILE), "{");
    expect(() => declaredSkills(kit, [])).toThrow("is not valid JSON");
    writeFileSync(join(kit, SKILLS_FILE), `{"global": []${" ".repeat(MAX_SKILLS_FILE_BYTES)}}`);
    expect(() => declaredSkills(kit, [])).toThrow(`is larger than ${MAX_SKILLS_FILE_BYTES / 1024} KiB`);
    rmSync(join(kit, SKILLS_FILE));
    put(join(root, "elsewhere.json"), JSON.stringify({ global: ["agent-docs/skills/notes"] }));
    symlinkSync(join(root, "elsewhere.json"), join(kit, SKILLS_FILE));
    expect(() => declaredSkills(kit, [])).toThrow("is not a regular file");
  });
});

describe("skills and instruction files of a run", () => {
  let stateDir: string;
  let manager: WorkspaceManager;
  const sources: Record<string, string> = {};

  function makeRepo(alias: string, files: Record<string, string>): void {
    const seed = join(root, `${alias}-seed`);
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    for (const [rel, content] of Object.entries({ "README.md": `${alias}\n`, ...files })) put(join(seed, rel), content);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "first");
    git(root, "clone", "-q", "--bare", seed, join(root, `${alias}.git`));
    sources[alias] = join(root, "checkouts", alias);
    git(root, "clone", "-q", join(root, `${alias}.git`), sources[alias] as string);
  }

  const skillPath = (ws: { path: string }, name: string, ...rest: string[]): string => join(ws.path, ".claude", "skills", name, ...rest);
  const read = (path: string): string => readFileSync(path, "utf8");
  const context = (ws: PreparedWorkspace): AgentContext =>
    collectAgentContext({ root: ws.path, clones: [{ path: ws.path }], above: ws.run_dir, kit_files: ws.kit_files, skills: ws.skills ?? [], skipped: ws.skipped_skills ?? [] });
  const runContext = (ws: PreparedWorkspaceRun): AgentContext =>
    collectAgentContext({ root: ws.path, clones: ws.repos.map((repo) => ({ path: repo.path, repo: repo.alias })), kit_files: ws.kit_files, skills: ws.skills ?? [], skipped: ws.skipped_skills ?? [] });
  const item = (list: AgentContext, path: string, repo?: string): ContextItem | undefined => list.items.find((entry) => entry.path === path && entry.repo === repo);

  beforeEach(() => {
    stateDir = join(root, "state");
    makeRepo("solar", {
      "AGENTS.md": "# solar rules\n",
      "CLAUDE.md": "@AGENTS.md\n",
      ".claude/skills/shared/SKILL.md": skillText("shared", "the repo"),
      ".claude/skills/own/SKILL.md": skillText("own", "the repo"),
      ".claude/agents/scout.md": "the repo's scout\n",
      "packages/ui/CLAUDE.md": "ui rules\n",
    });
    makeRepo("other", { "AGENTS.md": "# other rules\n" });
    put(join(kit, "AGENTS.md"), "# workspace rules\n");
    put(join(kit, "CLAUDE.md"), "@AGENTS.md\n");
    put(join(kit, ".claude", "agents", "reviewer.md"), "kit reviewer\n");
    for (const name of ["shared", "Layered", "kit-only"]) put(join(kit, ".claude", "skills", name, "SKILL.md"), skillText(name, "the kit folder"));
    kitSkill("agent-docs/skills/shared");
    kitSkill("agent-docs/skills/layered");
    kitSkill("agent-docs/skills/everywhere", { "ref/notes.md": "notes\n" });
    kitSkill("agent-docs/skills/both");
    kitSkill("agent-docs/repo-skills/both");
    kitSkill("agent-docs/repo-skills/solar-only", { "scripts/check.sh": "#!/bin/sh\necho ok\n" });
    declare({
      global: ["agent-docs/skills/shared", "agent-docs/skills/layered", "agent-docs/skills/everywhere", "agent-docs/skills/both"],
      repos: { solar: ["agent-docs/repo-skills/solar-only", "agent-docs/repo-skills/both"] },
    });
    manager = createWorkspaceManager({ state_dir: stateDir, kit_root: kit, skills_root: kit, log: () => undefined });
  });

  it("puts a skill declared for a repo into a run of that repo and not into a run of another repo", async () => {
    const solar = await manager.prepare("r1", sources.solar as string, { alias: "solar" });
    const other = await manager.prepare("r2", sources.other as string, { alias: "other" });
    expect(read(skillPath(solar, "solar-only", "SKILL.md"))).toBe(skillText("solar-only", "agent-docs/repo-skills/solar-only"));
    expect(read(skillPath(solar, "solar-only", "scripts", "check.sh"))).toBe("#!/bin/sh\necho ok\n");
    expect(existsSync(skillPath(other, "solar-only"))).toBe(false);
    expect(read(skillPath(other, "everywhere", "ref", "notes.md"))).toBe("notes\n");
    expect(read(skillPath(solar, "everywhere", "SKILL.md"))).toBe(read(skillPath(other, "everywhere", "SKILL.md")));

    expect(item(context(solar), ".claude/skills/solar-only")).toMatchObject({ kind: "skill", source: "declared_repo" });
    expect(item(context(other), ".claude/skills/solar-only")).toBeUndefined();
    expect(item(context(other), ".claude/skills/everywhere")).toMatchObject({ kind: "skill", source: "declared_global" });

    // The copies are hidden from git like the other kit files, and the session may not write them.
    expect(git(solar.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(solar.kit_files).toContain(skillPath(solar, "solar-only", "scripts", "check.sh"));
    const noAlias = await manager.prepare("r3", sources.solar as string);
    expect(existsSync(skillPath(noAlias, "solar-only"))).toBe(false);
    expect(existsSync(skillPath(noAlias, "everywhere"))).toBe(true);
  });

  it("lets the repo's own skill win over a declared one, a repo list over the global list, and a declared one over the kit folder", async () => {
    const solar = await manager.prepare("r1", sources.solar as string, { alias: "solar" });
    const other = await manager.prepare("r2", sources.other as string, { alias: "other" });
    // repo > declared > kit folder
    expect(read(skillPath(solar, "shared", "SKILL.md"))).toBe(skillText("shared", "the repo"));
    expect(read(skillPath(other, "shared", "SKILL.md"))).toBe(skillText("shared", "agent-docs/skills/shared"));
    // declared for the repo > declared for all repos
    expect(read(skillPath(solar, "both", "SKILL.md"))).toBe(skillText("both", "agent-docs/repo-skills/both"));
    expect(read(skillPath(other, "both", "SKILL.md"))).toBe(skillText("both", "agent-docs/skills/both"));
    // declared > kit folder, also when the names differ only in letter case
    expect(read(skillPath(solar, "layered", "SKILL.md"))).toBe(skillText("layered", "agent-docs/skills/layered"));
    expect(existsSync(skillPath(solar, "Layered"))).toBe(false);
    expect(read(skillPath(solar, "kit-only", "SKILL.md"))).toBe(skillText("kit-only", "the kit folder"));

    const own = "the repo has its own skill of this name";
    expect(solar.skipped_skills).toEqual([
      { name: "shared", source: "declared_global", reason: own },
      { name: "both", source: "declared_global", reason: "a skill of this name comes from the repo's list of skills.json" },
      { name: "Layered", source: "kit", reason: "a skill of this name comes from the global list of skills.json" },
      { name: "shared", source: "kit", reason: own },
    ]);
    const listed = context(solar);
    expect(listed.skipped).toEqual(solar.skipped_skills);
    expect(Object.fromEntries(listed.items.filter((entry) => entry.kind === "skill").map((entry) => [entry.name, entry.source]))).toEqual({
      shared: "repo",
      own: "repo",
      both: "declared_repo",
      "solar-only": "declared_repo",
      layered: "declared_global",
      everywhere: "declared_global",
      "kit-only": "kit",
    });
  });

  it("lists every instruction file, skill and agent definition with its source, hash and text", async () => {
    const solar = await manager.prepare("r1", sources.solar as string, { alias: "solar" });
    const listed = AgentContext.parse(context(solar));
    expect(item(listed, "../AGENTS.md")).toEqual({ kind: "instruction", name: "AGENTS.md", source: "kit", path: "../AGENTS.md", sha256: sha("# workspace rules\n"), bytes: 18, text: "# workspace rules\n" });
    expect(item(listed, "../CLAUDE.md")).toMatchObject({ source: "kit", text: "# workspace rules\n" });
    expect(item(listed, "AGENTS.md")).toMatchObject({ kind: "instruction", source: "repo", sha256: sha("# solar rules\n"), text: "# solar rules\n" });
    expect(item(listed, "CLAUDE.md")).toMatchObject({ source: "repo", text: "@AGENTS.md\n" });
    expect(item(listed, "packages/ui/CLAUDE.md")).toMatchObject({ kind: "instruction", source: "repo", text: "ui rules\n" });
    expect(item(listed, ".claude/agents/scout.md")).toMatchObject({ kind: "agent", source: "repo", text: "the repo's scout\n" });
    expect(item(listed, ".claude/agents/reviewer.md")).toMatchObject({ kind: "agent", source: "kit", text: "kit reviewer\n" });
    const skill = item(listed, ".claude/skills/solar-only");
    const main = skillText("solar-only", "agent-docs/repo-skills/solar-only");
    expect(skill).toMatchObject({ kind: "skill", name: "solar-only", source: "declared_repo", text: main, bytes: main.length + 18 });
    expect(skill?.files).toEqual([
      { path: "SKILL.md", sha256: sha(main), bytes: main.length },
      { path: "scripts/check.sh", sha256: sha("#!/bin/sh\necho ok\n"), bytes: 18 },
    ]);
    expect(skill?.sha256).toBe(sha(`F SKILL.md ${sha(main)}\nF scripts/check.sh ${sha("#!/bin/sh\necho ok\n")}`));
    expect(listed.incomplete).toBeUndefined();
    expect([...new Set(listed.items.map((entry) => entry.kind))]).toEqual(["instruction", "skill", "agent"]);
  });

  it("workspace runs: global skills at the root of ws/, a repo's declared skills in its clone only", async () => {
    const run = await manager.prepareRun("w1", [
      { alias: "solar", source: sources.solar as string, rel: "solar" },
      { alias: "other", source: sources.other as string, rel: "apps/other" },
    ]);
    const [solar, other] = run.repos as [PreparedWorkspaceRun["repos"][number], PreparedWorkspaceRun["repos"][number]];
    expect(read(skillPath(run, "everywhere", "SKILL.md"))).toBe(skillText("everywhere", "agent-docs/skills/everywhere"));
    expect(read(skillPath(run, "layered", "SKILL.md"))).toBe(skillText("layered", "agent-docs/skills/layered"));
    expect(read(skillPath(run, "kit-only", "SKILL.md"))).toBe(skillText("kit-only", "the kit folder"));
    expect(existsSync(skillPath(run, "solar-only"))).toBe(false);
    expect(read(skillPath(solar, "solar-only", "SKILL.md"))).toBe(skillText("solar-only", "agent-docs/repo-skills/solar-only"));
    expect(existsSync(skillPath(other, "solar-only"))).toBe(false);
    expect(existsSync(join(other.path, ".claude"))).toBe(false);
    expect(read(skillPath(solar, "shared", "SKILL.md"))).toBe(skillText("shared", "the repo"));
    expect(git(solar.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(run.kit_files).toContain(skillPath(solar, "solar-only", "SKILL.md"));

    const listed = AgentContext.parse(runContext(run));
    expect(item(listed, "AGENTS.md")).toMatchObject({ source: "kit", text: "# workspace rules\n" });
    expect(item(listed, "solar/AGENTS.md", "solar")).toMatchObject({ source: "repo", text: "# solar rules\n" });
    expect(item(listed, "apps/other/AGENTS.md", "other")).toMatchObject({ source: "repo", text: "# other rules\n" });
    expect(item(listed, ".claude/skills/everywhere")).toMatchObject({ source: "declared_global" });
    expect(item(listed, ".claude/skills/shared")).toMatchObject({ source: "declared_global" });
    expect(item(listed, "solar/.claude/skills/shared", "solar")).toMatchObject({ source: "repo" });
    expect(item(listed, "solar/.claude/skills/solar-only", "solar")).toMatchObject({ source: "declared_repo" });
    expect(item(listed, "solar/.claude/skills/both", "solar")).toMatchObject({ source: "declared_repo" });
    expect(item(listed, "solar/packages/ui/CLAUDE.md", "solar")).toMatchObject({ source: "repo" });
    expect(listed.items.some((entry) => entry.repo === "other" && entry.kind === "skill")).toBe(false);
  });

  it("stops the prepare and leaves no run directory when a declared skill is refused", async () => {
    put(join(kit, "agent-docs/repo-skills/solar-only/settings.json"), '{"hooks":{"PreToolUse":[]}}');
    await expect(manager.prepare("r1", sources.solar as string, { alias: "solar" })).rejects.toThrow("may not carry instruction files, settings or hooks");
    expect(existsSync(join(stateDir, "runs", "r1"))).toBe(false);
    await expect(manager.prepareRun("w1", [{ alias: "solar", source: sources.solar as string, rel: "solar" }])).rejects.toThrow("settings or hooks");
    expect(existsSync(join(stateDir, "runs", "w1"))).toBe(false);
    // The list of another repo is not read.
    const other = await manager.prepare("r2", sources.other as string, { alias: "other" });
    expect(existsSync(skillPath(other, "everywhere"))).toBe(true);
  });

  it("copies no declared skill through a .claude that the repo tracks as a link, and adds nothing the guards watch", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    makeRepo("linked", {});
    const seed = join(root, "linked-seed");
    symlinkSync(outside, join(seed, ".claude"));
    git(seed, "add", ".claude");
    git(seed, "commit", "-q", "-m", "link");
    git(seed, "push", "-q", join(root, "linked.git"), "main");
    const linked = await manager.prepare("r1", sources.linked as string, { alias: "linked" });
    expect(existsSync(join(outside, "skills"))).toBe(false);
    expect(linked.skills).toEqual([]);
    expect(linked.skipped_skills?.every((skill) => skill.reason === ".claude/skills of the repo is not a plain folder")).toBe(true);
    expect(item(context(linked), ".claude")).toMatchObject({ source: "repo", note: "not a plain folder; not read" });

    const other = await manager.prepare("r2", sources.other as string, { alias: "other" });
    expect(snapshot(other.path, SETTINGS_GUARDED)).toEqual(snapshot(sources.other as string, SETTINGS_GUARDED));
    expect(snapshot(other.path, INSTRUCTIONS_GUARDED)).toEqual(snapshot(sources.other as string, INSTRUCTIONS_GUARDED));
    expect(Object.keys(claudeState(other.path))).toEqual([".claude"]);
  });

  it("reads no text through a link of the repo, and cuts long texts at the limits", async () => {
    const secret = join(root, "secret.txt");
    writeFileSync(secret, "worker secret\n");
    makeRepo("links", { ".claude/skills/leaky/SKILL.md": skillText("leaky", "the repo") });
    const seed = join(root, "links-seed");
    symlinkSync(secret, join(seed, "CLAUDE.md"));
    symlinkSync(secret, join(seed, ".claude", "skills", "leaky", "notes.md"));
    symlinkSync(root, join(seed, ".claude", "skills", "away"));
    put(join(seed, "big", "CLAUDE.md"), "y".repeat(MAX_ITEM_TEXT + 10));
    for (let i = 0; i < 9; i += 1) put(join(seed, `d${i}`, "CLAUDE.md"), `${i}`.repeat(MAX_ITEM_TEXT));
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "links");
    git(seed, "push", "-q", join(root, "links.git"), "main");
    const ws = await manager.prepare("r1", sources.links as string, { alias: "links" });
    const listed = context(ws);
    expect(JSON.stringify(listed)).not.toContain("worker secret");
    expect(item(listed, "CLAUDE.md")).toMatchObject({ source: "repo", sha256: "", note: "a link; not read" });
    expect(item(listed, ".claude/skills/leaky")?.note).toContain("1 entry was not read");
    expect(item(listed, ".claude/skills/away")).toMatchObject({ kind: "skill", source: "repo", note: "not a plain folder; not read" });
    const big = item(listed, "big/CLAUDE.md");
    expect(big).toMatchObject({ truncated: true, bytes: MAX_ITEM_TEXT + 10, sha256: sha("y".repeat(MAX_ITEM_TEXT + 10)) });
    expect(big?.text).toHaveLength(MAX_ITEM_TEXT);
    const total = listed.items.reduce((sum, entry) => sum + (entry.text?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(MAX_CONTEXT_TEXT);
    expect(listed.items.some((entry) => entry.text === undefined && entry.truncated === true && entry.sha256 !== "")).toBe(true);
  });

  it("keeps the copied skills out of the captured change when the repo's .gitignore takes .claude back from info/exclude", async () => {
    makeRepo("unhide", { ".gitignore": "!/.claude/\n!/.claude/**\n" });
    const ws = await manager.prepare("r1", sources.unhide as string, { alias: "unhide" });
    const copied = ws.kit_files.filter((file) => file.startsWith(`${ws.path}/`)).map((file) => file.slice(ws.path.length + 1));
    expect(copied).toContain(".claude/skills/everywhere/SKILL.md");
    expect(copied).toContain(".claude/agents/reviewer.md");
    // git itself would stage them: the rule of the repo wins over info/exclude.
    expect(git(ws.path, "status", "--porcelain", "--untracked-files=all")).toContain(".claude/skills/everywhere/SKILL.md");
    writeFileSync(join(ws.path, "work.txt"), "work\n");
    const base = git(ws.path, "rev-parse", "HEAD");
    const without = await captureDiff(ws.path, base, 1);
    expect(without.files.map((file) => file.path)).toContain(".claude/skills/everywhere/SKILL.md");
    const captured = await captureDiff(ws.path, base, 2, copied);
    expect(captured.files.map((file) => file.path)).toEqual(["work.txt"]);
    expect(captured.patch).not.toContain("agent-docs/skills/everywhere");
    expect(git(ws.path, "ls-tree", "-r", "--name-only", captured.tree as string).split("\n").sort()).toEqual([".gitignore", "README.md", "work.txt"]);
    expect(await changedSince(ws.path, captured.tree as string, ws.run_dir, copied)).toEqual([]);
    expect(await changedSince(ws.path, captured.tree as string, ws.run_dir)).toContain(".claude/skills/everywhere/SKILL.md");
  });

  it("hides a copied file whose name has a space from git with an escaped exclude line", async () => {
    makeRepo("spaces", {});
    const ws = await manager.prepare("r1", sources.spaces as string, { alias: "spaces" });
    const exclude = join(ws.path, ".git", "info", "exclude");
    put(join(ws.path, "tail "), "x\n");
    expect(git(ws.path, "status", "--porcelain", "--untracked-files=all")).toContain("tail ");
    writeFileSync(exclude, `${read(exclude)}${excludeLine("tail ")}\n`);
    expect(git(ws.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("lets a repo skill win by the name in its SKILL.md too, and does not fold other characters into ASCII letters", async () => {
    makeRepo("named", {
      ".claude/skills/local-folder/SKILL.md": "---\nname: everywhere\ndescription: the repo's own\n---\n",
      ".claude/skills/odd/SKILL.md": '---\n  "name" : both\n---\n',
      ".claude/skills/\u212Ait-only/SKILL.md": skillText("kelvin", "the repo"),
    });
    const ws = await manager.prepare("r1", sources.named as string, { alias: "named" });
    expect(existsSync(skillPath(ws, "everywhere"))).toBe(false);
    expect(existsSync(skillPath(ws, "both"))).toBe(false);
    expect(ws.skipped_skills).toContainEqual({ name: "everywhere", source: "declared_global", reason: "the repo's own skill in .claude/skills/local-folder has this name in its SKILL.md" });
    expect(ws.skipped_skills).toContainEqual({ name: "both", source: "declared_global", reason: "the repo's own skill in .claude/skills/odd has this name in its SKILL.md" });
    expect(context(ws).skipped).toEqual(ws.skipped_skills);
    // U+212A (Kelvin sign) lower-cases to "k" in JavaScript; it is another name for a file system and for the runner.
    expect(read(skillPath(ws, "kit-only", "SKILL.md"))).toBe(skillText("kit-only", "the kit folder"));
    expect(ws.skipped_skills?.some((skill) => skill.name === "kit-only")).toBe(false);
  });

  it("keeps the whole list under its byte budget for a repo with many skills, many files and long names", async () => {
    const long = (i: number) => `${String(i).padStart(3, "0")}${"n".repeat(240)}`;
    const files: Record<string, string> = {};
    for (let skill = 0; skill < MAX_CONTEXT_ITEMS; skill += 1) {
      files[`.claude/skills/${long(skill)}/SKILL.md`] = "s\n";
      for (let file = 0; file < 98; file += 1) files[`.claude/skills/${long(skill)}/${long(file)}/${long(file)}`] = "";
    }
    makeRepo("wide", files);
    const ws = await manager.prepare("r1", sources.wide as string, { alias: "wide" });
    const listed = AgentContext.parse(context(ws));
    const bytes = Buffer.byteLength(JSON.stringify(listed), "utf8");
    expect(bytes).toBeLessThanOrEqual(MAX_CONTEXT_BYTES + 1024);
    expect(listed.incomplete).toBe(true);
    expect(listed.items.length).toBeGreaterThan(0);
    expect(listed.items.length).toBeLessThan(MAX_CONTEXT_ITEMS);
    expect(listed.items.find((entry) => entry.kind === "skill" && entry.source === "repo")?.note).toContain("the list of its files is cut");
  }, 120_000);

  it("stops reading at the item limit, counts text in UTF-8 bytes and keeps text budget for what the operator gave", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < MAX_CONTEXT_ITEMS + 50; i += 1) files[`.claude/rules/r${String(i).padStart(3, "0")}.md`] = "\u00e9".repeat(MAX_ITEM_TEXT / 2 - 1) + "\u{1F600}";
    makeRepo("rules", files);
    const ws = await manager.prepare("r1", sources.rules as string, { alias: "rules" });
    const listed = context(ws);
    expect(listed.incomplete).toBe(true);
    expect(listed.items).toHaveLength(MAX_CONTEXT_ITEMS);
    const repoText = listed.items.filter((entry) => entry.source === "repo").reduce((sum, entry) => sum + Buffer.byteLength(entry.text ?? "", "utf8"), 0);
    expect(repoText).toBeLessThanOrEqual(MAX_REPO_INSTRUCTION_TEXT);
    expect(repoText).toBeGreaterThan(MAX_REPO_INSTRUCTION_TEXT - MAX_ITEM_TEXT);
    // The operator's files still have their text, although the repo used all it may.
    expect(item(listed, ".claude/skills/everywhere")?.text).toBe(skillText("everywhere", "agent-docs/skills/everywhere"));
    expect(item(listed, "../AGENTS.md")?.text).toBe("# workspace rules\n");
    const first = listed.items.find((entry) => entry.path === ".claude/rules/r000.md");
    expect(first).toMatchObject({ truncated: true, bytes: MAX_ITEM_TEXT + 2 });
    expect(Buffer.byteLength(first?.text ?? "", "utf8")).toBe(MAX_ITEM_TEXT - 2);
    expect(first?.text).not.toContain("\uFFFD");
    expect(listed.items.reduce((sum, entry) => sum + Buffer.byteLength(entry.text ?? "", "utf8"), 0)).toBeLessThanOrEqual(MAX_CONTEXT_TEXT);
    expect(cutUtf8(Buffer.from("a\u{1F600}b"), 3)).toBe("a");
    expect(cutUtf8(Buffer.from("a\u{1F600}b"), 5)).toBe("a\u{1F600}");
    // Bytes that are not UTF-8 grow when they are decoded; the limit holds for the text that is sent.
    expect(cutText(Buffer.alloc(10, 0xff), 100)).toEqual({ text: "\uFFFD".repeat(10), cut: false });
    expect(cutText(Buffer.alloc(10, 0xff), 7)).toEqual({ text: "\uFFFD\uFFFD", cut: true });
    expect(cutText(Buffer.from("abc"), 3)).toEqual({ text: "abc", cut: false });
    makeRepo("binary", {});
    const binary = await manager.prepare("r2", sources.binary as string, { alias: "binary" });
    writeFileSync(join(binary.path, "CLAUDE.md"), Buffer.alloc(100_000, 0xff));
    const raw = item(context(binary), "CLAUDE.md");
    expect(raw).toMatchObject({ bytes: 100_000, truncated: true });
    expect(Buffer.byteLength(raw?.text ?? "", "utf8")).toBeLessThanOrEqual(MAX_ITEM_TEXT);
    expect(Buffer.byteLength(raw?.text ?? "", "utf8")).toBeGreaterThan(MAX_ITEM_TEXT - 3);
  });
});
