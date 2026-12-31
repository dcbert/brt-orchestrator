import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { GATE_TEMPLATES, GatesFile, RepoGatesEntry, gatesAliasProblem, gatesFileText, type RepoGatesInput } from "@brt/protocol";
import { gatesFilePath } from "../gates/gates.ts";

// The entry as the file has it, to be written as it is; checked as one entry of gates.json.
export function readGateTemplate(name: string): RepoGatesInput {
  const template = GATE_TEMPLATES.find((item) => item.name === name);
  if (template === undefined) throw new Error(`unknown template "${name}"; the templates are ${GATE_TEMPLATES.map((item) => item.name).join(", ")}`);
  const parsed = RepoGatesEntry.safeParse(template.entry);
  if (!parsed.success) throw new Error(`template ${name} is not a valid entry of gates.json: ${z.prettifyError(parsed.error)}`);
  return structuredClone(template.entry);
}

export const suggestedTemplates = (checkout: string): string[] =>
  GATE_TEMPLATES.filter((template) => template.markers.some((file) => existsSync(join(checkout, file)))).map((template) => template.name);

interface GatesPlan {
  path: string;
  entry: RepoGatesInput;
  file: Record<string, RepoGatesInput>;
  // Of the file that is there.
  mode?: number;
}

// What initGates would write. Changes nothing.
export function planGates(workspaceRoot: string, repo: string, template: string | RepoGatesInput): GatesPlan | { error: string } {
  const path = gatesFilePath(workspaceRoot);
  const problem = gatesAliasProblem(repo);
  if (problem !== null) return { error: `${problem} ${path}` };
  let entry: RepoGatesInput;
  try {
    entry = typeof template === "string" ? readGateTemplate(template) : template;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  let file: Record<string, RepoGatesInput> = {};
  let mode: number | undefined;
  const link = lstatSync(path, { throwIfNoEntry: false });
  if (link?.isSymbolicLink()) return { error: `${path} is a symbolic link, so it is not changed; add the entry to the file it points to by hand` };
  if (link !== undefined) {
    mode = statSync(path).mode & 0o7777;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      return { error: `${path} is not valid JSON, so it is not changed: ${err instanceof Error ? err.message : String(err)}` };
    }
    const parsed = GatesFile.safeParse(raw);
    if (!parsed.success) return { error: `${path} is not valid, so it is not changed: ${z.prettifyError(parsed.error)}` };
    file = raw as Record<string, RepoGatesInput>;
    if (Object.hasOwn(file, repo)) return { error: `${path} has an entry for "${repo}" already; it is not changed. Edit that entry, then run the doctor` };
  }
  return { path, entry, file, ...(mode !== undefined ? { mode } : {}) };
}

/**
 * Adds the entry of `repo` to agent-docs/gates.json of the workspace from a template. Refuses when the repo has an
 * entry already, or when the file is not valid; keeps the other entries as they are.
 */
export function initGates(workspaceRoot: string, repo: string, template: string | RepoGatesInput): { path: string } | { error: string } {
  const plan = planGates(workspaceRoot, repo, template);
  if ("error" in plan) return plan;
  const { path, entry, file, mode } = plan;
  Object.defineProperty(file, repo, { value: entry, enumerable: true, writable: true, configurable: true });
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, gatesFileText(file), { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (err) {
    // EEXIST: the file is of another process. After any other failure it can be there in part.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") rmSync(temp, { force: true });
    return { error: `${path} could not be written: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { path };
}
