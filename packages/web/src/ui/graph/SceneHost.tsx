import { Component, lazy, Suspense, useState, type ReactNode } from "react";
import { EmptyState } from "../../components/app/empty-state.tsx";
import { Button } from "../../components/ui/button.tsx";
import type { RunGraph } from "../../graph/model.ts";
import { webglAvailable } from "../../scene/webgl.ts";
import { GraphSummary } from "./GraphSummary.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";

const RunScene = lazy(() => import("../../scene/RunScene.tsx"));

type SceneHostProps = {
  graph: RunGraph;
  selectedId: string | null;
  onSelect(nodeId: string | null): void;
  onUseGraph(): void;
};

// What the scene tells is also in the Graph view (agents, state, problems) and the Transcript view (what each did),
// so every fallback here names them.
const ELSEWHERE = "The Graph view shows the same agents and their state; the Transcript view shows what each one did.";

export function SceneHost({ graph, selectedId, onSelect, onUseGraph }: SceneHostProps) {
  // three.js needs WebGL 2; a browser with only WebGL 1 gets this fallback, not a broken scene.
  const [webgl] = useState(webglAvailable);
  const [attempt, setAttempt] = useState(0);
  const empty = graph.nodes.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!empty && <GraphSummary graph={graph} selectedId={selectedId} onSelect={onSelect} />}
      <div className="relative min-h-0 flex-1">
        {!webgl ? (
          <SceneFallback title="This browser cannot show the 3D scene" body={`WebGL 2 is not available here. ${ELSEWHERE}`} onUseGraph={onUseGraph} />
        ) : empty ? (
          <div className="grid h-full place-items-center px-6">
            <EmptyState
              title="No agent has started yet"
              body="The agents of this run show here when its session starts. If you moved the replay back, move it forward or go back to live."
              className="max-w-lg"
            />
          </div>
        ) : (
          <SceneBoundary key={attempt} onRetry={() => setAttempt((n) => n + 1)} onUseGraph={onUseGraph}>
            <Suspense
              fallback={
                <div className="grid h-full place-items-center text-body text-muted" aria-busy="true">
                  <span className="flex items-center gap-2">
                    <SpinnerIcon size={14} />
                    Loading the 3D scene…
                  </span>
                </div>
              }
            >
              <RunScene graph={graph} selectedId={selectedId} onSelect={onSelect} />
            </Suspense>
          </SceneBoundary>
        )}
      </div>
    </div>
  );
}

type BoundaryProps = { children: ReactNode; onRetry(): void; onUseGraph(): void };

// A WebGL or scene error must never take the rest of the run page down with it.
class SceneBoundary extends Component<BoundaryProps, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown) {
    console.warn("3D scene failed", error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <SceneFallback
        title="The 3D scene stopped with an error"
        body={`${this.state.error.message || "Unknown error"}. The rest of the page still works. ${ELSEWHERE}`}
        onUseGraph={this.props.onUseGraph}
        onRetry={this.props.onRetry}
      />
    );
  }
}

function SceneFallback({ title, body, onUseGraph, onRetry }: { title: string; body: string; onUseGraph(): void; onRetry?: () => void }) {
  return (
    <div className="grid h-full place-items-center px-6" role="status">
      <EmptyState
        title={title}
        body={<span className="break-words">{body}</span>}
        className="max-w-lg"
        action={
          <>
            <Button type="button" className="text-body" onClick={onUseGraph}>
              Open the Graph view
            </Button>
            {onRetry && (
              <Button type="button" variant="outline" className="text-body" onClick={onRetry}>
                Try again
              </Button>
            )}
          </>
        }
      />
    </div>
  );
}
