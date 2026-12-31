import { hasTabParam, useRoute } from "../route.ts";
import { RunView } from "../ui/run/RunView.tsx";

// The run page behind the address, as App renders it: a change of the address changes the view.
export function RoutedRun() {
  const route = useRoute();
  return route.page === "run" ? <RunView runId={route.runId} tab={route.tab} node={route.node} tabChosen={hasTabParam(window.location.hash)} /> : null;
}
