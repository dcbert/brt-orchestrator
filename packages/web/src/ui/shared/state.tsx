import { hasNoPlan, isFinalRunState, runnerRefusal, type Run, type RunState, type RunnerAction } from "@brt/protocol";
import { otherAgent } from "../../agents/title.ts";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { useFeed } from "../../feed/react.tsx";
import { stationsOf } from "../../line/model.ts";
import { cn } from "../../lib/utils.ts";
import type { NodeStatus } from "../../graph/model.ts";

interface StateMeta {
  label: string;
  // Words of this state where no mark stands next to them.
  text: string;
  // The mark of its meaning. A state without one is normal or over: the word is enough.
  mark: MarkKind | null;
}

export const STATE_META: Record<RunState, StateMeta> = {
  queued: { label: "Queued", text: "text-muted", mark: null },
  preparing: { label: "Preparing", text: "text-works", mark: "works" },
  running: { label: "Running", text: "text-works", mark: "works" },
  needs_attention: { label: "Needs attention", text: "text-need", mark: "need" },
  needs_input: { label: "Plan to approve", text: "text-need", mark: "need" },
  to_evaluate: { label: "To evaluate", text: "text-need", mark: "need" },
  delivering: { label: "Delivering", text: "text-works", mark: "works" },
  merging: { label: "Merging", text: "text-works", mark: "works" },
  delivered: { label: "Delivered", text: "text-approved", mark: "approved" },
  discarded: { label: "Discarded", text: "text-muted", mark: null },
  failed: { label: "Failed", text: "text-failed", mark: "failed" },
  ended: { label: "Ended", text: "text-muted", mark: null },
};

export const isLive = (state: RunState) => state === "queued" || state === "preparing" || state === "running";
export const isFinal = isFinalRunState;

// Delivered says who ended the run: the check belongs to a person who approved it.
function markOf(run: Run): MarkKind | null {
  if (run.state !== "delivered") return STATE_META[run.state].mark;
  const end = stationsOf(run).at(-1)?.state;
  return end === "approved" || end === "merged" ? end : null;
}

// A prompt run has nothing to evaluate: what waits is its answer. It has nothing to deliver either, so its end throws
// nothing away, although the server has the same state for it.
const PROMPT_LABEL: Partial<Record<RunState, string>> = { to_evaluate: "Answer ready", discarded: "Ended" };
// A typed task is kept on the worker and never delivered.
const TYPED_LABEL: Partial<Record<RunState, string>> = { delivering: "Keeping", delivered: "Kept" };
export const NO_PLAN_LABEL = "No plan to read";
export const stateLabel = (run: Pick<Run, "kind" | "state" | "task" | "attention_reason">): string =>
  hasNoPlan(run) ? NO_PLAN_LABEL : ((run.kind === "prompt" ? PROMPT_LABEL[run.state] : run.task !== undefined ? TYPED_LABEL[run.state] : undefined) ?? STATE_META[run.state].label);

// The state of a run: its mark and its word.
export function StateBadge({ run, compact = false }: { run: Run; compact?: boolean }) {
  const { state } = run;
  const mark = markOf(run);
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-body whitespace-nowrap", compact ? "font-normal" : "font-semibold", STATE_META[state].mark ? "text-fg" : "text-muted")}>
      {mark && <Mark kind={mark} className={state === "running" ? "brt-pulse brt-run-motion" : undefined} />}
      {stateLabel(run)}
    </span>
  );
}

export const isTerminal = (run: Pick<Run, "kind">) => run.kind === "terminal";

// A verify-only run: read-only session, no fix round, no delivery. The run details say it in full.
export function VerifyBadge({ gates = false }: { gates?: boolean }) {
  return (
    <span
      className="inline-flex shrink-0 items-center text-body text-muted"
      data-testid="verify-badge"
    >
      {gates ? "Verify only, gates on base" : "Verify only"}
    </span>
  );
}

// The preset of a ticket run when it is not "Full". The Evaluate page shows its values.
export function PresetBadge({ name }: { name: string }) {
  return (
    <span className="inline-flex max-w-48 min-w-0 items-center text-body text-muted" data-testid="preset-badge">
      <span className="sr-only">Preset </span>
      <span className="truncate">
        <IsolatedText value={name} />
      </span>
    </span>
  );
}

// The coding agent of a run when it is not Claude.
export function AgentBadge({ run }: { run: Run }) {
  const title = otherAgent(run);
  if (title === null) return null;
  return (
    <span className="inline-flex shrink-0 items-center text-body text-muted" data-testid="agent-badge">
      <span className="sr-only">Agent </span>
      {title}
    </span>
  );
}

// A session a person started in a terminal: the orchestrator only watches it. The read-only line of the run says it in full.
export function TerminalBadge({ compact = false, long = false }: { compact?: boolean; long?: boolean }) {
  return <span className="inline-flex shrink-0 items-center text-body text-muted">{long ? "Terminal session, read-only" : compact ? "Terminal" : "Terminal, read-only"}</span>;
}

// The status of an agent. Done is past, not approved: green stays with what a person approved.
export const NODE_STATUS_META: Record<NodeStatus, { label: string; text: string; mark: MarkKind | null }> = {
  working: { label: "Working", text: "text-works", mark: "works" },
  waiting: { label: "Waiting", text: "text-need", mark: "need" },
  done: { label: "Done", text: "text-muted", mark: "past" },
  failed: { label: "Failed", text: "text-failed", mark: "failed" },
  stopped: { label: "Stopped", text: "text-muted", mark: null },
};

// Lines of the graph and of the outline.
export const NODE_STATUS_COLOUR: Record<NodeStatus, string> = {
  working: "var(--color-works)",
  waiting: "var(--text-color-need)",
  done: "var(--color-past)",
  failed: "var(--color-failed)",
  stopped: "var(--color-idle)",
};

export function useRunnerRefusal(run: Run, action: RunnerAction): string | null {
  const online = useFeed((s) => (run.machine_id ? s.machines[run.machine_id]?.online === true : false));
  const hostname = useFeed((s) => (run.machine_id ? s.machines[run.machine_id]?.hostname : undefined));
  return runnerRefusal(run, action, online, hostname);
}
