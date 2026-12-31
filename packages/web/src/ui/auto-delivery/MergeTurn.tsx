import { runTitle } from "../../board/model.ts";
import { useFeed } from "../../feed/react.tsx";
import { runHref } from "../../route.ts";

// Why a merge has not started: another one of the same forge project is first.
export function MergeTurn({ behind }: { behind: string }) {
  const ahead = useFeed((s) => s.runs[behind]);
  return (
    <p className="text-body text-fg [overflow-wrap:anywhere]" data-testid="merge-turn">
      It waits for its turn, because BRT merges one change at a time for each repo. First:{" "}
      <a href={runHref(behind)} className="link">
        {ahead === undefined ? "another run" : runTitle(ahead)}
      </a>
      . Its time limit does not run while it waits.
    </p>
  );
}
