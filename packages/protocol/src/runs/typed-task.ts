import { z } from "zod";

// A ticket run whose task a person typed: no tracker and no forge takes part. After the approval the runner commits the
// approved tree in its own clone and writes it as a patch file; nothing is pushed.

// The runner capability: it prepares such a run, answers run.keep and the change.read frame.
export const TYPED_TASK = "typed_task";

export const MAX_TASK_TITLE = 200;
export const MAX_TASK_TEXT = 20_000;

// The patch file goes to the server in one frame, as base64, which must stay below the frame limit of the hub.
export const MAX_KEPT_PATCH_BYTES = 8 * 1024 * 1024;

export const TypedTask = z.object({
  title: z
    .string()
    .trim()
    .min(1, "give the task a title")
    .max(MAX_TASK_TITLE)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u, "a title is one line without control characters"),
  text: z
    .string()
    .trim()
    .max(MAX_TASK_TEXT)
    .default("")
    .refine((text) => !text.includes("\0"), "the text holds a NUL byte"),
});
export type TypedTask = z.infer<typeof TypedTask>;

export const KeptChange = z.object({
  bytes: z.number().int().positive().max(MAX_KEPT_PATCH_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  // The worker does not remove the file before this time. Absent: an older runner, or removal is switched off.
  expires_at: z.iso.datetime().optional(),
  // Where the file is on the worker, for a command that reads it there. Absent: an older runner.
  path: z.string().max(1000).optional(),
});
export type KeptChange = z.infer<typeof KeptChange>;

// The words of a title as a part of a branch or file name: only a-z, 0-9 and "-".
export function taskSlug(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("ß", "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug === "" ? "task" : slug;
}

const shortId = (runId: string): string => taskSlug(runId).replaceAll("-", "").slice(0, 8);

export const taskBranch = (prefix: string, title: string, runId: string): string => `${prefix}/${taskSlug(title)}-${shortId(runId)}`;

export const patchFileName = (title: string, runId: string): string => `${taskSlug(title)}-${shortId(runId)}.patch`;

export const TYPED_PUSH_REFUSAL = "This run has a typed task: it keeps its change as a file, and nothing is pushed.";
export const TYPED_FOLLOW_UP_REFUSAL = "The change of this run is kept as a file, so no run goes on with it. Start a new run: it starts from the default branch.";
export const TYPED_RUNNER_REFUSAL = "The runner on the machine of this run is older than typed tasks. Update it, then approve again.";

// The sample repo that comes with BRT, for a first run without a repo and an account of the person.
export const SAMPLE_REPO = "brt-sample";
// The project name in REPOS of a repo that exists only on the worker, as the setup step gives it to the sample.
export const isLocalProject = (project: string): boolean => project.startsWith("local/");
export const localRepoRefusal = (alias: string): string => `the repo ${alias} is on no forge that this worker knows, so it has no issues and no pull requests: start the run with "Type the task"`;

export const SAMPLE_TASKS: readonly TypedTask[] = [
  { title: "Add a discount code to the cart", text: "total(items, code) takes an optional code. The code SAVE10 takes 10 percent off the total. An unknown code is an error. Add tests." },
  { title: "Refuse a negative quantity", text: "total() must throw an error that names the item when its quantity is below zero or not a whole number. Add tests." },
];
