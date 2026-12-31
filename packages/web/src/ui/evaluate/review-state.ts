import { isVerifyOnly, runPreset, type EvidencePack, type Run, type Stage } from "@brt/protocol";
import type { Tone } from "../../components/app/status-badge.tsx";
import { reviewProblem } from "./shared.tsx";

// Why the evidence has no review. An earlier review of the run can have read an older change: the server drops it when
// new work starts, so the texts speak about this change and never say that no review ran. off: the preset has no review. running and later: the run still works on it, so nothing is missing yet.
export type MissingReview = "running" | "later" | "invalid" | "stopped" | "off" | "none";

const WORKING: ReadonlySet<Run["state"]> = new Set(["queued", "preparing", "running", "needs_input"]);
const AFTER_REVIEW: ReadonlySet<Stage | undefined> = new Set(["evaluate", "deliver"]);

export function missingReview(run: Run, pack: EvidencePack): MissingReview | null {
  if (pack.review !== undefined) return null;
  if (reviewProblem(pack)) return "invalid";
  if (isVerifyOnly(run)) return "none";
  if (!runPreset(run).review) return "off";
  if (WORKING.has(run.state) && !AFTER_REVIEW.has(run.stage)) return run.stage === "review" ? "running" : "later";
  return run.stage === "review" ? "stopped" : "none";
}

export const reviewPending = (state: MissingReview | null): boolean => state === "running" || state === "later";

export const MISSING_REVIEW: Readonly<Record<MissingReview, { tone: Tone; value: string; note: string; headline: string; section: string }>> = {
  running: { tone: "active", value: "Running", note: "not finished yet", headline: "The review is running.", section: "The review is running. Its findings show here when it ends." },
  later: { tone: "neutral", value: "Not yet", note: "starts after the gates pass", headline: "This change has no review yet.", section: "This change has no review yet. The review starts after the gates pass." },
  invalid: {
    tone: "attention",
    value: "Invalid",
    note: "report not valid",
    headline: "The review gave no valid report.",
    section: "There is no valid review. The review session did not end with a valid review report.",
  },
  stopped: { tone: "attention", value: "None", note: "did not finish", headline: "The review did not finish.", section: "The review started and did not finish." },
  off: { tone: "attention", value: "None", note: "the preset has no review", headline: "This change has no review.", section: "This change has no review, because the preset of the run has none." },
  none: { tone: "attention", value: "None", note: "not for this change", headline: "This change has no review.", section: "This change has no review." },
};
