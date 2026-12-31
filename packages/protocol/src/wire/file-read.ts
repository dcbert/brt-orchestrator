import { z } from "zod";

// The whole file behind a diff: the server asks the runner of the run for the version of the base commit and of the
// captured tree. Only for reading; the patch of the evidence stays what is judged. Nothing of it is stored.

// The runner capability: it answers the file.read frame.
export const FILE_READ = "file_read";

// Per side, old and new. 1 MiB is about 20,000 lines of code, and two sides stay far below the hub frame limit.
export const MAX_READ_FILE_BYTES = 1024 * 1024;
export const MAX_READ_FILE_LINES = 20_000;
export const MAX_READ_PATH = 4096;
// A longer line is from a minified or generated file, which nobody reads here; and the patterns that find
// credentials take far longer on long lines.
export const MAX_READ_LINE = 5_000;

export const countLines = (text: string): number => {
  let lines = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines++;
  return text === "" || text.endsWith("\n") ? lines : lines + 1;
};

/**
 * Why a path is never read, or null. The path is also looked up in the file list of the round; this refuses the
 * names that git or a file system could read as something else than one file of the tree.
 */
export function readPathProblem(path: string): string | null {
  if (path === "" || path.length > MAX_READ_PATH) return "empty or too long";
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) return "control or invisible characters";
  if (path.includes(":")) return "a colon";
  if (path.includes("\\")) return "a backslash";
  if (path.includes("�") || /\p{Surrogate}/u.test(path)) return "not valid UTF-8";
  if (path.startsWith("-") || path.startsWith("/")) return "starts with - or /";
  if (path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) return "a part that is empty, ., .. or .git";
  return null;
}

// Every code a runner can answer with, and the server's own. The page shows these texts and no text of a runner.
export const FILE_READ_REASONS = {
  offline: "The machine of this run is offline.",
  too_old: "The runner on the machine of this run is older than this view. Update it to read whole files.",
  machine_gone: "The machine of this run is not registered any more.",
  gone: "The workspace of this run is not on the machine any more.",
  not_captured: "This round was captured before the runner kept what this view needs.",
  not_listed: "This file is not in the file list of this round.",
  path: "The name of this file cannot be read safely.",
  special: "This is a symbolic link or a submodule, and the page does not follow it.",
  binary: "This is a binary file, or its text is not UTF-8.",
  too_large: "The file is over the limit of 1 MiB or 20,000 lines.",
  long_line: "The file has a line of more than 5,000 characters, as minified files do, so it is not read here.",
  slow: "Hiding the credentials in this file took too long, so it is not shown.",
  tampered: "A command changed the git settings of the workspace, so the runner runs no git command there.",
  working: "The runner is at work in this workspace. Try again when it has finished.",
  busy: "Too many files are being read now. Try again in a moment.",
  timeout: "The machine did not answer in time.",
  failed: "The machine could not read this file. The runner's log says why.",
} as const;
export type FileReadReason = keyof typeof FILE_READ_REASONS;

export const FileReadResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    tree: z.string(),
    // A side that does not exist (an added or a deleted file) is absent.
    old: z.string().optional(),
    new: z.string().optional(),
    // Lines where the runner replaced a credential with [redacted], both sides together.
    redacted: z.number().int().nonnegative(),
  }),
  z.object({ status: z.literal("unavailable"), reason: z.string(), message: z.string() }),
]);
export type FileReadResult = z.infer<typeof FileReadResult>;
