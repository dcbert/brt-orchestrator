import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { MAX_KEPT_PATCH_BYTES, type ChangeReadReason, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { keptFile } from "../delivery/keep.ts";
import { checkPathSegment } from "../workspace/workspace.ts";
import { errorText } from "./run-state.ts";

type Ask = Extract<ServerFrame, { type: "change.read" }>;
type Answer = Extract<RunnerFrame, { type: "change.content" }>;

// The file is found by the run id alone, so it is also there after the workspace of the run was removed.
export function changeReads(port: { state_dir: string; send(answer: Answer): void; log(level: "warn", message: string, runId: string): void }) {
  return (ask: Ask): void => {
    const refused = (reason: ChangeReadReason): void => port.send({ type: "change.content", request_id: ask.request_id, error_code: reason });
    try {
      if (checkPathSegment("run id", ask.run_id)) return refused("gone");
      const path = keptFile(port.state_dir, ask.run_id);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat === undefined) return refused("gone");
      if (!stat.isFile() || stat.size > MAX_KEPT_PATCH_BYTES) return refused("changed");
      const bytes = readFileSync(path);
      if (createHash("sha256").update(bytes).digest("hex") !== ask.sha256) return refused("changed");
      port.send({ type: "change.content", request_id: ask.request_id, data: bytes.toString("base64") });
    } catch (error) {
      port.log("warn", `the file of the change could not be read: ${errorText(error)}`, ask.run_id);
      refused("failed");
    }
  };
}
