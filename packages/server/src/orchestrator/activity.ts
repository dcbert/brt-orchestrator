import { ACTIVITY_TARGET_MAX, ACTIVITY_TOOL_MAX, cutText, redactTokens, type FeedActivity } from "@brt/protocol";

// Only these tools name one file. Any other input (a command, a prompt, a URL) can hold a secret and is never sent.
const FILE_KEYS: Readonly<Record<string, string>> = {
  Read: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  Write: "file_path",
  NotebookEdit: "notebook_path",
};

// Control characters, bidirectional marks, zero-width characters and the line and paragraph separators.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060\u2066-\u2069\ufeff]/gu;

export const cut = cutText;

const clean = (text: string, max: number): string => cutText(text.replace(UNSAFE, ""), max);

export function activityTarget(tool: string, input: unknown): string | undefined {
  const key = Object.hasOwn(FILE_KEYS, tool) ? FILE_KEYS[tool] : undefined;
  if (key === undefined || typeof input !== "object" || input === null) return undefined;
  const path = (input as Record<string, unknown>)[key];
  if (typeof path !== "string") return undefined;
  const name = clean(redactTokens(path.split(/[/\\]/).at(-1) ?? ""), ACTIVITY_TARGET_MAX);
  return name === "" ? undefined : name;
}

export function activityFrame(runId: string, at: string, tool: string, input: unknown, late: boolean): FeedActivity {
  const target = activityTarget(tool, input);
  return { type: "activity", run_id: runId, at, tool: clean(tool, ACTIVITY_TOOL_MAX), ...(target !== undefined ? { target } : {}), ...(late ? { late: true } : {}) };
}
