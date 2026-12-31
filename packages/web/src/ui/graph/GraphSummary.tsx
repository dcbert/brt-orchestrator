import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button.tsx";
import { nodeTitle, type GraphNode, type RunGraph } from "../../graph/model.ts";
import { clockTime, useReplayMark } from "./ReplayBar.tsx";
import { useRovingFocus } from "../shared/roving.ts";
import { NODE_STATUS_META } from "../shared/state.tsx";

export const agentName = (node: Pick<GraphNode, "kind" | "label">): string =>
  node.kind === "session" ? (node.label === "main" ? "main agent" : nodeTitle(node)) : node.label;

// The order of attention. Failed and waiting for a person are loud; tool errors and stopped are a second level;
// denials are named but quiet, because a denial is the sandbox doing its job.
export type ProblemKind = "failed" | "waiting" | "errors" | "stopped" | "denied";

export const PROBLEM_ORDER: readonly ProblemKind[] = ["failed", "waiting", "errors", "stopped", "denied"];

export function hasProblem(node: GraphNode, kind: ProblemKind): boolean {
  if (kind === "failed") return node.status === "failed";
  if (kind === "waiting") return node.status === "waiting";
  if (kind === "errors") return node.errorCount > 0 && node.status !== "failed";
  if (kind === "stopped") return node.status === "stopped";
  return node.deniedCount > 0;
}

// The most severe problem of a node, or null when nothing about it needs a look.
export const worstProblem = (node: GraphNode): ProblemKind | null => PROBLEM_ORDER.find((k) => hasProblem(node, k)) ?? null;

type StatusWords = { label: string; mark: MarkKind | null };

// A done agent that had tool errors must not read as plainly done.
export function statusWords(node: GraphNode): StatusWords {
  if (node.status === "done" && node.errorCount > 0) return { label: "Done with errors", mark: null };
  return NODE_STATUS_META[node.status];
}

type Problem = { key: ProblemKind; text: string; nodes: GraphNode[]; mark: MarkKind | null };

const PROBLEM: Record<ProblemKind, { words: string; mark: MarkKind | null }> = {
  failed: { words: "failed", mark: "failed" },
  waiting: { words: "waiting", mark: "need" },
  errors: { words: "with tool errors", mark: null },
  stopped: { words: "stopped", mark: null },
  denied: { words: "with denied tools", mark: null },
};

export function problemsOf(nodes: readonly GraphNode[]): Problem[] {
  return PROBLEM_ORDER.flatMap((key) => {
    const of = nodes.filter((n) => hasProblem(n, key));
    return of.length === 0 ? [] : [{ key, text: `${of.length} ${PROBLEM[key].words}`, nodes: of, mark: PROBLEM[key].mark }];
  });
}

// The answer to "who did what, and where is the problem" above the graph and the scene. Each problem is a button that
// selects the next agent of that kind, so the drill-down opens on it. Nothing here hides in a narrow pane: it wraps.
export function GraphSummary({
  graph,
  selectedId,
  onSelect,
  children,
}: {
  graph: RunGraph;
  selectedId: string | null;
  onSelect(nodeId: string): void;
  children?: ReactNode;
}) {
  const nodes = graph.nodes;
  const problems = useMemo(() => problemsOf(nodes), [nodes]);
  const roving = useRovingFocus(problems.map((p) => p.key));
  const mark = useReplayMark(true);
  const counts = useMemo(() => {
    const c = { working: 0, done: 0 };
    for (const n of nodes) {
      if (n.status === "working") c.working += 1;
      else if (n.status === "done" && n.errorCount === 0) c.done += 1;
    }
    return c;
  }, [nodes]);

  const [said, setSaid] = useState("");
  useEffect(() => {
    const node = selectedId ? nodes.find((n) => n.id === selectedId) : undefined;
    setSaid(node ? `Selected ${agentName(node)}, ${statusWords(node).label}. Its details are next to the picture.` : "");
    // Announce a new selection only, not every event of the selected agent.
  }, [selectedId]);

  const next = (list: GraphNode[]) => {
    const at = list.findIndex((n) => n.id === selectedId);
    const node = list[(at + 1) % list.length];
    if (node) onSelect(node.id);
  };

  return (
    <div className="shrink-0 border-b border-line" data-testid="graph-summary">
      {mark && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-6 py-1.5 text-body max-sm:px-4" data-testid="replay-mark">
          <span className="font-semibold text-ink tabular-nums">Showing {clockTime(mark.t)}, not live</span>
          <span className="text-muted">Only the graph, scene and agent detail show the past.</span>
          <Button type="button" variant="ghost" size="sm" className="ml-auto h-7 px-2 text-body text-fg" onClick={mark.onLive}>
            Back to live
          </Button>
        </div>
      )}
      <div className="flex min-h-11 flex-wrap items-center gap-x-5 gap-y-1 px-6 py-1.5 max-sm:px-4">
        <p className="shrink-0 text-body font-medium text-fg tabular-nums">
          {nodes.length} {nodes.length === 1 ? "agent" : "agents"}
        </p>
        {problems.length > 0 && (
          <div role="toolbar" aria-label="Agents to look at" className="flex flex-wrap items-center gap-1" ref={roving.ref} onKeyDown={roving.onKeyDown} onBlur={roving.onBlur}>
            {problems.map((p) => (
              <Button
                key={p.key}
                type="button"
                variant="ghost"
                size="sm"
                className="-mx-2 h-7 px-2 text-body font-medium tabular-nums not-last:mr-1"
                aria-label={`${p.text}: select the next one`}
                data-problem={p.key}
                onClick={() => next(p.nodes)}
                {...roving.itemProps(p.key)}
              >
                {p.mark && <Mark kind={p.mark} />}
                {p.text}
              </Button>
            ))}
          </div>
        )}
        <ul className="flex flex-wrap items-center gap-x-3 text-body text-muted tabular-nums" aria-label="Other agents">
          {(["working", "done"] as const).map((s) => {
            if (counts[s] === 0) return null;
            return (
              <li key={s} className="flex shrink-0 items-center gap-1.5">
                {s === "working" && <Mark kind="works" />}
                {counts[s]} {s === "done" ? "done without errors" : "working"}
              </li>
            );
          })}
        </ul>
        {children && <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>}
      </div>
      <p className="sr-only" role="status">
        {said}
      </p>
    </div>
  );
}
