import type { AgentName } from "@brt/protocol";
import { ArrowDown, ChevronRightIcon, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Sentence } from "../../components/app/sentence.tsx";
import { FactList, type Fact } from "../../components/app/fact-list.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Section } from "../../components/app/section.tsx";
import { StatusBadge, type Tone } from "../../components/app/status-badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { isUnknownEvent, type FeedEvent } from "../../feed/feed-event.ts";
import { useNow } from "../../feed/react.tsx";
import { cost, duration, firstLine, incompleteNote } from "../../format.ts";
import { useOpenTurnCost } from "../shared/openTurnCost.ts";
import type { GraphNode, NodeStatus, RunGraph } from "../../graph/model.ts";
import { replaceHash, runViewHref } from "../../route.ts";
import { buildTranscript, itemsOfAgent } from "../../transcript/build.ts";
import { useFollowScroll } from "../run/follow.ts";
import { agentName, statusWords } from "./GraphSummary.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { clockTime } from "./ReplayBar.tsx";
import { Markdown } from "../shared/Markdown.tsx";
import { useRovingFocus } from "../shared/roving.ts";
import { Transcript } from "../run/Transcript.tsx";

export type DrillDownProps = {
  events: readonly FeedEvent[];
  graph: RunGraph;
  // The coding agent of the run. Absent: Claude.
  agent?: AgentName | undefined;
  nodeId: string;
  onClose(): void;
  // Called with a parent or child id. Without it the links change the node in the URL hash.
  onSelect?: (nodeId: string) => void;
  // The time "now" for a node still working: the replay time in the past, the clock otherwise.
  now?: number;
};

type AgentEnded = { tool_uses?: number | undefined; duration_ms?: number | undefined };

function agentEndedOf(events: readonly FeedEvent[], nodeId: string): AgentEnded | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || isUnknownEvent(e) || e.envelope.agent_id !== nodeId) continue;
    if (e.envelope.event.type === "agent.ended") return e.envelope.event;
  }
  return null;
}

const CHILD_LIMIT = 8;

const STATUS_TONE: Record<NodeStatus, Tone> = { working: "active", waiting: "waiting", done: "ok", failed: "danger", stopped: "neutral" };

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const timeOfDay = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

const graphNodeElement = (id: string): HTMLElement | null => {
  for (const el of document.querySelectorAll<HTMLElement>(".react-flow__node")) if (el.dataset.id === id) return el;
  return null;
};

