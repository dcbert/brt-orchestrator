import { gatesFileText, GateSpec, MAX_TIMEOUT_MS, RepoGatesEntry, type RepoGatesInput } from "@brt/protocol";

// One row of the form. A setup step has no id, no report and is always required.
export interface CommandRow {
  key: string;
  id: string;
  cmd: string;
  cwd: string;
  // As typed. Empty: the default of the schema.
  seconds: string;
  junit: boolean;
  required: boolean;
}
export type RowField = "id" | "cmd" | "cwd" | "seconds";
export interface GatesForm {
  setup: CommandRow[];
  gates: CommandRow[];
}

export const DEFAULT_SECONDS = GateSpec.parse({ id: "x", cmd: "x" }).timeout_ms / 1000;

let made = 0;
export const newRow = (over: Partial<CommandRow> = {}): CommandRow => ({ id: "", cmd: "", cwd: "", seconds: "", junit: false, required: true, ...over, key: `row-${++made}` });

export function formOf(entry: RepoGatesInput): GatesForm {
  const common = (step: { cmd: string; cwd?: string | undefined; timeout_ms?: number | undefined }) => ({
    cmd: step.cmd,
    cwd: step.cwd ?? "",
    seconds: step.timeout_ms === undefined ? "" : String(step.timeout_ms / 1000),
  });
  return {
    setup: (entry.setup ?? []).map((step) => newRow(common(step))),
    gates: (entry.gates ?? []).map((gate) => newRow({ ...common(gate), id: gate.id, junit: gate.parser === "junit", required: gate.required ?? true })),
  };
}

const placeAndTime = (row: CommandRow) => {
  const seconds = row.seconds.trim();
  return {
    cwd: row.cwd.trim() === "" ? {} : { cwd: row.cwd.trim() },
    timeout: seconds === "" ? {} : { timeout_ms: /^\d+$/.test(seconds) ? Number(seconds) * 1000 : NaN },
  };
};

export function entryOf(form: GatesForm): RepoGatesInput {
  return {
    setup: form.setup.map((row) => {
      const { cwd, timeout } = placeAndTime(row);
      return { cmd: row.cmd.trim(), ...cwd, ...timeout };
    }),
    gates: form.gates.map((row) => {
      const { cwd, timeout } = placeAndTime(row);
      return { id: row.id.trim(), cmd: row.cmd.trim(), ...cwd, ...(row.junit ? { parser: "junit" as const } : {}), ...(row.required ? {} : { required: false }), ...timeout };
    }),
  };
}

const MAX_SECONDS = Math.floor(MAX_TIMEOUT_MS / 1000);

const FIELD_OF: Record<string, RowField> = { id: "id", cmd: "cmd", cwd: "cwd", timeout_ms: "seconds" };
const WORDS: Record<RowField, string> = {
  id: 'Use 1 to 60 letters, digits, or the signs _ . - ("." and ".." are not allowed).',
  cmd: "Write a command.",
  cwd: "Write a folder inside the repo, relative to its root.",
  seconds: `Write a whole number of seconds from 1 to ${MAX_SECONDS}, or leave it empty.`,
};

function leavesRepo(folder: string): boolean {
  if (folder.startsWith("/")) return true;
  let depth = 0;
  for (const part of folder.split("/")) {
    if (part === "..") depth--;
    else if (part !== "" && part !== ".") depth++;
    if (depth < 0) return true;
  }
  return false;
}

export type FormErrors = Readonly<Record<string, string>>;
export const errorKey = (row: CommandRow, field: RowField): string => `${row.key}.${field}`;

// What the schema of the runner refuses, by field, and what it accepts but a run would stop on.
export function formErrors(form: GatesForm): FormErrors {
  const errors: Record<string, string> = {};
  const parsed = RepoGatesEntry.safeParse(entryOf(form));
  for (const issue of parsed.error?.issues ?? []) {
    const [list, index, name] = issue.path;
    const row = list === "setup" || list === "gates" ? form[list][Number(index)] : undefined;
    const field = FIELD_OF[String(name)];
    if (row !== undefined && field !== undefined) errors[errorKey(row, field)] = WORDS[field];
    else errors[issue.path.join(".")] = issue.message;
  }
  for (const row of [...form.setup, ...form.gates]) if (leavesRepo(row.cwd.trim())) errors[errorKey(row, "cwd")] = WORDS.cwd;
  const ids = new Set<string>();
  for (const row of form.gates) {
    const id = row.id.trim();
    if (id !== "" && ids.has(id)) errors[errorKey(row, "id")] ??= "Another gate has this id.";
    ids.add(id);
  }
  return errors;
}

// The whole file, as gates-init writes it when there is none.
export const newFileText = (repo: string, entry: RepoGatesInput): string => gatesFileText({ [repo]: entry });

// The entry alone, to paste right after the first { of a file that has other entries.
export const addedEntryText = (repo: string, entry: RepoGatesInput): string => `${newFileText(repo, entry).trimEnd().split("\n").slice(1, -1).join("\n")},\n`;
