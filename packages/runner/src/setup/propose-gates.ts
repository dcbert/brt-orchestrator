import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoGatesInput } from "@brt/protocol";
import type { DoctorReport } from "./doctor.ts";
import { gitIgnores } from "../session/policy.ts";
import { readGateTemplate, suggestedTemplates } from "./gate-templates.ts";
import { oneLine } from "./terminal-text.ts";
import { languagesOf } from "./worker-tools.ts";

export interface GatesProposal {
  entry: RepoGatesInput;
  // The file that it comes from.
  from: string;
  notes: string[];
  // What the npm commands run, by the command: name and text of each script of package.json.
  scripts?: Record<string, [string, string][]>;
}

// The scripts of a package.json that check a change and end by themselves.
const CHECKS = ["build", "lint", "typecheck", "type-check", "test"];
// What `npm init` writes.
const NO_TEST = /no test specified/;

function npmProposal(checkout: string): GatesProposal | null {
  let manifest: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object; workspaces?: unknown };
  try {
    manifest = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")) as typeof manifest;
  } catch {
    return null;
  }
  if (manifest === null || typeof manifest !== "object") return null;
  const scripts = manifest.scripts ?? {};
  const ids = CHECKS.filter((id) => typeof scripts[id] === "string" && scripts[id].trim() !== "" && !NO_TEST.test(scripts[id]));
  if (ids.length === 0) return null;
  const notes: string[] = [];
  const locked = ["package-lock.json", "npm-shrinkwrap.json"].some((file) => existsSync(join(checkout, file)));
  const other = ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].find((file) => existsSync(join(checkout, file)));
  const installs = locked || manifest.workspaces !== undefined || [manifest.dependencies, manifest.devDependencies].some((list) => Object.keys(list ?? {}).length > 0);
  if (installs && !locked) notes.push(other === undefined ? "the repo has no package-lock.json, so npm installs the newest versions that package.json allows" : `npm does not read ${other}, so it installs the newest versions that package.json allows. For the locked ones write your own setup command`);
  const install = locked ? "npm ci --no-audit --no-fund" : "npm install --no-package-lock --no-audit --no-fund";
  const command = (id: string) => (id === "test" ? "npm test" : `npm run ${id}`);
  const run = (names: string[]) => names.flatMap((name): [string, string][] => (typeof scripts[name] === "string" ? [[name, scripts[name]]] : []));
  return {
    entry: { ...(installs ? { setup: [{ cmd: install }] } : {}), gates: ids.map((id) => ({ id, cmd: command(id) })) },
    from: "package.json",
    notes,
    scripts: {
      [install]: run(["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]),
      ...Object.fromEntries(ids.map((id) => [command(id), run([`pre${id}`, id, `post${id}`])])),
    },
  };
}

// go.sum is not here: a module without dependencies has none.
const LOCKS: Readonly<Record<string, string>> = { rust: "Cargo.lock" };

const PIP_PROJECT = ["pyproject.toml", "setup.py"];

function requirementsProposal(checkout: string): GatesProposal | null {
  if (!existsSync(join(checkout, "requirements.txt")) || PIP_PROJECT.some((file) => existsSync(join(checkout, file)))) return null;
  const { setup, gates } = readGateTemplate("python-pytest");
  return { entry: { setup: (setup ?? []).map((step) => ({ ...step, cmd: step.cmd.replace("-e . pytest", "-r requirements.txt pytest") })), gates: gates ?? [] }, from: "requirements.txt", notes: [] };
}

const TITLES: Readonly<Record<string, string>> = { "python-pytest": "Python", go: "Go", rust: "Rust", "java-maven": "Java with Maven", "java-gradle": "Java with Gradle" };

/**
 * Gates for the checks that the files of a checkout name. null: nothing there says how the repo is tested. The gates
 * are for one language: the setup of a second one could stop all of them. A note names the others.
 */
export function proposeGates(checkout: string): GatesProposal | null {
  const proposal = firstProposal(checkout);
  if (proposal === null) return null;
  const tested = proposal.from === "package.json" ? "Node.js" : proposal.from === "requirements.txt" ? "Python" : TITLES[proposal.from.replace("the template ", "")];
  if (tested === "Python") {
    const ignores = gitIgnores(checkout);
    const shown = [".venv/", "__pycache__/", ...(proposal.from === "requirements.txt" ? [] : ["*.egg-info/"])].filter((folder) => ignores(`${folder.replace("*", "x")}x`) === false);
    if (shown.length > 0) proposal.notes.push(`git does not ignore ${shown.join(", ")} in this repo. The setup and the tests make them, so a run shows them with each change. Add them to .gitignore and commit it`);
  }
  const others = languagesOf(checkout).filter(({ title }) => title !== tested);
  if (others.length > 0) proposal.notes.push(`these gates do NOT test ${others.map(({ title, file }) => `${title} (${oneLine(file)})`).join(", ")}. Add commands for it to the entry yourself`);
  return proposal;
}

function firstProposal(checkout: string): GatesProposal | null {
  const npm = npmProposal(checkout);
  if (npm !== null) return npm;
  const template = suggestedTemplates(checkout).find((name) => name !== "node-npm");
  if (template !== undefined) {
    const lock = LOCKS[template];
    const notes = lock !== undefined && !existsSync(join(checkout, lock)) ? [`these commands need ${lock}, and the repo has none. Commit it first`] : [];
    return { entry: readGateTemplate(template), from: `the template ${template}`, notes };
  }
  return requirementsProposal(checkout);
}

export function proposalText({ entry, scripts }: Pick<GatesProposal, "entry" | "scripts">): string {
  const runs = (cmd: string) => (scripts?.[cmd] ?? []).map(([name, text]) => `           ${name} = ${oneLine(text)}`);
  return [
    ...(entry.setup ?? []).flatMap((step) => [`  setup  ${step.cmd}`, ...runs(step.cmd)]),
    ...(entry.gates ?? []).flatMap((gate) => [`  gate   ${gate.id}: ${gate.cmd}`, ...runs(gate.cmd)]),
  ].join("\n");
}

// What a person is asked before the commands of the repo run.
export const tryQuestion = (sandboxed: boolean): { text: string; default_yes: boolean } =>
  sandboxed
    ? { text: "Try them now, on a new clone in the gate sandbox? [Y/n] ", default_yes: true }
    : { text: "This worker has NO gate sandbox: the commands and scripts of the repo would run as your user and can read your files and logins. Try them now, on a new clone? [y/N] ", default_yes: false };

export const isYes = (answer: string, defaultYes: boolean): boolean => (defaultYes ? !isNo(answer) : /^y/i.test(answer));

export type Ask = (question: string) => Promise<string>;

const isNo = (answer: string): boolean => /^n/i.test(answer);

/**
 * Which gates of a tried proposal go into gates.json; null: none. `ask` null: nobody answers, so only a proposal of
 * which everything passed is kept.
 */
export async function chooseGates(entry: RepoGatesInput, report: DoctorReport, ask: Ask | null): Promise<RepoGatesInput | null> {
  if (report.ok) return ask !== null && isNo(await ask("Keep these gates? [Y/n] ")) ? null : entry;
  const passed = (entry.gates ?? []).filter((gate) => report.gates.some((result) => result.gate_id === gate.id && result.status === "passed"));
  if (ask === null || report.error !== undefined || passed.length === 0) return null;
  const answer = await ask(`Some gates fail already without a change. Keep only what passed (${passed.map((gate) => gate.id).join(", ")}) [p], all [a] or nothing [n]? [p] `);
  if (isNo(answer)) return null;
  return /^a/i.test(answer) ? entry : { ...entry, gates: passed };
}