// The detail of the selected agent, docked next to the graph or the scene so the picture stays usable. It has the
// layout of DetailPanel: title and state on top, the few facts that matter, the rest behind "Show N more".
export function DrillDown(props: DrillDownProps) {
  const { nodeId, onClose } = props;
  const rootRef = useRef<HTMLElement>(null);
  const titleId = useId();
  const opener = useRef<HTMLElement | null>(null);

  // The control that opened this node (usually its card in the graph) gets the focus back on Escape or close.
  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !rootRef.current?.contains(active)) opener.current = active;
  }, [nodeId]);

  const close = () => {
    const target = [opener.current, graphNodeElement(nodeId)].find((el) => el?.isConnected);
    onClose();
    target?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    close();
  };

  const node = props.graph.nodes.find((n) => n.id === nodeId);
  const past = props.now !== undefined;
  return (
    <section ref={rootRef} aria-labelledby={titleId} className="flex h-full min-h-0 flex-col bg-canvas" data-slot="drill-down" onKeyDown={onKeyDown}>
      {past && (
        <p className="shrink-0 border-b border-line px-6 py-2 text-body font-semibold text-ink tabular-nums" data-testid="drilldown-past">
          Not live: state at {clockTime(props.now ?? 0)}
        </p>
      )}
      {node ? (
        <NodeDetail key={node.id} {...props} node={node} titleId={titleId} onCloseClick={close} />
      ) : past ? (
        <>
          <PanelHeader titleId={titleId} title="Not started at this time" onClose={close} />
          <Sentence className="px-6 py-5 text-body text-muted">This agent starts later in the run. Move the replay forward, or go back to live.</Sentence>
        </>
      ) : (
        <>
          <PanelHeader titleId={titleId} title="No agent with this id" onClose={close} />
          <div className="space-y-3 px-6 py-5">
            <Sentence className="text-body text-muted">This run has no agent with the id in the link.</Sentence>
            <Button type="button" variant="outline" size="sm" className="text-body" onClick={close}>
              Show all agents
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

function PanelHeader({ titleId, title, children, onClose }: { titleId: string; title: ReactNode; children?: ReactNode; onClose(): void }) {
  return (
    <header className="relative shrink-0 space-y-2 border-b border-line px-6 pt-5 pb-4">
      <h2 id={titleId} className="min-w-0 pr-10 text-lead font-bold break-words">
        {title}
      </h2>
      {children}
      <Button type="button" variant="ghost" size="icon-sm" className="absolute top-4 right-4 text-muted hover:text-fg" aria-label="Close details" onClick={onClose}>
        <X />
      </Button>
    </header>
  );
}

function NodeDetail({ events, graph, agent, node, onSelect, now, titleId, onCloseClick }: DrillDownProps & { node: GraphNode; titleId: string; onCloseClick(): void }) {
  const clock = useNow(1000);
  const items = useMemo(() => buildTranscript(events), [events]);
  const sessions = graph.nodes.filter((n) => n.kind === "session").length;
  const sessionId = node.kind === "session" ? (node.sessionId ?? null) : null;
  const own = useMemo(() => {
    // With several sessions the root of the transcript holds all of them; keep only this session's events.
    if (sessionId !== null && sessions > 1) return buildTranscript(events.filter((e) => e.envelope.session_id === sessionId));
    return itemsOfAgent(items, node.kind === "session" ? null : node.id) ?? [];
  }, [items, events, node.id, node.kind, sessionId, sessions]);
  const runId = events[0]?.envelope.run_id ?? null;
  const scroll = useFollowScroll(own);

  const parent = node.parentId ? graph.nodes.find((n) => n.id === node.parentId) : undefined;
  const children = graph.nodes.filter((n) => n.parentId === node.id);
  const ended = agentEndedOf(events, node.id);
  // A waiting main agent does nothing between turns, so its time stops at its last event.
  const lastTs = events.at(-1)?.envelope.ts;
  const end = node.endedAt ? Date.parse(node.endedAt) : node.status === "waiting" && lastTs ? Date.parse(lastTs) : (now ?? clock);
  const ms = ended?.duration_ms ?? Math.max(0, end - Date.parse(node.startedAt));
  const price = cost(node.costUsdEstimate ?? undefined);
  const spent = useOpenTurnCost(node, price === null ? null : `${node.usageIncomplete ? "at least " : ""}~${price} (estimate)`);
  const select = (id: string) => (e: MouseEvent) => {
    e.preventDefault();
    if (onSelect) onSelect(id);
    else {
      const href = runViewHref(window.location.hash, { node: id });
      if (href) replaceHash(href);
    }
  };
  const hrefOf = (id: string) => (typeof window === "undefined" ? "#" : (runViewHref(window.location.hash, { node: id }) ?? "#"));
  const meta = statusWords(node);
  const past = now !== undefined;
  const isMain = node.kind === "session";
  const title = isMain ? (node.label === "main" ? "Main agent" : capitalize(agentName(node))) : node.label;

  const errors: Fact = {
    label: "Tool errors",
    value: <span className={node.errorCount > 0 ? "font-semibold text-ink" : undefined}>{node.errorCount}</span>,
  };
  const denied: Fact = {
    label: "Denied",
    value:
      node.deniedCount > 0 ? (
        <span className="font-semibold text-ink">
          {node.deniedCount} {node.deniedCount === 1 ? "tool call" : "tool calls"}
        </span>
      ) : (
        "0"
      ),
  };
  const tool = node.currentTool;
  const facts: Fact[] = [
    ...(node.deniedCount > 0 ? [denied] : []),
    ...(node.errorCount > 0 ? [errors] : []),
    {
      label: "Duration",
      value: (
        <>
          {duration(ms)}
          {node.status === "working" && <span className="text-muted">{past ? " at that time" : " so far"}</span>}
        </>
      ),
    },
    {
      label: "Tool calls",
      value: (
        <>
          {ended?.tool_uses ?? node.toolCount}
          {tool && <span className="text-muted">{past ? ", 1 running at that time" : ", 1 running"}</span>}
        </>
      ),
    },
    ...(tool
      ? [
          {
            label: past ? "Running at that time" : "Running now",
            value: (
              <span className="flex min-w-0 items-start gap-1.5">
                <SpinnerIcon size={13} className="mt-1 shrink-0" />
                <span className="min-w-0">
                  <span className="font-medium">{tool.name}</span> <span className="font-mono break-all text-muted">{tool.summary}</span>
                </span>
              </span>
            ),
          },
        ]
      : []),
    ...(parent
      ? [
          {
            label: "Parent",
            value: (
              <a href={hrefOf(parent.id)} onClick={select(parent.id)} className="break-words link">
                {agentName(parent)}
              </a>
            ),
          },
        ]
      : []),
  ];
  const more: Fact[] = [
    { label: "Type", value: isMain ? (node.label === "main" ? "session (main agent)" : `session (main agent), ${node.label} stage`) : `subagent, ${node.label}` },
    { label: "Started", value: timeOfDay(node.startedAt) },
    {
      label: "Tokens",
      value:
        node.tokens === null ? (
          <span className="text-muted">
            {node.kind !== "subagent"
              ? "not reported yet"
              : node.contextTokens === null
                ? "not reported for subagents"
                : `not reported; context size ${node.contextTokens.toLocaleString()}`}
          </span>
        ) : (
          `${node.usageIncomplete ? "at least " : ""}${node.tokens.toLocaleString()} (estimate)`
        ),
    },
    ...(spent
      ? [
          {
            label: "Cost",
            value: (
              <>
                {spent}
                {node.usageIncomplete && <span className="block text-body text-muted">{incompleteNote({ agent })}</span>}
              </>
            ),
          },
        ]
      : []),
    ...(node.errorCount > 0 ? [] : [errors]),
    ...(node.deniedCount > 0 ? [] : [denied]),
  ];

  return (
    <>
      <PanelHeader
        titleId={titleId}
        title={title}
        onClose={onCloseClick}
      >
        <StatusBadge tone={STATUS_TONE[node.status]}>{meta.label}</StatusBadge>
        {node.description && <p className="text-body break-words text-muted">{node.description}</p>}
      </PanelHeader>
      <div className="max-h-[45%] shrink-0 space-y-6 overflow-y-auto border-b border-line px-6 py-4" data-testid="drilldown-facts">
        <FactList facts={facts} more={more} />
        {children.length > 0 && <Children nodes={children} hrefOf={hrefOf} select={select} />}
        {node.prompt && (
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-body text-muted hover:text-fg">
              <ChevronRightIcon size={12} className="shrink-0 transition-transform group-open:rotate-90" />
              <span className="shrink-0">{isMain ? "First message" : "Prompt"}</span>
              <span className="shrink-0 text-body">({node.prompt.length.toLocaleString()} characters)</span>
              <span className="min-w-0 flex-1 truncate text-body group-open:hidden">{firstLine(node.prompt)}</span>
            </summary>
            <div className="mt-2 max-h-72 overflow-y-auto rounded-md bg-raised px-3 py-2">
              <Markdown by={isMain ? "brt" : "agent"} text={node.prompt} />
            </div>
          </details>
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={scroll.ref} onScroll={scroll.onScroll} className="relative h-full overflow-y-auto px-6 py-4" data-testid="drilldown-transcript">
          <Section level={3} title={isMain ? "Transcript of this agent, subagents folded" : "Transcript of this agent"}>
            {own.length === 0 ? <p className="text-body text-muted">No activity yet.</p> : <Transcript items={own} runId={runId} collapseAgents />}
          </Section>
        </div>
        {!scroll.following && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={scroll.follow}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 bg-pop shadow-pop"
          >
            <ArrowDown />
            Jump to latest
          </Button>
        )}
      </div>
    </>
  );
}

function Children({ nodes, hrefOf, select }: { nodes: GraphNode[]; hrefOf(id: string): string; select(id: string): (e: MouseEvent) => void }) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? nodes : nodes.slice(0, CHILD_LIMIT);
  const roving = useRovingFocus(shown.map((n) => n.id));
  return (
    <Section level={3} title={`Subagents (${nodes.length})`}>
      <ul className="-mx-2" ref={roving.ref} onKeyDown={roving.onKeyDown} onBlur={roving.onBlur}>
        {shown.map((child) => {
          const meta = statusWords(child);
          const loudWord = child.status === "failed" || child.status === "stopped" || (child.status === "done" && child.errorCount > 0);
          return (
            <li key={child.id}>
              <a
                href={hrefOf(child.id)}
                onClick={select(child.id)}
                className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-body hover:bg-hover"
                {...roving.itemProps(child.id)}
              >
                {meta.mark && <Mark kind={meta.mark} />}
                <span className="max-w-[60%] shrink-0 truncate font-medium text-fg">{child.label}</span>
                {child.description && <span className="min-w-0 flex-1 truncate text-muted">{child.description}</span>}
                {loudWord || child.deniedCount > 0 ? (
                  <span className="ml-auto flex shrink-0 items-center gap-1.5 text-body font-medium">
                    {loudWord && <span className="text-fg">{meta.label}</span>}
                    {child.deniedCount > 0 && (
                      <span className="text-muted">{child.deniedCount} denied</span>
                    )}
                  </span>
                ) : (
                  <span className="sr-only">, {meta.label}</span>
                )}
              </a>
            </li>
          );
        })}
      </ul>
      {nodes.length > CHILD_LIMIT && (
        <Button type="button" variant="link" size="xs" className="px-0 text-body" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Show fewer" : `Show all ${nodes.length}`}
        </Button>
      )}
    </Section>
  );
}
