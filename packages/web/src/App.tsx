import { lazy, useEffect, useState } from "react";
import { LineLoading } from "./components/app/line.tsx";
import { Mark } from "./components/app/mark.tsx";
import { Unreachable } from "./components/app/unreachable.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { useFeed, useFeedStore } from "./feed/react.tsx";
import { chooseLanding, rememberLanding, storedLanding } from "./landing.ts";
import { hasTabParam, useRoute } from "./route.ts";
import { prefersReducedMotion, webglAvailable } from "./scene/webgl.ts";
import { BoardPage } from "./ui/board/Board.tsx";
import { FleetSceneHost } from "./ui/fleet/FleetSceneHost.tsx";
import { XIcon } from "lucide-react";
import { LazyBoundary } from "./ui/shared/LazyBoundary.tsx";
import { NeedsYouPage } from "./ui/shell/NeedsYou.tsx";
import { NewRunPage } from "./ui/new-run/NewRun.tsx";
import { FleetPage } from "./ui/fleet/Fleet.tsx";
import { RunView } from "./ui/run/RunView.tsx";
import { SettingsPage } from "./ui/settings/Settings.tsx";
import { AutoDeliveryMark } from "./ui/auto-delivery/Mark.tsx";
import { Announcer } from "./ui/shell/Announcer.tsx";
import { NewVersionNote } from "./ui/shell/NewVersion.tsx";
import { TopBar } from "./ui/shell/TopBar.tsx";
import { useFocusOnNewPage } from "./ui/shell/useFocusOnNewPage.ts";
import { useBrowserNotifications, useDocumentTitle } from "./ui/shell/useAttention.ts";
import { MissingFocusNote } from "./ui/shell/ProjectSwitcher.tsx";
import { useProjectFocusSync } from "./ui/shell/useProjectFocus.ts";

const MemoryPage = lazy(() => import("./ui/memory/Memory.tsx").then((m) => ({ default: m.MemoryPage })));

export function App() {
  const route = useRoute();
  const everConnected = useFeed((s) => s.everConnected);
  const status = useFeed((s) => s.status);
  const [webgl] = useState(webglAvailable);
  const [reducedMotion] = useState(prefersReducedMotion);
  useProjectFocusSync();
  useDocumentTitle();
  useBrowserNotifications();
  useFocusOnNewPage(route.page === "run" ? `run ${route.runId}` : route.page, everConnected);

  // A run that looks busy while the feed is down could be stalled: its pulse stops (styles.css). The first connect
  // shows no run yet, so only a lost connection counts.
  useEffect(() => {
    document.documentElement.toggleAttribute("data-feed-stale", everConnected && status !== "live");
  }, [everConnected, status]);

  useEffect(() => {
    if (route.page === "board" || route.page === "scene") rememberLanding(route.page);
  }, [route.page]);

  const home = route.page === "scene" || (route.page === "home" && chooseLanding({ stored: storedLanding(), webgl, reducedMotion }) === "scene") ? "scene" : "board";

  return (
    <TooltipProvider>
      <SkipToPage />
      {/* Names, states and texts of agents and people stay as they are. sentence.tsx marks what may be translated. */}
      <div translate="no" className="flex h-full min-w-0 flex-col bg-floor">
        <TopBar route={route} current={route.page === "home" ? home : route.page} />
        <NewVersionNote />
        <AutoDeliveryMark />
        <MissingFocusNote />
        <main id="page" tabIndex={-1} className="relative min-h-0 min-w-0 flex-1 bg-canvas outline-none">
          {!everConnected ? (
            <Unreachable connecting={status === "connecting"} />
          ) : route.page === "new" ? (
            <NewRunPage />
          ) : route.page === "fleet" ? (
            <FleetPage />
          ) : route.page === "settings" ? (
            <SettingsPage />
          ) : route.page === "memory" ? (
            <LazyBoundary what="The Memory page" fallback={<MemoryLoading />}>
              <MemoryPage />
            </LazyBoundary>
          ) : route.page === "needs-you" ? (
            <NeedsYouPage />
          ) : route.page === "run" ? (
            <RunView runId={route.runId} tab={route.tab} node={route.node} tabChosen={hasTabParam(window.location.hash)} />
          ) : home === "scene" ? (
            <FleetSceneHost webgl={webgl} />
          ) : (
            <BoardPage />
          )}
          <FrameErrors />
        </main>
      </div>
      <Announcer open={route.page === "run" ? route.runId : null} />
    </TooltipProvider>
  );
}

function MemoryLoading() {
  return (
    <div className="grid h-full place-items-center px-6">
      <LineLoading label="Loading the Memory page" />
    </div>
  );
}

// The top bar comes before the page in the Tab order. The route lives in the hash, so this is a button
// and not a link to #page.
function SkipToPage() {
  return (
    <button
      type="button"
      onClick={() => document.getElementById("page")?.focus()}
      className="sr-only rounded-md bg-primary px-3 py-2 text-body font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50"
    >
      Skip to the page
    </button>
  );
}

function FrameErrors() {
  const store = useFeedStore();
  const errors = useFeed((s) => s.errors);
  if (errors.length === 0) return null;
  return (
    <div className="pointer-events-none absolute right-4 bottom-4 z-10 flex w-96 max-w-[calc(100%-2rem)] flex-col gap-2" aria-live="polite">
      {errors.map((error) => (
        <div
          key={error.id}
          role="alert"
          className="pointer-events-auto flex items-start gap-2 rounded-lg border border-failed bg-pop px-3 py-2.5 text-body shadow-pop"
        >
          <Mark kind="failed" className="mt-[3px]" />
          <p className="min-w-0 flex-1 break-words text-fg">{error.message}</p>
          <button type="button" onClick={() => store.dismissError(error.id)} className="shrink-0 text-muted hover:text-fg" aria-label="Dismiss">
            <XIcon size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
