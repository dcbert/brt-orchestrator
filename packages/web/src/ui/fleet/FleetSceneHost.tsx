import { Component, lazy, Suspense, useState, type ReactNode } from "react";
import type { ReplayChanges } from "../../scene/fleet/changes.ts";
import { BoardPage } from "../board/Board.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";
import { RecentChanges } from "./RecentChanges.tsx";

const FleetScenePage = lazy(() => import("../../scene/fleet/FleetScenePage.tsx"));

export function FleetSceneHost({ webgl }: { webgl: boolean }) {
  const [replay, setReplay] = useState<ReplayChanges | null>(null);
  return (
    <div className="flex h-full min-w-0 flex-col lg:flex-row">
      <div className="relative min-h-0 min-w-0 flex-1">
        {webgl ? (
          <FleetSceneBoundary>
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
              <FleetScenePage onReplay={setReplay} />
            </Suspense>
          </FleetSceneBoundary>
        ) : (
          <BoardPage notice={<SceneNotice text="This browser cannot show the 3D scene (no WebGL 2). The board shows the same runs." />} />
        )}
      </div>
      <RecentChanges replay={replay} className="h-44 shrink-0 border-t lg:h-auto lg:w-72 lg:border-t-0 lg:border-l" />
    </div>
  );
}

// A scene that fails to load or to draw leaves the board in its place, never an empty page.
class FleetSceneBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown) {
    console.warn("fleet scene failed", error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return <BoardPage notice={<SceneNotice text={`The 3D scene stopped with an error: ${this.state.error.message || "unknown error"}. The board shows the same runs.`} />} />;
  }
}

function SceneNotice({ text }: { text: string }) {
  return (
    <Notice tone="warning" live={false} className="mx-6 mt-4 w-auto">
      {text}
    </Notice>
  );
}
