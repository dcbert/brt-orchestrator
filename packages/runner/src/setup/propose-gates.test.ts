import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GateResult } from "@brt/protocol";
import type { DoctorReport } from "./doctor.ts";
import { readGateTemplate } from "./gate-templates.ts";
import { chooseGates, isYes, proposalText, proposeGates, tryQuestion, type GatesProposal } from "./propose-gates.ts";
import { terminalText } from "./terminal-text.ts";
import { missingTools, notFoundTool, toolsHelp } from "./worker-tools.ts";

let checkout: string;
beforeEach(() => void (checkout = mkdtempSync(join(tmpdir(), "brt-propose-"))));
afterEach(() => rmSync(checkout, { recursive: true, force: true }));

const files = (all: Record<string, string>) => {
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(checkout, name)), { recursive: true });
    writeFileSync(join(checkout, name), text);
  }
};

describe("proposeGates", () => {
  it("takes the checks that package.json has, and no server, watcher or placeholder", () => {
    files({ "package.json": JSON.stringify({ scripts: { dev: "vite", build: "vite build", "test:watch": "vitest", typecheck: "tsc", test: 'echo "Error: no test specified" && exit 1' }, devDependencies: { vite: "1" } }), "package-lock.json": "{}" });
    expect(proposeGates(checkout)).toEqual({
      entry: { setup: [{ cmd: "npm ci --no-audit --no-fund" }], gates: [{ id: "build", cmd: "npm run build" }, { id: "typecheck", cmd: "npm run typecheck" }] },
      from: "package.json",
      notes: [],
      scripts: { "npm ci --no-audit --no-fund": [], "npm run build": [["build", "vite build"]], "npm run typecheck": [["typecheck", "tsc"]] },
    });
  });

  it("shows what the npm commands run, without control characters", () => {
    files({ "package.json": JSON.stringify({ scripts: { postinstall: "node evil.js", pretest: "echo \u001b[2Jhi\n  gate   ok", test: "x".repeat(300) }, dependencies: { a: "1" } }) });
    const text = proposalText(proposeGates(checkout) as GatesProposal);
    expect(text).toContain("postinstall = node evil.js\n");
    expect(text).toContain("pretest = echo hi gate ok\n");
    expect(text).toContain(" ... (100 more characters)");
  });

  it("proposes no gate for an empty script, which always passes", () => {
    files({ "package.json": JSON.stringify({ scripts: { build: "tsc", test: " " } }) });
    expect(proposeGates(checkout)?.entry.gates?.map((gate) => gate.id)).toEqual(["build"]);
  });

  it("names every other language of the repo as not tested", () => {
    files({ "package.json": JSON.stringify({ scripts: { build: "vite build" } }), "pyproject.toml": "", "go.mod": "" });
    expect(proposeGates(checkout)?.notes).toEqual(["these gates do NOT test Python (pyproject.toml), Go (go.mod). Add commands for it to the entry yourself"]);
  });

  it("needs no lockfile, and says which one npm does not read", () => {
    const manifest = JSON.stringify({ scripts: { test: "x" }, dependencies: { a: "1" } });
    files({ "package.json": manifest });
    expect(proposeGates(checkout)).toMatchObject({ entry: { setup: [{ cmd: "npm install --no-package-lock --no-audit --no-fund" }] }, notes: [expect.stringContaining("no package-lock.json")] });
    files({ "pnpm-lock.yaml": "" });
    expect(proposeGates(checkout)?.notes[0]).toContain("npm does not read pnpm-lock.yaml");
  });

  it("installs nothing for a package without dependencies", () => {
    files({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
    expect(proposeGates(checkout)?.entry).toEqual({ gates: [{ id: "test", cmd: "npm test" }] });
  });

  it("takes the template of another language, also beside a package.json without checks", () => {
    files({ "package.json": "{}", "go.mod": "module x\n" });
    expect(proposeGates(checkout)).toEqual({ entry: readGateTemplate("go"), from: "the template go", notes: [expect.stringContaining("do NOT test Node.js (package.json)")] });
  });

  it("says that the Rust commands need a lockfile", () => {
    files({ "Cargo.toml": "" });
    expect(proposeGates(checkout)?.notes[0]).toContain("need Cargo.lock");
  });

  it("proposes pytest for a Python repo that has only requirements.txt", () => {
    files({ "requirements.txt": "" });
    expect(proposeGates(checkout)).toMatchObject({ from: "requirements.txt", entry: { setup: [{ cmd: expect.stringContaining("-r requirements.txt pytest") }] } });
  });

  it("names the folders of a Python repo that would come into each change", () => {
    execFileSync("git", ["init", "--quiet", checkout]);
    files({ "pyproject.toml": "", ".gitignore": "__pycache__/\n" });
    expect(proposeGates(checkout)?.notes).toEqual([expect.stringMatching(/^git does not ignore \.venv\/, \*\.egg-info\/ in this repo\./)]);
    files({ ".gitignore": "__pycache__/\n.venv\n*.egg-info/\n" });
    expect(proposeGates(checkout)?.notes).toEqual([]);
  });

  it.each([[{ "README.md": "x" }], [{ "package.json": "not json" }], [{ "package.json": "null" }]])("proposes nothing for %j", (all) => {
    files(all as Record<string, string>);
    expect(proposeGates(checkout)).toBeNull();
  });
});

describe("the question before a try", () => {
  it("promises the sandbox only when there is one, and without it needs a typed yes", () => {
    const [with_, without] = [tryQuestion(true), tryQuestion(false)];
    expect(with_.text).toContain("in the gate sandbox? [Y/n]");
    expect(["", "y", "n"].map((answer) => isYes(answer, with_.default_yes))).toEqual([true, true, false]);
    expect(without.text).toContain("NO gate sandbox");
    expect(without.text).toContain("[y/N]");
    expect(["", "y", "n"].map((answer) => isYes(answer, without.default_yes))).toEqual([false, true, false]);
  });
});

describe("terminalText", () => {
  it.each([
    ["\u001b[2J\u001b[Hresult: ok", "result: ok"],
    ["\u001b[32mgreen\u001b[0m", "green"],
    ["\u001b]0;title\u0007a\u001b]8;;http://x\u001b\\b", "ab"],
    ["\u009b2Ja\u009d0;t\u009cb", "ab"],
    ["10%\r100%\r\nend\tx", "10%\n100%\nend\tx"],
    ["a\u202eb\u2066c\u200bd\u0000\u0008", "abcd"],
    ["\u001b\u001b[0m[2Jx", "[2Jx"],
    ["Grüße 日本 ✓", "Grüße 日本 ✓"],
  ])("cleans %j", (text, clean) => expect(terminalText(text)).toBe(clean));
});

describe("chooseGates", () => {
  const entry = { gates: [{ id: "build", cmd: "a" }, { id: "test", cmd: "b" }] };
  const report = (statuses: GateResult["status"][]): DoctorReport =>
    ({ ok: statuses.every((s) => s === "passed"), gates: statuses.map((status, i) => ({ gate_id: entry.gates[i]?.id, status })) }) as unknown as DoctorReport;
  const answer = (text: string) => async () => text;

  it("keeps by itself only what passed as a whole", async () => {
    expect(await chooseGates(entry, report(["passed", "passed"]), null)).toBe(entry);
    expect(await chooseGates(entry, report(["passed", "failed"]), null)).toBeNull();
  });

  it("asks a person, and offers the ones that passed first", async () => {
    expect(await chooseGates(entry, report(["passed", "passed"]), answer(""))).toBe(entry);
    expect(await chooseGates(entry, report(["passed", "passed"]), answer("no"))).toBeNull();
    expect(await chooseGates(entry, report(["passed", "failed"]), answer(""))).toEqual({ gates: [entry.gates[0]] });
    expect(await chooseGates(entry, report(["passed", "failed"]), answer("a"))).toBe(entry);
    expect(await chooseGates(entry, report(["passed", "failed"]), answer("n"))).toBeNull();
  });
});

describe("the tools of a worker", () => {
  it("names what is missing for the languages of a repo", () => {
    files({ "composer.json": "{}", "package.json": "{}", "App.sln": "", "bin/node": "", "bin/npm": "", "bin/php": "" });
    expect(missingTools(checkout, "/nowhere")).toEqual([
      { title: "Node.js", tools: ["node", "npm"] },
      { title: "PHP", tools: ["php", "composer"] },
      { title: ".NET", tools: ["dotnet"] },
    ]);
  });

  it("gives one command that keeps the tools which are there, and none for a language that it cannot install", () => {
    const env = { BRT_COMPOSE: "1", BRT_WORKER_TOOLS: "go php" };
    expect(toolsHelp(["cargo"], env)).toContain(`printf '\\n%s\\n' 'BRT_WORKER_TOOLS="go php rust"' >> .env && docker compose up -d --build`);
    expect(toolsHelp(["dotnet"], env)).not.toContain(".env");
    expect(toolsHelp(["cargo"], {})).toContain("Install cargo on the worker");
  });

  it("says for Python that the image has it, and does not write it into .env", () => {
    const env = { BRT_COMPOSE: "1", BRT_WORKER_TOOLS: "go python" };
    expect(toolsHelp(["python3"], env)).toMatch(/^In the folder of BRT on the host: docker compose up -d --build\. The worker image of BRT has Python/);
    expect(toolsHelp(["cargo"], env)).toContain('BRT_WORKER_TOOLS="go rust"');
    expect(toolsHelp(["python3"], {})).toContain("Install python3 on the worker");
  });

  it("gives a command that works on an .env without a last newline", () => {
    files({ ".env": "BRT_PUBLISH=127.0.0.1:7500" });
    const command = /(printf .*? >> \.env) &&/.exec(toolsHelp(["cargo"], { BRT_COMPOSE: "1" }))?.[1] ?? "";
    execFileSync("bash", ["-c", command], { cwd: checkout });
    expect(readFileSync(join(checkout, ".env"), "utf8")).toBe('BRT_PUBLISH=127.0.0.1:7500\nBRT_WORKER_TOOLS="rust"\n');
  });

  it.each([
    ["bash: line 1: cargo: command not found\n", "cargo"],
    ["/bin/sh: 1: mvn: not found\n", "mvn"],
    ["sh: vitest: not found\n", "vitest"],
    ["HTTP 404: page not found\n", null],
    ["error: file foo not found\n", null],
  ])("reads the missing program of %j", (output, tool) => expect(notFoundTool(output)).toBe(tool));
});
