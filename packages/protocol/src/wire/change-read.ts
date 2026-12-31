import { z } from "zod";
import { Id } from "../models.ts";
import { MAX_KEPT_PATCH_BYTES } from "../runs/typed-task.ts";

// The patch file of a kept change, asked of the runner of the run when a person downloads it. The answer goes to that one
// request: the server stores, logs and broadcasts nothing of it.

// Every code a runner can answer with, and the server's own. The page shows these texts and no text of a runner.
export const CHANGE_READ_REASONS = {
  offline: "The machine of this run is offline. Download the change when it is connected again.",
  too_old: "The runner on the machine of this run is older than typed tasks. Update it to download the change.",
  machine_gone: "The machine of this run is not registered any more, so the file cannot be read.",
  gone: "The file of this change is not on the machine any more.",
  changed: "The file on the machine is not the one that was made at the approval, so it is not handed out.",
  busy: "Too many downloads run now. Try again in a moment.",
  timeout: "The machine did not answer in time.",
  failed: "The machine could not read the file. The runner's log says why.",
} as const;
export type ChangeReadReason = keyof typeof CHANGE_READ_REASONS;

// Sent only to a runner with the capability "typed_task". Not a command: it is not recorded.
export const ChangeReadAsk = z.object({
  type: z.literal("change.read"),
  request_id: Id,
  run_id: Id,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const ChangeContent = z.object({
  type: z.literal("change.content"),
  request_id: Id,
  // base64: a patch holds the bytes of the files, which need not be UTF-8.
  data: z.string().max(Math.ceil(MAX_KEPT_PATCH_BYTES / 3) * 4).optional(),
  error_code: z.string().max(40).optional(),
});
