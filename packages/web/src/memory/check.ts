import { CONSTRAINT_LIMITS, ConstraintCheck, isComputed, type ConstraintMode, type MemoryKind } from "@brt/protocol";

export type CheckType = "none" | ConstraintCheck["type"];

// The fields of the check editor. Each keeps its text when another type is picked.
export type CheckDraft = { type: CheckType; mode: ConstraintMode; paths: string; when: string; then: string; gateId: string };

export const NO_CHECK: CheckDraft = { type: "none", mode: "warn", paths: "", when: "", then: "", gateId: "" };

export const CHECK_LABEL: Record<CheckType, string> = {
  none: "No check: only a text",
  protected_paths: "These paths must not change",
  paired_paths: "Paths that must change together",
  gate: "Explains a gate",
};

export const MODE_LABEL: Record<ConstraintMode, string> = { warn: "Warn", block: "Block" };

const lines = (text: string): string[] => [...new Set(text.split("\n").map((line) => line.trim()).filter((line) => line !== ""))];

export function checkDraftOf(check: ConstraintCheck | undefined): CheckDraft {
  if (check === undefined) return NO_CHECK;
  if (check.type === "gate") return { ...NO_CHECK, type: "gate", gateId: check.gate_id };
  if (check.type === "protected_paths") return { ...NO_CHECK, type: check.type, mode: check.mode, paths: check.paths.join("\n") };
  return { ...NO_CHECK, type: check.type, mode: check.mode, when: check.when.join("\n"), then: check.then.join("\n") };
}

function rawCheck(draft: CheckDraft): ConstraintCheck | undefined {
  if (draft.type === "protected_paths") return { type: "protected_paths", mode: draft.mode, paths: lines(draft.paths) };
  if (draft.type === "paired_paths") return { type: "paired_paths", mode: draft.mode, when: lines(draft.when), then: lines(draft.then) };
  if (draft.type === "gate") return { type: "gate", gate_id: draft.gateId.trim() };
  return undefined;
}

// The check to save. Only a constraint has one.
export const draftCheck = (kind: MemoryKind, draft: CheckDraft): ConstraintCheck | undefined => (kind === "constraint" ? rawCheck(draft) : undefined);

export type CheckField = "paths" | "when" | "then" | "gateId";
export type CheckProblem = { field: CheckField; text: string; empty: boolean };

// The first problem of each field, with the rules of the server.
export function checkProblems(kind: MemoryKind, draft: CheckDraft): CheckProblem[] {
  const check = draftCheck(kind, draft);
  if (check === undefined) return [];
  const parsed = ConstraintCheck.safeParse(check);
  if (parsed.success) return [];
  const out: CheckProblem[] = [];
  for (const issue of parsed.error.issues) {
    const name = String(issue.path[0]);
    const field: CheckField = name === "gate_id" ? "gateId" : (name as CheckField);
    if (!out.some((p) => p.field === field)) out.push({ field, text: issue.message, empty: draft[field].trim() === "" });
  }
  return out;
}

export const checkModeText = (check: ConstraintCheck): string | null =>
  isComputed(check) ? (check.mode === "block" ? "Block: a change that breaks it does not pass the gates" : "Warn: a change that breaks it still passes the gates, with a warning") : null;

export const MAX_PATTERNS = CONSTRAINT_LIMITS.globs;
